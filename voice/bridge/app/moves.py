"""moves: one row, never a dead one, for a session the fleet moves to another Mac (fleet.py move).

The owner, 2026-12-06, after 2DBot moved from redmac to bluemac: [the owner's words, omitted]



Why there was a dead row: this Mac's roster lists every recent transcript on this Mac (the
SDK's list_sessions), and a move never deletes the transcript it leaves behind. Another Mac's
sessions are listed only once Claude there reports in (~/.claude/sessions/<pid>.json), and
Claude writes that record only after its folder trust question is answered. So 2DBot was one
closed row on redmac (the stale transcript) and nothing on bluemac, where it sat at "Is this a
project you trust?" with no card on the phone.

The rules here (pure; sessions.py feeds them):
- starting(): a fleet persona on a Mac whose Claude is in a tmux pane but has not reported in,
  because the fleet saw it stop at a question before it starts (personas.json "start_wait",
  written by fleet.py when a launch it made stops there). It gets a row on that Mac, in relay mode
  with its pane, state "needs_attention", so the app shows the ordinary prompt card for it (the
  card reads the pane: paneprompts.py). A mark whose pane is gone (he chose "No, exit", or the
  start ended) gives a stopped row that says so.
  A persona marked "dev_channels_wait" (stopped at Claude Code's development channels warning,
  fleet/devchannels.py) is the same: a question before it starts, so the same row (Dec 12).
- merge(): a session moved from this Mac (moved.json, not returned) keeps exactly one row. Once
  it has a row on another Mac, its rows left here that are not live go. Until then (copying,
  stopping, starting) the row here stays and carries "move" {state: "moving", to}. A move that
  failed and was rolled back says so on the row here for FAILED_SHOWN_S.
- The row on the new Mac carries "moved_from" (the Mac it left), so its nicknames keyed to the
  old Mac follow it (names.apply).
"""

from __future__ import annotations

import time
from typing import Callable

FAILED_SHOWN_S = 30 * 60
DEV_WAIT_KEY = "dev_channels_wait"  # fleet/devchannels.py WAIT_KEY
ACTIVE_PHASES = ("moving", "starting", "waiting", "done", None)
EARLY_PHASES = ("moving", "starting")  # the session is not on the other Mac yet (or just starting there)


def _moved_from(e: dict) -> str | None:
    m = e.get("moved_from")
    return str(m.get("machine") or "") or None if isinstance(m, dict) else None


def starting(registry: dict, agents: list[dict], pane_ids) -> dict[str, dict]:
    """{sid: {pane, name, cwd, wait, ended, moved_from}} for one Mac's registry entries marked
    "start_wait" that are not live there. ended: its pane is gone (the start did not go on)."""
    live = {a.get("sessionId") for a in agents or [] if isinstance(a, dict) and a.get("sessionId")}
    panes = set(pane_ids or ())
    out: dict[str, dict] = {}
    for sid, e in (registry or {}).items():
        if not isinstance(e, dict) or sid in live:
            continue
        wait = e.get("start_wait")
        dev = e.get(DEV_WAIT_KEY)
        if not isinstance(wait, dict) and isinstance(dev, dict):
            # Stopped at Claude Code's development channels warning (fleet.py _dev_wait_mark): a
            # question before it starts like any other, so the same blocked row and card (Dec 12:
            # TideOS on bluemac waited there about 22 hours and the phone showed it only as unseen).
            wait = {**dev, "pane": dev.get("pane") or e.get("pane")}
        if not isinstance(wait, dict) or not wait.get("pane"):
            continue
        out[sid] = {"pane": wait["pane"], "name": e.get("name") or sid[:8], "cwd": e.get("cwd"),
                    "wait": wait, "ended": wait["pane"] not in panes, "moved_from": _moved_from(e)}
    return out


def starting_row(sid: str, machine: str, info: dict, voice: Callable[[str, str | None], dict]) -> dict:
    """The roster row for a session waiting at a question before it starts (or whose start ended)."""
    v = voice(sid, info.get("cwd"))
    ended = bool(info.get("ended"))
    wait = info.get("wait") or {}
    since = wait.get("since")
    return {"session_id": sid, "name": info.get("name"), "cwd": info.get("cwd"), "live": False,
            "owner": "terminal", "status": None, "summary": None,
            "last_active": int(since * 1000) if isinstance(since, (int, float)) else None, "pid": None,
            "kind": None, "machine": machine, "aliases": [], "persona": info.get("name"),
            "persona_main": False, "name_source": "persona",
            "mode": None if ended else "relay", "pane": None if ended else info["pane"],
            "attachable": not ended, "attached": False,
            "reason": "its start on this Mac ended before it began" if ended else None,
            "voice": v["voice"], "speed": v["speed"], "greeting": v.get("greeting"),
            "starting": {"since": since, "what": wait.get("what") or "", "ended": ended},
            **({"moved_from": info["moved_from"]} if info.get("moved_from") else {})}


def active(rec) -> bool:
    return isinstance(rec, dict) and not rec.get("returned") and rec.get("phase") in ACTIVE_PHASES


def merge(rows: list[dict], here: str, moves: dict, now: float | None = None) -> list[dict]:
    """The roster with one row per moved session (see the module note). rows: every Mac's rows,
    starting rows included. moves: this Mac's moved.json."""
    now = time.time() if now is None else now
    drop: set[int] = set()
    for sid, rec in (moves or {}).items():
        if not isinstance(rec, dict):
            continue
        mine = [r for r in rows if r.get("session_id") == sid and r.get("machine") == here]
        if active(rec):
            there = [r for r in rows if r.get("session_id") == sid and r.get("machine") not in (None, here)]
            for r in there:
                r.setdefault("moved_from", here)
            if there:
                drop |= {id(r) for r in mine if not r.get("live")}
                continue
            for r in mine:
                if r.get("live"):
                    continue  # still running here (the copy while it runs): it is what it says
                if rec.get("phase") in EARLY_PHASES:
                    r["move"] = {"state": "moving", "to": rec.get("to")}
                else:
                    # It lives on the other Mac now and is not running there (no row there): like
                    # any session on another Mac that is not running, it is not listed here.
                    drop.add(id(r))
        elif rec.get("failed") and now - float(rec.get("returned") or 0) < FAILED_SHOWN_S:
            for r in mine:
                r["move"] = {"state": "failed", "to": rec.get("to"), "why": rec.get("failed")}
    return [r for r in rows if id(r) not in drop]


def state(r: dict) -> None:
    """After the roster's attention pass: a starting row needs him (the card shows the question);
    one whose start ended is stopped."""
    st = r.get("starting")
    if not isinstance(st, dict):
        return
    if st.get("ended"):
        r["state"] = "closed"
        r["stopped"] = True
    else:
        r["state"] = "needs_attention"
