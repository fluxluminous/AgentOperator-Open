"""restart: exit a session's Claude Code in its tmux pane and start it again on the same
conversation. Only ever on an explicit request (fleet.py restart, the app's Restart button).

Rules built in here, each with a test (fleet/tests/test_restart.py):
- Exit is the CLI's own /exit, pasted the safe way (panesend), and only when the input box
  is empty and no turn is running. Busy: nothing happens unless the caller chose "interrupt"
  (Escape first, then wait for the turn to stop). Text or a menu in the box: nothing happens.
- Nothing is ever killed. If the CLI does not exit, the restart stops there and says so.
- Work a restart would stop (holds.py): a session-only scheduled task anywhere in the
  conversation's history, or a background shell, monitor or agent of the current process.
  Then nothing is typed and the answer names it (state "held"). If /exit still lands on the
  CLI's "Background work is running" dialog (or any question), Escape is pressed once to
  cancel it, never Enter (Enter there is "Exit and stop tasks"), and the answer is "held".
- Unless the caller says the owner agreed to lose that work (stop_background, fleet.py
  restart --stop-background, never a default): then the history check is skipped, a quiet
  prompt counts as not mid-turn though the session list says busy (background work keeps it
  "busy" there), and the exit dialog's option 1 is taken only when it reads "Exit and stop
  tasks". The answer then says "stopped_background": true.
- Checked BEFORE the pane is stopped (2026-12-06, L-126: it used to stop the pane first and
  then refuse because the conversation was also open elsewhere, leaving the session down):
  the conversation open in another process (`open_elsewhere`), and live sub-agents (a
  sub-agent transcript written in the last SUBAGENT_LIVE_S, `live_subagents`) refuse with
  the reason and nothing is typed. A session the list calls "busy" whose prompt is quiet
  (read twice) and has no live sub-agent is not mid-turn: that "busy" is a stale wait on
  sub-agents that already finished (seen 2026-12-04, Sketch2CNC). The exit dialog guard
  below still cancels if the CLI says background work runs.
- Never two processes on one conversation: `relaunch` looks for a live process on the
  conversation (the CLI's own session list, and any claude process started with this
  conversation id) and refuses to start another. If the list cannot be read it refuses too.
- The launch line comes from a launch record: a fleet persona's own line (built by fleet.py,
  the same one `revive` uses), or a line recorded in fleet's state for a session fleet did not
  launch (launch-records.json, imported read-only from the launcher's file). No record: no
  restart, and the answer says to restart it where it was started. A recorded session whose
  pane is gone is matched to its record by folder (`record_for`), comes back in a new tmux
  session under the launcher's own name with the launcher's env (`-e`), on its conversation
  (`--resume <id>` for `-c`), at `nice -n 5` (`niced`; never the operator). `fleet.py revive`
  starts launcher sessions through this same plan and restart.
- Every Mac keeps its own records: fleet writes one whenever it launches, revives, adopts or
  registers a persona there (`sync_fleet_records`, from fleet.py's persona writes), so a
  restart read on the Mac that runs the session finds it there. A persona comes back in the
  permission mode it ran in (its live process, else its record) and under the same name; when
  the one launch builder cannot give that, nothing is done.
- A line with --dangerously-load-development-channels (devchannels.py) stops at Claude Code's
  warning screen: restart then answers state "waiting_dev_channels" with its pane and presses
  nothing; the owner answers the warning himself.

No I/O of its own beyond `IO` (tmux, ps, the CLI's session list), which the tests replace.
"""

from __future__ import annotations

import calendar
import json
import os
import re
import shlex
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import panesend as ps  # noqa: E402
import channels as ch  # noqa: E402
import devchannels as devch  # noqa: E402
import holds  # noqa: E402

SHELLS = {"zsh", "bash", "sh", "fish", "dash", "ksh", "tcsh", "login"}
EXIT_WAIT = 25.0       # seconds for the CLI to leave after /exit
BACK_WAIT = 6.0        # seconds for its prompt to come back after Escape on an exit question
HELD_EXIT = "Not restarted: it has background work running. Left as it was."
OTHER_DIALOG = (" Its exit dialog did not offer \"Exit and stop tasks\" as option 1, so nothing was"
                " stopped and Escape was pressed.")
STOP_TASKS = "Exit and stop tasks"
QUIET_GAP = 2.0        # seconds between the two reads of a quiet prompt
RUNNING_HINT = "esc to interrupt"
INTERRUPT_WAIT = 20.0  # seconds for a turn to stop after Escape
START_WAIT = 60.0      # seconds for the relaunched CLI to show in the session list
SUBAGENT_LIVE_S = 120.0  # a sub-agent whose transcript was written this recently is working
NOT_OURS = "This session was not started by Agent Operator. Restart it where it was started."


class IO:
    """Everything restart touches outside this process."""

    def __init__(self, tmux_bin: str = "tmux", claude_bin: str = "claude"):
        self.tmux_bin, self.claude_bin = tmux_bin, claude_bin

    def tmux(self, *args: str) -> tuple[int, str]:
        try:
            r = subprocess.run([self.tmux_bin, *args], capture_output=True, text=True, timeout=10)
        except (OSError, subprocess.TimeoutExpired):
            return 1, ""
        return r.returncode, r.stdout

    def procs(self) -> list[tuple[int, int, str]]:
        """(pid, ppid, command line) of every process."""
        try:
            r = subprocess.run(["ps", "-A", "-ww", "-o", "pid=,ppid=,command="],
                               capture_output=True, text=True, timeout=10)
        except (OSError, subprocess.TimeoutExpired):
            return []
        out = []
        for ln in r.stdout.splitlines():
            a = ln.split(None, 2)
            if len(a) >= 2 and a[0].isdigit() and a[1].isdigit():
                out.append((int(a[0]), int(a[1]), a[2] if len(a) > 2 else ""))
        return out

    sessions_dir: Path | None = None  # tests point it at a temp folder
    cli_every = 60.0  # seconds between `claude agents --json` fallback runs (keychain)
    _cli_next = 0.0

    def agents(self) -> list[dict] | None:
        """The live sessions (what `claude agents --json` prints), or None when they cannot
        be read. Read from Claude's own per-process records, never the CLI on a loop: every
        start of `claude` reads the login keychain, and restart polls this every 0.5 to 1 s
        (2026-11-25: polling the CLI took down bluemac's securityd and locked its keychain).
        The CLI runs only on a Mac with no sessions folder, at most once a minute."""
        d = self.sessions_dir or Path.home() / ".claude" / "sessions"
        if d.is_dir():
            return agents_from_session_files(d)
        if time.monotonic() < self._cli_next:
            return None
        self._cli_next = time.monotonic() + self.cli_every
        return self.cli_agents()

    def cli_agents(self) -> list[dict] | None:
        """`claude agents --json`, or None when it cannot be read. Reads the keychain."""
        try:
            r = subprocess.run([self.claude_bin, "agents", "--json"], capture_output=True, text=True,
                               timeout=20, cwd=str(Path.home()))
            d = json.loads(r.stdout or "null") if r.returncode == 0 else None
        except (OSError, subprocess.TimeoutExpired, ValueError):
            return None
        return [a for a in d if isinstance(a, dict)] if isinstance(d, list) else None

    def has_conversation(self, sid: str) -> bool:
        """The conversation's transcript is on this Mac. A session that never had a turn has
        none, and `--resume` of it exits at once (seen live, 2026-11-12)."""
        try:
            return any((Path.home() / ".claude" / "projects").glob(f"*/{sid}.jsonl"))
        except OSError:
            return False

    def started(self, pid: int) -> float | None:
        """When a process started (wall clock seconds), or None."""
        try:
            r = subprocess.run(["ps", "-o", "lstart=", "-p", str(int(pid))], capture_output=True, text=True,
                               timeout=10, env={**os.environ, "LC_ALL": "C"})
            return time.mktime(time.strptime(" ".join(r.stdout.split()), "%a %b %d %H:%M:%S %Y"))
        except (OSError, ValueError, subprocess.TimeoutExpired):
            return None

    def sleep(self, s: float) -> None:
        time.sleep(s)

    def now(self) -> float:
        return time.monotonic()

    def environ(self) -> dict:
        return dict(os.environ)

    def launchctl(self, *args: str) -> int:
        """launchctl (bootstrap and bootout of the one-shot start job only); its exit code."""
        try:
            return subprocess.run(["/bin/launchctl", *args], capture_output=True, text=True, timeout=20).returncode
        except (OSError, subprocess.TimeoutExpired):
            return 1

    def write_file(self, path: Path, data: bytes) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)

    def remove_file(self, path: Path) -> None:
        try:
            path.unlink()
        except OSError:
            pass


def _utc_start(text: str) -> float | None:
    """`ps -o lstart` / Claude's "procStart" text (both UTC here) as epoch seconds."""
    try:
        return calendar.timegm(time.strptime(" ".join(text.split()), "%a %b %d %H:%M:%S %Y"))
    except (TypeError, ValueError):
        return None


def agents_from_records(records: list[dict], starts: dict[int, float | None]) -> list[dict]:
    """What `claude agents --json` prints, from ~/.claude/sessions/<pid>.json records and the
    running processes' start times (UTC `ps -o lstart`). Same rules as the voice bridge's
    remote.agents_from_records: running pid whose start matches (else a reused pid),
    interactive and background kinds, parked jobs left out, status idle / waiting / busy."""
    out: list[dict] = []
    seen: set[int] = set()
    for r in records:
        pid = r.get("pid")
        if not isinstance(pid, int) or isinstance(pid, bool) or pid in seen or pid not in starts:
            continue
        want = _utc_start(r["procStart"]) if isinstance(r.get("procStart"), str) else None
        have = starts[pid]
        if want is not None and have is not None and abs(want - have) > 1:
            continue
        kind = r.get("kind")
        if kind not in ("interactive", "bg") or r.get("parkedJobId") is not None:
            continue
        seen.add(pid)
        a: dict = {"pid": pid, "cwd": r.get("cwd"), "kind": "background" if kind == "bg" else "interactive",
                   "startedAt": r.get("startedAt")}
        for k in ("sessionId", "name", "nameSource"):
            if r.get(k):
                a[k] = r[k]
        status = r.get("status")
        if status:
            a["status"] = status if status in ("idle", "waiting") else "busy"
        out.append(a)
    out.sort(key=lambda a: a["startedAt"] if isinstance(a["startedAt"], (int, float)) else 0)
    return out


def agents_from_session_files(d: Path) -> list[dict] | None:
    """The live sessions from the records in `d` and `ps`, or None when `ps` fails."""
    recs = []
    for f in d.glob("*.json"):
        try:
            r = json.loads(f.read_text())
        except (OSError, ValueError):
            continue
        if isinstance(r, dict):
            recs.append(r)
    try:
        p = subprocess.run(["ps", "-A", "-o", "pid=,lstart="], capture_output=True, text=True, timeout=10,
                           env={**os.environ, "TZ": "UTC", "LC_ALL": "C"})
    except (OSError, subprocess.TimeoutExpired):
        return None
    if p.returncode != 0:
        return None
    starts: dict[int, float | None] = {}
    for ln in p.stdout.splitlines():
        pid, _, rest = ln.strip().partition(" ")
        if pid.isdigit():
            starts[int(pid)] = _utc_start(rest)
    return agents_from_records(recs, starts)


# --------------------------------------------------------------------------
# Launch records (fleet's own state; the launcher's file is only ever read)
# --------------------------------------------------------------------------
def _unquote(v: str) -> str:
    v = v.strip()
    if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
        v = v[1:-1]
    return v


def parse_launch_yaml(text: str) -> list[dict]:
    """The sessions of a launch-orchestrator.yaml: [{name, tmux, cwd, command, env?}]. A small
    reader for that file's flat shape (no YAML library in the stdlib): `- tabName:` starts
    an entry; tmuxName, cwd and command are read, and an `env:` block of KEY: value lines
    (indented under it) becomes env, as the launcher passes it to `tmux new-session -e`."""
    out: list[dict] = []
    cur: dict | None = None
    env_at: int | None = None  # indent of the `env:` line while inside its block
    keys = {"tabName": "name", "tmuxName": "tmux", "cwd": "cwd", "command": "command"}
    for raw in (text or "").splitlines():
        s = raw.strip()
        if not s or s.startswith("#"):
            continue
        indent = len(raw) - len(raw.lstrip())
        if env_at is not None:
            if indent > env_at and not s.startswith("-"):
                m = re.match(r"^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$", s)
                if m and cur is not None:
                    cur.setdefault("env", {})[m.group(1)] = _unquote(m.group(2))
                continue
            env_at = None
        m = re.match(r"^(-\s+)?([A-Za-z]+):\s*(.*)$", s)
        if not m:
            continue
        if m.group(1):
            cur = {}
            out.append(cur)
        if cur is not None and m.group(2) == "env" and not m.group(3).strip():
            env_at = indent
            continue
        if cur is None or m.group(2) not in keys:
            continue
        cur[keys[m.group(2)]] = _unquote(m.group(3))
    return [e for e in out if e.get("tmux") and e.get("command")]


def load_records(path: Path) -> dict:
    try:
        d = json.loads(Path(path).read_text())
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def save_records(records_path: Path, recs: dict) -> None:
    """Write the records file whole (0600, replaced in one step)."""
    Path(records_path).parent.mkdir(parents=True, exist_ok=True)
    tmp = Path(records_path).with_suffix(f".tmp{os.getpid()}")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(recs, f, indent=1)
    os.replace(tmp, records_path)


IMPORT_KEEP = ("revive",)  # flags a person put on an imported record; a re-import keeps them


def import_records(yaml_path: Path, records_path: Path, now: float | None = None, save: bool = True) -> dict:
    """Copy the launch lines fleet needs into fleet's state, keyed by tmux session name, with
    each session's env (~ expanded) and its chat channels (the --channels values of its
    command, which the command itself still carries to the relaunch). Safe to run again: a record from this file is refreshed
    (its `imported` time kept when nothing in it changed, and flags such as "revive": false
    kept), one the file no longer has is dropped, and every other record (fleet's own, one
    from another file, a moved session's) is left as it is. Written only when it changed."""
    yaml_path = Path(yaml_path)
    entries = parse_launch_yaml(yaml_path.read_text())
    try:
        mtime = yaml_path.stat().st_mtime
    except OSError:
        mtime = None
    now = time.time() if now is None else now
    src = str(yaml_path)
    recs = load_records(records_path)
    out = dict(recs)
    fresh = set()
    for e in entries:
        key = e["tmux"]
        if isinstance(out.get(key), dict) and out[key].get("kind") == "fleet":
            key = f"launcher:{key}"  # a fleet record already has this tmux name: keep both
        prev = out.get(key) if isinstance(out.get(key), dict) else {}
        rec = {"name": e.get("name") or e["tmux"], "tmux": e["tmux"], "cwd": e.get("cwd") or "",
               "command": e["command"], "source": src}
        if e.get("env"):
            rec["env"] = {k: os.path.expanduser(v) for k, v in e["env"].items()}
        chans = ch.values(e["command"])  # its chat channels, for the roll call and a reconnect
        if chans:
            rec["channels"] = chans
        for k in IMPORT_KEEP:
            if k in prev:
                rec[k] = prev[k]
        same = {k: v for k, v in prev.items() if k not in ("imported", "source_mtime")} == rec
        rec["source_mtime"] = mtime
        rec["imported"] = prev.get("imported", now) if same else now
        out[key] = rec
        fresh.add(key)
    if entries:  # an empty or unreadable file never wipes what was imported before
        for k, v in recs.items():
            if (k not in fresh and isinstance(v, dict) and v.get("kind") != "fleet"
                    and v.get("source") == src):
                out.pop(k, None)
    if save and out != recs:
        save_records(records_path, out)
    return out


def refresh_imported(yaml_path: Path, records_path: Path, save: bool = True) -> dict | None:
    """Re-import the launcher's file only when it changed since the last import (its mtime),
    so revive can call this on every run for the price of two stat calls and one read. The
    records (dict) when it re-imported, None when nothing was done (no file, or unchanged)."""
    try:
        mtime = Path(yaml_path).stat().st_mtime
    except OSError:
        return None
    mine = [v for v in load_records(records_path).values()
            if isinstance(v, dict) and v.get("source") == str(yaml_path) and v.get("kind") != "fleet"]
    if mine and all(v.get("source_mtime") == mtime for v in mine):
        return None
    return import_records(yaml_path, records_path, save=save)


def _same_dir(a: str, b: str) -> bool:
    if not a or not b:
        return False
    norm = lambda p: os.path.realpath(os.path.expanduser(p)).rstrip("/")  # noqa: E731
    return norm(a) == norm(b)


def record_for(records: dict, entry: dict) -> tuple:
    """(key, record) of the launch line another launcher (or a move) recorded for this persona,
    or (None, None). Matched by folder, never by pane number (tmux numbers panes from %0 again
    after a reboot). When several records share the folder, the name decides (case ignored,
    tabName or tmuxName); one record in the folder is taken even if its name differs (the
    persona "coinbot" runs from a folder whose launcher name is that folder's name)."""
    entry = entry if isinstance(entry, dict) else {}
    cwd = entry.get("cwd") or ""
    hits = [(k, v) for k, v in records.items()
            if isinstance(v, dict) and v.get("kind") != "fleet" and v.get("command") and v.get("tmux")
            and _same_dir(v.get("cwd") or "", cwd)]
    if len(hits) > 1:
        name = (entry.get("name") or "").lower()
        hits = [h for h in hits if name and name in ((h[1].get("name") or "").lower(),
                                                      (h[1].get("tmux") or "").lower())]
    return hits[0] if len(hits) == 1 else (None, None)


NICE = 5  # what a recorded launch line runs at: a little below the operator and the voice bridge
_ASSIGNS = re.compile(r"""^((?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|[^\s'"])*\s+)*)""")


def niced(line: str, n: int = NICE) -> str:
    """The line with `nice -n <n>` put before its program, after any VAR=value words (they
    set nice's environment, which it passes on, PATH included, so the program is found the
    same way). Unchanged when n is 0 or the line already starts its program with nice."""
    if not n:
        return line
    m = _ASSIGNS.match(line)
    head, rest = m.group(1), line[m.end():]
    if not rest or rest.split()[0] == "nice":
        return line
    return f"{head}nice -n {int(n)} {rest}"


# Records fleet writes itself (kind "fleet"), one per persona it launched or adopted on this
# Mac. They hold what the launch builder needs to start it the same way again, never a line:
# the builder makes the line, so a change to how personas launch lands in restart too.
BYPASS = "bypassPermissions"
NO_FLAG = "none"            # started with no mode flag: the Mac's own defaultMode
ASK = ("manual", "default")  # Claude's "ask each time": "manual" in 2.1.3xx, "default" before


def permission_mode(cmd: str) -> str:
    """The permission mode a claude command line starts in: "bypassPermissions" (also for
    --dangerously-skip-permissions), another --permission-mode value, or "none" (no flag)."""
    try:
        argv = shlex.split(cmd or "")
    except ValueError:
        argv = (cmd or "").split()
    mode = NO_FLAG
    for i, a in enumerate(argv):
        if a == "--dangerously-skip-permissions":
            return BYPASS
        if a == "--permission-mode" and i + 1 < len(argv):
            mode = argv[i + 1]
        elif a.startswith("--permission-mode="):
            mode = a.split("=", 1)[1]
    return mode


def same_mode(a: str, b: str) -> bool:
    return a == b or (a in ASK and b in ASK)


def entry_mode(entry: dict) -> str:
    """The mode fleet's registry says a persona starts in ("" when it does not say)."""
    e = entry or {}
    return str(e.get("permission_mode") or "") or (BYPASS if e.get("skip_permissions") else "")


def name_flag(cmd: str) -> str:
    """The --name a claude command line passes, or ""."""
    try:
        argv = shlex.split(cmd or "")
    except ValueError:
        return ""
    for i, a in enumerate(argv):
        if a == "--name" and i + 1 < len(argv):
            return argv[i + 1]
        if a.startswith("--name="):
            return a.split("=", 1)[1]
    return ""


def _ours(sid: str, entry) -> bool:
    """A Claude persona fleet launched or adopted (not one another launcher owns)."""
    return (isinstance(entry, dict) and not entry.get("external")
            and (entry.get("harness") or "claude") == "claude"  # an old Codex record is not ours
            and bool(_SID.match(sid or "")))


def fleet_record(sid: str, entry: dict, machine: str, now: float, prev: dict | None = None,
                 seen: dict | None = None) -> dict:
    """The launch record for one persona. Permission mode: what fleet launched it with (its
    entry, when fleet's builder started it), else what the record already said, else what its
    live process shows (a session registered by hand), else unknown."""
    name = entry.get("name") or sid[:8]
    if entry_mode(entry):
        perm = entry_mode(entry)
    elif isinstance(entry.get("launch"), dict):
        perm = NO_FLAG  # fleet's builder started it with no mode flag
    elif prev and prev.get("permission") not in (None, "", "unknown"):
        perm = prev["permission"]
    else:
        perm = (seen or {}).get("permission") or "unknown"
    tmux = (seen or {}).get("tmux") or (prev or {}).get("tmux") or f"so-{name}"
    rec = {"kind": "fleet", "session_id": sid, "name": name, "tmux": tmux, "cwd": entry.get("cwd") or "",
           "permission": perm, "machine": machine}
    for k in ("auth", "model"):
        if entry.get(k):
            rec[k] = entry[k]
    same = bool(prev) and all(prev.get(k) == v for k, v in rec.items())
    rec["recorded"] = prev.get("recorded", now) if same else now
    return rec


def sync_fleet_records(records_path: Path, personas: dict, machine: str, now: float | None = None,
                       look=None) -> dict:
    """Make fleet's own records on this Mac mirror the personas it launched or adopted. Called
    after every persona write (create, revive, adopt, register, restart), so a record follows
    its session to a new id. Imported records (another launcher's lines) are kept as they are.
    The file is written only when something changed. look(entry) -> {tmux, permission} reads a
    live pane; it is asked only about a persona fleet did not start itself."""
    now = time.time() if now is None else now
    recs = load_records(records_path)
    old = [v for v in recs.values() if isinstance(v, dict) and v.get("kind") == "fleet"]
    by_sid = {v.get("session_id"): v for v in old}
    by_name = {v.get("name"): v for v in old}
    out = {k: v for k, v in recs.items() if not (isinstance(v, dict) and v.get("kind") == "fleet")}
    for sid, e in personas.items():
        if not _ours(sid, e):
            continue
        prev = by_sid.get(sid) or by_name.get(e.get("name"))
        seen = None
        if look and not entry_mode(e) and not isinstance(e.get("launch"), dict) and (
                not prev or prev.get("permission") in (None, "", "unknown")):
            try:
                seen = look(e) or None
            except Exception:  # noqa: BLE001  a look never breaks a persona write
                seen = None
        rec = fleet_record(sid, e, machine, now, prev, seen)
        key = rec["tmux"]
        if key in out and out[key].get("kind") != "fleet":
            key = f"fleet:{sid}"  # an imported line already has this tmux name: keep both
        out[key] = rec
    if out != recs:
        save_records(records_path, out)
    return out


def fleet_record_for(records: dict, sid: str, name: str = "") -> dict | None:
    recs = [v for v in records.values() if isinstance(v, dict) and v.get("kind") == "fleet"]
    return (next((v for v in recs if v.get("session_id") == sid), None)
            or next((v for v in recs if name and v.get("name") == name), None))


def look_at_pane(entry: dict, io: "IO") -> dict:
    """{tmux, permission} of a persona's live pane: its tmux session and the mode its claude
    process was started in. {} when the pane is not there."""
    info = panes(io).get(entry.get("pane") or "")
    if not info:
        return {}
    procs = io.procs()
    cmds = {p: c for p, _, c in procs}
    pids = pane_claude_pids(info["pid"], procs)
    out = {"tmux": info["session"]}
    if pids:
        out["permission"] = permission_mode(cmds.get(pids[0], ""))
    return out


_CONTINUE = re.compile(r"(?<=\s)(?:-c|--continue)(?=\s|$)")
_RESUME = re.compile(r"(?<=\s)(--resume|-r)(?:[ =]+)([0-9a-fA-F-]{8,})")
_SID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")


def resume_line(command: str, sid: str) -> str:
    """A recorded launch line, made to resume exactly this conversation: "-c" (the most
    recent conversation in the folder, which may be another one) becomes "--resume <id>"."""
    if not _SID.match(sid or ""):
        raise ValueError("not a session id")
    line = " ".join((command or "").split())
    if _RESUME.search(line):
        return _RESUME.sub(lambda m: f"{m.group(1)} {sid}", line, count=1)
    if _CONTINUE.search(line):
        return _CONTINUE.sub(f"--resume {sid}", line, count=1)
    return f"{line} --resume {sid}"


# --------------------------------------------------------------------------
# What is running
# --------------------------------------------------------------------------
def _argv0(cmd: str) -> str:
    try:
        first = shlex.split(cmd)[0] if cmd.strip() else ""
    except ValueError:
        first = cmd.split()[0] if cmd.split() else ""
    return os.path.basename(first)


def is_claude(cmd: str) -> bool:
    return _argv0(cmd) == "claude"


def panes(io: IO) -> dict[str, dict]:
    """{pane_id: {pid, session, command}} for every pane."""
    rc, out = io.tmux("list-panes", "-a", "-F", "#{pane_id}\t#{pane_pid}\t#{session_name}\t#{pane_current_command}")
    res: dict[str, dict] = {}
    if rc != 0:
        return res
    for ln in out.splitlines():
        a = ln.split("\t")
        if len(a) == 4 and a[1].isdigit():
            res[a[0]] = {"pid": int(a[1]), "session": a[2], "command": a[3]}
    return res


def pane_claude_pids(pane_pid: int, procs: list[tuple[int, int, str]]) -> list[int]:
    """claude processes in a pane: the pane's own process or any descendant."""
    kids: dict[int, list[int]] = {}
    cmd = {}
    for pid, ppid, c in procs:
        kids.setdefault(ppid, []).append(pid)
        cmd[pid] = c
    out, todo, seen = [], [pane_pid], set()
    while todo:
        p = todo.pop()
        if p in seen:
            continue
        seen.add(p)
        if is_claude(cmd.get(p, "")):
            out.append(p)
            continue  # its own children (MCP servers, shells) are not sessions
        todo.extend(kids.get(p, []))
    return sorted(out)


def pane_is_its_own(sid: str, info: dict, procs: list, io: IO) -> bool:
    """False when the pane runs another conversation: tmux numbers panes from %0 again after a
    reboot, so a recorded pane id can name another bot's pane (2026-11-26). A pane with no
    claude in it, or a session list that cannot be read, is not judged here (the exit and the
    relaunch check again)."""
    pids = set(pane_claude_pids(info["pid"], procs))
    agents = io.agents() if pids else None
    if not pids or agents is None:
        return True
    owners = {a.get("sessionId") for a in agents if a.get("pid") in pids and a.get("sessionId")}
    return not owners or sid in owners


def conversation_pids(sid: str, io: IO) -> list[int] | None:
    """Live processes on this conversation: the CLI's session list says so, or a claude
    process was started with this conversation id. None: the list could not be read (the
    caller must not start anything on a guess). An empty process list is a failed `ps`
    (it timed out under boot load, or failed), never "nothing runs": None too."""
    procs = io.procs()
    if not procs:
        return None
    alive = {p for p, _, _ in procs}
    agents = io.agents()
    if agents is None:
        return None
    pids = {a["pid"] for a in agents
            if a.get("sessionId") == sid and isinstance(a.get("pid"), int) and a["pid"] in alive}
    for pid, _, c in procs:
        if sid in c and is_claude(c):
            pids.add(pid)
    return sorted(pids)


# --------------------------------------------------------------------------
# The plan: what kind of session this is and which line starts it
# --------------------------------------------------------------------------
NO_TURN_YET = "It has not had a turn yet, so there is no conversation to bring back."


def plan(sid: str, personas: dict, records: dict, io: IO, build_line=None) -> dict:
    """{can, kind (persona | recorded | None), why, name, cwd, pane, pane_alive, tmux, running,
    line}. `line` never leaves this Mac (it is not in what the app is told)."""
    p = _plan(sid, personas, records, io, build_line)
    if p["can"] and not io.has_conversation(sid):
        return dict(p, can=False, why=NO_TURN_YET, line="")
    return p


def _plan(sid: str, personas: dict, records: dict, io: IO, build_line=None) -> dict:
    entry = personas.get(sid) if isinstance(personas.get(sid), dict) else None
    all_panes = panes(io)
    pane = (entry or {}).get("pane")
    info = all_panes.get(pane) if pane else None
    procs = io.procs()
    if info and not pane_is_its_own(sid, info, procs, io):
        pane, info = None, None  # a pane id tmux reused (after a reboot): its real pane is found below
    out = {"session_id": sid, "can": False, "kind": None, "why": "", "name": (entry or {}).get("name") or sid[:8],
           "cwd": (entry or {}).get("cwd") or "", "pane": pane if info else None, "pane_alive": bool(info),
           "tmux": (info or {}).get("session") or "", "running": False, "line": ""}
    if not info and _SID.match(sid or ""):
        # Not in fleet's registry (or its pane moved): the pane its live process runs in.
        a = next((x for x in (io.agents() or []) if x.get("sessionId") == sid and isinstance(x.get("pid"), int)), None)
        hit = next(((k, v) for k, v in all_panes.items() if a and a["pid"] in pane_claude_pids(v["pid"], procs)), None)
        if hit:
            pane, info = hit
            out.update(pane=pane, pane_alive=True, tmux=info["session"], cwd=out["cwd"] or a.get("cwd") or "")
            if not entry and a.get("name"):
                out["name"] = a["name"]
    if info:
        out["running"] = bool(pane_claude_pids(info["pid"], procs))
    if not _SID.match(sid or ""):
        return dict(out, why=NOT_OURS)
    if entry and (entry.get("harness") or "claude") != "claude":
        return dict(out, why="Restart is for Claude sessions. This one is recorded as "
                             f"{str(entry.get('harness'))[:20]}, which the fleet no longer runs.")
    if entry and not entry.get("external"):
        if not build_line:
            return dict(out, why=NOT_OURS)
        return _persona_plan(out, sid, entry, records, info, procs, build_line)
    # Not launched by fleet: a recorded launch line for the tmux session it runs in.
    rec = records.get(out["tmux"]) if out["tmux"] else None
    if rec is None and entry:  # its pane is gone: the record for its folder (record_for)
        rec = record_for(records, entry)[1]
    if isinstance(rec, dict) and rec.get("command") and rec.get("tmux"):
        cwd = os.path.expanduser(rec.get("cwd") or out["cwd"] or "~")
        if out["cwd"] and os.path.realpath(os.path.expanduser(out["cwd"])) != os.path.realpath(cwd):
            return dict(out, why=NOT_OURS)  # the record is for another folder: not this session
        name = rec.get("name") or out["name"]
        line = resume_line(rec["command"], sid)
        if "operator" not in (name.lower(), str((entry or {}).get("name") or "").lower()):
            line = niced(line)  # the operator is never niced
        env = {k: os.path.expanduser(str(v)) for k, v in (rec.get("env") or {}).items()
               if isinstance(k, str) and re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", k)}
        return dict(out, can=True, kind="recorded", tmux=rec["tmux"], cwd=cwd, name=name, line=line,
                    env=env)
    return dict(out, why=NOT_OURS)


def _persona_plan(out: dict, sid: str, entry: dict, records: dict, info, procs, build_line) -> dict:
    """A persona's restart: the launch builder's line, in the permission mode it ran in and
    under the name it had. The mode it ran in is its live process's, else its launch record's."""
    rec = fleet_record_for(records, sid, entry.get("name") or "")
    want = None
    live_cmd = ""
    if info:
        cmds = {p: c for p, _, c in procs}
        pids = pane_claude_pids(info["pid"], procs)
        if pids:
            live_cmd = cmds.get(pids[0], "")
            want = permission_mode(live_cmd)
    if want is None and rec and rec.get("permission") not in (None, "", "unknown"):
        want = rec["permission"]
    # An agent with no mode of its own follows this Mac's default when one was chosen at setup
    # (fleet's _mac_permission_mode, handed over as build_line.mac_mode): a restart is how a
    # running agent takes a new choice. An adopted session keeps the mode it had.
    mac = getattr(build_line, "mac_mode", None)
    mac = mac() if callable(mac) else ""
    if mac and not entry_mode(entry) and not entry.get("adopted"):
        want = mac
    # An agent under the outside-text guard (fleet's _guarded, handed over as
    # build_line.guard_mode) comes back in the guard's mode whatever it ran in before.
    guard = getattr(build_line, "guard_mode", None)
    guard = guard(entry) if callable(guard) else ""
    if guard:
        want = guard
    e = dict(entry)
    # The channels it really runs with come back with it, whatever its saved entry says (Dec 15,
    # 9:35 PM: ZestFX lost its Discord channel on a restart; its entry held no channels).
    kept = keep_live_channels(e, live_cmd)
    if want:  # the builder takes the mode from the entry (fleet's _mode_flag)
        e.pop("skip_permissions", None)
        e.pop("permission_mode", None)
        if want != NO_FLAG:
            e["permission_mode"] = want
    line = build_line(sid, e)
    if want and not same_mode(permission_mode(line), want):
        return dict(out, why="It would come back in a different permission mode, so it was not restarted.")
    named = name_flag(line)
    if named and named != (entry.get("name") or ""):
        return dict(out, why="It would come back under a different name, so it was not restarted.")
    return dict(out, can=True, kind="persona", tmux=out["tmux"] or (rec or {}).get("tmux") or f"so-{out['name']}",
                permission=want or permission_mode(line), line=line, **({"kept_channels": kept} if kept else {}))


def keep_live_channels(e: dict, live_cmd: str) -> dict:
    """Add to the entry e the --channels and development channels its live process runs with and e
    lacks. Returns what was added ({"channels": [...], "dev_channels": [...]}, empty when nothing)."""
    added: dict = {}
    for key, found in (("channels", ch.values(live_cmd)), ("dev_channels", devch.in_line(live_cmd))):
        have = e.get(key) or []
        have = [have] if isinstance(have, str) else list(have)
        more = [c for c in found if c not in have]
        if more:
            e[key] = have + more
            added[key] = more
    return added


def public(p: dict) -> dict:
    """The plan without the launch line and env (which can carry paths and env names)."""
    return {k: v for k, v in p.items() if k not in ("line", "env")}


# --------------------------------------------------------------------------
# Exit, then relaunch
# --------------------------------------------------------------------------
def _capture(io: IO, pane: str) -> str:
    rc, out = io.tmux("capture-pane", "-p", "-e", "-t", pane)
    return out if rc == 0 else ""


def _paste(io: IO, pane: str, text: str) -> bool:
    for args in ps.paste_args(pane, text, f"ao-rs-{os.getpid()}"):
        if io.tmux(*args)[0] != 0:
            return False
    io.sleep(0.2)
    return io.tmux("send-keys", "-t", pane, "Enter")[0] == 0


def _turn_drawn(screen: str) -> bool:
    """A turn shows on the pane: the spinner above the box, or "esc to interrupt" below it
    (also while a reply streams; a custom status line can hide it, so never the only sign)."""
    if ps.session_busy(screen):
        return True
    plain = ps.plain_lines(screen)
    box = ps.box_index(plain)
    return box is not None and any(RUNNING_HINT in ln for ln in plain[box + 1:])


def _above_box(screen: str) -> list[str] | None:
    """The conversation above the input box. The footer below it (clock, usage, background
    task rows) is left out: it changes while nothing is being said."""
    plain = ps.plain_lines(screen)
    box = ps.box_index(plain)
    return None if box is None else [ln.rstrip() for ln in plain[:box - 1]]


def quiet_prompt(pane: str, screen: str, io: IO) -> bool:
    """An empty prompt with no turn drawn, read twice QUIET_GAP apart, with the conversation
    above the box unchanged. A streaming reply draws no spinner, but it grows the text above
    the box between the reads, so it is never taken for quiet. (The transcript's write time
    is no sign: the CLI keeps appending bookkeeping rows while it waits on sub-agents.)"""
    if not screen or ps.prompt_state(screen) != "empty" or _turn_drawn(screen):
        return False
    io.sleep(QUIET_GAP)
    again = _capture(io, pane)
    if not again or ps.prompt_state(again) != "empty" or _turn_drawn(again):
        return False
    return _above_box(screen) == _above_box(again)


def working(sid: str, pane_pid: int, screen: str, io: IO, pane: str | None = None) -> tuple[bool | None, str]:
    """(is a turn running, why it could not be told). The pane alone is not enough: Claude
    Code draws no spinner line while a reply streams (seen live, 2026-11-11), so the CLI's
    own session list decides, and the spinner only adds to it. None: unknown, so not now.
    With `pane`: a session the list calls busy that sits at a quiet prompt (quiet_prompt) is
    not mid-turn; background work or a stale wait on finished sub-agents keeps the list busy."""
    if screen and ps.session_busy(screen):
        return True, ""
    agents = io.agents()
    if agents is None:
        return None, "could not check whether it is working"
    mine = set(pane_claude_pids(pane_pid, io.procs()))
    a = next((x for x in agents if x.get("pid") in mine), None)
    if a is None:
        return None, "could not check whether it is working"
    if a.get("sessionId") != sid:
        return None, "its terminal now holds a different conversation; refresh the list and try again"
    busy = str(a.get("status") or "").lower() in ("busy", "working")
    if busy and pane and quiet_prompt(pane, screen, io):
        return False, ""
    return busy, ""


def graceful_exit(p: dict, sid: str, io: IO, mode: str = "now", lock_dir=None,
                  stop_background: bool = False) -> dict:
    """/exit in the pane, when the box is empty and no turn runs. {"state": "exited"} or why not.
    stop_background: the owner agreed its background work may stop (module notes); then the
    exit dialog's "Exit and stop tasks" is confirmed and the answer says "stopped_background"."""
    pane = p["pane"]
    # A quiet prompt (read twice) is not mid-turn though the list says busy: background work
    # or a stale wait on finished sub-agents (live ones were refused before this, restart()).
    quiet = pane
    with ps.pane_lock(pane, 10.0, lock_dir) as held:
        if not held:
            return {"state": "not_ready", "why": "a message is being typed into its terminal"}
        screen = _capture(io, pane)
        st = ps.prompt_state(screen) if screen else "unknown"
        if st != "empty":
            why = {"typed": "its terminal has unsent text", "none": "its terminal is showing a menu or a question"}
            return {"state": "not_ready", "why": why.get(st, "its terminal could not be read")}
        info = panes(io).get(pane) or {}
        before = set(pane_claude_pids(info.get("pid", -1), io.procs()))
        busy, why = working(sid, info.get("pid", -1), screen, io, quiet)
        if busy is None:
            return {"state": "not_ready", "why": why}
        if busy:
            if mode != "interrupt":
                return {"state": "busy", "why": "it is in the middle of a turn"}
            io.tmux("send-keys", "-t", pane, "Escape")
            deadline = io.now() + INTERRUPT_WAIT
            while True:
                io.sleep(0.5)
                screen = _capture(io, pane)
                if screen and ps.prompt_state(screen) == "empty" and working(sid, info.get("pid", -1), screen, io, quiet)[0] is False:
                    break
                if io.now() >= deadline:
                    return {"state": "busy", "why": "it did not stop its turn"}
        if not _paste(io, pane, "/exit"):
            return {"state": "exit_failed", "why": "could not type into its terminal"}
    deadline = io.now() + EXIT_WAIT
    stopped = {}
    while True:
        io.sleep(0.5)
        info = panes(io).get(pane)
        if not info or not pane_claude_pids(info["pid"], io.procs()):
            return {"state": "exited", **stopped}
        screen = _capture(io, pane)
        if not stopped and exit_question(screen):
            if not stop_background:
                return cancel_exit(pane, before, io, lock_dir)
            if not stop_tasks_offered(screen):
                r = cancel_exit(pane, before, io, lock_dir)
                return {**r, "why": r["why"] + OTHER_DIALOG} if r["state"] == "held" else r
            with ps.pane_lock(pane, 10.0, lock_dir):
                io.tmux("send-keys", "-t", pane, "Enter")  # once: option 1, "Exit and stop tasks"
            stopped = {"stopped_background": True}
            deadline = io.now() + EXIT_WAIT
            continue
        if io.now() >= deadline:
            return {"state": "exit_failed", "why": "it did not exit; nothing was forced", **stopped}


_OPTION = re.compile(r"^\s*❯\s*1\.\s")


def exit_question(screen: str) -> bool:
    """/exit was answered with a question instead of an exit: no input box, and a numbered
    choice or "Esc to cancel" on screen (the CLI's "Background work is running" dialog)."""
    if not screen or ps.prompt_state(screen) != "none":
        return False
    return any("Esc to cancel" in ln or _OPTION.match(ln) for ln in ps.plain_lines(screen))


_OPTION_ONE = re.compile(r"^\s*❯\s*1\.\s*(.*?)\s*$")


def stop_tasks_offered(screen: str) -> bool:
    """The exit dialog's selected first option reads exactly "Exit and stop tasks", and Enter
    confirms it. Any other wording is not this dialog, so Enter is never pressed on it."""
    plain = ps.plain_lines(screen)
    one = next((m.group(1) for m in map(_OPTION_ONE.match, plain) if m), None)
    return one == STOP_TASKS and any("Enter to confirm" in ln for ln in plain)


def cancel_exit(pane: str, before: set, io: IO, lock_dir=None) -> dict:
    """Escape once (cancel; never Enter, which there is "Exit and stop tasks"), then check it
    is back at an empty prompt with the same process. {"state": "held"} when it is."""
    with ps.pane_lock(pane, 10.0, lock_dir):  # pressed even if the lock is busy: no dialog stays open
        io.tmux("send-keys", "-t", pane, "Escape")
    deadline = io.now() + BACK_WAIT
    while True:
        io.sleep(0.5)
        info = panes(io).get(pane)
        now = set(pane_claude_pids(info["pid"], io.procs())) if info else set()
        screen = _capture(io, pane)
        if now and now == before and screen and ps.prompt_state(screen) == "empty":
            return {"state": "held", "why": HELD_EXIT}
        if io.now() >= deadline:
            if not now:
                return {"state": "exit_failed", "why": "it asked a question on exit and its process was gone "
                        "after Escape, so nothing was started"}
            if now != before:
                return {"state": "exit_failed", "why": "it asked a question on exit and another process was in "
                        "its terminal after Escape, so nothing was started"}
            return {"state": "exit_failed", "why": "it asked a question on exit and Escape did not bring its "
                    "prompt back; nothing else was pressed, so it needs a look"}


# A restart sets this Mac's normal PATH itself (Dec 15, 9:35 PM: one started over plain ssh came back
# without /opt/homebrew/bin, so its node hooks and its Discord plugin (bun) were not found).
PATH_FRONT = ("/opt/homebrew/bin", "/usr/local/bin")
PATH_BASE = ("/usr/bin", "/bin", "/usr/sbin", "/sbin")


def normal_path(current: str = "", home: str = "") -> str:
    """The Mac's normal PATH: Homebrew's folders in front, then the caller's own entries, ~/.local/bin
    (where the claude CLI lives) and the system folders, each once."""
    home = home or str(Path.home())
    out: list[str] = []
    for d in [*PATH_FRONT, *(current or "").split(":"), f"{home}/.local/bin", *PATH_BASE]:
        if d and d not in out:
            out.append(d)
    return ":".join(out)


def from_ssh(env: dict) -> bool:
    """The caller runs in an ssh login (not the desktop session). `launchctl managername` is no test
    of this (it says Background for both, Dec 15); the ssh variables are."""
    return any((env or {}).get(k) for k in ("SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"))


def tmux_server_up(io: IO) -> bool:
    return io.tmux("list-sessions")[0] == 0


GUI_LABEL = "com.superorchestrator.restart-oneshot"
GUI_WAIT = 15.0  # seconds for the one-shot job's tmux session to appear


def _plist(label: str, argv: list[str], env: dict) -> bytes:
    import plistlib
    return plistlib.dumps({"Label": label, "ProgramArguments": argv, "RunAtLoad": True,
                           "AbandonProcessGroup": True, "EnvironmentVariables": env})


def gui_new_session(io: IO, tmux_args: list[str], env: dict, name: str) -> int:
    """Start `tmux new-session` from a one-shot job in this user's desktop (gui/<uid>) launchd domain,
    so the tmux server, and every session in it, runs in the logged-in desktop context and can read
    the Keychain (L-310, Dec 15: HouseKit restarted over ssh became the parent of graymac's only tmux
    server and lost its Keychain reads). Bootstrap, wait for the session, bootout, remove the file.
    0 when the session is there."""
    uid = os.getuid()
    label = f"{GUI_LABEL}.{os.getpid()}"
    plist = Path.home() / ".agentoperator" / "fleet" / f"{label}.plist"
    io.write_file(plist, _plist(label, [io.tmux_bin, *tmux_args], env))
    try:
        if io.launchctl("bootstrap", f"gui/{uid}", str(plist)) != 0:
            return 1
        deadline = io.now() + GUI_WAIT
        while io.tmux("has-session", "-t", "=" + name)[0] != 0:
            if io.now() >= deadline:
                return 1
            io.sleep(0.5)
        return 0
    finally:
        io.launchctl("bootout", f"gui/{uid}/{label}")
        io.remove_file(plist)


def new_session(io: IO, args: list[str], name: str) -> tuple[int, str]:
    """`tmux new-session <args>` with this Mac's normal PATH (and LANG); with no tmux server running
    and an ssh caller, from the desktop context (gui_new_session), else directly (a running server
    gives its panes its own context, not the caller's)."""
    env = io.environ()
    path = normal_path(env.get("PATH") or "")
    lang = env.get("LANG") or "en_US.UTF-8"
    tail = list(args)
    if not any(a.startswith("PATH=") for a in tail):
        tail = ["-e", f"PATH={path}", *tail]
    if from_ssh(env) and not tmux_server_up(io):
        rc = gui_new_session(io, ["new-session", "-d", "-s", name, *tail], {"PATH": path, "LANG": lang}, name)
        return rc, "gui"
    return io.tmux("new-session", "-d", "-s", name, *tail)[0], ""


def relaunch(p: dict, sid: str, io: IO) -> dict:
    """Start the launch line. The no-duplicate guard lives here: every path that starts a
    session on a conversation goes through it."""
    live = conversation_pids(sid, io)
    if live is None:
        return {"state": "refused", "why": "could not check what is running, so nothing was started"}
    if live:
        return {"state": "refused", "pids": live,
                "why": f"this conversation is still running (process {live[0]}), so a second one was not started"}
    info = panes(io).get(p.get("pane") or "") if p.get("pane") else None
    if info and pane_claude_pids(info["pid"], io.procs()):
        return {"state": "refused", "why": "its terminal still runs a session, so a second one was not started"}
    cwd = os.path.expanduser(p.get("cwd") or "~")
    if info:  # the pane is still there with a shell: start the line in it
        if info["command"].lstrip("-") not in SHELLS:
            return {"state": "refused", "why": f"its terminal is running {info['command']}, not a shell"}
        pane = p["pane"]
        if not _paste(io, pane, p["line"]):
            return {"state": "failed", "why": "could not type the launch line"}
        return {"state": "started", "pane": pane}
    if io.tmux("has-session", "-t", "=" + p["tmux"])[0] == 0:
        return {"state": "refused", "why": f"a terminal named {p['tmux']} already exists"}
    if p["kind"] == "persona":
        rc, how = new_session(io, ["-c", cwd, p["line"]], p["tmux"])
    else:  # recorded: a shell first (with the launcher's env, as it passes it), then the line
        # typed into it (as its launcher does)
        env = [x for k, v in (p.get("env") or {}).items() for x in ("-e", f"{k}={v}")]
        rc, how = new_session(io, [*env, "-c", cwd], p["tmux"])
    if rc != 0:
        return {"state": "failed", "why": "tmux could not open a terminal"}
    _, out = io.tmux("list-panes", "-t", "=" + p["tmux"], "-F", "#{pane_id}")
    pane = out.strip().splitlines()[0] if out.strip() else ""
    if p["kind"] != "persona":
        io.sleep(1.0)
        if not pane or not _paste(io, pane, p["line"]):
            return {"state": "failed", "why": "could not type the launch line", "pane": pane}
    return {"state": "started", "pane": pane, **({"context": "desktop"} if how == "gui" else {})}


def wait_started(sid: str, pane: str, io: IO, timeout: float = START_WAIT) -> dict:
    """The relaunched session as the CLI lists it: {"session_id", "pids"} (pids on this
    conversation: exactly one is right), or {} if it has not shown up."""
    deadline = io.now() + timeout
    while True:
        info = panes(io).get(pane)
        mine = pane_claude_pids(info["pid"], io.procs()) if info else []
        agents = io.agents() or []
        hit = next((a for a in agents if a.get("pid") in mine and a.get("sessionId")), None)
        if hit:
            new = hit["sessionId"]
            return {"session_id": new, "pids": conversation_pids(new, io) or [hit["pid"]]}
        if io.now() >= deadline:
            return {}
        io.sleep(1.0)


def live_subagents(sid: str, now: float, projects=None) -> list[dict]:
    """Sub-agents of this conversation still working: their transcript
    (<projects>/*/<sid>/subagents/*.jsonl) was written in the last SUBAGENT_LIVE_S.
    [{"file", "age_s"}], newest first. now: wall clock seconds."""
    root = holds.PROJECTS if projects is None else Path(projects)
    out = []
    for f in holds.transcripts(sid, root):
        if f.parent.name != "subagents":
            continue
        try:
            age = now - f.stat().st_mtime
        except OSError:
            continue
        if age <= SUBAGENT_LIVE_S:
            out.append({"file": f.name, "age_s": max(0, int(age))})
    return sorted(out, key=lambda x: x["age_s"])


def subagents_why(subs: list[dict]) -> str:
    n = len(subs)
    return (f"Not restarted: {n} sub-agent{'s are' if n != 1 else ' is'} still working (the "
            f"newest wrote {subs[0]['age_s']} s ago). Nothing was stopped; try again when "
            "they finish.")


def open_elsewhere(sid: str, p: dict, io: IO) -> dict:
    """Before its pane is stopped: is this conversation also open in a process outside its
    pane (a Terminal copy, another tmux)? {} when not; else the refusal. The list that cannot
    be read refuses too: stopping first and finding out after left a session down (L-126)."""
    live = conversation_pids(sid, io)
    if live is None:
        return {"state": "not_ready", "why": "could not check what else runs this conversation, so "
                                             "nothing was stopped"}
    info = panes(io).get(p.get("pane") or "") if p.get("pane") else None
    mine = set(pane_claude_pids(info["pid"], io.procs())) if info else set()
    others = [x for x in live if x not in mine]
    if others:
        return {"state": "refused", "pids": others,
                "why": f"this conversation is also open in another process ({others[0]}), so its "
                       "terminal was not stopped; close that one first"}
    return {}


def held(p: dict, sid: str, io: IO, wall=time.time, projects=None) -> dict:
    """What the running session holds that an exit would stop (holds.py), with its why ('':
    nothing). Background work counts from when its current process started."""
    info = panes(io).get(p["pane"] or "") if p["pane"] else None
    pids = pane_claude_pids(info["pid"], io.procs()) if info else []
    starts = [io.started(x) for x in pids]
    since = min(starts) if starts and None not in starts else None
    return holds.check(sid, wall(), since, holds.PROJECTS if projects is None else projects)


def restart(sid: str, personas: dict, records: dict, io: IO, build_line=None, mode: str = "now",
            on_moved=None, lock_dir=None, cache=None, wall=time.time, is_server=None,
            projects=None, check_held: bool = True, stop_background: bool = False) -> dict:
    """Exit (if running) and relaunch. on_moved(old_sid, new_sid, pane) records where the
    session lives now (fleet's persona registry). Its channel plugins (channels.py) come back
    with it, or the answer says which did not; cache, wall, is_server and projects (the
    transcripts folder) are for tests. check_held=False skips the history check: only for a
    human at a terminal (fleet.py restart --skip-task-check); the exit-question guard stays.
    stop_background=True (fleet.py restart --stop-background: the owner agreed its background
    work may stop) implies check_held=False and lets graceful_exit confirm "Exit and stop
    tasks"; the answer then carries "stopped_background": true so the caller can tell the
    session to start its watchers again."""
    if stop_background:
        check_held = False
    p = plan(sid, personas, records, io, build_line)
    if not p["can"]:
        return {"state": "unsupported", "why": p["why"], **public(p)}
    if p["running"] and check_held:
        h = held(p, sid, io, wall, projects)
        if h["why"]:
            return {**public(p), "state": "held", "why": h["why"],
                    "held": {"tasks": h["tasks"], "background": h["background"]}}
    cache = ch.CACHE if cache is None else cache
    is_server = is_server or ch._is_server_plugin
    info = panes(io).get(p["pane"] or "") if p["pane"] else None
    procs = io.procs()
    keep = ch.named(p["line"]).union(*[ch.running(c, procs, is_server)
                                        for c in (pane_claude_pids(info["pid"], procs) if info else [])])
    why = ch.check(keep, cache)
    if why:
        return {**public(p), "state": "refused", "why": f"not restarted: {why}"}
    was_running = p["running"]
    stopped = {}
    if was_running:
        # Every refusal comes before the pane is touched (L-126).
        r = open_elsewhere(sid, p, io)
        if r:
            return {**public(p), **r}
        subs = [] if stop_background else live_subagents(sid, wall(), projects)
        if subs:
            return {**public(p), "state": "held", "why": subagents_why(subs),
                    "held": {"subagents": len(subs)}}
        r = graceful_exit(p, sid, io, mode, lock_dir, stop_background)
        if r["state"] != "exited":
            return {**public(p), **r}
        stopped = {"stopped_background": True} if r.get("stopped_background") else {}
        # Same plan, same line; only whether its pane outlived the CLI (a shell pane does).
        p = {**p, "running": False, **({} if p["pane"] in panes(io) else {"pane": None, "pane_alive": False})}
    cleared = ch.clear(keep, cache, wall()) if keep else {}
    r = relaunch(p, sid, io)
    if r["state"] != "started":
        return {**public(p), **r, "exited": was_running, **stopped}
    dev = devch.in_line(p["line"])
    if dev and r.get("pane") and devch.watch(lambda: _capture(io, r["pane"]), io.sleep, io.now) == "warning":
        # Development channels: Claude Code's warning waits for the owner. Nothing is pressed; the
        # caller marks the persona waiting and tells him (fleet.py _dev_wait_row).
        return {**public(p), "state": devch.WAIT_STATE, "why": devch.WAIT_STATUS, "pane": r["pane"],
                "exited": was_running, "dev_channels": dev, **stopped}
    got = wait_started(sid, r["pane"], io)
    if not got:
        return {**public(p), "state": "unconfirmed", "pane": r["pane"], "exited": was_running,
                "why": "started, but it has not reported in yet", **stopped}
    if on_moved:
        on_moved(sid, got["session_id"], r["pane"])
    out = {**public(p), "state": "restarted" if was_running else "started", "pane": r["pane"],
           "session_id": got["session_id"], "was": sid, "pids": got["pids"], "running": True, "pane_alive": True,
           **stopped}
    if len(got["pids"]) > 1:
        out["warning"] = "more than one process is on this conversation"
    if keep:
        new_pid = next((x for x in got["pids"] if x in pane_claude_pids((panes(io).get(r["pane"]) or {}).get("pid", -1),
                                                                           io.procs())), got["pids"][0])
        missing = ch.wait_back(keep, new_pid, io, is_server)
        out["channels"] = {"back": sorted(keep - missing), "missing": sorted(missing),
                           **({"cache_cleared": cleared["cleared"], "cache_backup": cleared["backup"]}
                              if cleared.get("cleared") else {}),
                           **({"cache_problem": cleared["why"]} if cleared.get("why") else {})}
        if missing:
            out.update(state="restarted_missing_channels" if was_running else "started_missing_channels",
                       why=ch.missing_text(missing, "Restarted" if was_running else "Started"))
    return out
