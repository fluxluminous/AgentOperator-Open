"""Agent switches: an agent puts the owner "on the line" with another session.

The fleet tool switch_app_session (fleet/apptools.py) posts here; the page on the user's device
switches the session it views and talks to, as a blind switch with by "agent" (the agent's
name is said, its waiting replies are not auto-played; voice/web/agentswitch.js).

    POST /api/switch             {session_id, device?, by, name?, machine?}
    GET  /api/switch/pending     ?device=<id>        a page that woke asks for its command
    POST /api/switch/claim/{id}  {device}            the page applies it: once, while fresh

Delivery: at once to every page over the session stream it already holds (event
"switch_session", broadcast_all); only the page of the named device acts. A page that was
frozen (app in the background, phone locked) asks GET /api/switch/pending when it is visible
again. A command lives TTL_S seconds; one per device (a newer one replaces it); the claim is
the single gate, so it is applied at most once and never after it expired. The POST waits up
to WAIT_S for the claim, so the tool can say whether it was applied.
"""

from __future__ import annotations

import asyncio
import logging
import re
import secrets
import time
from typing import Callable

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

log = logging.getLogger("fleetvoice.appswitch")
router = APIRouter()

TTL_S = 60.0
WAIT_S = 3.0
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

    def _fresh(self, device: str) -> dict | None:
        rec = self.pending.get(device)
        if rec and self.clock() - rec["born"] >= self.ttl:
            self.pending.pop(device, None)
            log.info("switch %s to %s for %s expired unclaimed", rec["cmd"]["id"], rec["cmd"]["session_id"], device)
            return None
        return rec

    def _event(self, rec: dict) -> dict:
        left = max(0, round((self.ttl - (self.clock() - rec["born"])) * 1000))
        return {"type": "switch_session", **rec["cmd"], "ttl_ms": left}

    def post(self, sid: str, device: str = "", by: str = "", name: str = "", machine: str = "",
             handoff: str = "") -> tuple[int, dict]:
        """handoff: the live handoff this switch starts or ends (livehandoff.py); the page then
        waits for a gap in speech before it switches, so a last line is not cut."""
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
        rec = {"cmd": cmd, "born": self.clock()}
        self.pending[dev] = rec
        n = self.broadcast(self._event(rec))
        log.info("switch %s to %s (%s) for %s by %s: %d pages%s", cmd["id"], sid, cmd["name"] or "-", dev, cmd["by"],
                 n or 0, f", replaces {old['cmd']['id']}" if old else "")
        return 200, {"ok": True, "id": cmd["id"], "device": dev, "pages": n or 0, "replaced": bool(old),
                     "expires_in_s": round(self.ttl)}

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

    def claim(self, cid: str, device: str) -> bool:
        """True once, for the device's current command while it is fresh."""
        rec = self._fresh(str(device or ""))
        if not rec or rec["cmd"]["id"] != cid:
            return False
        self.pending.pop(device, None)
        self.claimed[cid] = self.clock()
        while len(self.claimed) > 50:
            self.claimed.pop(next(iter(self.claimed)))
        fut = self.waiting.get(cid)
        if fut and not fut.done():
            fut.set_result(True)
        log.info("switch %s to %s applied on %s", cid, rec["cmd"]["session_id"], device)
        return True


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


@router.post("/api/switch")
async def switch_post(request: Request):
    b = await _body(request)
    code, out = await _book(request).post_and_wait(sid=b.get("session_id"), device=b.get("device") or "",
                                                   by=b.get("by") or "", name=b.get("name") or "",
                                                   machine=b.get("machine") or "")
    return JSONResponse(status_code=code, content=out)


@router.get("/api/switch/pending")
async def switch_pending(request: Request):
    return {"command": _book(request).pending_for(request.query_params.get("device") or "")}


@router.post("/api/switch/claim/{cid}")
async def switch_claim(cid: str, request: Request):
    b = await _body(request)
    return {"ok": _book(request).claim(cid, str(b.get("device") or ""))}
