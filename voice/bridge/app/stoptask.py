"""Stop the agent's current task from the app, as one Escape at its keyboard would.

  POST /api/sessions/{id}/stop   {by?: "agent:<name>"}

What Claude Code does (2.1.322, tried live on a throwaway session, 2026-11-12):
- One Escape while a turn runs interrupts it: "Interrupted · What should Claude do instead?"
  on screen, "[Request interrupted by user]" in the transcript. The conversation stays.
- Text half-typed in the box stays in the box.
- A message typed while it worked (Claude Code's own queue, "Press up to edit queued
  messages") runs at once, as the next turn.
- With no turn running one Escape does nothing; a second one clears the box or opens /rewind,
  so this never sends two in a row. Background shells keep running either way.

Rules (tests/test_stoptask.py):
- Only when the bridge's own reading says the session works: the CLI's session list says
  busy, the relay or the bridge has a turn open, the roster's hook state is working, or its
  pane shows a turn running (the spinner, "esc to interrupt"; the list can lag a turn that just
  started). Else "Nothing was running", and no key is pressed.
- Never into a dialog: the pane is read first, under the pane lock. With no input box (a
  permission prompt, the "Background work is running" exit dialog, a picker, /rewind) nothing
  is pressed and the plain reason comes back.
- One Escape; never Ctrl-C (it can exit Claude); never a second Escape within COOLDOWN_S.
- Confirmed, not assumed: "stopped" only when a new "Interrupted" marker shows (on the pane, or
  in the transcript on this Mac) or the turn visibly ends within CONFIRM_S. Once confirmed the
  turn is over everywhere: the roster reads idle (no Stop hook fires on an interrupt) and the
  relay ends the turn even when the transcript never records it (stopped()).
- His words are never dropped: a message the relay is typing finishes first (the pane lock);
  one Claude Code queued runs next, at once; one still waiting in the bridge is typed after, as
  the next turn. The answer says so.
Hosted sessions (the bridge runs Claude through the SDK): the SDK's own interrupt, confirmed by
the turn ending. Sessions on other Macs: the same as here, over the ssh tmux the relay uses.
Any caller the other session actions accept (the app, or an agent through the fleet MCP tool
stop_agent_task); every attempt is logged to the fleet approvals log, without pane text.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from pathlib import Path

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from . import devices
from . import panesend as ps
from . import paneprompts as ppm
from . import relay as relay_mod
from .paneprompts import Refused
from .relay import RelaySession
from .transcript import find_session_file

log = logging.getLogger("fleetvoice.stoptask")

CONFIRM_S = 6.0     # how long the turn gets to show it stopped
STEP_S = 0.25
LOCK_WAIT_S = 8.0   # a message of his being typed finishes first
COOLDOWN_S = 3.0    # no second Escape into the same pane this soon (two Escapes open /rewind)
SDK_INTERRUPT_S = 10.0

RUNNING_HINT = "esc to interrupt"
_MARK = re.compile(r"⎿\s*Interrupted\b")
_QUEUED_HINT = "edit queued messages"

_last_escape: dict[tuple[str, str], float] = {}  # (machine, pane) -> monotonic time
_busy: dict[str, asyncio.Lock] = {}               # one stop at a time per session


# --------------------------------------------------------------------------
# Reading the pane (pure)
# --------------------------------------------------------------------------
def marks(screen: str) -> int:
    """How many "Interrupted" markers the pane shows."""
    return sum(1 for ln in ps.plain_lines(screen) if _MARK.search(ln))


def pane_running(screen: str) -> bool:
    """A turn visibly runs: the spinner above the box, or "esc to interrupt" in the footer
    (also while a reply streams, when there is no spinner). A custom status line can hide the
    footer hint, so this is a sign, never the only evidence."""
    if ps.session_busy(screen):
        return True
    plain = ps.plain_lines(screen)
    box = ps.box_index(plain)
    return box is not None and any(RUNNING_HINT in ln for ln in plain[box + 1:])


def cli_queued(screen: str) -> bool:
    """Claude Code holds a message typed while it worked ("Press up to edit queued messages")."""
    return any(_QUEUED_HINT in ln for ln in ps.plain_lines(screen))


def dialog_reason(view: dict) -> tuple[str, str]:
    """(code, plain words) for a pane with no input box."""
    if view.get("kind") == "choice":
        return "question", "The agent is waiting on a question, not working. Nothing was pressed."
    return "menu", "Its terminal is showing a menu or dialog, not working. Nothing was pressed."


def queued_words(n: int) -> str:
    if n <= 0:
        return ""
    return " Your queued message goes in next." if n == 1 else f" Your {n} queued messages go in next."


# --------------------------------------------------------------------------
# Is it working (the bridge's own state)
# --------------------------------------------------------------------------
async def bridge_working(m, sid: str, machine: str, local: bool) -> bool | None:
    """True / False, or None when nothing could tell."""
    s = m.sessions.get(sid)
    if isinstance(s, RelaySession):
        if s.turn is not None and not s.blocked:
            return True
        if s.follower is not None and s.follower.turn is not None:
            return True
    known = False
    status = None
    try:
        agents = await (m.agents_fetcher() if local else m.remote_agents(machine))
        known = True
        a = next((x for x in agents or [] if x.get("sessionId") == sid), None)
        status = str((a or {}).get("status") or "").lower()
    except Exception as e:  # noqa: BLE001 - the roster may still know
        log.info("stop %s: agents list failed: %r", sid, e)
    if status in ("busy", "working"):
        return True
    row = next((r for r in getattr(m, "_last_rows", []) or [] if r.get("session_id") == sid), None)
    if row and row.get("state") == "working":
        return True
    return False if known or row else None


def _pending(m, sid: str) -> list[dict]:
    led = getattr(m, "delivery", None)
    try:
        return led.pending(sid) if led is not None else []
    except Exception:  # noqa: BLE001
        return []


# --------------------------------------------------------------------------
# The stop
# --------------------------------------------------------------------------
async def _lock(t):
    if not t.local:
        return None
    lock = await asyncio.to_thread(ps.lock_acquire, t.pane, LOCK_WAIT_S, relay_mod.PANE_LOCK_DIR)
    if lock is None:
        raise Refused(409, "A message of yours is being typed into its terminal right now. Try again in a "
                      "moment; nothing was pressed.", code="typing")
    return lock


def _transcript_tail(path: Path | None, offset: int) -> bytes:
    if not path:
        return b""
    try:
        with open(path, "rb") as f:
            f.seek(offset)
            return f.read(1 << 20)
    except OSError:
        return b""


def stopped(m, sid: str, s, running: tuple, escaped_at: float) -> None:
    """A confirmed stop: the turn is over for everyone who asks. The roster reads idle from the
    Escape on (turnstate.py; an interrupt fires no Stop hook), and the relay ends the turns that
    ran then (relay.end_stopped; an interrupt before the first reply block writes no record)."""
    stops = getattr(m, "turn_stops", None)
    if isinstance(stops, dict):
        stops[sid] = escaped_at
    if isinstance(s, RelaySession):
        s.end_stopped(*running)


async def stop_pane(m, t) -> dict:
    """One Escape into a tmux session (this Mac or another), guarded and confirmed."""
    sid = t.sid
    working = await bridge_working(m, sid, t.machine, t.local)
    path = None
    if t.local:
        path = await asyncio.to_thread(find_session_file, sid, m.cwd_for(sid))
    lock = await _lock(t)
    try:
        screen = await t.tmux.capture(t.pane)
        view = ppm.pp.read(screen)
        if view["state"] == "unknown":
            raise Refused(502, "Could not read its terminal. Nothing was pressed.", code="unreadable")
        if view["state"] == "none":
            code, why = dialog_reason(view)
            raise Refused(409, why, code=code)
        if pane_running(screen):
            # The pane itself shows a turn running (the spinner, "esc to interrupt"): the CLI's
            # session list can lag a turn that just started (seen live, 2026-11-12: idle there,
            # "Flambéing… esc to interrupt" on screen).
            working = True
        if working is None:
            raise Refused(409, "Could not check whether it is working. Nothing was pressed.", code="unknown")
        if not working:
            return {"outcome": "not_running", "stopped": False, "message": "Nothing was running."}
        key = (t.machine, t.pane)
        if time.monotonic() - _last_escape.get(key, -1e9) < COOLDOWN_S:
            return {"outcome": "just_stopped", "stopped": False,
                    "message": "It was stopped a moment ago. Nothing more was pressed."}
        before, was_running, queued_cli = marks(screen), pane_running(screen), cli_queued(screen)
        offset = path.stat().st_size if path and path.exists() else 0
        waiting = [e for e in _pending(m, sid) if not e.get("typed_at")]
        s = m.sessions.get(sid)
        running = s.running_turns() if isinstance(s, RelaySession) else (None, None)
        await t.tmux.send_key(t.pane, "Escape")
        _last_escape[key] = time.monotonic()
        escaped_at = time.time()
    finally:
        ps.lock_release(lock)
    log.info("stop %s: Escape sent to %s on %s (running=%s, queued=%s)", sid, t.pane, t.machine, was_running, queued_cli)
    if isinstance(s, RelaySession) and s.turn is not None:
        s.turn.interrupted = True
    queued = (1 if queued_cli else 0) + len(waiting)
    deadline = time.monotonic() + CONFIRM_S
    after = screen
    while time.monotonic() < deadline:
        await asyncio.sleep(STEP_S)
        after = await t.tmux.capture(t.pane) or after
        if marks(after) > before or b"[Request interrupted" in _transcript_tail(path, offset) \
                or (was_running and not pane_running(after) and ps.prompt_state(after) != "none" and not queued_cli):
            stopped(m, sid, s, running, escaped_at)
            return {"outcome": "stopped", "stopped": True, "queued": queued,
                    "message": "Stopped." + queued_words(queued)}
    if not was_running and not pane_running(after):
        # The CLI listed it busy, yet no turn was on screen and none stopped: background work
        # (a shell, a subagent) that Escape does not end.
        return {"outcome": "not_running", "stopped": False,
                "message": "No turn was running; background work, if any, keeps going."}
    return {"outcome": "not_confirmed", "stopped": False,
            "message": "Escape was pressed, but it still shows as working."}


async def stop_hosted(m, s) -> dict:
    """A session the bridge runs through the SDK: its own interrupt."""
    t = s.turn
    if not s.attached or not s.client or t is None:
        return {"outcome": "not_running", "stopped": False, "message": "Nothing was running."}
    queued = s.queue.qsize()
    t.interrupted = True
    try:
        await asyncio.wait_for(s.client.interrupt(), timeout=SDK_INTERRUPT_S)
    except Exception as e:  # noqa: BLE001
        log.warning("stop %s: SDK interrupt failed: %r", s.session_id, e)
        return {"outcome": "not_confirmed", "stopped": False, "message": "Could not stop it: the interrupt failed."}
    try:
        await asyncio.wait_for(t.done.wait(), timeout=CONFIRM_S)
    except asyncio.TimeoutError:
        return {"outcome": "not_confirmed", "stopped": False,
                "message": "The interrupt was sent, but it still shows as working."}
    return {"outcome": "stopped", "stopped": True, "queued": queued, "message": "Stopped." + queued_words(queued)}


async def stop(m, sid: str) -> dict:
    sid = m.resolve(sid)
    lock = _busy.setdefault(sid, asyncio.Lock())
    if lock.locked():
        raise Refused(409, "It is being stopped already.", code="in_progress")
    async with lock:
        s = m.sessions.get(sid)
        if s is not None and not isinstance(s, RelaySession):
            out = await stop_hosted(m, s)
            return {"session_id": sid, "name": getattr(s, "name", None), "how": "sdk", **out}
        t = await ppm.locate(m, sid)
        out = await stop_pane(m, t)
        return {"session_id": t.sid, "name": t.name, "machine": t.machine, "how": "escape", **out}


# --------------------------------------------------------------------------
# Route
# --------------------------------------------------------------------------
router = APIRouter()


class StopReq(BaseModel):
    by: str | None = None


@router.post("/api/sessions/{sid}/stop")
async def stop_route(sid: str, request: Request, req: StopReq | None = None):
    m = request.app.state.mgr
    dev = devices.require_device(request) if getattr(request.app.state, "devices", None) else None
    who = {"id": dev["id"], "name": dev["name"]} if dev else None
    by = str((req.by if req else None) or "")[:80] or None
    row = {"kind": "stop_task", "session": sid, "device": who, "by": by}
    key = (dev or {}).get("id") or by or "app"
    if not ppm.limiter(request).ok(f"stop:{key}"):
        ppm.log_action({**row, "outcome": "rate_limited"})
        return JSONResponse(status_code=429, content={"detail": "Too many stops; wait a minute.", "code": "rate"})
    try:
        out = await stop(m, sid)
    except Refused as e:
        ppm.log_action({**row, "outcome": e.extra.get("code") or "refused", "detail": e.detail})
        return JSONResponse(status_code=e.status, content={"detail": e.detail, "message": e.detail,
                                                           "stopped": False, **e.extra})
    except RuntimeError as e:  # tmux could not send the key
        ppm.log_action({**row, "outcome": "error", "detail": str(e)[:200]})
        return JSONResponse(status_code=502, content={"detail": "Could not reach its terminal. Nothing was pressed.",
                                                      "code": "unreachable", "stopped": False})
    ppm.log_action({**row, "session": out["session_id"], "name": out.get("name"), "machine": out.get("machine"),
                    "outcome": out["outcome"], "queued": out.get("queued")})
    if out["stopped"]:
        m.broadcast(out["session_id"], {"type": "stopped", "session_id": out["session_id"], "by": by or "app"})
    return out
