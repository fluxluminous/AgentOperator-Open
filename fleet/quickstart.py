#!/usr/bin/env python3
"""Agent Operator quick start: the one thing the Desktop item runs.

    quickstart.py [--dry-run]
        Make sure everything is up, then open the Mac app. Safe to run any number of times:
        - the background services (launchd jobs) are started only when they are not running:
          `launchctl bootstrap` for a job that is not loaded, `launchctl kickstart` (never -k)
          for a loaded keep-alive job that is not running. Nothing is ever stopped or killed;
        - agents: when a registered agent's tmux pane is gone, the fleet's own revive pass
          (`fleet.py revive`, through its launchd job) runs now instead of within 5 minutes.
          Revive decides per agent and never starts a second copy of a running one or types
          into one. When every agent is up, nothing is started;
        - the Mac app is opened, or brought to the front when it is already open. Without
          the app, the dashboard page opens in the default browser.
        If something could not be started, one notification says so in plain words (the same
        `display notification` the fleet already uses for its alerts). Every run is logged to
        ~/.agentoperator/quickstart.log. Finishes in a few seconds; the slow parts (an agent
        starting) run detached under launchd.
        --dry-run  change nothing; print what it would do ("nothing to do" when all is up).

    quickstart.py install-desktop [--dry-run] [--python <python3>] [--desktop <folder>]
        Create or refresh the "Agent Operator Start" item on the Desktop: a tiny app bundle
        (Info.plist and a shell script, no compiler) that calls this file by absolute path, so
        a repo update needs no new copy. A file of the same name that is not ours is left
        alone. fleet/install.sh runs this step; AO_NO_DESKTOP=1 there skips it.
"""
from __future__ import annotations

import fcntl
import os
import plistlib
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
FLEET_PY = HERE / "fleet.py"
ICON = REPO / "voice" / "desktop" / "src-tauri" / "icons" / "icon.icns"

DASHBOARD_URL = "http://127.0.0.1:8878/"
APP_NAME = "Agent Operator.app"  # the Mac window app (voice/desktop/install.sh)
REVIVE_LABEL = "com.superorchestrator.fleet-revive"



def _job_label(folder: str, fallback: str) -> str:
    """The launchd label of a voice job, read from the plist template its installer uses
    (voice/<folder>/*.plist), so this file never spells a label of its own."""
    for f in sorted((REPO / "voice" / folder).glob("*.plist")):
        try:
            with f.open("rb") as fh:
                label = plistlib.load(fh).get("Label")
            if isinstance(label, str) and label:
                return label
        except Exception:  # noqa: BLE001  an unreadable template: try the next, else the fallback
            continue
    return fallback


# (launchd label, plain name, kind, required). keepalive: should always be running.
# interval: runs on a timer, so "loaded" is all it needs. Required ones come from
# fleet/install.sh; the voice ones from voice/bridge/install-launchd.sh,
# voice/voice-service/install-launchd.sh and voice/link/install.sh, and a Mac without them
# is simply set up without voice (logged, no notification).
SERVICES = (
    ("com.superorchestrator.fleet-dashboard", "the dashboard", "keepalive", True),
    (REVIVE_LABEL, "the agent reviver", "interval", True),
    (_job_label("bridge", "com.agentoperator.bridge"), "the voice bridge", "keepalive", False),
    (_job_label("voice-service", "com.agentoperator.voice"), "the speech service", "keepalive", False),
    (_job_label("link", "com.agentoperator.link"), "the phone link", "keepalive", False),
)

ITEM_NAME = "Agent Operator Start.app"  # not "Agent Operator.app": that name is the real app's
ITEM_ID = "com.agentoperator.quickstart"
ITEM_EXE = "start"


# ------------------------------------------------------------------ decisions (pure)

def service_step(kind: str, state: dict | None, plist_exists: bool) -> str:
    """What one launchd job needs: ok | bootstrap | kickstart | missing.
    state: None when the job is not loaded, else {"running": bool}."""
    if state is None:
        return "bootstrap" if plist_exists else "missing"
    if kind == "keepalive" and not state.get("running"):
        return "kickstart"
    return "ok"


def agent_rows(reg: dict, pane_alive, conversation_live) -> list:
    """Per registered agent, what fleet.py revive would do with it, in revive's own order:
    alive (its pane is up and its own), external (its own launcher brings it back), running
    (its conversation runs in another process: never a second one), revive (down: revive
    starts it again on the same conversation), check (could not tell; revive decides)."""
    rows = []
    for sid, entry in reg.items():
        if not isinstance(entry, dict):
            continue
        name = entry.get("name") or str(sid)[:8]
        if pane_alive(entry, reg):
            rows.append({"agent": name, "state": "alive"})
        elif entry.get("external"):
            rows.append({"agent": name, "state": "external"})
        elif entry.get("harness") == "codex":
            rows.append({"agent": name, "state": "revive"})
        else:
            live = conversation_live(sid)
            state = "check" if live is None else ("running" if live else "revive")
            rows.append({"agent": name, "state": state})
    return rows


def revive_pass_needed(rows: list) -> bool:
    return any(r["state"] in ("revive", "check") for r in rows)


# ------------------------------------------------------------------ the Mac (all effects)

class Mac:
    """Every outside effect quickstart has. Tests replace it with a fake."""

    def __init__(self, home: Path | None = None):
        self.home = Path(home or Path.home())
        self.uid = os.getuid()

    def _run(self, argv: list, timeout: float = 10) -> tuple:
        try:
            r = subprocess.run(argv, capture_output=True, text=True, timeout=timeout,
                               stdin=subprocess.DEVNULL)
            return r.returncode, (r.stdout or "") + (r.stderr or "")
        except (OSError, subprocess.SubprocessError) as e:
            return 127, f"{type(e).__name__}: {e}"

    def job_state(self, label: str) -> dict | None:
        rc, out = self._run(["launchctl", "print", f"gui/{self.uid}/{label}"], 5)
        if rc != 0:
            return None
        return {"running": bool(re.search(r"^\s*state = running\s*$", out, re.M))}

    def plist(self, label: str) -> Path:
        return self.home / "Library" / "LaunchAgents" / f"{label}.plist"

    def bootstrap(self, label: str) -> tuple:
        return self._run(["launchctl", "bootstrap", f"gui/{self.uid}", str(self.plist(label))])

    def kickstart(self, label: str) -> tuple:
        # never -k: -k kills a running copy first
        return self._run(["launchctl", "kickstart", f"gui/{self.uid}/{label}"])

    def personas(self) -> tuple:
        """(registry, pane_alive, conversation_live) from fleet.py itself, or None when fleet
        cannot be loaded (then revive is simply asked to look)."""
        try:
            if str(HERE) not in sys.path:
                sys.path.insert(0, str(HERE))
            import fleet
        except Exception as e:  # noqa: BLE001  quickstart must still open the app
            log(f"agents: fleet.py did not load ({type(e).__name__}); revive will check")
            return None
        sessions = self.home / ".claude" / "sessions"

        def live(sid):
            # Claude's own session records only: without them restart.py would ask the claude
            # CLI, which quickstart never starts. None = could not tell; revive decides.
            return fleet._conversation_live(sid) if sessions.is_dir() else None
        return fleet._personas(), fleet._persona_pane_alive, live

    def spawn_revive(self) -> tuple:
        """`fleet.py revive` detached (only when its launchd job is not installed)."""
        try:
            out = open(LOG_PATH, "a")
            subprocess.Popen([sys.executable, str(FLEET_PY), "revive"], stdin=subprocess.DEVNULL,
                             stdout=out, stderr=out, start_new_session=True, cwd=str(self.home))
            return 0, ""
        except OSError as e:
            return 1, str(e)

    def app(self) -> Path | None:
        for d in (self.home / "Applications", Path("/Applications")):
            if (d / APP_NAME).is_dir():
                return d / APP_NAME
        return None

    def open(self, target: str) -> tuple:
        return self._run(["open", target], 15)

    def notify(self, text: str) -> None:
        esc = text.replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ")
        self._run(["osascript", "-e", f'display notification "{esc}" with title "Agent Operator"'])


# ------------------------------------------------------------------ log

LOG_PATH = Path.home() / ".agentoperator" / "quickstart.log"
_DRY = False


def log(line: str) -> None:
    print(line, flush=True)
    if _DRY:
        return
    try:
        LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
        if LOG_PATH.exists() and LOG_PATH.stat().st_size > 512 * 1024:  # keep it small
            tail = LOG_PATH.read_bytes()[-256 * 1024:]
            LOG_PATH.write_bytes(tail[tail.find(b"\n") + 1:])
        with LOG_PATH.open("a") as f:
            f.write(f"{time.strftime('%Y-%m-%d %I:%M:%S %p')} {line}\n")
    except OSError:
        pass


# ------------------------------------------------------------------ the quick start

def quickstart(mac: Mac, dry: bool = False) -> dict:
    """Returns {"changed": [...], "problems": [...]} and does (or, dry, prints) each step."""
    would = "would " if dry else ""
    changed, problems = [], []
    revive_started = False
    revive_loaded = True

    for label, what, kind, required in SERVICES:
        state = mac.job_state(label)
        step = service_step(kind, state, mac.plist(label).exists())
        if step == "ok":
            log(f"service: {what} ({label}) is running" if kind == "keepalive"
                else f"service: {what} ({label}) is loaded")
            continue
        if step == "missing":
            if label == REVIVE_LABEL:
                revive_loaded = False
            if required:
                problems.append(f"{what} is not installed")
                log(f"service: {what} ({label}) is not installed; run fleet/install.sh")
            else:
                log(f"service: {what} ({label}) is not installed on this Mac (optional), skipped")
            continue
        verb = "start" if step == "bootstrap" else "restart"
        log(f"service: {would}{verb} {what} (launchctl {step} {label})")
        changed.append(f"{step} {label}")
        if dry:
            if label == REVIVE_LABEL:
                revive_started = True  # it runs at load
            continue
        rc, out = (mac.bootstrap if step == "bootstrap" else mac.kickstart)(label)
        if rc != 0 and mac.job_state(label) is None:
            problems.append(f"{what} could not be started")
            log(f"service: {what} did not start (launchctl said: {out.strip()[:200]})")
            if label == REVIVE_LABEL:
                revive_loaded = False
        elif label == REVIVE_LABEL:
            revive_started = True  # RunAtLoad: the revive pass runs now

    # agents
    got = mac.personas()
    if got is None:
        rows, need = [], True
    else:
        reg, pane_alive, live = got
        rows = agent_rows(reg, pane_alive, live)
        need = revive_pass_needed(rows)
    for r in rows:
        if r["state"] != "alive":
            log(f"agent: {r['agent']} is " + {
                "external": "started by its own launcher, left alone",
                "running": "running outside its pane, left alone (never a second copy)",
                "revive": "down",
                "check": "not confirmed up; revive checks it"}[r["state"]])
    if not need:
        log(f"agents: all {len(rows)} running" if rows else "agents: none registered yet")
    elif revive_started:
        log("agents: the reviver just started and brings them back")
    elif revive_loaded:
        log(f"agents: {would}run a revive pass now (launchctl kickstart {REVIVE_LABEL})")
        changed.append("revive pass")
        if not dry:
            rc, out = mac.kickstart(REVIVE_LABEL)
            if rc != 0 and "already" not in out.lower():
                problems.append("the agents could not be restarted")
                log(f"agents: revive did not start (launchctl said: {out.strip()[:200]})")
    else:
        log(f"agents: {would}run fleet.py revive in the background")
        changed.append("revive pass")
        if not dry:
            rc, out = mac.spawn_revive()
            if rc != 0:
                problems.append("the agents could not be restarted")
                log(f"agents: revive did not start ({out})")

    if not changed:
        log("nothing to do: every service and agent is already running")

    # the window
    app = mac.app()
    target = str(app) if app else DASHBOARD_URL
    log(f"open: {would}open {target}" + (" (brought to the front if it is open)" if app else
                                          " (the Mac app is not installed)"))
    if not dry:
        rc, out = mac.open(target)
        if rc != 0:
            problems.append("the window could not be opened")
            log(f"open: failed ({out.strip()[:200]})")

    if problems:
        text = ("Agent Operator: " + "; ".join(problems) + ". Details are in "
                "~/.agentoperator/quickstart.log.")
        if dry:
            log(f"notify: would show \"{text}\"")
        else:
            log(f"notify: {text}")
            mac.notify(text)
    return {"changed": changed, "problems": problems}


# ------------------------------------------------------------------ the Desktop item

def item_script(python: str, script: Path) -> str:
    q = shlex.quote
    tries = " ".join(q(p) for p in dict.fromkeys(
        [python, "/opt/homebrew/bin/python3", "/usr/local/bin/python3"]))
    return f"""#!/bin/bash
# Agent Operator Start: made by fleet/install.sh (fleet/quickstart.py install-desktop).
# Runs the quick start in the repo by absolute path, so repo updates need no new copy.
Q={q(str(script))}
LOG="$HOME/.agentoperator/quickstart.log"
mkdir -p "$HOME/.agentoperator"
PY=""
for p in {tries}; do
  [ -x "$p" ] && {{ PY="$p"; break; }}
done
# /usr/bin/python3 only with the developer tools present: without them it opens an install dialog
if [ -z "$PY" ] && xcode-select -p >/dev/null 2>&1; then PY=/usr/bin/python3; fi
if [ -n "$PY" ] && [ -f "$Q" ]; then
  exec "$PY" "$Q" </dev/null >/dev/null 2>>"$LOG"
fi
echo "$(date) quick start: $Q or python3 not found; the install needs repairing (fleet/install.sh)" >> "$LOG"
/usr/bin/osascript -e 'display notification "Agent Operator could not start: its files are not where they were. Ask your operator to repair the install." with title "Agent Operator"' >/dev/null 2>&1
exit 1
"""


def item_info() -> dict:
    info = {
        "CFBundleName": "Agent Operator Start",
        "CFBundleDisplayName": "Agent Operator Start",
        "CFBundleIdentifier": ITEM_ID,
        "CFBundleExecutable": ITEM_EXE,
        "CFBundlePackageType": "APPL",
        "CFBundleShortVersionString": "1.0",
        "CFBundleVersion": "1",
        "CFBundleInfoDictionaryVersion": "6.0",
        "LSMinimumSystemVersion": "11.0",
        "LSUIElement": True,  # no Dock icon for the second it runs
    }
    if ICON.is_file():
        info["CFBundleIconFile"] = "AppIcon"
    return info


def build_item(app: Path, python: str, script: Path = Path(__file__).resolve()) -> None:
    (app / "Contents" / "MacOS").mkdir(parents=True)
    (app / "Contents" / "Resources").mkdir()
    with (app / "Contents" / "Info.plist").open("wb") as f:
        plistlib.dump(item_info(), f)
    exe = app / "Contents" / "MacOS" / ITEM_EXE
    exe.write_text(item_script(python, script))
    exe.chmod(0o755)
    if ICON.is_file():
        shutil.copyfile(ICON, app / "Contents" / "Resources" / "AppIcon.icns")


def _is_ours(app: Path) -> bool:
    try:
        with (app / "Contents" / "Info.plist").open("rb") as f:
            return plistlib.load(f).get("CFBundleIdentifier") == ITEM_ID
    except Exception:  # noqa: BLE001  unreadable: not ours
        return False


def _same_tree(a: Path, b: Path) -> bool:
    fa = sorted(p.relative_to(a) for p in a.rglob("*"))
    fb = sorted(p.relative_to(b) for p in b.rglob("*"))
    if fa != fb:
        return False
    return all((a / p).is_dir() or (a / p).read_bytes() == (b / p).read_bytes() for p in fa)


def install_desktop(desktop: Path, python: str, dry: bool = False) -> str:
    """created | updated | current | refused | no-desktop (and prints one line)."""
    item = desktop / ITEM_NAME
    if not desktop.is_dir():
        print(f"desktop: no Desktop folder at {desktop}, skipped")
        return "no-desktop"
    exists = item.exists() or item.is_symlink()
    if exists and (item.is_symlink() or not _is_ours(item)):
        print(f"desktop: {item} is not ours, left alone")
        return "refused"
    if dry:
        print(f"desktop: would {'refresh' if exists else 'create'} {item}")
        return "updated" if exists else "created"
    work = Path(tempfile.mkdtemp(prefix=".ao-start-", dir=str(desktop.parent)))
    try:
        new = work / ITEM_NAME
        build_item(new, python)
        if exists and _same_tree(new, item):
            print(f"desktop: {item} already in place")
            return "current"
        if exists:
            shutil.rmtree(item)
        shutil.move(str(new), str(item))
        os.utime(item)  # Finder picks up the icon
        print(f"desktop: {'refreshed' if exists else 'created'} {item}")
        return "updated" if exists else "created"
    finally:
        shutil.rmtree(work, ignore_errors=True)


# ------------------------------------------------------------------ main

def _opt(argv: list, flag: str, default: str) -> str:
    if flag in argv:
        i = argv.index(flag)
        if i + 1 < len(argv):
            return argv[i + 1]
        sys.exit(f"{flag} needs a value")
    return default


def main(argv: list) -> int:
    global _DRY
    dry = "--dry-run" in argv
    if argv and argv[0] == "install-desktop":
        python = _opt(argv, "--python", shutil.which("python3") or sys.executable)
        desktop = Path(_opt(argv, "--desktop", str(Path.home() / "Desktop")))
        install_desktop(desktop, python, dry)
        return 0
    if [a for a in argv if a != "--dry-run"]:
        print(__doc__.strip())
        return 2
    _DRY = dry
    if dry:
        print("dry run: nothing is changed")
        return 1 if quickstart(Mac(), dry=True)["problems"] else 0
    LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    with open(LOG_PATH.parent / "quickstart.lock", "w") as lock:
        try:  # a second double-click while one runs: just bring the window up
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            mac = Mac()
            app = mac.app()
            mac.open(str(app) if app else DASHBOARD_URL)
            return 0
        log("---- quick start")
        return 1 if quickstart(Mac())["problems"] else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
