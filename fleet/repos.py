"""repos: fleet sessions create and push GitHub repositories (F-084, 2026-12-06).

The owner, Dec 6, 2026, about 11:10 PM: [the owner's words, omitted]

and [the owner's words, omitted]




How (11:17 PM, his go-ahead to use the GitHub CLI): ordinary git already works over the Mac's
SSH key, so only the creation itself needs GitHub's API. `gh` is signed in on each Mac (its
token lives in its own Keychain item, which it reads without a prompt) and creates the
repository. Then this module sets `origin` to the SSH URL itself (gh's own git protocol is
https, so never `--source/--push`) and pushes with git over SSH in BatchMode.

Programs spawned, all with stdin closed and a timeout: `gh repo create`, `gh api user` (only
when gh's answer did not carry the owner), `gh auth status` (status), and `git` (rev-parse,
init, remote, symbolic-ref, push; push runs `ssh -o BatchMode=yes`). Nothing else: no
`security`, no secureShare, no network from Python itself.

The policy (fleet/config.json "repos", per Mac): "create" and "public", each "all" | "ask" |
"off", and "agents": {persona: {"create": ..., "public": ...}} overriding them key by key.
Defaults: create "all" (any fleet session may create and push a private repository), public
"ask" (a public repository is publishing in his name: it needs his confirmed yes, carried as
owner_quote and checked by the fleet). Only the owner changes the policy (`fleet.py repo allow|ask|
deny`, at his terminal or through the operator in a turn he started).

Pure apart from the runner it is given and the log file; fleet.py does who-is-calling, the
owner check, the config file and the operator's line.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import time
from pathlib import Path

MODES = ("all", "ask", "off")
DEFAULTS = {"create": "all", "public": "ask"}
GH_TIMEOUT_S = 30        # a gh that waits longer may be stuck behind a dialog: stop, never retry
GIT_TIMEOUT_S = 30
PUSH_TIMEOUT_S = 180
NAME_MAX = 100
RECENT = 20
HEADING = "## Git and repositories (fleet standard)"

# Anything that looks like a credential is never logged or returned (gh prints a masked
# "Token: gho_****" line in `gh auth status`; an error could echo one).
_TOKEN_RE = re.compile(
    r"(gh[opusr]_[A-Za-z0-9_*]{4,}|github_pat_[A-Za-z0-9_*]{8,}|sk-[A-Za-z0-9_-]{8,}"
    r"|xox[abposr]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{12,}|glpat-[A-Za-z0-9_-]{8,})")
_TOKEN_LINE_RE = re.compile(r"(?im)^.*\btoken:\s.*$")
_NAME_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_ORG_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$")


def scrub(text) -> str:
    """Text with every token-looking string and every "Token:" line removed."""
    s = str(text or "")
    s = _TOKEN_LINE_RE.sub("[token line removed]", s)
    return _TOKEN_RE.sub("[removed]", s)


def one_line(text, n: int = 300) -> str:
    return " ".join(scrub(text).split())[:n]


# ------------------------------------------------------------------ names

def looks_secret(name: str) -> bool:
    """A name that could be a pasted credential: a known token prefix, or a long run of
    mixed letters and digits with no separator (32 or more)."""
    s = str(name or "")
    if _TOKEN_RE.search(s):
        return True
    for run in re.findall(r"[A-Za-z0-9]{32,}", s):
        if re.search(r"[0-9]", run) and re.search(r"[A-Za-z]", run):
            return True
    return False


def name_error(name: str) -> str:
    """'' when GitHub accepts the name as given, else what is wrong (we refuse rather than
    let GitHub rewrite it)."""
    n = str(name or "")
    if not n.strip():
        return "give the repository a name"
    if "/" in n or "\\" in n or n.startswith("~"):
        return ("the name must be a bare repository name, not a path or owner/name (use "
                "directory for the folder and org for an organization)")
    if n.startswith("-"):
        return "the name may not start with '-'"
    if n in (".", "..") or n.startswith("."):
        return "the name may not start with '.'"
    if not _NAME_RE.match(n):
        return ("the name may hold only letters, digits, '-', '_' and '.' (GitHub would rewrite "
                "anything else)")
    if len(n) > NAME_MAX:
        return f"the name is longer than {NAME_MAX} characters"
    if n.lower().endswith(".git"):
        return "leave '.git' off the name"
    if looks_secret(n):
        return "the name looks like a secret or token; choose a plain name"
    return ""


def org_error(org: str) -> str:
    o = str(org or "")
    if not o:
        return ""
    if not _ORG_RE.match(o):
        return "org must be a GitHub organization name (letters, digits, single hyphens)"
    return ""


# ------------------------------------------------------------------ policy

def _mode(v, default: str) -> str:
    v = str(v or "").strip().lower()
    v = {"yes": "all", "on": "all", "allow": "all", "allowed": "all", "true": "all",
         "no": "off", "deny": "off", "denied": "off", "false": "off", "never": "off"}.get(v, v)
    return v if v in MODES else default


def policy(cfg: dict) -> dict:
    """The normalized policy from fleet/config.json's "repos" (missing or bad values take the
    defaults)."""
    raw = (cfg or {}).get("repos") if isinstance(cfg, dict) else None
    raw = raw if isinstance(raw, dict) else {}
    out = {k: _mode(raw.get(k), d) for k, d in DEFAULTS.items()}
    agents = {}
    for name, o in (raw.get("agents") or {}).items() if isinstance(raw.get("agents"), dict) else ():
        if isinstance(o, dict) and str(name).strip():
            agents[str(name).strip()] = {k: _mode(o[k], "") for k in DEFAULTS
                                         if k in o and _mode(o[k], "")}
    out["agents"] = agents
    return out


def effective(pol: dict, persona: str) -> dict:
    """{"create", "public"} for one persona: its own override key by key, else the default."""
    out = {k: pol.get(k, d) for k, d in DEFAULTS.items()}
    p = str(persona or "").casefold()
    for name, o in (pol.get("agents") or {}).items():
        if p and name.casefold() == p:
            out.update(o)
    return out


def _person() -> str:
    """The owner's name from settings (ownername.py), "the owner" when none is set. (In this
    file `owner` is a GitHub account; the person is the owner.)"""
    try:
        import ownername
        return ownername.called("the owner")
    except ImportError:  # pragma: no cover
        return "the owner"


def decide(pol: dict, persona: str, public: bool, approved: bool, owner: bool = False) -> dict:
    """{"ok": True} or {"ok": False, "reason": code, "why": text}. owner: the owner himself at his
    terminal (always allowed). approved: his confirmed yes travels with the call."""
    if owner:
        return {"ok": True, "by": "owner"}
    eff = effective(pol, persona)
    if eff["create"] == "off":
        return {"ok": False, "reason": "create_off",
                "why": (f"creating repositories is turned off for you on this Mac. Only {_person()} "
                        "can turn it on (`fleet.py repo allow <persona>`); ask him through "
                        "ask_owner if you need it.")}
    if eff["create"] == "ask" and not approved:
        return {"ok": False, "reason": "create_ask",
                "why": (f"creating a repository needs {_person()}'s yes for you on this Mac. Ask him "
                        "with ask_owner (name the repository and why), then call create_repo "
                        "again with owner_quote set to his exact words.")}
    if public:
        if eff["public"] == "off":
            return {"ok": False, "reason": "public_off",
                    "why": ("public repositories are turned off for you on this Mac. Create it "
                            f"private (the default), or ask {_person()} through ask_owner.")}
        if eff["public"] == "ask" and not approved:
            return {"ok": False, "reason": "public_ask",
                    "why": (f"a public repository publishes in {_person()}'s name, so it needs his "
                            "yes. Ask him with ask_owner (the name, the description and why it "
                            "must be public), then call again with owner_quote set to his exact "
                            "words from the voice app. Or create it private, which needs no "
                            "yes.")}
    return {"ok": True}


def set_policy(cfg: dict, who: str, op: str, public: bool) -> dict:
    """cfg with the "repos" policy changed. who: "all" or a persona. op: allow | ask | deny.
    allow/ask/deny without public set "create" (deny also turns public off); with public,
    only "public" (allow --public also turns create on for that agent)."""
    mode = {"allow": "all", "ask": "ask", "deny": "off"}[op]
    cfg = dict(cfg or {})
    raw = cfg.get("repos") if isinstance(cfg.get("repos"), dict) else {}
    raw = json.loads(json.dumps(raw))  # a copy
    if str(who).casefold() == "all":
        tgt = raw
    else:
        if not isinstance(raw.get("agents"), dict):
            raw["agents"] = {}
        agents = raw["agents"]
        key = next((k for k in agents if k.casefold() == str(who).casefold()), str(who))
        tgt = agents.setdefault(key, {})
    if public:
        tgt["public"] = mode
        if op == "allow" and tgt is not raw:
            tgt["create"] = "all"
    else:
        tgt["create"] = mode
        if op == "deny":
            tgt["public"] = "off"
    cfg["repos"] = raw
    return cfg


# ------------------------------------------------------------------ running things

def safe_env(base: dict = None) -> dict:
    """The environment for gh and git: nothing may prompt. No terminal prompts, ssh in
    BatchMode with no askpass, gh's prompts and update check off."""
    env = dict(os.environ if base is None else base)
    env.update(GIT_TERMINAL_PROMPT="0", GH_PROMPT_DISABLED="1", GH_NO_UPDATE_NOTIFIER="1",
               GH_SPINNER_DISABLED="1", NO_COLOR="1", SSH_ASKPASS_REQUIRE="never",
               GIT_SSH_COMMAND="ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new")
    env.pop("SSH_ASKPASS", None)
    env.pop("GIT_ASKPASS", None)
    return env


def run(argv: list, cwd: str = None, timeout: float = GIT_TIMEOUT_S, env: dict = None):
    """One program, argument list (no shell), stdin closed. Returns CompletedProcess, or
    raises subprocess.TimeoutExpired / OSError. Tests replace this."""
    return subprocess.run([str(a) for a in argv], cwd=cwd, capture_output=True, text=True,
                          timeout=timeout, stdin=subprocess.DEVNULL,
                          env=env if env is not None else safe_env())


def _git(runner, directory: str, *args, timeout: float = GIT_TIMEOUT_S):
    return runner(["git", "-C", directory, *args], timeout=timeout, env=safe_env())


def gh_status(runner, gh: str, machine: str = "") -> dict:
    """Is gh installed and signed in here, and as whom. Never any token text."""
    if not gh:
        return {"installed": False, "signed_in": False,
                "why": f"gh is not installed on {machine or 'this Mac'}"}
    try:
        r = runner([gh, "auth", "status", "--hostname", "github.com"], timeout=GH_TIMEOUT_S,
                   env=safe_env())
    except subprocess.TimeoutExpired:
        return {"installed": True, "path": gh, "signed_in": False,
                "why": f"gh did not answer in {GH_TIMEOUT_S} s: a dialog may be waiting on "
                       f"{machine or 'this Mac'}; tell the operator"}
    except OSError as e:
        return {"installed": True, "path": gh, "signed_in": False, "why": one_line(e)}
    text = scrub((r.stdout or "") + "\n" + (r.stderr or ""))
    m = re.search(r"Logged in to github\.com (?:account|as) ([A-Za-z0-9-]+)", text)
    scopes = re.search(r"Token scopes:\s*(.+)", text)
    proto = re.search(r"Git operations protocol:\s*(\S+)", text)
    out = {"installed": True, "path": gh, "signed_in": bool(m) and r.returncode == 0,
           "account": m.group(1) if m else ""}
    if scopes:
        out["scopes"] = [s.strip(" '\"") for s in scopes.group(1).split(",") if s.strip(" '\"")]
    if proto:
        out["gh_git_protocol"] = proto.group(1)
    if not out["signed_in"]:
        out["why"] = ("gh is not signed in to github.com on this Mac: tell the operator (it needs "
                      "a one-time `gh auth login` there; never ask the person to run it)")
    return out


def _gh_error(text: str, machine: str, owner: str, name: str) -> dict:
    """A gh failure as a reason code and what to do."""
    t = text.lower()
    if "already exists" in t or "name already exists" in t:
        return {"reason": "name_taken",
                "why": f"{owner + '/' if owner else ''}{name} already exists on GitHub. Pick "
                       "another name, or use the existing repository (git remote add origin "
                       "with its SSH URL)."}
    if ("gh auth login" in t or "not logged" in t or "bad credentials" in t
            or ("authentication" in t and "401" in t)):
        return {"reason": "not_signed_in",
                "why": f"gh is not signed in on {machine}: tell the operator (it needs a "
                       "one-time `gh auth login` there; never ask the person to run it)."}
    if ("403" in t or "permission" in t or "not accessible" in t or "must have admin" in t
            or "scope" in t):
        return {"reason": "no_permission",
                "why": "GitHub refused: the signed-in account (or its token's scopes) may not "
                       f"create repositories{' in ' + owner if owner else ''}. Tell the "
                       f"operator; {_person()} may need to refresh gh's scopes (`gh auth refresh -s "
                       "repo`) or grant the organization access."}
    if ("error connecting" in t or "could not resolve" in t or "timeout" in t
            or "network" in t or "connection refused" in t or "no such host" in t):
        return {"reason": "network",
                "why": "GitHub could not be reached (network down?). Nothing was created; try "
                       "again later."}
    return {"reason": "gh_failed", "why": "gh could not create the repository: " + one_line(text)}


def _parse_url(stdout: str):
    """(owner, name) from gh's printed https://github.com/OWNER/NAME, else (None, None)."""
    m = re.search(r"https://github\.com/([A-Za-z0-9-]+)/([A-Za-z0-9._-]+?)(?:\.git)?\s*$",
                  str(stdout or "").strip(), re.M)
    return (m.group(1), m.group(2)) if m else (None, None)


def ssh_url(owner: str, name: str) -> str:
    return f"git@github.com:{owner}/{name}.git"


# ------------------------------------------------------------------ folders

def within(path: str, root: str) -> bool:
    """True when path is root or inside it, after resolving symlinks and '..'."""
    p, r = os.path.realpath(os.path.expanduser(path)), os.path.realpath(os.path.expanduser(root))
    return p == r or p.startswith(r.rstrip(os.sep) + os.sep)


def check_folder(runner, directory: str) -> dict:
    """Before anything is created: {"ok", "toplevel" (the folder is a repo's top), "origin"
    (an origin already set: never overwritten)}."""
    out = {"ok": True, "toplevel": False, "origin": ""}
    if not os.path.isdir(directory):
        return out  # made later
    try:
        r = _git(runner, directory, "rev-parse", "--show-toplevel")
    except (subprocess.TimeoutExpired, OSError) as e:
        return {"ok": False, "why": "git could not read the folder: " + one_line(e)}
    if r.returncode == 0 and os.path.realpath(r.stdout.strip()) == os.path.realpath(directory):
        out["toplevel"] = True
        try:
            o = _git(runner, directory, "remote", "get-url", "origin")
        except (subprocess.TimeoutExpired, OSError):
            o = None
        if o is not None and o.returncode == 0 and o.stdout.strip():
            out["origin"] = one_line(o.stdout.strip(), 200)
    return out


# ------------------------------------------------------------------ the log

def log(path: Path, row: dict) -> None:
    """One line per creation or refusal: time, session, persona, machine, name, visibility,
    outcome, reason. Every value scrubbed; never a token."""
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        clean = {k: (scrub(v) if isinstance(v, str) else v) for k, v in row.items()}
        with path.open("a") as f:
            f.write(json.dumps(dict({"ts": time.time(),
                                     "time": time.strftime("%Y-%m-%d %-I:%M %p")}, **clean)) + "\n")
    except OSError:
        pass


def recent(path: Path, n: int = RECENT, outcome: str = "created") -> list:
    rows = []
    try:
        for line in path.read_text().splitlines():
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if isinstance(r, dict) and (not outcome or r.get("outcome") == outcome):
                rows.append(r)
    except OSError:
        return []
    return rows[-n:][::-1]


# ------------------------------------------------------------------ create

def create(name: str, *, private: bool = True, description: str = "", directory: str = "",
           push: bool = True, org: str = "", caller: dict, pol: dict, approved: bool = False,
           runner=None, gh: str = "", log_path: Path = None, machine: str = "",
           notify=None) -> dict:
    """Create one GitHub repository and wire `directory` to it.

    caller: {"session", "persona", "project" (the session's own project folder), "owner"
    (the owner at his terminal: no folder limit)}. approved: his confirmed yes is with the call.
    notify(text): a line to the operator on each creation. Returns the result for the agent;
    every refusal and creation is logged."""
    runner = runner or run
    public = not private
    visibility = "public" if public else "private"
    row = {"session": caller.get("session", ""), "persona": caller.get("persona", ""),
           "machine": machine, "name": str(name or "")[:120], "visibility": visibility,
           "org": org or "", "directory": ""}

    def refuse(reason: str, why: str, **extra) -> dict:
        if log_path is not None:
            log(log_path, dict(row, outcome="refused", reason=reason, why=one_line(why, 300)))
        return dict({"ok": False, "reason": reason, "why": scrub(why)}, **extra)

    err = name_error(name)
    if err:
        row["name"] = "[refused name]" if looks_secret(name) else row["name"]
        return refuse("bad_name", err)
    err = org_error(org)
    if err:
        return refuse("bad_org", err)
    d = decide(pol, caller.get("persona", ""), public, approved, bool(caller.get("owner")))
    if not d["ok"]:
        return refuse(d["reason"], d["why"])

    project = caller.get("project") or ""
    if not caller.get("owner") and not project:
        return refuse("no_project", "the fleet could not establish your session's project "
                                    "folder; run this from inside your own agent session")
    folder = directory or project or os.getcwd()
    folder = os.path.expanduser(folder)
    if not os.path.isabs(folder):
        folder = os.path.join(project or os.getcwd(), folder)
    folder = os.path.realpath(folder)
    row["directory"] = folder
    if not caller.get("owner") and not within(folder, project):
        return refuse("outside_project",
                      f"{folder} is outside your own project folder ({project}). Fleet sessions "
                      f"work only in their own repo; {_person()} must say yes to anything else.")
    if os.path.exists(folder) and not os.path.isdir(folder):
        return refuse("not_a_folder", f"{folder} is a file, not a folder")
    pre = check_folder(runner, folder)
    if not pre.get("ok"):
        return refuse("folder_error", pre.get("why", ""))
    if pre.get("origin"):
        return refuse("origin_exists",
                      f"{folder} already has an origin ({pre['origin']}). Nothing was created "
                      "and the origin was left as it is. Use another folder, or ask before "
                      "changing that remote.", existing_origin=pre["origin"])
    if not gh:
        return refuse("no_gh", f"gh is not installed on {machine or 'this Mac'}; tell the "
                               "operator")

    desc = " ".join(str(description or "").split())[:350]
    if looks_secret(desc):
        return refuse("bad_description", "the description looks like it holds a secret")
    target = f"{org}/{name}" if org else name
    argv = [gh, "repo", "create", target, "--" + visibility]
    if desc:
        argv.append("--description=" + desc)
    try:
        r = runner(argv, timeout=GH_TIMEOUT_S, env=safe_env())
    except subprocess.TimeoutExpired:
        return refuse("gh_timeout",
                      f"gh did not finish in {GH_TIMEOUT_S} s: a dialog may be waiting on "
                      f"{machine or 'this Mac'}. Tell the operator and stop; do not retry. "
                      "Check on GitHub whether the repository was made before trying again.")
    except OSError as e:
        return refuse("gh_failed", "gh could not start: " + one_line(e))
    if r.returncode != 0:
        g = _gh_error((r.stderr or "") + "\n" + (r.stdout or ""), machine or "this Mac", org, name)
        return refuse(g["reason"], g["why"])
    owner, got = _parse_url(r.stdout)
    if not owner:
        owner = org
    if not owner:
        try:
            u = runner([gh, "api", "user", "--jq", ".login"], timeout=GH_TIMEOUT_S, env=safe_env())
            owner = u.stdout.strip() if u.returncode == 0 else ""
        except (subprocess.TimeoutExpired, OSError):
            owner = ""
    got = got or name
    url = ssh_url(owner, got) if owner else ""
    web = f"https://github.com/{owner}/{got}" if owner else ""
    out = {"ok": True, "created": True, "repo": f"{owner}/{got}" if owner else got,
           "ssh_url": url, "web_url": web, "visibility": visibility, "directory": folder,
           "machine": machine}
    steps = []

    # The folder: made, initialized and wired to origin over SSH. A failure here leaves the
    # repository on GitHub; the result says what is left to do.
    def finish(outcome: str, note: str = "") -> dict:
        out["steps"] = steps
        if note:
            out["note"] = scrub(note)
        if log_path is not None:
            log(log_path, dict(row, owner=owner, outcome="created", reason=outcome,
                               pushed=out.get("pushed", ""), why=one_line(note, 300)))
        if notify:
            who = caller.get("persona") or caller.get("title") or "a session"
            try:
                notify(f"Repository created by {who} on {machine}: {out['repo']} ({visibility})"
                       + (f", pushed {out['pushed']}" if out.get("pushed") else "")
                       + (f". {note}" if note else "."))
            except Exception:  # noqa: BLE001  the operator line never undoes a creation
                pass
        return out

    if not url:
        return finish("no_owner", "GitHub made the repository, but its owner could not be read, "
                                  "so origin was not set. Add it yourself: git remote add origin "
                                  "git@github.com:<owner>/" + got + ".git")
    try:
        if not os.path.isdir(folder):
            os.makedirs(folder, exist_ok=True)
            steps.append("made the folder")
        if not pre.get("toplevel"):
            g = _git(runner, folder, "init")
            if g.returncode != 0:
                return finish("init_failed", "git init failed: " + one_line(g.stderr))
            steps.append("git init")
        g = _git(runner, folder, "remote", "add", "origin", url)
        if g.returncode != 0:
            return finish("remote_failed", "git remote add failed: " + one_line(g.stderr))
        steps.append("origin set to " + url)
        pu = _git(runner, folder, "remote", "get-url", "--push", "origin")
        push_url = (pu.stdout or "").strip() if pu.returncode == 0 else ""
        if push_url and not push_url.startswith("git@github.com:"):
            # a git config insteadOf rule rewrote it (to https, say): never push that way
            return finish("rewritten", f"this Mac's git config rewrites the SSH URL to "
                                       f"{one_line(push_url, 120)}; not pushed. Tell the operator.")
        out["pushed"] = ""
        if not push:
            return finish("no_push", "not pushed (push was off)")
        head = _git(runner, folder, "rev-parse", "--verify", "--quiet", "HEAD")
        if head.returncode != 0:
            return finish("no_commits", "nothing pushed: the folder has no commits yet. Commit, "
                                        "then: git push -u origin <branch>")
        br = _git(runner, folder, "symbolic-ref", "--quiet", "--short", "HEAD")
        branch = (br.stdout or "").strip() if br.returncode == 0 else ""
        if not branch:
            return finish("detached", "nothing pushed: HEAD is detached. Check out a branch, "
                                      "then: git push -u origin <branch>")
        p = _git(runner, folder, "push", "-u", "origin", branch, timeout=PUSH_TIMEOUT_S)
        if p.returncode != 0:
            return finish("push_failed", "the push over SSH failed: " + one_line(p.stderr))
        out["pushed"] = branch
        steps.append(f"pushed {branch}")
        return finish("pushed")
    except subprocess.TimeoutExpired:
        return finish("git_timeout", "git did not finish in time (network?). The repository "
                                     "exists; push again yourself: git push -u origin <branch>")
    except OSError as e:
        return finish("folder_failed", "the folder could not be set up: " + one_line(e))


# ------------------------------------------------------------------ the standard block

_BLOCK_TEMPLATE = (
    HEADING + "\n"
    "- Ordinary git is always allowed in your own project folder: commit, branch, pull and push "
    "over this Mac's existing SSH key. Remotes are SSH (`git@github.com:...`), never https, and "
    "never a new key.\n"
    "- To create a GitHub repository, call the fleet `create_repo` tool (or `fleet.py repo "
    "create <name>`). It is private by default, sets `origin` over SSH and pushes your current "
    "branch. It works only inside your own project folder and never replaces an existing "
    "`origin`. `repo_status` shows what you may do.\n"
    "- `gh` is fine for GitHub API work (issues, pull requests, checks). Create repositories "
    "through `create_repo`, so they are logged and the operator hears of them.\n"
    "- A public repository publishes in OWNER's name: it needs OWNER's yes. Ask with "
    "`ask_owner`, then call `create_repo` again with `owner_quote` set to OWNER's exact words.\n"
    "- If `gh` or git seems to hang, a dialog may be waiting: tell the operator and stop. Never "
    "retry it in a loop.\n"
)


def block(owner: str = "") -> str:
    """The CLAUDE.md block, naming the owner from settings ("the owner" when none is set)."""
    name = " ".join(str(owner or "").split()) or "the owner"
    return _BLOCK_TEMPLATE.replace("OWNER", name)
