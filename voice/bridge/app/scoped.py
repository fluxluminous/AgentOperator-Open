"""Scoped clients: a second app of the owner's chatting with one agent, and nothing else.

First (and only) user: CompanionApp, the FitBot iPhone app (2026-11-23). It talks to the
fitbot persona's session through four routes and nothing more:

  GET  /api/client/session                         which session is my persona now
  POST /api/client/sessions/{sid}/send             send a message to it
  GET  /api/client/sessions/{sid}/transcript       its history
  WS   /api/client/sessions/{sid}/stream           its live events (filtered)

Credential: "Authorization: Client <token>". Any request that carries one is held to the
routes above by ScopedClientGate (every other path answers 403, before routing), and each
route checks the session against the client's personas (another session: 403). The session
follows the persona: the fleet registry (personas.json) names its current session, and
SessionManager.resolve follows a /clear or compaction rebind, so an old id still reaches it.

Minting is a human gate, the device pairing flow (devices.Pairing) with a fixed scope: the app
asks (POST /api/client/pair {"client": "companionapp"}), the owner sees "CompanionApp wants to chat
with FitBot, code NNNN" as a fleet approval (the Mac's dialog and the approval card on his
paired Agent Operator devices) and allows it; the app then collects its token once with its
claim secret. The scope comes from CATALOGUE in this file, never from the request, so no caller
can widen it. Paired devices list and remove clients (GET/DELETE /api/clients); a removal
takes effect on the next request and closes open streams at once.

Kept on disk: sha256(token) only (config/scoped_clients.json, 0600, tamper alert as for
devices.json). Tokens travel only in the Authorization header and are never logged. Creation,
use (by route class) and removal are logged (logger and config/scoped_clients_log.jsonl).

Honest floor: the bridge trusts the tailnet. Without this header, a tailnet device reaches every
route as before; a scoped credential adds no power, it only narrows and names its holder.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from pathlib import Path
from typing import Callable

from fastapi import APIRouter, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from . import devices

log = logging.getLogger("fleetvoice.scoped")

# The only clients that can exist, and what each may reach. Adding one is a code change.
CATALOGUE = {
    "companionapp": {"display": "CompanionApp", "personas": ["fitbot"], "persona_display": "FitBot"},
}
MAX_CLIENTS = 8
SEND_PER_MIN = 20
MAX_TEXT = 8000
RECHECK_S = 10.0  # an open stream re-checks its credential and its persona's session this often
LOG_MAX = 2 << 20

SID = r"[A-Za-z0-9_-]{1,100}"
# (method, path) a request carrying a Client credential may use; everything else is 403.
ALLOWED = [
    ("GET", re.compile(r"^/api/client/session$")),
    ("POST", re.compile(rf"^/api/client/sessions/{SID}/send$")),
    ("GET", re.compile(rf"^/api/client/sessions/{SID}/transcript$")),
    ("WS", re.compile(rf"^/api/client/sessions/{SID}/stream$")),
    ("POST", re.compile(r"^/api/client/pair$")),
    ("GET", re.compile(r"^/api/client/pair/[0-9a-f]{1,32}$")),
    ("DELETE", re.compile(r"^/api/client/pair/[0-9a-f]{1,32}$")),
]
# Stream events a client sees: its session's conversation. Never fleet-wide broadcasts
# (approvals, settings, roster, buttons, places, reloads), pane menus or image tokens.
EVENTS = {"turn_start", "turn_open", "delta", "sentence", "turn_end", "interrupted", "compaction",
          "user_message", "status", "delivery", "typed", "rebound", "detached", "stopped", "tool",
          "pong", "error"}


def marker(display: str) -> str:
    """The line after the words of a message a client sent: the agent and the transcript see
    where it came from (the page strips it and labels the bubble, receipts.js viaClient)."""
    return f"[sent from {display}]"


_MARK_RE = re.compile(r"\s*\[sent from ([A-Za-z][A-Za-z0-9 ]{0,30})\]\s*$")


def client_route(method: str, path: str) -> bool:
    return any(m == method and rx.match(path) for m, rx in ALLOWED)


def client_token(headers) -> str | None:
    h = headers.get("authorization") or ""
    if h[:7].lower() == "client ":
        return h[7:].strip() or None
    return None


class ClientStore(devices.DeviceStore):
    """config/scoped_clients.json: [{id, name, client, personas, created, token_sha256}]."""

    def add(self, client: str) -> tuple[dict, str]:  # type: ignore[override]
        cat = CATALOGUE[client]
        self._check_tamper()
        if len(self.devices) >= MAX_CLIENTS:
            raise OverflowError(f"at most {MAX_CLIENTS} connected apps; remove one in Settings first")
        import secrets
        token = secrets.token_urlsafe(32)
        rec = {"id": secrets.token_hex(6), "name": cat["display"], "client": client,
               "personas": list(cat["personas"]), "created": time.time(), "token_sha256": devices._sha(token)}
        self.devices.append(rec)
        self._save()
        return self.public(rec), token

    def public(self, d: dict) -> dict:
        cat = CATALOGUE.get(str(d.get("client")), {})
        # The scope is the stored one cut to the catalogue's: a hand-edited file cannot widen it.
        personas = [p for p in d.get("personas") or [] if p in cat.get("personas", [])]
        return {"id": d.get("id"), "name": d.get("name"), "client": d.get("client"), "personas": personas,
                "persona_display": cat.get("persona_display"), "created": d.get("created"),
                "last_seen": self.last_seen.get(d.get("id"))}

    def verify(self, token: str | None) -> dict | None:
        rec = super().verify(token)
        return rec if rec and rec["client"] in CATALOGUE and rec["personas"] else None


class ClientPairing(devices.Pairing):
    """devices.Pairing with the client's own question. Its name is a CATALOGUE key."""

    async def _run(self, rec: dict) -> None:
        cat = CATALOGUE[rec["name"]]
        who, what = cat["display"], cat["persona_display"]
        title = f"{who} wants to chat with {what}, code {rec['code']}"
        q = (f"{who} wants to chat with {what} (code {rec['code']}). Allow only if you just tapped "
             f"Connect in {who} and it shows the same code. It can send messages to {what} and read "
             f"its replies, nothing else. You can remove it in Settings.")
        try:
            res = await self.ask("pair_client", title, q, f"client:{rec['name']}", devices.PAIR_TIMEOUT)
            outcome = res.get("outcome") if isinstance(res, dict) else None
        except Exception as e:  # never approve on a failure
            log.exception("client pairing approval failed")
            outcome, res = "error", {"detail": str(e)[:200]}
        if rec["state"] != "pending":
            return
        rec["state"] = "approved" if outcome == "allow" else (outcome if outcome in ("deny", "no_answer") else "error")
        rec["detail"] = str((res or {}).get("detail", ""))[:200]
        rec["drop_at"] = time.monotonic() + devices.PAIR_CLAIM_WINDOW


class Clients:
    """Everything the routes share: the store, pairing, open streams, the send rate and the log."""

    def __init__(self, config_dir: Path, ask, on_tamper: Callable[[str], None] | None = None,
                 on_cancel: Callable[[dict], object] | None = None, machine: str = ""):
        self.config_dir = Path(config_dir)
        tamper = on_tamper or (lambda msg: None)
        self.store = ClientStore(self.config_dir / "scoped_clients.json", on_tamper=lambda msg: tamper(
            msg.replace("paired devices file", "connected apps file").replace("unknown devices", "unknown apps")))
        self.pairing = ClientPairing(self.store, ask, machine=machine, on_cancel=on_cancel)
        self.live: dict[str, set[asyncio.Event]] = {}
        self.sends: dict[str, list[float]] = {}
        self.log_path = self.config_dir / "scoped_clients_log.jsonl"

    def audit(self, event: str, **kw) -> None:
        """One line per creation, use and removal. Never a token, a claim or message text."""
        row = {"ts": time.time(), "event": event, **kw}
        log.info("scoped client %s", " ".join(f"{k}={v}" for k, v in row.items() if k != "ts"))
        try:
            self.log_path.parent.mkdir(parents=True, exist_ok=True)
            if self.log_path.exists() and self.log_path.stat().st_size > LOG_MAX:
                self.log_path.replace(self.log_path.with_suffix(".jsonl.1"))
            with open(self.log_path, "a") as f:
                f.write(json.dumps(row) + "\n")
        except OSError as e:
            log.warning("scoped client log write failed: %r", e)

    def revoke(self, cid: str) -> bool:
        if not self.store.revoke(cid):
            return False
        for ev in self.live.pop(cid, set()):
            ev.set()  # open streams close now
        return True

    def rate_ok(self, cid: str) -> bool:
        now = time.monotonic()
        t = [x for x in self.sends.get(cid, []) if now - x < 60]
        if len(t) >= SEND_PER_MIN:
            self.sends[cid] = t
            return False
        self.sends[cid] = t + [now]
        return True


def _alert_tamper(msg: str) -> None:
    from . import main as main_mod  # the bridge's own alert path (fleet.py alert)
    main_mod._alert_tamper(msg)


def book(app) -> Clients:
    """Made on first use, next to the manager's other config files."""
    c = getattr(app.state, "scoped_clients", None)
    cfg = app.state.mgr.config_dir
    if c is None or c.config_dir != Path(cfg):
        ask = getattr(app.state, "client_ask", None)

        async def no_ask(*a):
            return {"outcome": "error", "detail": "no approval path"}

        def cancel(rec: dict) -> None:
            ap = getattr(app.state, "approvals", None)
            if ap is not None:
                ap.cancel(lambda r: r["kind"] == "pair_client" and r["requested_by"] == f"client:{rec['name']}"
                          and f"code {rec['code']}" in r["title"])
        c = app.state.scoped_clients = Clients(cfg, ask or no_ask, on_tamper=_alert_tamper, on_cancel=cancel,
                                               machine=getattr(app.state.mgr, "machine", "") or "")
    return c


def persona_session(m, persona: str) -> str | None:
    """The session the fleet registry names for this persona on this Mac, followed through
    /clear and compaction rebinds. Several entries with the name: the attached one, else the last."""
    rows = [p for p in m.persona_loader() if str(p.get("name") or "").lower() == persona.lower()]
    if not rows:
        return None
    live = [p for p in rows if getattr(m.sessions.get(m.resolve(p["session_id"])), "attached", False)]
    return m.resolve((live or rows)[-1]["session_id"])


def scope_session(m, rec: dict) -> tuple[str | None, str | None]:
    """(persona, its current session) for the client's first persona."""
    for p in rec.get("personas") or []:
        return p, persona_session(m, p)
    return None, None


def _err(status: int, code: str, detail: str, **extra) -> JSONResponse:
    return JSONResponse(status_code=status, content={"detail": detail, "code": code, **extra},
                        headers={"Cache-Control": "no-store"})


def _authed(request: Request) -> dict | None:
    return book(request.app).store.verify(client_token(request.headers))


def _in_scope(m, rec: dict, sid: str) -> tuple[bool, str | None]:
    _, cur = scope_session(m, rec)
    return (cur is not None and (sid == cur or m.resolve(sid) == cur)), cur


# --------------------------------------------------------------------------
# The gate: a request carrying a Client credential reaches only the routes above.
# --------------------------------------------------------------------------
class ScopedClientGate:
    """Pure ASGI (covers websockets): runs before routing and the static mount."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] in ("http", "websocket"):
            client = any(k.lower() == b"authorization" and v[:7].lower() == b"client "
                         for k, v in scope.get("headers") or [])
            path = scope.get("path") or ""
            method = "WS" if scope["type"] == "websocket" else scope.get("method", "GET")
            if client and not client_route(method, path):
                log.info("scoped client refused: %s %s", method, path[:120])
                if scope["type"] == "websocket":
                    await send({"type": "websocket.close", "code": 1008})
                    return
                body = json.dumps({"detail": "this app may not use this route", "code": "out_of_scope"}).encode()
                await send({"type": "http.response.start", "status": 403,
                            "headers": [(b"content-type", b"application/json"),
                                        (b"content-length", str(len(body)).encode()),
                                        (b"cache-control", b"no-store")]})
                await send({"type": "http.response.body", "body": body})
                return
        await self.app(scope, receive, send)


router = APIRouter()


# -- pairing (no credential yet) ---------------------------------------------------
class PairReq(BaseModel):
    client: str = Field(max_length=40)
    by: str | None = Field(default=None, max_length=80)


@router.post("/api/client/pair", status_code=202)
async def client_pair_start(req: PairReq, request: Request):
    """An app asks to be connected. The owner answers (Mac dialog or a paired device); an agent
    sender is refused outright, and the scope is the catalogue's, whatever is asked."""
    c = book(request.app)
    host = request.client.host if request.client else ""
    if (req.by or "").lower().startswith("agent") or host in ("127.0.0.1", "::1", "localhost"):
        c.audit("pair_refused", client=req.client[:40], why="agent" if req.by else "local")
        return _err(403, "not_from_agent", "An app connects from its own device over the tailnet; agents cannot ask.")
    if req.client not in CATALOGUE:
        return _err(404, "unknown_client", "No such app.")
    try:
        out = c.pairing.start(req.client)
    except OverflowError as e:
        return _err(429, "busy", str(e))
    c.audit("pair_requested", client=req.client, pair_id=out["pair_id"])
    cat = CATALOGUE[req.client]
    return {"pair_id": out["pair_id"], "claim": out["claim"], "code": out["code"], "client": req.client,
            "persona": cat["persona_display"], "expires_in": out["expires_in"], "machine": out["machine"]}


@router.get("/api/client/pair/{pid}")
async def client_pair_status(pid: str, request: Request):
    c = book(request.app)
    try:
        out = c.pairing.status(pid, request.headers.get("x-pair-claim"))
    except OverflowError as e:
        return _err(429, "full", str(e))
    if out is None:
        return _err(404, "no_pairing", "no such pairing request")
    if "device" in out:  # just paired: the token, this once
        out["client"] = out.pop("device")
        c.audit("created", id=out["client"]["id"], client=out["client"]["client"])
    return JSONResponse(out, headers={"Cache-Control": "no-store"})


@router.delete("/api/client/pair/{pid}")
async def client_pair_cancel(pid: str, request: Request):
    if not book(request.app).pairing.cancel(pid, request.headers.get("x-pair-claim")):
        return _err(404, "no_pairing", "no such pairing request")
    return {"cancelled": pid}


# -- the owner's paired devices: see and remove --------------------------------------------
@router.get("/api/clients")
async def clients_list(request: Request):
    if not devices.require_device(request):
        return devices._unpaired()
    return JSONResponse({"clients": book(request.app).store.list()}, headers={"Cache-Control": "no-store"})


@router.delete("/api/clients/{cid}")
async def clients_revoke(cid: str, request: Request):
    me = devices.require_device(request)
    if not me:
        return devices._unpaired()
    c = book(request.app)
    if not c.revoke(cid):
        return _err(404, "no_client", "no such app")
    c.audit("revoked", id=cid, by=me["id"])
    return {"revoked": cid}


# -- the client's own routes ----------------------------------------------------------
@router.get("/api/client/session")
async def client_session(request: Request):
    rec = _authed(request)
    if not rec:
        return _err(401, "not_connected", "this app is not connected")
    m = request.app.state.mgr
    persona, cur = scope_session(m, rec)
    book(request.app).audit("use", id=rec["id"], route="session", ok=True)
    s = m.sessions.get(cur) if cur else None
    return JSONResponse({"client": rec["client"], "persona": persona, "name": rec.get("persona_display"),
                         "session_id": cur, "attached": bool(getattr(s, "attached", False))},
                        headers={"Cache-Control": "no-store"})


class SendReq(BaseModel):
    text: str = Field(max_length=MAX_TEXT)
    message_id: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{1,64}$")


@router.post("/api/client/sessions/{sid}/send", status_code=202)
async def client_send(sid: str, req: SendReq, request: Request):
    from . import main as main_mod
    c = book(request.app)
    rec = _authed(request)
    if not rec:
        return _err(401, "not_connected", "this app is not connected")
    m = request.app.state.mgr
    ok, cur = _in_scope(m, rec, sid)
    if not ok:
        c.audit("use", id=rec["id"], route="send", ok=False, why="other_session")
        return _err(403, "not_in_scope", "this app may only talk to its own agent", session_id=cur)
    words = req.text.strip()
    if not words:
        return _err(422, "empty", "text is empty")
    if words[0] in "/!":
        # A slash command or a shell line would control the terminal, not talk to the agent.
        return _err(422, "command", "messages may not start with / or !")
    if not c.rate_ok(rec["id"]):
        c.audit("use", id=rec["id"], route="send", ok=False, why="rate")
        return _err(429, "slow_down", f"at most {SEND_PER_MIN} messages a minute")
    display = CATALOGUE[rec["client"]]["display"]
    mid = f"{rec['id']}-{req.message_id}" if req.message_id else None  # ids never meet another client's
    tid = await m.send(cur, f"{words}\n{marker(display)}", None, **({"message_id": mid} if mid else {}))
    out = main_mod._send_answer(m, tid, mid)
    c.audit("use", id=rec["id"], route="send", ok=True, turn=tid)
    return {**out, "message_id": req.message_id, "session_id": out.get("session_id") or cur}


def _client_item(it: dict) -> dict:
    it = {k: v for k, v in it.items() if k != "images"}  # image tokens: not this app's route
    if it.get("role") == "user" and isinstance(it.get("text"), str):
        from .driving import DRIVING_NOTE
        t = it["text"].replace(DRIVING_NOTE, "").rstrip()
        mk = _MARK_RE.search(t)
        if mk:
            it["text"], it["via"] = t[:mk.start()], mk.group(1)
    return it


@router.get("/api/client/sessions/{sid}/transcript")
async def client_transcript(sid: str, request: Request, limit: int = 50, since: str | None = None):
    from . import main as main_mod
    c = book(request.app)
    rec = _authed(request)
    if not rec:
        return _err(401, "not_connected", "this app is not connected")
    m = request.app.state.mgr
    ok, cur = _in_scope(m, rec, sid)
    if not ok:
        c.audit("use", id=rec["id"], route="transcript", ok=False, why="other_session")
        return _err(403, "not_in_scope", "this app may only read its own agent", session_id=cur)
    items = await main_mod.transcript(cur, request, max(1, min(int(limit), 200)), since)
    c.audit("use", id=rec["id"], route="transcript", ok=True)
    return JSONResponse({"session_id": cur, "items": [_client_item(i) for i in items or []]},
                        headers={"Cache-Control": "no-store"})


def _client_event(ev: dict, cid: str) -> dict | None:
    if ev.get("type") not in EVENTS:
        return None
    if ev["type"] == "delivery":
        mid = str(ev.get("id") or "")
        if not mid.startswith(f"{cid}-"):
            return None  # another device's message: not this app's business
        ev = {**ev, "id": mid[len(cid) + 1:]}
    return ev


@router.websocket("/api/client/sessions/{sid}/stream")
async def client_stream(ws: WebSocket, sid: str):
    c = book(ws.app)
    rec = c.store.verify(client_token(ws.headers))
    if not rec:
        await ws.close(code=4401)
        return
    m = ws.app.state.mgr
    ok, cur = _in_scope(m, rec, sid)
    if not ok:
        c.audit("use", id=rec["id"], route="stream", ok=False, why="other_session")
        await ws.close(code=4403)
        return
    await ws.accept()
    cid = rec["id"]
    gone = asyncio.Event()
    c.live.setdefault(cid, set()).add(gone)
    q = m.subscribe(cur)
    snap = m.open_turn(cur)
    if snap:
        q.put_nowait(snap)
    c.audit("use", id=cid, route="stream", ok=True)
    await ws.send_json({"type": "hello", "session_id": cur, "persona": scope_session(m, rec)[0]})

    def still_ok() -> str | None:
        """None while the stream may go on, else why it ends."""
        if not c.store.verify(client_token(ws.headers)):
            return "revoked"
        _, now = scope_session(m, rec)
        if now != m.resolve(cur):
            return "moved"
        return None

    async def pump_out():
        while True:
            try:
                ev = await asyncio.wait_for(q.get(), RECHECK_S)
            except asyncio.TimeoutError:
                ev = None
            why = still_ok()
            if why:
                return why
            out = _client_event(ev, cid) if ev else None
            if out:
                await ws.send_json(out)

    async def pump_in():
        while True:
            msg = await ws.receive_text()
            if msg == "ping":
                q.put_nowait({"type": "pong"})

    out_t = asyncio.create_task(pump_out())
    in_t = asyncio.create_task(pump_in())
    gone_t = asyncio.create_task(gone.wait())
    why = None
    try:
        done, _ = await asyncio.wait({out_t, in_t, gone_t}, return_when=asyncio.FIRST_COMPLETED)
        if gone_t in done:
            why = "revoked"
        elif out_t in done and not out_t.cancelled() and out_t.exception() is None:
            why = out_t.result()
    except WebSocketDisconnect:
        pass
    finally:
        for t in (out_t, in_t, gone_t):
            t.cancel()
        m.unsubscribe(cur, q)
        c.live.get(cid, set()).discard(gone)
    if why:
        try:
            if why == "moved":
                await ws.send_json({"type": "session_moved", "session_id": scope_session(m, rec)[1]})
            await ws.close(code=4401 if why == "revoked" else 4000)
        except Exception:  # noqa: BLE001 - the socket may already be gone
            pass
