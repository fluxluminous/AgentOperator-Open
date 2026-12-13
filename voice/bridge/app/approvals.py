"""Fleet approvals answered in the app (phone or desktop), next to the Mac's dialog.

fleet.py `_ask_approval` registers each request here with a per-request nonce it keeps only
in memory (we keep only its sha256), then long-polls /wait with that nonce while its macOS
dialog is also open. Whichever answers first wins:
  - a paired device taps Allow or Deny (POST /answer with "Authorization: Device <token>"),
    fleet's /wait returns the decision and fleet closes the dialog; or
  - the dialog is clicked (or times out) and fleet posts /resolved, which dismisses the card;
  - or the owner answered by voice through the operator (fleet's self_clear_answer): fleet posts
    /resolved with via "voice". A request with screen false has no dialog at all.
A bridge restart drops the book; fleet notices the 404 on /wait and registers again (same id
and nonce, the time left), so the card comes back.

Rules (do not weaken): only an explicit answer from a paired device counts; nothing is
approved by default or on timeout; an answer to a request that is no longer pending or has
expired is refused with 409; /wait and /resolved need the request's nonce, and a wrong nonce
looks exactly like an unknown id (404). The book is in memory: a bridge restart drops it and
fleet falls back to its dialog alone.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import logging
import time
from typing import Callable

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from .devices import _unpaired, require_device

log = logging.getLogger("fleetvoice.approvals")

MAX_TIMEOUT = 3600      # longest a request may wait
MAX_PENDING = 50        # cap so a flood of registrations cannot grow memory
KEEP_DONE = 600         # resolved records are kept this long so late answers get 409, not 404
OUTCOMES = ("allow", "deny", "no_answer", "error")


def _sha(s: str) -> str:
    return hashlib.sha256(s.encode()).hexdigest()


class ApprovalBook:
    def __init__(self, broadcast: Callable[[dict], object] | None = None,
                 clock: Callable[[], float] = time.monotonic):
        self.broadcast = broadcast or (lambda ev: None)
        self.clock = clock
        self.records: dict[str, dict] = {}

    # -- helpers ---------------------------------------------------------------------
    def _emit(self, ev: dict) -> None:
        try:
            self.broadcast(ev)
        except Exception:
            log.exception("approval broadcast failed")

    def public(self, r: dict) -> dict:
        out = {k: r[k] for k in ("id", "kind", "title", "question", "machine", "requested_by",
                                 "timeout", "created", "state", "screen")}
        out["remaining"] = max(0, round(r["expires"] - self.clock(), 1))
        if r["state"] != "pending":
            out.update(outcome=r.get("outcome"), via=r.get("via"), device=r.get("device"))
        return out

    def _resolved_event(self, r: dict) -> dict:
        return {"type": "approval_resolved", "id": r["id"], "outcome": r.get("outcome"),
                "via": r.get("via"), "device": r.get("device"), "machine": r["machine"]}

    def sweep(self) -> None:
        now = self.clock()
        for r in list(self.records.values()):
            if r["state"] == "pending" and now >= r["expires"]:
                r.update(state="expired", outcome="no_answer", via="expired")
                r["event"].set()
                self._emit(self._resolved_event(r))
            if r["state"] != "pending" and now >= r["expires"] + KEEP_DONE:
                del self.records[r["id"]]

    def _with_nonce(self, aid: str, nonce: str | None) -> dict | None:
        r = self.records.get(aid)
        if not r or not nonce or not hmac.compare_digest(r["nonce_sha256"], _sha(nonce)):
            return None
        return r

    # -- fleet side ------------------------------------------------------------------
    def register(self, aid: str, nonce: str, kind: str, title: str, question: str,
                 machine: str, requested_by: str, timeout: int, screen: bool = True) -> dict:
        self.sweep()
        if aid in self.records:
            raise KeyError("an approval with this id already exists")
        if sum(1 for r in self.records.values() if r["state"] == "pending") >= MAX_PENDING:
            raise OverflowError("too many approvals waiting")
        timeout = max(10, min(int(timeout), MAX_TIMEOUT))
        from . import shownnames  # the card names agents as he knows them, whatever Mac asked (Dec 12)
        title, question = shownnames.shown(title, "approval"), shownnames.shown(question, "approval")
        r = {"id": aid, "nonce_sha256": _sha(nonce), "kind": kind, "title": title or question[:80],
             "question": question, "machine": machine, "requested_by": requested_by,
             "timeout": timeout, "created": time.time(), "expires": self.clock() + timeout,
             "screen": bool(screen),  # False: no dialog on any Mac (app card only)
             "state": "pending", "event": asyncio.Event()}
        self.records[aid] = r
        log.info("approval %s registered: %s on %s", aid, kind, machine)
        self._emit({"type": "approval", **self.public(r)})
        return self.public(r)

    async def wait(self, aid: str, nonce: str | None, timeout: float) -> dict | None:
        """For fleet: the answer, or {"state": "pending"} after timeout. None for an unknown
        id or a wrong nonce (the caller answers both with the same 404)."""
        self.sweep()
        r = self._with_nonce(aid, nonce)
        if r is None:
            return None
        if r["state"] == "pending":
            left = max(0.0, min(float(timeout), 30.0, r["expires"] - self.clock()))
            try:
                await asyncio.wait_for(r["event"].wait(), timeout=left)
            except asyncio.TimeoutError:
                pass
            self.sweep()
        if r["state"] == "answered":
            return {"state": "answered", "decision": r["outcome"], "device": r.get("device")}
        return {"state": r["state"]}

    def resolved(self, aid: str, nonce: str | None, outcome: str, via: str,
                 device: dict | None = None) -> dict | None:
        """Fleet says how it ended (dialog click, timeout, or the app answer it accepted).
        Fleet decides the outcome, so a differing earlier state is corrected and rebroadcast."""
        r = self._with_nonce(aid, nonce)
        if r is None:
            return None
        if outcome not in OUTCOMES:
            outcome = "error"
        via = via if via in ("dialog", "app", "voice", "timeout", "error") else "dialog"
        # Fleet confirming what was already broadcast (usually the app answer) is quiet.
        changed = r["state"] == "pending" or (r.get("outcome"), r.get("via")) != (outcome, via)
        r.update(state="resolved", outcome=outcome, via=via)
        if device is not None and via == "app":
            r["device"] = device
        elif via != "app":
            r["device"] = None
        r["event"].set()
        if changed:
            self._emit(self._resolved_event(r))
        return self.public(r)

    def cancel(self, match: Callable[[dict], bool]) -> int:
        """The asker withdrew (a phone gave up on its own pairing request): pending requests
        that match end as no answer, and every device drops the card."""
        n = 0
        for r in self.records.values():
            if r["state"] == "pending" and match(r):
                r.update(state="resolved", outcome="no_answer", via="cancelled", device=None)
                r["event"].set()
                self._emit(self._resolved_event(r))
                n += 1
        return n

    # -- app side --------------------------------------------------------------------
    def pending(self) -> list[dict]:
        self.sweep()
        return [self.public(r) for r in self.records.values() if r["state"] == "pending"]

    def answer(self, aid: str, decision: str, device: dict) -> dict:
        """A paired device's tap. First answer wins; raises LookupError (404) or
        RuntimeError (409, no longer pending or expired)."""
        self.sweep()
        r = self.records.get(aid)
        if r is None:
            raise LookupError("no such approval")
        if r["state"] != "pending" or self.clock() >= r["expires"]:
            raise RuntimeError("this approval is no longer waiting for an answer")
        dev = {"id": device.get("id"), "name": device.get("name")}
        r.update(state="answered", outcome=decision, via="app", device=dev)
        r["event"].set()
        log.info("approval %s answered %s by device %s", aid, decision, dev["id"])
        self._emit(self._resolved_event(r))
        return self.public(r)


router = APIRouter()


def _book(request: Request) -> ApprovalBook:
    return request.app.state.approvals


def _nope() -> JSONResponse:
    return JSONResponse(status_code=404, content={"detail": "no such approval"})


class RegisterReq(BaseModel):
    id: str = Field(min_length=8, max_length=64, pattern=r"^[A-Za-z0-9-]+$")
    nonce: str = Field(min_length=32, max_length=256)
    kind: str = Field(default="approval", max_length=40)
    title: str = Field(default="", max_length=200)
    question: str = Field(min_length=1, max_length=1000)
    machine: str = Field(default="", max_length=64)
    requested_by: str = Field(default="", max_length=120)
    timeout: int = 300
    screen: bool = True   # an older fleet always opened a dialog too


class ResolvedReq(BaseModel):
    outcome: str
    via: str = "dialog"
    device: dict | None = None


class AnswerReq(BaseModel):
    decision: str


@router.get("/api/approvals")
async def approvals_list(request: Request):
    """Requests waiting for an answer. Anyone can see them; only paired devices answer."""
    return JSONResponse({"approvals": _book(request).pending()}, headers={"Cache-Control": "no-store"})


@router.post("/api/approvals/register", status_code=201)
async def approvals_register(req: RegisterReq, request: Request):
    try:
        return _book(request).register(req.id, req.nonce, req.kind, req.title, req.question,
                                       req.machine, req.requested_by, req.timeout, req.screen)
    except KeyError as e:
        return JSONResponse(status_code=409, content={"detail": str(e).strip("'")})
    except OverflowError as e:
        return JSONResponse(status_code=429, content={"detail": str(e)})


@router.get("/api/approvals/{aid}/wait")
async def approvals_wait(aid: str, request: Request, timeout: float = 25):
    out = await _book(request).wait(aid, request.headers.get("x-approval-nonce"), timeout)
    return _nope() if out is None else out


@router.post("/api/approvals/{aid}/resolved")
async def approvals_resolved(aid: str, req: ResolvedReq, request: Request):
    dev = req.device if isinstance(req.device, dict) else None
    if dev is not None:
        dev = {"id": str(dev.get("id", ""))[:32], "name": str(dev.get("name", ""))[:40]}
    out = _book(request).resolved(aid, request.headers.get("x-approval-nonce"),
                                  req.outcome, req.via, dev)
    return _nope() if out is None else out


@router.post("/api/approvals/{aid}/answer")
async def approvals_answer(aid: str, req: AnswerReq, request: Request):
    me = require_device(request)
    if not me:
        return _unpaired()
    if req.decision not in ("allow", "deny"):
        return JSONResponse(status_code=422, content={"detail": "decision must be allow or deny"})
    try:
        return _book(request).answer(aid, req.decision, me)
    except LookupError:
        return _nope()
    except RuntimeError as e:
        return JSONResponse(status_code=409, content={"detail": str(e)})
