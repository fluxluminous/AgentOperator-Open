"""Is a turn running right now? The roster's "working" settled by the newest turn signal.

The page's status pill says "Thinking" (and shows the Stop button) while the roster row says
"working". That came from the fleet hook log (UserPromptSubmit until Stop) and from the CLI's
busy flag, and both outlive a turn that ended without the Stop hook:
- An interrupt (Escape at the Mac, or Stop in the app) never fires Stop (DevBot:
  UserPromptSubmit 2:55:35 PM, interrupted 2:55:40, next hook 2:57:00).
- The CLI says busy while background work runs, long after the turn (DevBot: busy from
  11:37 AM on, all afternoon); and an interrupt before the first reply block writes nothing to
  the transcript.

So every signal is a time, either "a turn runs from here" or "the turn ended here", and the
newest one wins (tests/test_turnstate.py):
  start  the UserPromptSubmit hook; a request or reply record in the transcript (api-request,
         an assistant block); the CLI turning busy (its statusUpdatedAt).
  end    the Stop / StopFailure hook; the transcript's turn_duration / stop_hook_summary, its
         "[Request interrupted" record, an API error reply; the CLI turning idle; a Stop this
         bridge confirmed (the time the Escape went).
A busy flag with no time (another Mac's list) still counts, unless this bridge stopped the
session within STOP_HOLD_S. Only ever turns "working" into "idle"; never the other way.
"""

from __future__ import annotations

import json
import os
import time
from datetime import datetime
from pathlib import Path

TAIL_BYTES = 256 * 1024   # the transcript's end is enough: the hook covers older turns
STOP_HOLD_S = 30.0        # an untimed busy flag (another Mac) is trusted again after this

_END_SUBTYPES = ("turn_duration", "stop_hook_summary")
_cache: dict[str, tuple[tuple[int, int], tuple[float, float]]] = {}


def _ts(rec: dict) -> float:
    s = rec.get("timestamp")
    if not isinstance(s, str) or not s:
        return 0.0
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return 0.0


def _interrupt_record(rec: dict) -> bool:
    c = (rec.get("message") or {}).get("content")
    if isinstance(c, str):
        return c.lstrip().startswith("[Request interrupted")
    if isinstance(c, list):
        return any(isinstance(b, dict) and b.get("type") == "text"
                   and str(b.get("text") or "").lstrip().startswith("[Request interrupted") for b in c)
    return False


def record_signal(rec: dict) -> str | None:
    """"start", "end" or None for one transcript record."""
    if not isinstance(rec, dict) or rec.get("isSidechain"):
        return None
    typ = rec.get("type")
    if typ == "system" and rec.get("subtype") in _END_SUBTYPES:
        return "end"
    if typ == "user":
        return "end" if _interrupt_record(rec) else None  # prompts, tool results: the hook says
    if typ == "assistant":
        return "end" if rec.get("isApiErrorMessage") else "start"
    if typ == "api-request":
        return "start"
    return None


def tail_signals(path: str | Path | None, max_bytes: int = TAIL_BYTES) -> tuple[float, float]:
    """(last start, last end) in the transcript's tail, epoch seconds (0 when none). Cached by
    the file's size and mtime, so a roster poll re-reads only a transcript that grew."""
    if not path:
        return 0.0, 0.0
    p = str(path)
    try:
        st = os.stat(p)
    except OSError:
        return 0.0, 0.0
    key = (st.st_size, st.st_mtime_ns)
    hit = _cache.get(p)
    if hit and hit[0] == key:
        return hit[1]
    start = end = 0.0
    try:
        with open(p, "rb") as f:
            f.seek(max(0, st.st_size - max_bytes))
            data = f.read(max_bytes)
    except OSError:
        return 0.0, 0.0
    for line in data.splitlines():
        if b'"timestamp"' not in line:
            continue
        try:
            rec = json.loads(line)
        except (json.JSONDecodeError, UnicodeDecodeError):
            continue  # the first line of the window is usually cut
        sig = record_signal(rec)
        if sig:
            t = _ts(rec)
            if sig == "start":
                start = max(start, t)
            else:
                end = max(end, t)
    if len(_cache) > 200:
        _cache.clear()
    _cache[p] = (key, (start, end))
    return start, end


def turn_running(hook: dict | None, status: str | None, status_at: float | None,
                 tail: tuple[float, float] = (0.0, 0.0), stopped_at: float | None = None,
                 now: float | None = None) -> bool | None:
    """True / False by the newest signal, or None when there is none to go by.
    hook: {"event", "ts"} (the fleet hook log); status / status_at: the CLI's flag and when it
    last changed (epoch seconds, None when unknown); tail: tail_signals(); stopped_at: a Stop
    this bridge confirmed (epoch seconds of its Escape)."""
    now = time.time() if now is None else now
    starts: list[float] = []
    ends: list[float] = []
    ev = (hook or {}).get("event")
    ht = float((hook or {}).get("ts") or 0)
    if ht:
        if ev == "UserPromptSubmit":
            starts.append(ht)
        elif ev in ("Stop", "StopFailure"):
            ends.append(ht)
    if tail[0]:
        starts.append(tail[0])
    if tail[1]:
        ends.append(tail[1])
    st = (status or "").lower()
    if st in ("busy", "working"):
        if status_at:
            starts.append(status_at)
        elif not (stopped_at and now - stopped_at < STOP_HOLD_S):
            starts.append(now)  # untimed: as before, it counts
    elif st == "idle" and status_at:
        ends.append(status_at)
    if stopped_at:
        ends.append(stopped_at)
    if not starts and not ends:
        return None
    return max(starts, default=0.0) > max(ends, default=0.0)


def settle(row: dict, hook: dict | None, stopped_at: float | None = None,
           now: float | None = None) -> None:
    """A "working" terminal row whose turn has ended reads idle (row["turn_ended"] says so).
    Rows the bridge hosts (it knows its own turns) and other states are left as they are."""
    if row.get("state") != "working" or row.get("owner") == "bridge":
        return
    tail = tail_signals((hook or {}).get("transcript_path")) if hook else (0.0, 0.0)
    status_at = row.get("status_at")
    status_at = float(status_at) / 1000 if isinstance(status_at, (int, float)) and status_at else None
    if turn_running(hook, row.get("status"), status_at, tail, stopped_at, now) is False:
        row["state"] = "idle"
        row["turn_ended"] = True
