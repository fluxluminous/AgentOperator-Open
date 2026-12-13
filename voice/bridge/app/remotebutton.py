"""Remote buttons: a press arriving over HTTP runs one button action on the phone's page.

First user: the Flic 2 buttons (2026-11-12). The Flic app on the iPhone pairs them and, per
press type (push, double push, hold), can make an "Internet Request" in the background. Pointed
at this bridge over the tailnet, e.g.

    GET https://<mac>.<tailnet>.ts.net:8444/api/button/toggle
    Authorization: Button <key>

the bridge hands the action to the page on the device the owner is using (the active device), over
the session stream it already holds (event "remote_button"), and waits briefly for the page to
say what it did (POST /api/button/ack). The actions are the one button catalogue
(voice/web/buttonactions.js, read by settings.py): any action allowed on a Bluetooth button's
press. "toggle" (tap to start, tap to send) can take a target: ?to=pin1..pin9|operator|lastSpoke.

Honest limit: the page runs only while the app is open (iOS freezes it when the phone is
locked), so with build 2611120258 this works with the app in front. A locked press needs the
Flic SDK in the app itself (next build), see handoff flic-prep-2026-11-12.md.

Keys: a key is minted by a paired device (Authorization: Device <token>, devices.py), shown
once, and only its sha256 is kept (config/button_keys.json, 0600). A key can do nothing but
press buttons: it cannot answer approvals, pair, or read anything. Keys travel only in the
Authorization header and are never logged.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import time
from pathlib import Path
from typing import Callable

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from .devices import clean_name, require_device
from .settings import BUTTON_CATALOGUE

log = logging.getLogger("fleetvoice.remotebutton")
router = APIRouter()

MAX_KEYS = 12
ACK_WAIT_S = 2.5
RATE_PER_S = 6  # presses per key per second; more is a stuck sender, not a hand
TARGETS = {f"pin{n}" for n in range(1, 10)} | {"operator", "lastSpoke"}


def _sha(s: str) -> str:
    return hashlib.sha256(s.encode()).hexdigest()


def press_actions(catalogue: dict | None = BUTTON_CATALOGUE) -> set[str]:
    """Actions a remote press may run: the catalogue's press actions (a Flic app press has no
    down and up, so the hold-to-talk actions are not among them), never "none"."""
    if not catalogue:
        return set()
    return {a["id"] for a in catalogue.get("actions", []) if a.get("press") and a.get("id") != "none"}


class ButtonKeys:
    """Keys for remote buttons; only sha256(key) on disk."""

    def __init__(self, path: Path):
        self.path = Path(path)
        try:
            data = json.loads(self.path.read_text())
            self.keys = [k for k in data.get("keys", []) if isinstance(k, dict) and k.get("key_sha256")]
        except (OSError, ValueError, AttributeError):
            self.keys = []

    def _save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump({"keys": self.keys}, f, indent=1)
        os.replace(tmp, self.path)

    def add(self, name: str, by: str) -> tuple[dict, str]:
        if len(self.keys) >= MAX_KEYS:
            raise OverflowError(f"at most {MAX_KEYS} button keys; remove one first")
        key = secrets.token_urlsafe(24)
        rec = {"id": secrets.token_hex(4), "name": clean_name(name or "Flic"), "created": time.time(),
               "by": by, "key_sha256": _sha(key)}
        self.keys.append(rec)
        self._save()
        return self.public(rec), key

    def verify(self, key: str | None) -> dict | None:
        if not key:
            return None
        h, found = _sha(key), None
        for k in self.keys:  # every entry, constant time
            if hmac.compare_digest(str(k.get("key_sha256", "")), h):
                found = k
        return self.public(found) if found else None

    def remove(self, kid: str) -> bool:
        n = len(self.keys)
        self.keys = [k for k in self.keys if k.get("id") != kid]
        if len(self.keys) == n:
            return False
        self._save()
        return True

    @staticmethod
    def public(k: dict) -> dict:
        return {"id": k.get("id"), "name": k.get("name"), "created": k.get("created")}

    def list(self) -> list[dict]:
        return [self.public(k) for k in self.keys]


def button_key(request: Request) -> str | None:
    h = request.headers.get("authorization") or ""
    for scheme in ("button ", "bearer "):
        if h[:len(scheme)].lower() == scheme:
            return h[len(scheme):].strip() or None
    return None


class RemoteButtons:
    """Presses in flight: handed to the page, answered by its ack."""

    def __init__(self, keys: ButtonKeys, broadcast: Callable[[dict], int],
                 active_device: Callable[[], dict] = lambda: {}, ack_wait: float = ACK_WAIT_S):
        self.keys, self.broadcast, self.active_device, self.ack_wait = keys, broadcast, active_device, ack_wait
        self.waiting: dict[str, asyncio.Future] = {}
        self.recent: dict[str, list[float]] = {}

    def _rate_ok(self, kid: str) -> bool:
        now = time.monotonic()
        r = [t for t in self.recent.get(kid, []) if now - t < 1.0]
        ok = len(r) < RATE_PER_S
        if ok:
            r.append(now)
        self.recent[kid] = r
        return ok

    async def press(self, key: dict, action: str, to: str | None, via: str) -> tuple[int, dict]:
        if not self._rate_ok(key["id"]):
            return 429, {"detail": "too many presses"}
        dev = self.active_device() or {}
        pid = secrets.token_hex(8)
        ev = {"type": "remote_button", "id": pid, "action": action, "device": dev.get("id") or "",
              "via": via, "button": key["name"], "at": time.time() * 1000}
        if to:
            ev["to"] = to
        fut = asyncio.get_running_loop().create_future()
        self.waiting[pid] = fut
        t0 = time.monotonic()
        try:
            n = self.broadcast(ev)
            if not n:
                out = {"ok": False, "action": action, "acked": False,
                       "detail": "the app is not open anywhere (no page is connected)"}
                log.info("remote button %s action=%s to=%s: no page", key["name"], action, to or "-")
                return 503, out
            try:
                ack = await asyncio.wait_for(fut, self.ack_wait)
            except asyncio.TimeoutError:
                ack = None
        finally:
            self.waiting.pop(pid, None)
        ms = round((time.monotonic() - t0) * 1000)
        log.info("remote button %s action=%s to=%s pages=%d acked=%s result=%s ms=%d", key["name"], action,
                 to or "-", n, ack is not None, (ack or {}).get("result"), ms)
        if ack is None:
            return 202, {"ok": False, "action": action, "acked": False, "ms": ms, "device": dev.get("name") or "",
                         "detail": "sent, but the app did not answer: it is probably not open in front"}
        return 200, {"ok": True, "action": action, "acked": True, "ms": ms, "result": ack.get("result"),
                     "device": dev.get("name") or "", "hidden": bool(ack.get("hidden"))}

    def ack(self, pid: str, body: dict) -> bool:
        fut = self.waiting.get(pid)
        if not fut or fut.done():
            return False
        fut.set_result({"result": str(body.get("result") or "")[:40], "hidden": bool(body.get("hidden"))})
        return True


def wire(app, config_dir: Path, broadcast: Callable[[dict], int], active_device: Callable[[], dict]) -> RemoteButtons:
    rb = RemoteButtons(ButtonKeys(Path(config_dir) / "button_keys.json"), broadcast, active_device)
    app.state.remote_buttons = rb
    return rb


def _rb(request: Request) -> RemoteButtons:
    return request.app.state.remote_buttons


def _unpaired() -> JSONResponse:
    return JSONResponse(status_code=401, content={"detail": "only a paired device can manage button keys"})


@router.get("/api/button/keys")
async def keys_list(request: Request):
    if not require_device(request):
        return _unpaired()
    return {"keys": _rb(request).keys.list(), "actions": sorted(press_actions()), "targets": sorted(TARGETS)}


@router.post("/api/button/keys")
async def keys_add(request: Request):
    me = require_device(request)
    if not me:
        return _unpaired()
    try:
        body = await request.json()
    except ValueError:
        body = {}
    try:
        rec, key = _rb(request).keys.add(str((body or {}).get("name") or "Flic"), by=me["id"])
    except OverflowError as e:
        return JSONResponse(status_code=409, content={"detail": str(e)})
    log.info("button key %s (%s) made by device %s", rec["id"], rec["name"], me["id"])
    return JSONResponse({**rec, "key": key, "header": f"Button {key}"}, headers={"Cache-Control": "no-store"})


@router.delete("/api/button/keys/{kid}")
async def keys_remove(kid: str, request: Request):
    if not require_device(request):
        return _unpaired()
    if not _rb(request).keys.remove(kid):
        return JSONResponse(status_code=404, content={"detail": "no such key"})
    return {"removed": kid}


@router.post("/api/button/ack/{pid}")
async def press_ack(pid: str, request: Request):
    """The page says what it did with a press (the id is the press's own random id)."""
    try:
        body = await request.json()
    except ValueError:
        body = {}
    return {"ok": _rb(request).ack(pid, body if isinstance(body, dict) else {})}


async def _press(action: str, request: Request):
    key = _rb(request).keys.verify(button_key(request))
    if not key:
        return JSONResponse(status_code=401, content={"detail": "a button key is needed (Authorization: Button <key>)"})
    allowed = press_actions()
    if action not in allowed:
        return JSONResponse(status_code=404, content={"detail": f"no such button action: {action}",
                                                      "actions": sorted(allowed)})
    to = request.query_params.get("to") or None
    if to is not None and (action != "toggle" or to not in TARGETS):
        return JSONResponse(status_code=400, content={"detail": "to= works with toggle only: pin1..pin9, operator or lastSpoke"})
    via = re.sub(r"[^a-z0-9-]", "", (request.query_params.get("via") or "flic").lower())[:20] or "flic"
    code, out = await _rb(request).press(key, action, to, via)
    return JSONResponse(status_code=code, content=out)


# GET as well as POST: the Flic app's simplest request is a GET with a header, which the Flic
# forum reports as the most reliable form. A custom Authorization header is never sent by a
# browser on its own, so a GET here cannot be triggered by a link.
@router.get("/api/button/{action}")
async def press_get(action: str, request: Request):
    return await _press(action, request)


@router.post("/api/button/{action}")
async def press_post(action: str, request: Request):
    return await _press(action, request)
