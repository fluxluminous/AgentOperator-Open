"""Boot services: helper processes a persona declares, started once after a boot.

A persona's helpers (an app server, a send daemon, a poll loop) do not come back with the
Mac on their own; the persona does (revive). This file lets the fleet start them too, from
the same launchd job (`fleet.py revive`, at load and every 5 minutes), without a new one.

Config, per Mac: ~/.agentoperator/fleet/boot-services.json

  {"after_boot_seconds": 300,   # nothing starts earlier than this after the boot (boot storm)
   "stagger_seconds": 20,       # pause between two starts
   "services": [
     {"name": "demo-app",              # tmux session name for kind tmux; [A-Za-z0-9_.-], not "so-..."
      "persona": "DemoBot",            # the owner; told by fleet message if its service is held or fails
      "cwd": "/abs/path",
      "kind": "tmux" | "process",      # tmux: `tmux new-session -d -s NAME -c CWD COMMAND`
                                       # process: detached `sh -c COMMAND`, output in services/NAME.log
      "command": "nice -n 10 /opt/homebrew/bin/python3 server.py",
      "check": "lsof -nP -iTCP:8795 -sTCP:LISTEN",   # exit 0 = running (required for process)
      "precheck": "...",               # optional: must exit 0 or the service is NOT started (held)
      "wait_seconds": 30,              # optional: how long to wait for check after a start
      "enabled": true,                 # optional, default true
      "note": "why, who approved"}]}   # free text

Rules: once per boot (the boot time from sysctl kern.boottime is recorded before anything
starts, so a crash mid-pass never starts a service twice), in file order, one at a time,
never a second copy (a service whose check passes, or whose tmux session exists, is left
alone), every decision logged to boot-services.log. A held or failed service is reported
to its persona; nothing retries it until the next boot or a manual `fleet.py services start`.
All shell commands run with cwd = the service's cwd. Nothing here reads secrets.
"""
import datetime as dt
import fcntl
import json
import os
import re
import subprocess
import time
from pathlib import Path

CONFIG_NAME = "boot-services.json"
STATE_NAME = "boot-services-state.json"
LOG_NAME = "boot-services.log"
LOCK_NAME = "boot-services.lock"
DEFAULT_AFTER_BOOT_S = 300
DEFAULT_STAGGER_S = 20
DEFAULT_WAIT_S = 30
CHECK_TIMEOUT_S = 60
KINDS = ("tmux", "process")
NAME_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")


def fleet_dir() -> Path:
    return Path.home() / ".agentoperator" / "fleet"


def _now_iso() -> str:
    return dt.datetime.now().astimezone().isoformat(timespec="seconds")


def log(fd: Path, msg: str) -> None:
    try:
        with (fd / LOG_NAME).open("a") as f:
            f.write(f"{_now_iso()} {msg}\n")
    except OSError:
        pass


# ------------------------------------------------------------------ config

def validate_service(s) -> list:
    if not isinstance(s, dict):
        return ["not an object"]
    errs = []
    name = s.get("name")
    if not isinstance(name, str) or not NAME_RE.match(name):
        errs.append("name must be 1-64 of A-Z a-z 0-9 _ . -")
    elif name.startswith("so-"):
        errs.append("names starting with so- belong to fleet personas")
    if not isinstance(s.get("persona"), str) or not s["persona"].strip():
        errs.append("no persona (the owner)")
    cwd = s.get("cwd")
    if not isinstance(cwd, str) or not os.path.isabs(cwd):
        errs.append("cwd must be an absolute path")
    if s.get("kind") not in KINDS:
        errs.append("kind must be tmux or process")
    if not isinstance(s.get("command"), str) or not s["command"].strip():
        errs.append("no command")
    for k in ("check", "precheck"):
        if k in s and s[k] is not None and (not isinstance(s[k], str) or not s[k].strip()):
            errs.append(f"{k} must be a command")
    if s.get("kind") == "process" and not s.get("check"):
        errs.append("a process service needs a check")
    w = s.get("wait_seconds", DEFAULT_WAIT_S)
    if not isinstance(w, (int, float)) or isinstance(w, bool) or not 0 <= w <= 600:
        errs.append("wait_seconds must be 0 to 600")
    return errs


def load_config(fd: Path):
    """(config dict or None when there is no file, list of errors). Invalid services are dropped
    with an error each; a broken file yields no services."""
    p = fd / CONFIG_NAME
    if not p.exists():
        return None, []
    try:
        cfg = json.loads(p.read_text())
    except (OSError, ValueError) as e:
        return {"services": []}, [f"{CONFIG_NAME} unreadable ({type(e).__name__})"]
    if not isinstance(cfg, dict) or not isinstance(cfg.get("services", []), list):
        return {"services": []}, [f"{CONFIG_NAME} must be an object with a services list"]
    errs, good, seen = [], [], set()
    for i, s in enumerate(cfg.get("services", [])):
        e = validate_service(s)
        if not e and s["name"] in seen:
            e = ["duplicate name"]
        if e:
            label = s.get("name") if isinstance(s, dict) and isinstance(s.get("name"), str) else f"#{i}"
            errs.append(f"service {label}: " + "; ".join(e))
            continue
        seen.add(s["name"])
        good.append(s)
    return dict(cfg, services=good), errs


def _num(cfg, key, default):
    v = cfg.get(key, default)
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) and v >= 0 else default


# ------------------------------------------------------------------ system

class System:
    """Everything that touches the Mac, in one place so tests replace it."""

    def __init__(self, tmux="tmux"):
        self.tmux = tmux

    def boot_time(self):
        try:
            out = subprocess.run(["sysctl", "-n", "kern.boottime"], capture_output=True,
                                 text=True, timeout=10).stdout
        except (OSError, subprocess.SubprocessError):
            return None
        m = re.search(r"sec\s*=\s*(\d+)", out or "")
        return int(m.group(1)) if m else None

    def now(self):
        return time.time()

    def sleep(self, s):
        time.sleep(s)

    def shell(self, cmd, cwd, timeout=CHECK_TIMEOUT_S) -> int:
        """Exit code of `sh -c cmd` in cwd; output discarded; 124 on timeout, 127 if it cannot run."""
        try:
            return subprocess.run(["/bin/sh", "-c", cmd], cwd=cwd, stdin=subprocess.DEVNULL,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                  timeout=timeout).returncode
        except subprocess.TimeoutExpired:
            return 124
        except OSError:
            return 127

    def tmux_has(self, name) -> bool:
        try:
            return subprocess.run([self.tmux, "has-session", "-t", f"={name}"], capture_output=True,
                                  timeout=10).returncode == 0
        except (OSError, subprocess.SubprocessError):
            return False

    def tmux_start(self, name, cwd, command) -> str:
        """'' on success, else the error."""
        try:
            r = subprocess.run([self.tmux, "new-session", "-d", "-s", name, "-c", cwd, command],
                               capture_output=True, text=True, timeout=20)
        except (OSError, subprocess.SubprocessError) as e:
            return type(e).__name__
        return "" if r.returncode == 0 else (r.stderr.strip()[:200] or f"tmux exit {r.returncode}")

    def process_start(self, name, cwd, command, logdir: Path) -> str:
        try:
            logdir.mkdir(parents=True, exist_ok=True)
            with (logdir / f"{name}.log").open("a") as out:
                subprocess.Popen(["/bin/sh", "-c", command], cwd=cwd, stdin=subprocess.DEVNULL,
                                 stdout=out, stderr=subprocess.STDOUT, start_new_session=True)
        except OSError as e:
            return type(e).__name__
        return ""


# ------------------------------------------------------------------ status and start

def status(svc, sysm: System) -> str:
    """running | missing | stale (its tmux session exists but the check fails: left alone)."""
    has = sysm.tmux_has(svc["name"]) if svc["kind"] == "tmux" else False
    if svc.get("check"):
        if sysm.shell(svc["check"], svc["cwd"]) == 0:
            return "running"
        return "stale" if has else "missing"
    return "running" if has else "missing"


def start_one(svc, sysm: System, fd: Path, skip_precheck=False, dry_run=False) -> dict:
    """Start one service unless it runs or its precheck fails. Returns {"service", "result", ...};
    result: running (left alone) | stale | held | would start | started | unconfirmed | failed | no cwd."""
    name = svc["name"]
    row = {"service": name, "persona": svc["persona"]}
    st = status(svc, sysm)
    if st == "running":
        return dict(row, result="running")
    if st == "stale":
        return dict(row, result="stale", reason="tmux session exists but the check fails; not touched")
    if not os.path.isdir(svc["cwd"]):
        return dict(row, result="no cwd", reason=f"{svc['cwd']} is not a folder")
    if svc.get("precheck") and not skip_precheck:
        rc = sysm.shell(svc["precheck"], svc["cwd"])
        if rc != 0:
            return dict(row, result="held", reason=f"precheck failed (exit {rc})")
    if dry_run:
        return dict(row, result="would start", kind=svc["kind"], command=svc["command"])
    if svc["kind"] == "tmux":
        err = sysm.tmux_start(name, svc["cwd"], svc["command"])
    else:
        err = sysm.process_start(name, svc["cwd"], svc["command"], fd / "services")
    if err:
        return dict(row, result="failed", reason=err)
    wait = svc.get("wait_seconds", DEFAULT_WAIT_S)
    t0 = sysm.now()
    while True:
        if status(svc, sysm) == "running":
            return dict(row, result="started")
        if sysm.now() - t0 >= wait:
            return dict(row, result="unconfirmed", reason=f"check not passing {int(wait)} s after start")
        sysm.sleep(2)


NOTIFY_RESULTS = ("held", "failed", "unconfirmed", "stale", "no cwd")


def _notice(r) -> str:
    return (f"boot-services: after the boot, your service {r['service']} is {r['result']}"
            f"{': ' + r['reason'] if r.get('reason') else ''}. Nothing retries it. Check it, then "
            f"start it with: fleet.py services start {r['service']}")


def boot_pass(fd: Path = None, sysm: System = None, notify=None, dry_run=False) -> dict:
    """The once-per-boot pass (revive calls it every run; it does nothing most of the time).
    dry_run: ignores the delay and the once-per-boot mark, starts nothing, writes nothing."""
    fd = fd or fleet_dir()
    sysm = sysm or System()
    cfg, errs = load_config(fd)
    if cfg is None:
        return {"status": "no config"}
    boot = sysm.boot_time()
    if boot is None:
        if not dry_run:
            log(fd, "boot time unreadable; nothing started")
        return {"status": "boot time unreadable"}
    state_p = fd / STATE_NAME
    try:
        state = json.loads(state_p.read_text())
    except (OSError, ValueError):
        state = {}
    done = state.get("boot") == boot
    up = sysm.now() - boot
    after = _num(cfg, "after_boot_seconds", DEFAULT_AFTER_BOOT_S)
    services = [s for s in cfg["services"] if s.get("enabled", True) is not False]
    if dry_run:
        rows = [start_one(s, sysm, fd, dry_run=True) for s in services]
        return {"status": "dry run", "boot": boot, "uptime_s": int(up),
                "already_done_this_boot": done, "after_boot_seconds": after,
                "config_errors": errs, "services": rows}
    if done:
        return {"status": "done this boot"}
    if up < after:
        return {"status": "waiting", "uptime_s": int(up), "after_boot_seconds": after}
    fd.mkdir(parents=True, exist_ok=True)
    with (fd / LOCK_NAME).open("a") as lockf:
        try:
            fcntl.flock(lockf, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return {"status": "another pass is running"}
        try:  # re-read under the lock: another pass may have claimed this boot
            if json.loads(state_p.read_text()).get("boot") == boot:
                return {"status": "done this boot"}
        except (OSError, ValueError):
            pass
        # claim the boot BEFORE starting anything: at most once, even if this process dies
        claimed = _now_iso()
        _write_state(state_p, {"boot": boot, "started_at": claimed, "results": []})
        for e in errs:
            log(fd, f"config: {e}")
        log(fd, f"boot {boot}: pass over {len(services)} service(s), uptime {int(up)} s")
        stagger = _num(cfg, "stagger_seconds", DEFAULT_STAGGER_S)
        rows, started_any = [], False
        for s in services:
            if started_any and stagger:
                sysm.sleep(stagger)
            try:
                r = start_one(s, sysm, fd)
            except Exception as e:  # noqa: BLE001  one bad service never stops the others
                r = {"service": s["name"], "persona": s["persona"], "result": "failed",
                     "reason": type(e).__name__}
            started_any = started_any or r["result"] in ("started", "unconfirmed", "failed")
            rows.append(r)
            log(fd, f"{r['service']} ({r['persona']}): {r['result']}"
                    f"{' - ' + r['reason'] if r.get('reason') else ''}")
            if r["result"] in NOTIFY_RESULTS and notify:
                try:
                    notify(r["persona"], _notice(r))
                except Exception as e:  # noqa: BLE001
                    log(fd, f"{r['service']}: could not tell {r['persona']} ({type(e).__name__})")
        _write_state(state_p, {"boot": boot, "started_at": claimed,
                               "finished_at": _now_iso(), "results": rows, "config_errors": errs})
    return {"status": "ran", "boot": boot, "services": rows, "config_errors": errs}


def _write_state(p: Path, d: dict) -> None:
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(d, indent=2) + "\n")
    os.replace(tmp, p)


def skip_this_boot(fd: Path = None, sysm: System = None) -> dict:
    """Mark the current boot as handled, so nothing starts until the next boot (use after
    adding services on a Mac that is already up and running them)."""
    fd = fd or fleet_dir()
    sysm = sysm or System()
    boot = sysm.boot_time()
    if boot is None:
        return {"error": "boot time unreadable"}
    fd.mkdir(parents=True, exist_ok=True)
    _write_state(fd / STATE_NAME, {"boot": boot, "started_at": _now_iso(), "finished_at": _now_iso(),
                                   "results": [], "skipped": "marked by hand (services skip-this-boot)"})
    log(fd, f"boot {boot}: marked done by hand, nothing started")
    return {"status": "this boot marked done", "boot": boot}


def listing(fd: Path = None, sysm: System = None) -> dict:
    fd = fd or fleet_dir()
    sysm = sysm or System()
    cfg, errs = load_config(fd)
    if cfg is None:
        return {"config": str(fd / CONFIG_NAME), "services": [], "note": "no config file"}
    try:
        state = json.loads((fd / STATE_NAME).read_text())
    except (OSError, ValueError):
        state = {}
    last = {r.get("service"): r for r in state.get("results", []) if isinstance(r, dict)}
    rows = []
    for s in cfg["services"]:
        row = {"service": s["name"], "persona": s["persona"], "kind": s["kind"],
               "enabled": s.get("enabled", True) is not False, "now": status(s, sysm)}
        if s["name"] in last:
            row["at_last_boot"] = last[s["name"]].get("result")
        rows.append(row)
    return {"config": str(fd / CONFIG_NAME), "last_boot": state.get("boot"),
            "this_boot": sysm.boot_time(), "config_errors": errs, "services": rows}


def find(fd: Path, name: str):
    cfg, _ = load_config(fd)
    for s in (cfg or {}).get("services", []):
        if s["name"] == name:
            return s
    return None
