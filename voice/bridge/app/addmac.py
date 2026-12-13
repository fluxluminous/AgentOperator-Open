"""Add a Mac to the fleet from the app, with no terminal (the "Add a Mac" sheet, web/addmac.js).

He names the Mac and how this Mac reaches it (account@name). The bridge then works through
plain steps and reports each one in plain words:

  check     the name, never this Mac, never a Mac flagged as a live installation, never one
            already in the fleet (all decided here, before any connection is made)
  reach     ssh in with this Mac's key. No key there yet: he types that Mac's login password
            once in the app and this Mac adds its own public key there (KEY EXCHANGE below)
  inspect   read only: a live-installation marker there, Apple's command line tools, the
            Xcode license, Claude Code, tmux, an existing checkout
  github    that Mac can fetch Agent Operator from GitHub. If GitHub refuses it, a read-only key
            is made for it in fleet's own folder and shown, and this Mac can add it to the repo
            as a deploy key on his tap (gh)
  clone     git clone into ~/code/AgentOperator (left alone when already there)
  claude    Claude Code is installed there; if not, his tap runs the official installer
  install   fleet/install.sh (hooks, MCP, dashboard and revive LaunchAgents)
  updater   fleet/install_updater.sh (updates itself from main every 2 minutes)
  register  hosts.json on both Macs (fleet.py hosts add), and the approvals URL there
  signin    Claude sign-in for agents there: the Mac's own login first, a long-lived token
            when its agents cannot use that login (SIGN-IN below)

Dry run ("Show what it would do"): the same checks, every changing step only says what it
would do, and the installers run with --dry-run. A dry run may target this Mac itself (run
here, no ssh); a real add never does.

Never: reboot, log out, Tailscale, Sharing or Remote Login settings, sshd settings, sudo. A Mac
whose Remote Login is off gets the one step to do at it. Every route needs a paired device.

KEY EXCHANGE. The password goes phone -> bridge over the paired, TLS channel, is typed into
one ssh's password prompt through a pseudo terminal, and is dropped. It is never logged,
stored, put in a command line or an environment variable. The ssh it answers runs one fixed
command: append this Mac's public key to ~/.ssh/authorized_keys if it is not there.

SIGN-IN. `claude auth login` (or `claude setup-token`) runs in a hidden tmux session on that
Mac; its sign-in link goes to the phone, the code he gets back goes into that session through a
tmux buffer (stdin, never argv). A token read off that screen stays in memory, goes into that
Mac's login keychain through `security -i` on stdin, and the session is killed at once so its
screen is gone. Nothing secret is written to a file or a log.
"""

from __future__ import annotations

import asyncio
import base64
import getpass
import hashlib
import json
import logging
import os
import re
import secrets
import select
import shlex
import shutil
import sys
import time
from pathlib import Path

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from . import procs
from . import remote as remote_mod
from . import site
from .devices import _unpaired, require_device

log = logging.getLogger("fleetvoice.addmac")

ROOT = Path(__file__).resolve().parents[3]
FLEET_PY = ROOT / "fleet" / "fleet.py"
INSTALL_SH = ROOT / "fleet" / "install.sh"
UPDATER_SH = ROOT / "fleet" / "install_updater.sh"
FLEET_STATE = Path.home() / ".agentoperator" / "fleet"
INSTALLATIONS = FLEET_STATE / "installations.json"  # {"names": [...]}: Macs never installed on
APPROVALS_LOG = FLEET_STATE / "approvals.jsonl"
REMOTE_REPO = "$HOME/code/AgentOperator"
REMOTE_MARK = "~/.agentoperator/live-installation"  # a Mac that is an installation says so itself
GH_KNOWN = "$HOME/.agentoperator/fleet/github_known_hosts"
GH_KEY = "$HOME/.agentoperator/fleet/github_key"
KEYCHAIN_SERVICE = "agentoperator-claude-token"  # fleet.py reads it (_keychain_token)
SIGNIN_TMUX = "ao-signin"
PRELUDE = 'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; '
SSH_BIN = "ssh"
SSH_OPTS = ["-o", "ConnectTimeout=8", "-o", "StrictHostKeyChecking=accept-new", "-o", "ServerAliveInterval=15"]

# GitHub's published host key fingerprints (docs.github.com, "GitHub's SSH key fingerprints").
GITHUB_FP = {"ssh-ed25519": "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU",
             "ecdsa-sha2-nistp256": "SHA256:p2QAMXNIC1TJYWeIOttrVc98/R1BUFWu3/LiyKgUfQM",
             "ssh-rsa": "SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s"}

NAME_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{0,30}")
TARGET_RE = re.compile(r"(?:[A-Za-z0-9._-]{1,64}@)?[A-Za-z0-9][A-Za-z0-9.-]{0,252}")
CODE_RE = re.compile(r"[A-Za-z0-9#_.~-]{4,512}")
TOKEN_RE = re.compile(r"sk-ant-oat01-[A-Za-z0-9_-]{20,}")
URL_RE = re.compile(r"https://[^\s\x1b\x07\"'<>]+")

STEPS = [("check", "Check the name"), ("reach", "Reach the Mac"), ("inspect", "Look at the Mac"),
         ("github", "GitHub access"), ("clone", "Get Agent Operator"), ("claude", "Claude Code"),
         ("install", "Install the fleet"), ("updater", "Turn on updates"), ("register", "Add it to the fleet"),
         ("signin", "Sign in to Claude")]


# ------------------------------------------------------------------ running commands
class Transport:
    """Runs a shell script on the Mac being added: over ssh, or here (a dry run of this Mac)."""

    def __init__(self, target: str | None):
        self.target = target

    def argv(self, script: str, batch: bool = True) -> list[str]:
        if self.target is None:
            return ["/bin/zsh", "-lc", PRELUDE + script]
        return [SSH_BIN, *(["-o", "BatchMode=yes"] if batch else []), *SSH_OPTS, self.target,
                "zsh -lc " + shlex.quote(PRELUDE + script)]

    async def run(self, script: str, timeout: float = 30, stdin: bytes | None = None) -> tuple[int, str, str]:
        try:
            p = await asyncio.create_subprocess_exec(
                *self.argv(script), stdin=asyncio.subprocess.PIPE if stdin is not None else asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
            out, err = await procs.communicate(p, timeout, stdin)  # killed and reaped on a timeout or cancel
        except asyncio.TimeoutError:
            return 124, "", "timed out"
        except OSError as e:
            return 127, "", str(e)
        return p.returncode or 0, out.decode("utf-8", "replace"), err.decode("utf-8", "replace")


async def run_here(argv: list[str], timeout: float = 30) -> tuple[int, str, str]:
    """A command on this Mac (fleet.py hosts add, ssh -G, gh)."""
    try:
        p = await asyncio.create_subprocess_exec(*argv, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                                                 stdin=asyncio.subprocess.DEVNULL)
        out, err = await procs.communicate(p, timeout)
    except asyncio.TimeoutError:
        return 124, "", "timed out"
    except OSError as e:
        return 127, "", str(e)
    return p.returncode or 0, out.decode("utf-8", "replace"), err.decode("utf-8", "replace")


def ssh_failure(err: str, rc: int) -> tuple[str, str]:
    """(code, plain words) for an ssh that did not get in."""
    e = (err or "").lower()
    if rc == 124 or "timed out" in e or "no route to host" in e:
        return "unreachable", "Could not reach that Mac. Is it awake and on Tailscale?"
    if "could not resolve" in e or "name or service not known" in e or "nodename nor servname" in e:
        return "unknown_host", "No Mac by that name was found on the network. Check the name."
    if "connection refused" in e:
        return "remote_login_off", ("Remote Login is off on that Mac, so nothing can reach it. At that Mac: "
                                    "System Settings, General, Sharing, turn on Remote Login. Then try again.")
    if "host identification has changed" in e or "host key verification failed" in e:
        return "host_changed", ("That Mac's identity is not the one this Mac saw before, so nothing was sent "
                                "to it. If it was reinstalled, remove its old entry first.")
    if "permission denied" in e or "too many authentication failures" in e:
        return "no_key", "This Mac has no key on that Mac yet."
    return "ssh_failed", "Could not sign in to that Mac."


# ------------------------------------------------------------------ the key exchange
def _push_key_blocking(argv: list[str], password: str, timeout: float) -> str:
    """Answer one ssh's password prompt through a pseudo terminal. Returns ok, wrong_password,
    or an ssh_failure code. The password is written to the prompt once and nowhere else."""
    import pty
    pid, fd = pty.fork()
    if pid == 0:  # the child: ssh, reading its password from the pty
        try:
            os.execvp(argv[0], argv)
        finally:
            os._exit(127)
    buf, sent, outcome = b"", False, ""
    deadline = time.monotonic() + timeout
    try:
        while time.monotonic() < deadline:
            r, _, _ = select.select([fd], [], [], 0.25)
            if not r:
                try:
                    done, _ = os.waitpid(pid, os.WNOHANG)
                except ChildProcessError:
                    done = pid
                if done:
                    break
                continue
            try:
                chunk = os.read(fd, 4096)
            except OSError:
                break
            if not chunk:
                break
            buf = (buf + chunk)[-8192:]
            low = buf.lower()
            if b"password:" in low[-120:] or b"password for" in low[-120:]:
                if sent:
                    outcome = "wrong_password"
                    break
                os.write(fd, password.encode() + b"\n")
                sent, buf = True, b""
        else:
            outcome = outcome or "timeout"
    finally:
        try:
            os.kill(pid, 9)
        except OSError:
            pass
        try:
            os.waitpid(pid, 0)
        except ChildProcessError:
            pass
        os.close(fd)
    text = buf.decode("utf-8", "replace")
    if outcome:
        return outcome
    if "AO_KEY_OK" in text:
        return "ok"
    if sent and "permission denied" in text.lower():
        return "wrong_password"
    return ssh_failure(text, 124 if outcome == "timeout" else 1)[0]


def key_script(pubkey: str) -> str:
    """The one command the password is used for: add this key once, keep everything else."""
    q = shlex.quote(pubkey)
    return ("umask 077; mkdir -p ~/.ssh && touch ~/.ssh/authorized_keys && "
            f"(grep -qxF {q} ~/.ssh/authorized_keys || printf '%s\\n' {q} >> ~/.ssh/authorized_keys) && echo AO_KEY_OK")


async def push_key(target: str, password: str, pubkey: str, timeout: float = 45) -> str:
    argv = [SSH_BIN, "-o", "PubkeyAuthentication=no", "-o", "PreferredAuthentications=keyboard-interactive,password",
            "-o", "NumberOfPasswordPrompts=1", *SSH_OPTS, target, key_script(pubkey)]
    return await asyncio.to_thread(_push_key_blocking, argv, password, timeout)


def our_public_key() -> str:
    for n in ("id_ed25519.pub", "id_ecdsa.pub", "id_rsa.pub"):
        p = Path.home() / ".ssh" / n
        try:
            line = p.read_text().strip()
        except OSError:
            continue
        if line.startswith(("ssh-", "ecdsa-")):
            return line
    return ""


# ------------------------------------------------------------------ GitHub's host keys
def fingerprint(blob_b64: str) -> str:
    raw = base64.b64decode(blob_b64)
    return "SHA256:" + base64.b64encode(hashlib.sha256(raw).digest()).decode().rstrip("=")


def github_known_hosts(text: str) -> str:
    """The github.com host key lines of a known_hosts text whose fingerprints match GitHub's
    published ones, written as plain `github.com <type> <key>` lines. "" if none match."""
    out = []
    for ln in (text or "").splitlines():
        a = ln.split()
        if len(a) < 3 or a[1] not in GITHUB_FP:
            continue
        try:
            if fingerprint(a[2]) == GITHUB_FP[a[1]]:
                out.append(f"github.com {a[1]} {a[2]}")
        except (ValueError, TypeError):
            continue
    return "\n".join(sorted(set(out))) + ("\n" if out else "")


def gh_ssh_command(with_key: bool) -> str:
    """The ssh git uses for GitHub on the new Mac: our own verified known_hosts file (no change
    to ~/.ssh), plus fleet's own key when one was made for it."""
    s = f'ssh -o UserKnownHostsFile={GH_KNOWN} -o StrictHostKeyChecking=yes'
    if with_key:
        s += f' -i {GH_KEY} -o IdentitiesOnly=yes'
    return s


def gh_repo(origin: str) -> str:
    """owner/repo from a GitHub remote URL, or ""."""
    m = re.match(r"^(?:git@github\.com:|ssh://git@github\.com/|https://github\.com/)([\w.-]+/[\w.-]+?)(?:\.git)?/?$",
                 origin or "")
    return m.group(1) if m else ""


# ------------------------------------------------------------------ screens of the sign-in
def signin_url(screen: str) -> str:
    """The sign-in link a `claude auth login` / `setup-token` screen shows. An OSC 8 link
    target wins (it is whole); else the printed URL, its wrapped lines joined."""
    m = re.search(r"\x1b\]8;[^;]*;(https://[^\x07\x1b]+)(?:\x07|\x1b\\)", screen or "")
    if m:
        return m.group(1)
    plain = re.sub(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*(?:\x07|\x1b\\)", "", screen or "")
    lines = plain.splitlines()
    for i, ln in enumerate(lines):
        m = URL_RE.search(ln)
        if not m:
            continue
        url = m.group(0)
        for nxt in lines[i + 1:]:  # a URL wider than the pane runs on to the next lines
            s = nxt.strip()
            if not s or " " in s or not re.fullmatch(r"[A-Za-z0-9%&=._~:/?#\[\]@!$'()*+,;-]+", s):
                break
            url += s
        return url
    return ""


def signin_token(screen: str) -> str:
    plain = re.sub(r"\x1b\[[0-9;?]*[A-Za-z]", "", screen or "")
    joined = re.sub(r"(sk-ant-[A-Za-z0-9_-]*)\n([A-Za-z0-9_-]+)", r"\1\2", plain)
    m = TOKEN_RE.search(joined)
    return m.group(0) if m else ""


def signin_done(screen: str) -> bool:
    s = (screen or "").lower()
    return any(w in s for w in ("login successful", "logged in as", "successfully logged in", "signed in"))


# ------------------------------------------------------------------ the job
def _installations() -> set[str]:
    try:
        d = json.loads(INSTALLATIONS.read_text())
    except (OSError, ValueError):
        return set()
    names = d.get("names") if isinstance(d, dict) else d
    return {str(n).lower() for n in names or [] if str(n).strip()}


def _hosts_file() -> dict:
    try:
        d = json.loads(remote_mod.HOSTS.read_text())
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def _host_part(target: str) -> str:
    return target.rsplit("@", 1)[-1].lower()


async def resolved_host(target: str, here_cmd=None) -> str:
    """What ssh would connect to for this target (`ssh -G`, read only, nothing is contacted)."""
    rc, out, _ = await (here_cmd or run_here)([SSH_BIN, "-G", target], 10)
    if rc == 0:
        for ln in out.splitlines():
            if ln.startswith("hostname "):
                return ln.split(None, 1)[1].strip().lower()
    return _host_part(target)


class Job:
    def __init__(self, name: str, target: str, dry_run: bool, device: dict, here: str):
        self.id = secrets.token_hex(6)
        self.name, self.target, self.dry_run, self.here = name, target, dry_run, here
        self.device = {"id": device.get("id"), "name": device.get("name")}
        self.steps = [{"id": s, "label": label, "state": "pending", "say": ""} for s, label in STEPS]
        self.need: dict | None = None
        self.state = "running"   # running | needs | done | failed | cancelled
        self.at = 0               # index of the step being worked on
        self.facts: dict = {}     # what the steps learned (never a secret)
        self.task: asyncio.Task | None = None
        self.started = time.time()

    def step(self, sid: str) -> dict:
        return next(s for s in self.steps if s["id"] == sid)

    def public(self) -> dict:
        return {"id": self.id, "name": self.name, "target": self.target, "dry_run": self.dry_run,
                "state": self.state, "steps": self.steps, "need": self.need, "here": self.here}


class AddMac:
    """One add at a time. The steps run in a task; a step that needs him stops the task with
    job.need set, and his answer starts it again from that step."""

    def __init__(self, mgr, transport=None, here_cmd=None, pusher=None):
        self.m = mgr
        self.transport = transport or Transport
        self.here_cmd = here_cmd or run_here
        self.pusher = pusher or push_key
        self.job: Job | None = None

    # -- helpers ------------------------------------------------------------------
    def _t(self, job: Job):
        return self.transport(None if job.facts.get("local") else job.target)

    async def _run(self, job: Job, script: str, timeout: float = 30, stdin: bytes | None = None):
        return await self._t(job).run(script, timeout, stdin)

    def _set(self, job: Job, sid: str, state: str, say: str = "", **extra) -> None:
        s = job.step(sid)
        s.update(state=state, say=say, **extra)

    def _needs(self, job: Job, sid: str, say: str, **need) -> bool:
        self._set(job, sid, "needs", say)
        job.need = {"step": sid, **need}
        job.state = "needs"
        return False

    def _fail(self, job: Job, sid: str, say: str) -> bool:
        self._set(job, sid, "failed", say)
        job.state = "failed"
        return False

    # -- the steps (each returns True to go on) -------------------------------------
    async def s_check(self, job: Job) -> bool:
        if not NAME_RE.fullmatch(job.name):
            return self._fail(job, "check", "Name: letters, digits or dashes, up to 31, no spaces.")
        if not TARGET_RE.fullmatch(job.target) or job.target.startswith("-"):
            return self._fail(job, "check", "How to reach it: the Mac's name, or account@name, for example "
                                            "studio@studiomac.")
        here = job.here.lower()
        host = _host_part(job.target)
        resolved = await resolved_host(job.target, self.here_cmd)
        is_here = job.name.lower() == here or host in (here, "localhost", "127.0.0.1") or resolved in (
            here, "localhost", "127.0.0.1")
        flagged = _installations() & {job.name.lower(), host, job.target.lower(), resolved}
        if flagged:
            return self._fail(job, "check", f"{job.name} is marked as a live installation, so Agent Operator is "
                                            "never installed there. Nothing was done.")
        hosts = _hosts_file()
        member = next((n for n, e in hosts.items() if n.lower() == job.name.lower() or (
            isinstance(e, dict) and str(e.get("ssh", "")).lower() in (job.target.lower(), host))), None)
        if member is None:
            for n, e in hosts.items():
                if isinstance(e, dict) and e.get("ssh") and await resolved_host(str(e["ssh"]), self.here_cmd) == resolved:
                    member = n
                    break
        if is_here:
            if not job.dry_run:
                return self._fail(job, "check", "That is this Mac. It is already the one running the fleet.")
            job.facts["local"] = True
            self._set(job, "check", "ok", "This Mac, as a dry run: nothing will be changed.")
            return True
        if member:
            return self._fail(job, "check", f"That Mac is already in the fleet as {member}. Nothing was done.")
        self._set(job, "check", "ok", f"{job.name}, reached as {job.target}.")
        return True

    async def s_reach(self, job: Job) -> bool:
        rc, out, err = await self._run(job, "echo AO_REACH; scutil --get ComputerName 2>/dev/null; id -un", 25)
        if rc == 0 and "AO_REACH" in out:
            lines = out.split("AO_REACH", 1)[1].strip().splitlines()
            job.facts["computer"] = lines[0].strip() if lines else ""
            job.facts["user"] = lines[-1].strip() if len(lines) > 1 else ""
            fp = ""
            if not job.facts.get("local"):
                _, kh, _ = await self.here_cmd(["ssh-keygen", "-lF", await resolved_host(job.target, self.here_cmd)], 10)
                fp = next((w for w in kh.split() if w.startswith("SHA256:")), "")
            self._set(job, "reach", "ok", ("Added this Mac's key there. " if job.facts.get("key_added") else "")
                      + f"Reached {job.facts['computer'] or job.name}"
                      + (f" as {job.facts['user']}" if job.facts.get("user") else "") + "."
                      + (f" Its identity: {fp}." if fp else ""))
            return True
        code, say = ssh_failure(err or out, rc)
        if code == "no_key":
            key = our_public_key()
            if not key:
                return self._fail(job, "reach", "This Mac has no ssh key of its own to give, so it cannot be set up "
                                                "from here.")
            if job.dry_run:
                return self._fail(job, "reach", "This Mac has no key on that Mac yet. A real add would ask for that "
                                                "Mac's password here, once, to add it.")
            account = job.target.split("@", 1)[0] if "@" in job.target else ""
            return self._needs(job, "reach", "This Mac has no key on that Mac yet.", kind="password",
                               account=account, host=_host_part(job.target), key=key)
        return self._fail(job, "reach", say)

    async def s_inspect(self, job: Job) -> bool:
        script = (f'echo "@@MARK"; [ -e {REMOTE_MARK} ] && echo yes; '
                  'echo "@@CLT"; xcode-select -p 2>/dev/null || echo none; '
                  # git and python3 are only run when the tools exist: without them macOS
                  # pops an "install the command line tools" window on that Mac's screen.
                  'if xcode-select -p >/dev/null 2>&1; then echo "@@GIT"; git --version 2>&1 | head -3; '
                  'echo "@@PY"; python3 -c "import sys; print(sys.version.split()[0])" 2>&1 | head -2; fi; '
                  'echo "@@CLAUDE"; command -v claude 2>/dev/null || ls ~/.local/bin/claude 2>/dev/null; '
                  'echo "@@TMUX"; command -v tmux 2>/dev/null; '
                  f'echo "@@REPO"; if [ -d {REMOTE_REPO}/.git ] && xcode-select -p >/dev/null 2>&1; then '
                  f'git -C {REMOTE_REPO} remote get-url origin 2>&1; elif [ -e {REMOTE_REPO} ]; then echo other; fi; '
                  f'echo "@@GHKEY"; [ -e {GH_KEY}.pub ] && cat {GH_KEY}.pub; echo "@@END"')
        rc, out, err = await self._run(job, script, 30)
        if "@@END" not in out:
            return self._fail(job, "inspect", ssh_failure(err, rc)[1])
        sec = _sections(out)
        if sec.get("MARK", "").strip() == "yes":
            return self._fail(job, "inspect", "That Mac says it is a live installation (it has "
                                              "~/.agentoperator/live-installation). Nothing was installed.")
        if sec.get("CLT", "").strip() in ("", "none"):
            if site.stock_operator():
                return self._fail(job, "inspect", "Apple's command line tools are not on that Mac yet. They "
                                                  "install from a window Apple shows only on that Mac's screen, "
                                                  "where only a person can click Install. Ask the operator to bring "
                                                  "that window up on that Mac, click Install there, then try again.")
            return self._fail(job, "inspect", "Apple's command line tools are not on that Mac, so it has no git. "
                                              "They install from a window Apple shows only on that Mac's screen: "
                                              "at that Mac, open Terminal once and type git, then click Install.")
        if "license" in sec.get("GIT", "").lower() or "license" in sec.get("PY", "").lower():
            return self._fail(job, "inspect", "The Xcode license is not accepted on that Mac, so git and python3 do "
                                              "not run there. It needs an administrator once, at that Mac: open "
                                              "Xcode and accept its license.")
        origin = sec.get("REPO", "").strip()
        ours = await self._origin()
        if origin == "other" or (origin and gh_repo(origin) != gh_repo(ours)):
            return self._fail(job, "inspect", "~/code/AgentOperator on that Mac is something else, so nothing was "
                                              "put there.")
        job.facts.update(claude=bool(sec.get("CLAUDE", "").strip()), tmux=bool(sec.get("TMUX", "").strip()),
                         repo=bool(origin), python=sec.get("PY", "").strip(),
                         ghkey=sec.get("GHKEY", "").strip())
        notes = [f"Python {job.facts['python']}" if job.facts["python"] else "no python3",
                 "Claude Code is installed" if job.facts["claude"] else "Claude Code is not installed yet",
                 "Agent Operator is already there" if origin else "no Agent Operator yet"]
        if not job.facts["tmux"]:
            notes.append("a program agents need is not installed there yet; the install step tries to add it")
        self._set(job, "inspect", "ok", "; ".join(notes) + ".")
        return True

    async def _origin(self) -> str:
        if "origin" not in self.__dict__:
            rc, out, _ = await self.here_cmd(["git", "-C", str(ROOT), "remote", "get-url", "origin"], 10)
            self.__dict__["origin"] = out.strip() if rc == 0 else ""
        return self.__dict__["origin"]

    async def s_github(self, job: Job) -> bool:
        kh_path = Path.home() / ".ssh" / "known_hosts"
        rc, kh, _ = await self.here_cmd(["ssh-keygen", "-F", "github.com", "-f", str(kh_path)], 10)
        lines = github_known_hosts(kh)
        if not lines:
            return self._fail(job, "github", "This Mac has no verified GitHub host key to hand on.")
        with_key = bool(job.facts.get("ghkey"))
        test = (f"mkdir -p $HOME/.agentoperator/fleet && cat > {GH_KNOWN}.new && mv {GH_KNOWN}.new {GH_KNOWN}; "
                f"{gh_ssh_command(with_key)} -o BatchMode=yes -o ConnectTimeout=10 -T git@github.com 2>&1 | head -3")
        if job.dry_run:  # read only: the check uses a throwaway copy of the host keys
            test = (f"T=$(mktemp); cat > $T; ssh -o UserKnownHostsFile=$T -o StrictHostKeyChecking=yes "
                    "-o BatchMode=yes -o ConnectTimeout=10 -T git@github.com 2>&1 | head -3; rm -f $T")
        rc, out, err = await self._run(job, test, 40, stdin=lines.encode())
        text = (out + err).lower()
        if "successfully authenticated" in text:
            self._set(job, "github", "ok", "GitHub lets that Mac fetch Agent Operator."
                      + (" (A dry run only checked; nothing was written.)" if job.dry_run else ""))
            return True
        if "permission denied" in text:
            if job.dry_run:
                return self._fail(job, "github", "GitHub does not know that Mac yet. A real add would make it a "
                                                 "read-only key and show it here.")
            repo = gh_repo(await self._origin())
            return self._needs(job, "github", "GitHub does not know that Mac yet, so it cannot fetch Agent Operator.",
                               kind="github_key", key=job.facts.get("ghkey") or "", repo=repo,
                               can_add=bool(repo and shutil.which("gh")),
                               link=f"https://github.com/{repo}/settings/keys/new" if repo else "")
        return self._fail(job, "github", "That Mac could not reach GitHub.")

    async def s_clone(self, job: Job) -> bool:
        origin = await self._origin()
        if job.facts.get("repo"):
            self._set(job, "clone", "ok", "Agent Operator is already there. Left as it is.")
            return True
        if job.dry_run:
            self._set(job, "clone", "ok", f"Would fetch {origin} into ~/code/AgentOperator.")
            return True
        sshc = gh_ssh_command(bool(job.facts.get("ghkey")))
        script = (f"mkdir -p $HOME/code && GIT_SSH_COMMAND={shlex.quote(sshc)} git clone -q {shlex.quote(origin)} "
                  f"{REMOTE_REPO} && git -C {REMOTE_REPO} config core.sshCommand {shlex.quote(sshc)} && echo AO_OK")
        rc, out, err = await self._run(job, script, 300)
        if "AO_OK" not in out:
            return self._fail(job, "clone", "Could not fetch Agent Operator there: " + _last(err or out))
        job.facts["repo"] = True
        self._set(job, "clone", "ok", "Fetched Agent Operator into ~/code/AgentOperator.")
        return True

    async def s_claude(self, job: Job) -> bool:
        if job.facts.get("claude"):
            self._set(job, "claude", "ok", "Claude Code is installed.")
            return True
        if job.dry_run:
            self._set(job, "claude", "ok", "Claude Code is not there. A real add would offer to install it.")
            return True
        return self._needs(job, "claude", "Claude Code is not installed on that Mac.", kind="install_claude")

    async def s_install(self, job: Job) -> bool:
        if job.dry_run:
            rc, out, err = await self._run(job, f"AO_FLEET_DIR={REMOTE_REPO}/fleet bash -s -- --dry-run", 90,
                                           stdin=INSTALL_SH.read_bytes())
        else:
            rc, out, err = await self._run(job, f"cd {REMOTE_REPO} && fleet/install.sh", 180)
        lines = [ln for ln in (out + "\n" + err).splitlines() if ln.strip()]
        if rc != 0:
            return self._fail(job, "install", "The fleet install stopped: " + _last("\n".join(lines)))
        notes = []
        if any("mcp: SKIPPED" in ln for ln in lines):
            notes.append("Fleet tools inside sessions there need a Python with the mcp package; that part was skipped")
        self._set(job, "install", "ok", ("Would install: hooks, fleet tools, dashboard and revive." if job.dry_run
                                         else "Installed: hooks, fleet tools, dashboard and revive.")
                  + (" " + ". ".join(notes) + "." if notes else ""), lines=lines[-12:])
        return True

    async def s_updater(self, job: Job) -> bool:
        if job.dry_run:
            rc, out, err = await self._run(job, f"AO_FLEET_DIR={REMOTE_REPO}/fleet bash -s -- --dry-run", 60,
                                           stdin=UPDATER_SH.read_bytes())
        else:
            rc, out, err = await self._run(job, f"cd {REMOTE_REPO} && fleet/install_updater.sh", 120)
        lines = [ln for ln in (out + "\n" + err).splitlines() if ln.strip()]
        if rc != 0:
            return self._fail(job, "updater", "Updates could not be turned on: " + _last("\n".join(lines)))
        self._set(job, "updater", "ok", "Would update itself from main every 2 minutes." if job.dry_run
                  else "It updates itself from main every 2 minutes.", lines=lines[-6:])
        return True

    async def s_register(self, job: Job) -> bool:
        me = f"{getpass.getuser()}@{job.here}"
        url = str(site.SITE.get("bridge_url") or "")
        if job.dry_run:
            self._set(job, "register", "ok", f"Would add {job.name} ({job.target}) to this Mac's fleet list, and "
                                             f"{job.here} ({me}) to that Mac's list.")
            return True
        rc, out, err = await self.here_cmd([sys.executable, str(FLEET_PY), "hosts", "add", job.name, job.target], 20)
        if rc != 0:
            return self._fail(job, "register", "Could not add it to this Mac's fleet list.")
        cfg = ""
        if url.startswith("https://"):
            cfg = (f"; C={REMOTE_REPO}/fleet/config.json; [ -e $C ] || printf '%s\\n' "
                   f"{shlex.quote(json.dumps({'approvals_url': url}))} > $C")
        rc, out, err = await self._run(job, f"python3 {REMOTE_REPO}/fleet/fleet.py hosts add {shlex.quote(job.here)} "
                                            f"{shlex.quote(me)}{cfg}; echo AO_OK", 30)
        if "AO_OK" not in out:
            return self._fail(job, "register", "Added here, but that Mac's own fleet list could not be written.")
        self.m.remote_cache.pop(job.name, None)
        self._set(job, "register", "ok", f"{job.name} is in the fleet. It shows in the session list within a minute.")
        return True

    async def s_signin(self, job: Job) -> bool:
        if job.dry_run:  # read only: the CLI's own status, no probe cache written, nothing run in tmux
            rc, out, err = await self._run(job, "claude auth status --json 2>/dev/null", 30)
            st = _json_in(out)
            st = {"login_usable": bool(st.get("loggedIn")) and st.get("authMethod") == "claude.ai"}
        else:
            rc, out, err = await self._run(job, f"python3 {REMOTE_REPO}/fleet/fleet.py auth", 60)
            st = _json_in(out)
        if st.get("login_usable"):
            self._set(job, "signin", "ok", "Its agents use that Mac's own Claude login, so they show in the Claude app.")
            return True
        if st.get("token_file"):
            self._set(job, "signin", "ok", "Its agents use a long-lived token. They work, but do not show in the "
                                           "Claude app (that needs the Mac's own login).")
            return True
        if job.dry_run:
            self._set(job, "signin", "ok", "Not signed in to Claude. A real add would offer to sign in from here.")
            return True
        return self._needs(job, "signin", "Agents on that Mac cannot sign in to Claude yet.", kind="signin",
                           why=str(st.get("why") or ""))

    ORDER = ("check", "reach", "inspect", "github", "clone", "claude", "install", "updater", "register", "signin")

    async def _go(self, job: Job) -> None:
        try:
            while job.at < len(self.ORDER) and job.state == "running":
                sid = self.ORDER[job.at]
                self._set(job, sid, "running")
                ok = await getattr(self, "s_" + sid)(job)
                if not ok:
                    break
                job.at += 1
            if job.state == "running":
                job.state = "done"
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001
            log.exception("add a Mac failed")
            self._fail(job, self.ORDER[min(job.at, len(self.ORDER) - 1)], f"Something went wrong ({type(e).__name__}).")
        finally:
            _log({"kind": "add_mac", "job": job.id, "mac": job.name, "target": job.target, "dry_run": job.dry_run,
                  "state": job.state, "step": self.ORDER[min(job.at, len(self.ORDER) - 1)], "device": job.device})

    def start(self, job: Job) -> None:
        self.job = job
        job.task = asyncio.get_running_loop().create_task(self._go(job))

    def resume(self, job: Job) -> None:
        job.need, job.state = None, "running"
        job.task = asyncio.get_running_loop().create_task(self._go(job))

    # -- his answers -------------------------------------------------------------------
    async def answer(self, job: Job, a: "Answer") -> dict:
        need = job.need or {}
        if a.kind == "retry":
            if job.state not in ("failed", "needs"):
                return {"error": "Nothing to try again."}
            self.resume(job)
            return {"ok": True}
        if job.state != "needs" or a.kind != need.get("kind"):
            return {"error": "That is not what this step is waiting for."}
        if a.kind == "password":
            pw, a.password = a.password or "", None
            if not pw:
                return {"error": "Type that Mac's login password."}
            self._set(job, "reach", "running", "Adding this Mac's key there...")
            res = await self.pusher(job.target, pw, need["key"])
            del pw
            if res == "ok":
                job.facts["key_added"] = True
                self.resume(job)
                return {"ok": True}
            say = {"wrong_password": "That password was not accepted. Nothing was changed.",
                   "timeout": "That Mac did not answer in time. Nothing was changed.",
                   **{c: w for c, w in (ssh_failure(e, rc) for e, rc in (
                       ("connection refused", 1), ("timed out", 124), ("could not resolve", 1),
                       ("host key verification failed", 1)))}}.get(res, "Could not add the key. Nothing was changed.")
            self._set(job, "reach", "needs", say)
            return {"ok": False, "why": say}
        if a.kind == "github_key":
            return await self._github_answer(job, a.action or "")
        if a.kind == "install_claude":
            self._set(job, "claude", "running", "Installing Claude Code (the official installer)...")
            rc, out, err = await self._run(job, "curl -fsSL https://claude.ai/install.sh | bash >/dev/null 2>&1; "
                                                "command -v claude || ls ~/.local/bin/claude", 600)
            if "claude" not in out:
                self._set(job, "claude", "needs", "Claude Code did not install. Try again later.")
                return {"ok": False}
            job.facts["claude"] = True
            self.resume(job)
            return {"ok": True}
        if a.kind == "signin":
            return await self._signin_start(job, a.method or "")
        if a.kind == "signin_code":
            code, a.code = (a.code or "").strip(), None
            return await self._signin_code(job, code)
        return {"error": "Unknown answer."}

    async def _github_answer(self, job: Job, action: str) -> dict:
        need = job.need or {}
        if action == "make":
            rc, out, err = await self._run(job, f"mkdir -p $HOME/.agentoperator/fleet && [ -e {GH_KEY} ] || ssh-keygen -q "
                                                f"-t ed25519 -N '' -C {shlex.quote('agentoperator ' + job.name)} -f {GH_KEY}; "
                                                f"cat {GH_KEY}.pub", 30)
            key = next((ln for ln in out.splitlines() if ln.startswith("ssh-ed25519 ")), "")
            if not key:
                return {"ok": False, "why": "Could not make a key there."}
            job.facts["ghkey"] = key
            need["key"] = key
            self._set(job, "github", "needs", "Add this key to GitHub as a read-only deploy key, then check again.")
            return {"ok": True}
        if action == "add_for_me":
            key, repo = need.get("key") or "", need.get("repo") or ""
            if not key or not repo:
                return {"ok": False, "why": "Make the key first."}
            rc, out, err = await self.here_cmd(["gh", "api", f"repos/{repo}/keys", "-f", f"title=agentoperator {job.name}",
                                                "-f", f"key={key}", "-F", "read_only=true"], 30)
            if rc != 0 and "already in use" not in (out + err):
                return {"ok": False, "why": "GitHub did not take the key: " + _last(err or out)}
            self._set(job, "github", "running", "Added to GitHub as a read-only key. Checking...")
            self.resume(job)
            return {"ok": True}
        if action == "check":
            self.resume(job)
            return {"ok": True}
        return {"error": "Unknown action."}

    async def _signin_start(self, job: Job, method: str) -> dict:
        if method not in ("login", "token"):
            return {"error": "Choose how to sign in."}
        if not job.facts.get("tmux", True):
            return {"ok": False, "why": "A program agents need is not on that Mac yet, so the sign-in cannot run there."}
        cmd = "claude auth login --claudeai" if method == "login" else "claude setup-token"
        # BROWSER=true: nothing opens on that Mac's screen; the link goes to the phone instead.
        script = (f"tmux kill-session -t ={SIGNIN_TMUX} 2>/dev/null; tmux new-session -d -s {SIGNIN_TMUX} -x 250 -y 60 "
                  f"{shlex.quote('env BROWSER=true ' + PRELUDE.strip() + ' exec ' + cmd)} && echo AO_OK")
        rc, out, err = await self._run(job, script, 20)
        if "AO_OK" not in out:
            return {"ok": False, "why": "The sign-in could not start there."}
        url = ""
        for _ in range(40):
            await asyncio.sleep(0.75)
            rc, screen, _ = await self._run(job, f"tmux capture-pane -p -e -J -t ={SIGNIN_TMUX} 2>/dev/null", 15)
            url = signin_url(screen)
            if url:
                break
        if not url:
            await self._run(job, f"tmux kill-session -t ={SIGNIN_TMUX} 2>/dev/null", 10)
            return {"ok": False, "why": "The sign-in did not show a link. Nothing was changed."}
        job.need = {"step": "signin", "kind": "signin_code", "method": method, "url": url}
        self._set(job, "signin", "needs", "Open the sign-in page, sign in, and paste the code it gives you.")
        return {"ok": True}

    async def _signin_code(self, job: Job, code: str) -> dict:
        method = (job.need or {}).get("method")
        if not CODE_RE.fullmatch(code):
            return {"ok": False, "why": "That does not look like a sign-in code."}
        rc, out, err = await self._run(job, f"tmux load-buffer -b aosc - && tmux paste-buffer -d -b aosc -t ={SIGNIN_TMUX} "
                                            f"&& tmux send-keys -t ={SIGNIN_TMUX} Enter && echo AO_OK", 15,
                                       stdin=code.encode())
        del code
        if "AO_OK" not in out:
            return {"ok": False, "why": "The code could not be passed on."}
        token, done = "", False
        for _ in range(40):
            await asyncio.sleep(0.75)
            rc, screen, _ = await self._run(job, f"tmux capture-pane -p -J -t ={SIGNIN_TMUX} 2>/dev/null", 15)
            if method == "token":
                token = signin_token(screen)
                if token:
                    break
            elif signin_done(screen) or rc != 0:
                done = True
                break
        await self._run(job, f"tmux kill-session -t ={SIGNIN_TMUX} 2>/dev/null", 10)  # its screen goes with it
        if method == "token":
            if not token:
                self._set(job, "signin", "needs", "No token came back. Nothing was stored.")
                job.need = {"step": "signin", "kind": "signin"}
                return {"ok": False, "why": "No token came back."}
            line = f"add-generic-password -U -s {KEYCHAIN_SERVICE} -a fleet -w {token}\n".encode()
            del token
            rc, out, err = await self._run(job, "/usr/bin/security -i >/dev/null 2>&1; "
                                                f"/usr/bin/security find-generic-password -s {KEYCHAIN_SERVICE} -a fleet "
                                                ">/dev/null 2>&1 && echo AO_OK", 20, stdin=line)
            del line
            if "AO_OK" not in out:
                self._set(job, "signin", "needs", "That Mac's keychain did not take the token (it may be locked when "
                                                  "nobody is signed in at that Mac). Nothing was stored.")
                job.need = {"step": "signin", "kind": "signin"}
                return {"ok": False}
        elif not done:
            self._set(job, "signin", "needs", "The sign-in did not finish. Try again.")
            job.need = {"step": "signin", "kind": "signin"}
            return {"ok": False}
        self.resume(job)  # the step checks again what agents there can use
        return {"ok": True}

    async def cancel(self, job: Job) -> None:
        if job.task and not job.task.done():
            job.task.cancel()
        if (job.need or {}).get("kind") == "signin_code":
            await self._run(job, f"tmux kill-session -t ={SIGNIN_TMUX} 2>/dev/null", 10)
        job.state, job.need = "cancelled", None


def _json_in(out: str) -> dict:
    try:
        d = json.loads((out or "")[(out or "").find("{"):(out or "").rfind("}") + 1] or "{}")
        return d if isinstance(d, dict) else {}
    except ValueError:
        return {}


def _sections(out: str) -> dict[str, str]:
    sec, cur = {}, None
    for ln in out.splitlines():
        m = re.fullmatch(r"@@([A-Z]+)", ln.strip())
        if m:
            cur = m.group(1)
            sec[cur] = ""
        elif cur:
            sec[cur] += ln + "\n"
    return sec


def _last(text: str) -> str:
    lines = [ln.strip() for ln in (text or "").splitlines() if ln.strip()]
    return (lines[-1] if lines else "no reason given")[:300]


def _log(row: dict) -> None:
    """One line in fleet's approvals log per add (who, which Mac, how far). Never a secret."""
    try:
        APPROVALS_LOG.parent.mkdir(parents=True, exist_ok=True)
        with APPROVALS_LOG.open("a") as f:
            f.write(json.dumps({"ts": time.time(), "answered_via": "app", **row}) + "\n")
    except OSError:
        log.exception("could not write the approvals log")


# ------------------------------------------------------------------ routes
router = APIRouter()


class AddReq(BaseModel):
    name: str = Field(default="", max_length=40)
    target: str = Field(default="", max_length=200)
    dry_run: bool = False


class Answer(BaseModel):
    kind: str = Field(max_length=30)
    password: str | None = Field(default=None, max_length=1024)
    action: str | None = Field(default=None, max_length=30)
    method: str | None = Field(default=None, max_length=10)
    code: str | None = Field(default=None, max_length=600)

    def __repr__(self) -> str:  # a stray log line must never show the password or code
        return f"Answer(kind={self.kind!r})"

    __str__ = __repr__


def _book(request: Request) -> AddMac:
    b = getattr(request.app.state, "addmac", None)
    if b is None:
        b = request.app.state.addmac = AddMac(request.app.state.mgr,
                                              transport=getattr(request.app.state, "addmac_transport", None),
                                              here_cmd=getattr(request.app.state, "addmac_here", None),
                                              pusher=getattr(request.app.state, "addmac_pusher", None))
    return b


def _job(request: Request, jid: str) -> Job | None:
    j = _book(request).job
    return j if j and j.id == jid else None


NO_STORE = {"Cache-Control": "no-store"}


@router.get("/api/macs/add")
async def add_status(request: Request):
    if not require_device(request):
        return _unpaired()
    b = _book(request)
    return JSONResponse({"here": b.m.machine, "job": b.job.public() if b.job else None,
                         "key": our_public_key()}, headers=NO_STORE)


@router.post("/api/macs/add", status_code=202)
async def add_start(req: AddReq, request: Request):
    me = require_device(request)
    if not me:
        return _unpaired()
    b = _book(request)
    if b.job and b.job.state in ("running", "needs"):
        return JSONResponse(status_code=409, content={"detail": f"{b.job.name} is still being added. Finish or "
                                                                "cancel that first.", "job": b.job.public()})
    job = Job(req.name.strip().lower(), req.target.strip(), req.dry_run, me, b.m.machine)
    log.info("add a Mac %s (%s)%s by device %s", job.name, job.target, " dry run" if job.dry_run else "", me["id"])
    b.start(job)
    await asyncio.sleep(0)
    return JSONResponse(status_code=202, content=job.public(), headers=NO_STORE)


@router.get("/api/macs/add/{jid}")
async def add_get(jid: str, request: Request):
    if not require_device(request):
        return _unpaired()
    j = _job(request, jid)
    if not j:
        return JSONResponse(status_code=404, content={"detail": "no such add"})
    return JSONResponse(j.public(), headers=NO_STORE)


@router.post("/api/macs/add/{jid}/answer")
async def add_answer(jid: str, a: Answer, request: Request):
    if not require_device(request):
        return _unpaired()
    j = _job(request, jid)
    if not j:
        return JSONResponse(status_code=404, content={"detail": "no such add"})
    out = await _book(request).answer(j, a)
    a.password = a.code = None
    if out.get("error"):
        return JSONResponse(status_code=409, content={"detail": out["error"], "job": j.public()})
    return JSONResponse({**out, "job": j.public()}, headers=NO_STORE)


@router.delete("/api/macs/add/{jid}")
async def add_cancel(jid: str, request: Request):
    if not require_device(request):
        return _unpaired()
    j = _job(request, jid)
    if not j:
        return JSONResponse(status_code=404, content={"detail": "no such add"})
    await _book(request).cancel(j)
    return JSONResponse(j.public(), headers=NO_STORE)
