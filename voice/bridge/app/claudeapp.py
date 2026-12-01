"""Is a session in the Claude app? A live fleet persona shows in the Claude apps only while its
process holds a Remote Control registration (`bridgeSessionId` in Claude's own
~/.claude/sessions/<pid>.json). The fleet says why one is not (fleet.py _persona_claude_status:
the launch reason it saved in personas.json, else a general sentence); this carries the same
answer onto the bridge's roster rows as `in_claude_app` and `remote_control_note`, so the app
can show it. Read only. Rows it cannot tell about are left alone (no note is better than a
wrong one).
"""

from __future__ import annotations

import json
import re
from pathlib import Path

HOME = Path.home()
SESSIONS_DIR = HOME / ".claude" / "sessions"
# fleet.py _persona_claude_status, word for word: the note when no launch reason was saved.
DEFAULT_NOTE = ("Not in the Claude app: Remote Control is not connected for this "
                "session. In its pane: /remote-control (after /login if it asks).")


def remote_control_by_pid(sessions_dir: Path = SESSIONS_DIR, pids=None) -> dict[int, dict]:
    """{pid: {"sid", "rc"}} from Claude's per-process records (only `pids` when given)."""
    out: dict[int, dict] = {}
    for pid in pids if pids is not None else ():
        try:
            d = json.loads((Path(sessions_dir) / f"{int(pid)}.json").read_text())
        except (OSError, ValueError, TypeError):
            continue
        if isinstance(d, dict):
            out[int(pid)] = {"sid": d.get("sessionId"), "rc": bool(d.get("bridgeSessionId"))}
    return out


def parse_rc_counts(lines: list[str]) -> dict[int, bool]:
    """The remote probe's @@RC lines, `grep -c` output: ".../sessions/<pid>.json:<count>"."""
    out: dict[int, bool] = {}
    for line in lines:
        m = re.search(r"/(\d+)\.json:(\d+)\s*$", line)
        if m:
            out[int(m.group(1))] = int(m.group(2)) > 0
    return out


def load_registry(path: Path) -> dict:
    try:
        reg = json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return {}
    return reg if isinstance(reg, dict) else {}


def _norm(s) -> str:
    return re.sub(r"[^a-z0-9]", "", str(s or "").lower())


def _entry_for(r: dict, reg: dict) -> dict | None:
    e = reg.get(r.get("session_id"))
    if isinstance(e, dict):
        return e
    if r.get("pane"):
        e = next((v for v in reg.values() if isinstance(v, dict) and v.get("pane") == r["pane"]), None)
        if e:
            return e
    n = _norm(r.get("persona"))
    return next((v for v in reg.values() if isinstance(v, dict) and n and _norm(v.get("name")) == n), None)


def candidates(rows: list[dict], machine: str) -> list[dict]:
    """Live terminal rows of fleet personas on `machine`: the ones the fleet reports on."""
    return [r for r in rows if r.get("machine") == machine and r.get("live") and r.get("persona")
            and r.get("owner") == "terminal" and isinstance(r.get("pid"), int)]


def annotate(rows: list[dict], reg: dict, rc: dict[int, dict | bool]) -> None:
    """Sets in_claude_app (and remote_control_note when false) on persona rows whose process
    record was read. rc: {pid: {"sid", "rc"}} (local) or {pid: bool} (a remote probe)."""
    for r in rows:
        rec = rc.get(r.get("pid"))
        if rec is None:
            continue
        if isinstance(rec, dict):
            if rec.get("sid") and rec["sid"] != r.get("session_id"):
                continue  # a reused pid: another session's record
            on = bool(rec.get("rc"))
        else:
            on = bool(rec)
        e = _entry_for(r, reg)
        if e is None or (e.get("harness") or "claude") != "claude":
            continue
        r["in_claude_app"] = on
        if not on:
            launch = e.get("launch") if isinstance(e.get("launch"), dict) else {}
            r["remote_control_note"] = str(launch.get("reason") or DEFAULT_NOTE)
