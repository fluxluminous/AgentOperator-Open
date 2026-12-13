"""Agent switches: an agent puts the owner "on the line" with another session (2026-11-27).

The fleet tool switch_app_session (fleet/apptools.py) posts here; the page on his device
switches the session it views and talks to, as a blind switch with by "agent" (the agent's
name is said, its waiting replies are not auto-played; voice/web/agentswitch.js).

    POST /api/switch             {session_id, device?, by, name?, machine?, open?}

open "needs" (A18, 2026-12-06; F-048): the same command opens that session's Needs you card on
his phone instead of switching to the session (fleet tool open_needs_you: when the operator tells
him an agent needs him). The owner, Dec 5, 5:52 PM, asked [the owner's words, omitted]
: "Yes."
    GET  /api/switch/pending     ?device=<id>        a page that woke asks for its command
    POST /api/switch/claim/{id}  {device}            the page applies it: once, while fresh

Delivery: at once to every page over the session stream it already holds (event
"switch_session", broadcast_all); only the page of the named device acts. A page that was
frozen (app in the background, phone locked) asks GET /api/switch/pending when it is visible
again. A command lives TTL_S seconds; one per device (a newer one replaces it); the claim is
the single gate, so it is applied at most once and never after it expired. The POST waits up
to WAIT_S for the claim, so the tool can say whether it was applied.

A bare wake from the phone's own Push to Talk (2026-12-09, the owner: [the owner's words, omitted]
; proxy.ptt_bare_wake): the
phone records and sends a locked or background press itself, to the agent it was set to, and
only the page can change that agent. So the bridge queues a command here with wake "phone" and
from (the phone's agent), living WAKE_TTL_S, and until the page has it, the bridge sends that
phone's later presses (from the same agent) to the new one (wake_for). This pending command is
the one record of "he switched while away": claimed (the page switched; it then sets the phone's
agent itself), replaced (a newer switch), or overtaken by his own switch on that page (viewed),
it is gone, and the phone's presses go where the phone sends them again.

Arrival note (2026-12-10, the owner by voice: [the owner's words, omitted]

): a switch_app_session switch
carries tell {by, topic}. When the page claims it (he has landed, at once or later from a locked
phone), the bridge wakes the target on its own Mac with ARRIVAL (a "[live handoff]" note like
hand_to's brief, with no return rules: this is no handoff) and it greets him in one spoken line
([attention] on top, so the reply is not quiet). Not sent (SwitchBook.should_tell): when the
target holds the live handoff (hand_to already briefed it), when its turn runs answering words of
his (he spoke to it after its last reply), or when it was told in the last TELL_DEDUPE_S. A switch
he made himself never carries tell. The POST waits for the wake when the switch applied within
WAIT_S and answers told {status, why?}, so the agent that moved him can say plainly that the
target was not reached; a later claim wakes it in the background and, when that fails, wakes the
agent that moved him with NOT_REACHED so it can tell him.
"""

from __future__ import annotations

import asyncio
import logging
import re
import secrets
import time
from pathlib import Path
from typing import Callable

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

log = logging.getLogger("fleetvoice.appswitch")
router = APIRouter()

TTL_S = 60.0
WAKE_TTL_S = 24 * 3600.0  # a switch he made himself while away waits for the page as long as this
WAIT_S = 3.0
TELL_DEDUPE_S = 120.0     # one arrival note per target in this long (two switches, one greeting)
TELL_WAIT_S = 25.0        # the POST waits this long for the arrival wake (ssh to another Mac)
ANSWERING_S = 30 * 60.0   # his words newer than this, with its turn running: it is answering him
ARRIVAL = ("[live handoff] {user} has just been switched over to you by {by}{why}, live by voice. Everything you "
           "write is spoken to him in your own voice. Put the line [attention] alone at the top of your reply, then "
           "greet him in one short spoken sentence: who you are and what you have for him, or carry on with what you "
           "owe him; if you have nothing, ask what he needs. Then stop and wait for him.")
NOT_REACHED = ("[live handoff] You switched {user} over to {to}, but {to} could not be woken when he landed there "
               "({why}), so he may be on a silent session. Put the line [attention] alone at the top of your reply "
               "and tell him so in one short sentence.")
OPEN_KINDS = {"needs"}  # what a command opens instead of switching (the Needs you card)
_DEV = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")


def _clip(v, n: int) -> str:
    return re.sub(r"[\x00-\x1f\x7f]", "", str(v or ""))[:n]


class SwitchBook:
    """Pending switch commands, one per device."""

    def __init__(self, broadcast: Callable[[dict], int], active_device: Callable[[], dict] = lambda: {},
                 ttl: float = TTL_S, wait: float = WAIT_S, clock: Callable[[], float] = time.monotonic):
        self.broadcast, self.active_device, self.ttl, self.wait, self.clock = broadcast, active_device, ttl, wait, clock
        self.pending: dict[str, dict] = {}   # device -> {cmd, born}
        self.waiting: dict[str, asyncio.Future] = {}
        self.claimed: dict[str, float] = {}  # command id -> when claimed (the last 50; livehandoff's late arrival)
        self.told: dict[str, float] = {}     # session id -> when its last arrival note went (time.time)
        self.telling: dict[str, asyncio.Task] = {}  # command id -> its arrival wake, for the waiting POST

    def _fresh(self, device: str) -> dict | None:
        rec = self.pending.get(device)
        if rec and self.clock() - rec["born"] >= rec.get("ttl", self.ttl):
            self.pending.pop(device, None)
            log.info("switch %s to %s for %s expired unclaimed", rec["cmd"]["id"], rec["cmd"]["session_id"], device)
            return None
        return rec

    def _event(self, rec: dict) -> dict:
        left = max(0, round((rec.get("ttl", self.ttl) - (self.clock() - rec["born"])) * 1000))
        return {"type": "switch_session", **rec["cmd"], "ttl_ms": left}

    def post(self, sid: str, device: str = "", by: str = "", name: str = "", machine: str = "",
             handoff: str = "", open: str = "", wake: str = "", from_sid: str = "", goto: str = "",
             tell: dict | None = None) -> tuple[int, dict]:
        """handoff: the live handoff this switch starts or ends (livehandoff.py); the page then
        waits for a gap in speech before it switches, so a last line is not cut.
        wake: "phone", his own bare wake on a press the phone sent itself (proxy.ptt_bare_wake;
        never from the HTTP route): from is the phone's agent, goto the "go to"/"show" word if
        it was one; it lives WAKE_TTL_S and the page applies it as his own wake switch.
        tell {by:{session_id,name,machine}, topic}: an agent moved him (switch_app_session); the
        target gets the arrival note when the page claims it. Ignored with open, wake or handoff."""
        sid = _clip(sid, 128).strip()
        if not sid:
            return 400, {"ok": False, "code": "bad_args", "detail": "session_id is needed"}
        dev = str(device or "").strip()
        if not dev:
            dev = str((self.active_device() or {}).get("id") or "")
            if not dev:
                return 409, {"ok": False, "code": "no_device", "detail": "no device is in use right now: name one"}
        if not _DEV.match(dev):
            return 400, {"ok": False, "code": "bad_args", "detail": "bad device id"}
        old = self._fresh(dev)
        cmd = {"id": secrets.token_hex(8), "session_id": sid, "device": dev, "by": _clip(by, 80) or "agent",
               "name": _clip(name, 80), "machine": _clip(machine, 40)}
        if handoff:
            cmd["handoff"] = _clip(handoff, 40)
        if wake:
            cmd.update(wake=_clip(wake, 16), said_at=int(time.time() * 1000))
            if from_sid:
                cmd["from"] = _clip(from_sid, 128)
            if goto:
                cmd["goto"] = _clip(goto, 16)
        if open:
            if open not in OPEN_KINDS:
                return 400, {"ok": False, "code": "bad_args", "detail": f"open is one of {', '.join(sorted(OPEN_KINDS))}"}
            cmd["open"] = open
        rec = {"cmd": cmd, "born": self.clock(), **({"ttl": WAKE_TTL_S} if wake else {})}
        if isinstance(tell, dict) and not open and not wake and not handoff:
            by = tell.get("by") if isinstance(tell.get("by"), dict) else {}
            rec["tell"] = {"by": {k: _clip(by.get(k), 128 if k == "session_id" else 80)
                                  for k in ("session_id", "name", "machine")},
                           "topic": _clip(tell.get("topic"), 160).strip()}
        self.pending[dev] = rec
        n = self.broadcast(self._event(rec))
        log.info("switch %s to %s (%s) for %s by %s%s: %d pages%s", cmd["id"], sid, cmd["name"] or "-", dev, cmd["by"],
                 f", open {open}" if open else "", n or 0, f", replaces {old['cmd']['id']}" if old else "")
        return 200, {"ok": True, "id": cmd["id"], "device": dev, "pages": n or 0, "replaced": bool(old),
                     "expires_in_s": round(rec.get("ttl", self.ttl))}

    async def post_and_wait(self, **kw) -> tuple[int, dict]:
        code, out = self.post(**kw)
        if code != 200:
            return code, out
        fut = asyncio.get_running_loop().create_future()
        self.waiting[out["id"]] = fut
        try:
            if out["pages"]:
                await asyncio.wait_for(fut, self.wait)
        except asyncio.TimeoutError:
            pass
        finally:
            self.waiting.pop(out["id"], None)
        out["applied"] = fut.done() and not fut.cancelled()  # wait_for cancels it on a timeout: not applied
        return code, out

    def pending_for(self, device: str) -> dict | None:
        rec = self._fresh(str(device or ""))
        return self._event(rec) if rec else None

    def wake_for(self, sid: str) -> dict | None:
        """The pending phone wake switch away from the phone's agent sid (the newest), else None:
        the phone still sends to sid, he is on cmd["session_id"]."""
        best = None
        for dev in list(self.pending):
            rec = self._fresh(dev)
            if rec and rec["cmd"].get("wake") and rec["cmd"].get("from") == sid and (best is None or rec["born"] > best["born"]):
                best = rec
        return best["cmd"] if best else None

    def drop_wake(self, sid: str, why: str) -> list[dict]:
        """Forget the pending phone wake switches away from sid (he said its name again)."""
        gone = []
        for dev in list(self.pending):
            rec = self._fresh(dev)
            if rec and rec["cmd"].get("wake") and rec["cmd"].get("from") == sid:
                self.pending.pop(dev, None)
                gone.append(rec["cmd"])
                log.info("switch %s to %s for %s dropped: %s", rec["cmd"]["id"], rec["cmd"]["session_id"], dev, why)
        return gone

    def viewed(self, device: str, sid: str) -> bool:
        """The page of device now shows sid (POST /api/handoff/view, each switch). A phone wake
        switch still pending for it is over when the page shows another agent than the phone's
        old one: it caught up (the new agent) or he switched by hand, and his own switch wins.
        True when one was dropped."""
        rec = self._fresh(str(device or ""))
        if not rec or not rec["cmd"].get("wake") or not sid or sid == rec["cmd"].get("from"):
            return False
        self.pending.pop(device, None)
        log.info("switch %s to %s for %s over: the page shows %s (%s)", rec["cmd"]["id"], rec["cmd"]["session_id"], device,
                 sid, "caught up" if sid == rec["cmd"]["session_id"] else "his own switch")
        return True

    def claim(self, cid: str, device: str) -> bool:
        """True once, for the device's current command while it is fresh."""
        return self.claim_rec(cid, device) is not None

    def claim_rec(self, cid: str, device: str) -> dict | None:
        """claim, answering the claimed record (its command and tell), else None."""
        rec = self._fresh(str(device or ""))
        if not rec or rec["cmd"]["id"] != cid:
            return None
        self.pending.pop(device, None)
        self.claimed[cid] = self.clock()
        while len(self.claimed) > 50:
            self.claimed.pop(next(iter(self.claimed)))
        fut = self.waiting.get(cid)
        if fut and not fut.done():
            fut.set_result(True)
        log.info("switch %s to %s applied on %s", cid, rec["cmd"]["session_id"], device)
        return rec

    def should_tell(self, sid: str, working: bool = False, last_talk: float | None = None,
                    last_reply: float | None = None, holds_handoff: bool = False, now: float | None = None) -> str:
        """"" to send the arrival note to sid now, else why not: "handoff" (it holds the live
        handoff: hand_to briefed it), "answering" (its turn runs and he spoke to it after its last
        reply, recently), "told" (an arrival note went in the last TELL_DEDUPE_S). Times: time.time()."""
        now = time.time() if now is None else now
        if holds_handoff:
            return "handoff"
        if working and last_talk and now - last_talk < ANSWERING_S and (not last_reply or last_talk > last_reply):
            return "answering"
        at = self.told.get(sid)
        if at and now - at < TELL_DEDUPE_S:
            return "told"
        return ""

    def mark_told(self, sid: str, now: float | None = None) -> None:
        self.told.pop(sid, None)
        self.told[sid] = time.time() if now is None else now
        while len(self.told) > 50:
            self.told.pop(next(iter(self.told)))


def wire(app, broadcast: Callable[[dict], int], active_device: Callable[[], dict]) -> SwitchBook:
    app.state.switches = SwitchBook(broadcast, active_device)
    return app.state.switches


def _book(request: Request) -> SwitchBook:
    return request.app.state.switches


async def _body(request: Request) -> dict:
    try:
        b = await request.json()
    except ValueError:
        b = {}
    return b if isinstance(b, dict) else {}


def _landed(out) -> bool:
    """A wake reached a live turn now (as fleet/livehandoff.py landed): typed into its pane, queued
    by its CLI mid-turn, or a headless resume; not only its inbox."""
    if not isinstance(out, dict) or out.get("error"):
        return False
    if out.get("mode") == "resume":
        return True
    if out.get("mode") == "tmux":
        return out.get("delivered") is not False
    st = (out.get("wake") or {}).get("status") if isinstance(out.get("wake"), dict) else None
    return st in ("woken", "queued_busy")


async def _wake(app, who: dict, text: str, label: str = "live-handoff") -> dict:
    """fleet.py wake on the session's own Mac (as livehandoff._fleet): its JSON answer, or {error}."""
    from . import newagent
    m = app.state.mgr
    run = getattr(app.state, "fleet_exec", None) or newagent.fleet_exec
    machine = who.get("machine") or ""
    target = None
    if machine and machine != m.machine:
        target = m.hosts_loader().get(machine)
        if not target:
            return {"error": f"unknown Mac {machine}"}
    try:
        rc, out = await run(target, machine or m.machine, ["wake", who["session_id"], text, label], 60)
    except Exception as e:  # noqa: BLE001
        rc, out = 1, type(e).__name__
    return newagent._parse(rc, out, machine or m.machine)


def _user(app) -> str:
    from .settings import SCHEMA, SettingsStore
    try:
        v = SettingsStore(Path(app.state.mgr.config_dir) / "settings.json").value("userName")
    except Exception:  # noqa: BLE001
        v = None
    return str(v or SCHEMA["userName"]["default"])


def _why_not(app, sid: str) -> str:
    """SwitchBook.should_tell with what the bridge knows of sid now (livehandoff's book)."""
    from . import livehandoff
    hb = livehandoff.book_for(app)
    cur = hb.current()
    holds = bool(cur and (cur.get("to") or {}).get("session_id") == sid)
    talk = (hb.talks.get(sid) or {}).get("at")
    reply = (hb.replies.get(sid) or {}).get("at")
    return app.state.switches.should_tell(sid, working=livehandoff.holder_working(app, sid), last_talk=talk,
                                          last_reply=reply, holds_handoff=holds)


async def tell_arrival(app, cmd: dict, tell: dict, late: bool = False) -> dict:
    """He landed on cmd's session after an agent switched him: wake it with ARRIVAL unless
    should_tell says not. {status: told | not_reached | skipped, why?}. late (claimed after the
    POST answered): a failure wakes the agent that moved him with NOT_REACHED."""
    sid = cmd["session_id"]
    to = {"session_id": sid, "name": cmd.get("name") or "", "machine": cmd.get("machine") or ""}
    label = to["name"] or sid[:8]
    try:
        why = _why_not(app, sid)
    except Exception as e:  # noqa: BLE001  unknown state: tell (a spare greeting beats a silent agent)
        log.warning("switch %s: arrival check failed: %r", cmd.get("id"), e)
        why = ""
    if why:
        log.info("switch %s to %s: no arrival note (%s)", cmd.get("id"), label, why)
        return {"status": "skipped", "why": why}
    book = app.state.switches
    book.mark_told(sid)
    user = _user(app)
    topic = tell.get("topic") or ""
    out = await _wake(app, to, ARRIVAL.format(user=user, by=(tell.get("by") or {}).get("name") or "another agent",
                                              why=f", about: {topic}" if topic else ""))
    if _landed(out):
        log.info("switch %s to %s: arrival note sent", cmd.get("id"), label)
        return {"status": "told"}
    st = (out.get("wake") or {}).get("status") if isinstance(out.get("wake"), dict) else None
    reason = str(out.get("error") or st or "it did not take a turn")[:120]
    book.told.pop(sid, None)
    log.info("switch %s to %s: arrival note not reached (%s)", cmd.get("id"), label, reason)
    mover = tell.get("by") or {}
    if late and mover.get("session_id"):
        await _wake(app, mover, NOT_REACHED.format(user=user, to=to["name"] or "that session", why=reason))
    return {"status": "not_reached", "why": reason}


@router.post("/api/switch")
async def switch_post(request: Request):
    b = await _body(request)
    tell = b.get("tell") if isinstance(b.get("tell"), dict) and not b.get("open") else None
    book = _book(request)
    code, out = await book.post_and_wait(sid=b.get("session_id"), device=b.get("device") or "",
                                         by=b.get("by") or "", name=b.get("name") or "",
                                         machine=b.get("machine") or "", open=str(b.get("open") or ""), tell=tell)
    if code == 200 and tell is not None:
        task = book.telling.pop(out.get("id") or "", None)
        if out.get("applied") and task is not None:
            try:
                out["told"] = await asyncio.wait_for(asyncio.shield(task), TELL_WAIT_S)
            except asyncio.TimeoutError:
                out["told"] = {"status": "pending", "why": "the wake is still on its way"}
        elif not out.get("applied"):
            out["told"] = {"status": "on_arrival"}
    return JSONResponse(status_code=code, content=out)


@router.get("/api/switch/pending")
async def switch_pending(request: Request):
    return {"command": _book(request).pending_for(request.query_params.get("device") or "")}


@router.post("/api/switch/claim/{cid}")
async def switch_claim(cid: str, request: Request):
    b = await _body(request)
    book = _book(request)
    waited = cid in book.waiting  # the agent's POST still waits for this claim: it reads the result
    rec = book.claim_rec(cid, str(b.get("device") or ""))
    if rec and rec.get("tell"):
        task = asyncio.get_running_loop().create_task(tell_arrival(request.app, rec["cmd"], rec["tell"],
                                                                   late=not waited))
        if waited:
            book.telling[cid] = task
        else:
            _keep(task)
    return {"ok": rec is not None}


_tasks: set = set()


def _keep(task) -> None:
    """Hold a background arrival wake until it is done (the loop keeps only weak references)."""
    _tasks.add(task)
    task.add_done_callback(_tasks.discard)
