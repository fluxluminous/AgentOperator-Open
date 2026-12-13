#!/usr/bin/env python3
"""Per-Mac auto-updater for Agent Operator. Stdlib only, Python 3.9+.

launchd runs `updater.py` every 2 minutes (com.agentoperator.fleet-updater, written by
install_updater.sh). One cycle:

1. `git ls-remote origin refs/heads/main` (cheap). Same as HEAD: record "checked", done.
2. Refuse, and say so in the status, when the checkout is not on main, has changed
   tracked files, or has local commits main lacks. Never reset, stash or clean his work.
3. Fetch and fast-forward only.
4. Restart this Mac's own fleet services (the dashboard; nothing else, never a session),
   only when the update changed a file under fleet/ (updater.json "restart_paths").
   A voice/ or docs/ only push fast-forwards without a restart.
5. Health: the dashboard answers, and a tool call through the MCP shim works.
6. Failed health: put the checkout back on the previous commit (`git reset --keep`, which
   only undoes our own fast-forward), restart again, and hold that commit as failed so it
   is not retried every 2 minutes; a newer commit on main is tried normally.

redmac (mode "voice") also serves the voice app. The bridge serves the web page from a
release folder that only voice/scripts/deploy.sh fills, so a fast-forward is safe there,
but the updater refuses to pull until the running bridge says it serves from that folder.
When voice/ changed, or a fleet/ module the bridge holds in its process (paneprompt.py,
panesend.py, menuscreens.py ..., see bridge_fleet_paths), it starts
`voice/scripts/deploy.sh --at-cap-gap` in the background (tests, then a gap with no
recording) and records the result, naming the failed test when one fails. Never --skip-tests.

Status: ~/.agentoperator/fleet/update-status.json (one small JSON object; the voice
bridge reads it from every Mac for the app's one-line-per-machine view); history in
update-log.jsonl beside it.

  updater.py                 one cycle (what launchd runs)
  updater.py --fail-health   rehearsal: a real update whose health check is forced to
                             fail, to prove rollback; the commit is NOT held as failed
  updater.py --retry         also try a commit that failed before
  updater.py status          print the status
  updater.py voice-deploy SHA  (internal) run the voice deploy and record its result
Undo on a Mac: launchctl bootout gui/$(id -u)/com.agentoperator.fleet-updater
"""

from __future__ import annotations

import fcntl
import json
import os
import platform
import re
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

FLEET_STATE = Path(os.environ.get("AGENTOPERATOR_FLEET_DIR") or Path.home() / ".agentoperator" / "fleet")
CONFIG = FLEET_STATE / "updater.json"
STATUS = FLEET_STATE / "update-status.json"
LOG = FLEET_STATE / "update-log.jsonl"
LOCK = FLEET_STATE / "updater.lock"
STATUS_LOCK = FLEET_STATE / "update-status.lock"
REPO_DEFAULT = Path(__file__).resolve().parents[1]
DASHBOARD_LABEL = "com.superorchestrator.fleet-dashboard"
BRIDGE_HEALTH = "http://127.0.0.1:8010/api/health"


def machine() -> str:
    return platform.node().split(".")[0].lower()


def now_iso() -> str:
    from datetime import datetime
    return datetime.now().astimezone().isoformat(timespec="seconds")


def load_config() -> dict:
    cfg = {"repo": str(REPO_DEFAULT), "remote": "origin", "branch": "main", "mode": "fleet",
           "services": [DASHBOARD_LABEL], "dashboard_url": "http://127.0.0.1:8878/",
           "mcp_python": "", "health_timeout": 45}
    try:
        cfg.update(json.loads(CONFIG.read_text()))
    except (OSError, ValueError):
        pass
    return cfg


# ------------------------------------------------------------------ status file

def read_status() -> dict:
    try:
        d = json.loads(STATUS.read_text())
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def update_status(**fields) -> dict:
    """Merge fields into the status file atomically (two writers: a cycle and a voice deploy)."""
    FLEET_STATE.mkdir(parents=True, exist_ok=True)
    with open(STATUS_LOCK, "a") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        st = read_status()
        st.update(fields)
        st["machine"] = machine()
        tmp = STATUS.with_suffix(".tmp")
        tmp.write_text(json.dumps(st, indent=1) + "\n")
        os.replace(tmp, STATUS)
    return st


def log_event(**fields) -> None:
    try:
        FLEET_STATE.mkdir(parents=True, exist_ok=True)
        with LOG.open("a") as f:
            f.write(json.dumps(dict(fields, at=now_iso(), machine=machine())) + "\n")
    except OSError:
        pass


# ------------------------------------------------------------------ helpers

class Git:
    def __init__(self, repo: str):
        self.repo = repo

    def run(self, *args, timeout: float = 60) -> subprocess.CompletedProcess:
        env = dict(os.environ, GIT_TERMINAL_PROMPT="0",
                   GIT_SSH_COMMAND=os.environ.get("GIT_SSH_COMMAND", "ssh -o BatchMode=yes -o ConnectTimeout=10"))
        return subprocess.run(["git", "-C", self.repo, *args], capture_output=True, text=True,
                              timeout=timeout, env=env)

    def out(self, *args, timeout: float = 60) -> str:
        p = self.run(*args, timeout=timeout)
        if p.returncode != 0:
            lines = (p.stderr or p.stdout or "").strip().splitlines()
            raise RuntimeError(lines[-1] if lines else f"git {args[0]} failed")
        return p.stdout.strip()


def short(sha: str) -> str:
    return (sha or "")[:7]


def http_ok(url: str, timeout: float = 3) -> bool:
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return 200 <= r.status < 300
    except Exception:  # noqa: BLE001
        return False


def http_json(url: str, timeout: float = 3) -> dict:
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return json.loads(r.read().decode() or "{}")
    except Exception:  # noqa: BLE001
        return {}


def touches(g: "Git", frm: str, to: str, prefixes: list) -> bool:
    """True when any file under one of `prefixes` differs between the two commits.
    Unsure (git failed) counts as True, so the dashboard still restarts."""
    p = g.run("diff", "--name-only", frm, to)
    if p.returncode != 0:
        return True
    return any(f.startswith(tuple(prefixes)) for f in p.stdout.splitlines())


def restart(services: list) -> list:
    """kickstart -k each launchd label; returns the ones that failed."""
    bad = []
    for label in services:
        p = subprocess.run(["launchctl", "kickstart", "-k", f"gui/{os.getuid()}/{label}"],
                           capture_output=True, text=True, timeout=30)
        if p.returncode != 0:
            bad.append(label)
    return bad


def dashboard_probe_url(url: str) -> str:
    """The dashboard's own root page, whatever path the config names. /data waits on an ssh
    dump from every other Mac (5 s per unreachable one), so it measured the fleet, not this
    Mac, and a 3 s probe of it failed every update and every rollback."""
    from urllib.parse import urlsplit, urlunsplit
    p = urlsplit(url)
    return urlunsplit((p.scheme, p.netloc, "/", "", "")) if p.scheme and p.netloc else url


def health(cfg: dict, repo: str) -> str:
    """'' when healthy, else what failed, in plain words."""
    url = dashboard_probe_url(cfg.get("dashboard_url") or "")
    if url:
        deadline = time.time() + float(cfg.get("health_timeout", 45))
        while not http_ok(url):
            if time.time() > deadline:
                return "the dashboard did not answer after the restart"
            time.sleep(1)
    py = cfg.get("mcp_python")
    shim = Path(repo) / "fleet" / "mcp_shim.py"
    if py and Path(py).exists() and shim.exists():  # a rollback to before the shim has none
        try:
            p = subprocess.run([py, str(shim), "--selftest"], capture_output=True, text=True, timeout=180)
        except subprocess.TimeoutExpired:
            return "the fleet tools did not answer within 3 minutes"
        if p.returncode != 0:
            tail = (p.stdout.strip().splitlines() or p.stderr.strip().splitlines() or ["no output"])[-1]
            return f"a fleet tool call failed: {tail[:200]}"
    return ""


# ------------------------------------------------------------------ one cycle

def cycle(cfg: dict, fail_health: bool = False, retry: bool = False) -> dict:
    repo = cfg["repo"]
    g = Git(repo)
    st = read_status()
    checked = now_iso()
    head = g.out("rev-parse", "HEAD")
    try:
        remote = g.out("ls-remote", cfg["remote"], f"refs/heads/{cfg['branch']}", timeout=30).split()[0]
    except Exception as e:  # noqa: BLE001
        return update_status(checked_at=checked, commit=short(head),
                             note=f"could not reach GitHub ({str(e)[:120]}); will try again")

    voice = cfg.get("mode") == "voice"
    if remote == head:
        fields = dict(checked_at=checked, commit=short(head), note="")
        if st.get("state") in (None, "", "refused", "error") or st.get("commit") != short(head):
            fields.update(state="current", ok=True, message="up to date")
        out = update_status(**fields)
        if voice:
            out = maybe_voice_deploy(cfg, g, head) or out
        return out

    if remote == st.get("failed_commit") and not retry:
        return update_status(checked_at=checked, commit=short(head), note="")

    def refuse(msg: str) -> dict:
        log_event(event="refused", commit=short(head), main=short(remote), message=msg)
        return update_status(checked_at=checked, commit=short(head), ok=False, state="refused",
                             message=msg + f"; main is at {short(remote)}", note="")

    branch = g.run("symbolic-ref", "--short", "-q", "HEAD").stdout.strip()
    if branch != cfg["branch"]:
        return refuse(f"not updated: the checkout is on {branch or 'a detached commit'}, not {cfg['branch']}")
    dirty = [ln[3:] for ln in g.out("status", "--porcelain", "--untracked-files=no").splitlines() if ln.strip()]
    if dirty:
        names = ", ".join(dirty[:3]) + (f" and {len(dirty) - 3} more" if len(dirty) > 3 else "")
        return refuse(f"not updated: {len(dirty)} file(s) changed locally ({names})")
    if voice:
        h = http_json(BRIDGE_HEALTH)
        if not h:  # down or restarting: it might come back serving the checkout; wait
            return update_status(checked_at=checked, note="the voice bridge is not answering; will try again")
        if not h.get("web_release"):
            return refuse("not updated: the voice bridge still serves the page straight from the checkout; "
                          "run voice/scripts/deploy.sh once to switch it to its release folder")

    fetch = g.run("fetch", "-q", cfg["remote"], cfg["branch"], timeout=120)
    if fetch.returncode != 0:
        return update_status(checked_at=checked, note=f"fetch failed ({fetch.stderr.strip()[-120:]}); will try again")
    new = g.out("rev-parse", "FETCH_HEAD")
    if g.run("merge-base", "--is-ancestor", "HEAD", "FETCH_HEAD").returncode != 0:
        return refuse("not updated: this checkout has commits that are not on main")
    ff = g.run("merge", "--ff-only", "-q", "FETCH_HEAD")
    if ff.returncode != 0:
        return refuse(f"not updated: fast-forward failed ({(ff.stderr or ff.stdout).strip()[-160:]})")

    subject = g.out("log", "-1", "--format=%s", new)
    if not fail_health and not touches(g, head, new, cfg.get("restart_paths") or ["fleet/"]):
        # nothing the dashboard runs changed (voice/, docs/, ios/ ...): no restart, no health
        # check. Its out-of-tree reads (docs/OPERATOR.md, voice config) are read fresh per call.
        log_event(event="updated", frm=short(head), to=short(new), subject=subject, restarted=False)
        out = update_status(checked_at=checked, updated_at=now_iso(), commit=short(new), subject=subject,
                            ok=True, state="updated", note="", failed_commit="",
                            message=f"updated from {short(head)}; no fleet files changed, not restarted")
        if voice:
            out = maybe_voice_deploy(cfg, g, new) or out
        return out
    bad = restart(cfg["services"])
    problem = f"could not restart {', '.join(bad)}" if bad else health(cfg, repo)
    if fail_health and not problem:
        problem = "simulated failure (--fail-health rehearsal)"
    if not problem:
        log_event(event="updated", frm=short(head), to=short(new), subject=subject)
        out = update_status(checked_at=checked, updated_at=now_iso(), commit=short(new), subject=subject,
                            ok=True, state="updated", message=f"updated from {short(head)}", note="",
                            failed_commit="")
        if voice:
            out = maybe_voice_deploy(cfg, g, new) or out
        return out

    # roll back our own fast-forward, restart onto the old code, check it again
    back = g.run("reset", "--keep", "-q", head)
    restart(cfg["services"])
    again = health(cfg, repo)
    rolled = back.returncode == 0
    msg = (f"{short(new)} failed its health check ({problem}); "
           + (f"rolled back to {short(head)}" if rolled else "ROLLBACK FAILED, checkout left at the new commit")
           + ("" if not again else f"; after rollback: {again}"))
    log_event(event="rolled_back" if rolled else "rollback_failed", frm=short(head), to=short(new),
              problem=problem, after=again, rehearsal=fail_health)
    return update_status(checked_at=checked, commit=short(head if rolled else new), ok=False,
                         state="rolled_back" if rolled else "error", message=msg, note="",
                         failed_commit="" if fail_health else new, failed_at=now_iso())


# ------------------------------------------------------------------ redmac's voice deploy

_PY_LIT = re.compile(r"""["']([A-Za-z_]\w*)\.py["']""")
_LOAD_CALL = re.compile(r"""\b_load\(\s*["']([A-Za-z_]\w*)["']""")
_IMPORT = re.compile(r"^\s*(?:from\s+([A-Za-z_]\w*)\s+import\b|import\s+([A-Za-z_][\w ,]*))", re.M)


def bridge_fleet_paths(repo) -> list:
    """The fleet/ modules the voice bridge holds in its own process: loaded by path at first
    use (fleet/paneprompt.py, panesend.py, ...) and then kept until the bridge restarts, plus
    what those load in turn (paneprompt loads menuscreens.py, asks imports whenparse). Read from
    the bridge's source, so a new load is covered without a list to keep. fleet/fleet.py is left
    out: the bridge only runs it as a fresh subprocess, so it never holds old fleet.py code.
    Dec 9, 2026: a fix in fleet/paneprompt.py alone was recorded as deployed while the running
    bridge kept the old code, because only voice/ was compared."""
    root = Path(repo)
    fleet = root / "fleet"
    bridge = root / "voice" / "bridge"

    def known(name: str) -> bool:
        return name != "fleet" and (fleet / f"{name}.py").is_file()

    found, todo = set(), []
    for f in sorted(bridge.rglob("*.py")) if bridge.is_dir() else []:
        rel = f.relative_to(bridge).parts
        if rel and rel[0] in ("tests", ".venv", "release", "logs"):
            continue
        try:
            src = f.read_text(errors="replace")
        except OSError:
            continue
        if "fleet" not in src.lower():
            continue
        for name in _PY_LIT.findall(src) + _LOAD_CALL.findall(src):
            if known(name) and name not in found:
                found.add(name)
                todo.append(name)
    while todo:
        try:
            src = (fleet / f"{todo.pop()}.py").read_text(errors="replace")
        except OSError:
            continue
        names = _PY_LIT.findall(src) + _LOAD_CALL.findall(src)
        for frm, imp in _IMPORT.findall(src):
            names += [frm] if frm else [n.strip().split(" ")[0] for n in imp.split(",")]
        for name in names:
            if known(name) and name not in found:
                found.add(name)
                todo.append(name)
    return [f"fleet/{n}.py" for n in sorted(found)]


def maybe_voice_deploy(cfg: dict, g: Git, head: str):
    """Start voice/scripts/deploy.sh in the background when voice/, or a fleet module the
    bridge holds in its process (bridge_fleet_paths), changed since the last deploy we
    started. One at a time; a failed one is not retried until main moves."""
    st = read_status()
    v = st.get("voice") or {}
    if v.get("state") == "deploying" and _alive(v.get("pid")):
        return flag_stuck_deploy(v)
    last = v.get("commit_full") or ""
    if last == head and v.get("state") in ("deployed", "failed"):
        return None
    watched = ["voice/", *bridge_fleet_paths(cfg.get("repo") or g.repo)]
    if last and v.get("state") == "deployed" and g.run("diff", "--quiet", last, head, "--", *watched).returncode == 0:
        return update_status(voice=dict(v, commit_full=head, commit=short(head)))  # nothing voice-side changed
    if not last:
        # first run: adopt the current commit as deployed (OperatorLab deployed it by hand)
        return update_status(voice={"state": "deployed", "commit": short(head), "commit_full": head,
                                    "at": now_iso(), "message": "baseline"})
    p = _spawn([sys.executable, str(Path(__file__).resolve()), "voice-deploy", head],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    return update_status(voice={"state": "deploying", "pid": p.pid, "commit": short(head), "commit_full": head,
                                "at": now_iso(), "message": "tests, then the next gap with no recording"})


_spawn = subprocess.Popen  # tests replace it

# The longest a voice deploy can run: deploy.sh's test limit (20 min) and web tests, then at most
# QUIET_CAP + the --at-cap-gap wait + margins (its drain curl gives up after 46.5 min), then the
# restart. Past this the run is stuck, not slow (Dec 9, 2026: a pytest run sat idle for 49 min
# while the status kept saying "tests, then the next gap with no recording").
DEPLOY_STUCK_S = 75 * 60


def flag_stuck_deploy(v: dict, now: float = None):
    """Keep a running deploy's status truthful: past DEPLOY_STUCK_S it is marked stuck, with
    how long it has run and its pid (state stays "deploying": it still holds the deploy slot
    until it exits or is stopped). None while it is within the normal time."""
    from datetime import datetime
    try:
        started = datetime.fromisoformat(v.get("at") or "").timestamp()
    except ValueError:
        return None
    mins = int(((now if now is not None else time.time()) - started) // 60)
    if mins * 60 < DEPLOY_STUCK_S:
        return None
    msg = (f"stuck: deploying for {mins} min, longer than any deploy takes "
           f"(at most {DEPLOY_STUCK_S // 60} min); pid {v.get('pid')} may need stopping")
    if v.get("stuck") and v.get("message") == msg:
        return None
    if not v.get("stuck"):
        log_event(event="voice_deploy", commit=v.get("commit"), state="stuck", message=msg)
    return update_status(voice=dict(v, stuck=True, message=msg))


def _alive(pid) -> bool:
    try:
        os.kill(int(pid), 0)
        return True
    except (TypeError, ValueError, OSError):
        return False


def failure_line(stdout: str, stderr: str) -> str:
    """What to show for a failed deploy: the first line naming what failed (deploy.sh's
    "FAILED: web/tests/x.test.mjs (exit 1)", pytest's "FAILED tests/test_x.py::test_y - ..."),
    else the last stderr line, else the last stdout line. The last stderr line alone was often a
    stray warning or the test's tail, so the status never said which test broke."""
    lines = [ln.strip() for ln in f"{stderr or ''}\n{stdout or ''}".splitlines() if ln.strip()]
    for ln in lines:
        if ln.startswith("FAILED"):
            return ln[:200]
    tail = ((stderr or "").strip().splitlines() or (stdout or "").strip().splitlines() or [""])[-1]
    return tail[:200]


def _owner() -> str:
    """The owner's name from settings (ownername.py, next to this file), "the owner" when none
    is set."""
    try:
        import ownername
        return ownername.called("the owner")
    except ImportError:  # pragma: no cover
        return "the owner"


def voice_deploy(cfg: dict, sha: str) -> int:
    repo = Path(cfg["repo"])
    p = subprocess.run(["bash", str(repo / "voice" / "scripts" / "deploy.sh"), "--at-cap-gap",
                        f"auto-update {short(sha)}"], capture_output=True, text=True, cwd=str(repo))
    tail = failure_line(p.stdout, p.stderr)
    state, msg = {0: ("deployed", "deployed"),
                  3: ("deferred", f"deferred: {_owner()} was talking the whole time; will try again")}.get(
        p.returncode, ("failed", f"voice deploy failed (exit {p.returncode}): {tail}"))
    if p.returncode == 2:
        state, msg = "deployed", "deployed, but the voice service is not answering"
    log_event(event="voice_deploy", commit=short(sha), state=state, message=msg)
    # deferred is started again by the next cycle; failed waits for a newer commit
    update_status(voice={"state": state, "commit": short(sha), "commit_full": sha, "at": now_iso(), "message": msg})
    return p.returncode


def main(argv: list) -> int:
    cfg = load_config()
    if argv[:1] == ["status"]:
        print(json.dumps(read_status(), indent=2))
        return 0
    if argv[:1] == ["voice-deploy"] and len(argv) > 1:
        return voice_deploy(cfg, argv[1])
    FLEET_STATE.mkdir(parents=True, exist_ok=True)
    with open(LOCK, "a") as lk:
        try:
            fcntl.flock(lk, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            print("another update cycle is running")
            return 0
        try:
            out = cycle(cfg, fail_health="--fail-health" in argv, retry="--retry" in argv)
        except Exception as e:  # noqa: BLE001
            out = update_status(checked_at=now_iso(), ok=False, state="error",
                                message=f"updater error: {type(e).__name__}: {str(e)[:200]}")
    print(json.dumps(out, indent=1))
    return 0 if out.get("ok", True) else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
