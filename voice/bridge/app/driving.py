"""Driving mode: short spoken replies while the owner drives.

The global setting drivingMode (settings.py) has no switch in the app: it turns on by itself
once driving is detected with confidence. It is set by:

  - the iPhone's motion detector (Driving.swift, DrivingPure.swift): POST /api/driving/motion
    {device, driving, at} each time its own verdict changes. Applied only while the global
    setting drivingAuto is on (the default).
  - agents (fleet set_app_setting drivingMode or drivingAuto),
  - an iOS Shortcuts automation (below), for a car with CarPlay or Bluetooth.

Precedence, kept simple: while drivingAuto is on, the detector owns drivingMode. Each change it
reports is applied; a value set by hand (an agent, a Shortcut) stands until the detector's next
change. To hold a value by hand, set drivingAuto off first; the detector is then ignored.

The Shortcut URL:

    GET or POST https://<mac>.<tailnet>.ts.net:8444/api/driving/on     (or /off, or /api/driving)
    Authorization: Button <key>

The key is a remote-button key (remotebutton.py: made in Settings > Flic buttons by a paired
phone, only its sha256 kept). A key can press buttons and switch driving mode, nothing else.

While it is on, every message the app sends gets DRIVING_NOTE after the owner's words (sessions.py
send). After, not before: the relay and fleet match a typed prompt by its first words, so a
fixed text in front would make every driving message look alike. The note is one line,
identical each time (cheap, cache friendly), and the page strips it from the owner's bubbles
(receipts.js stripBridgeNote). Slash commands are left alone. Turning it on or off sends
nothing to any agent: only new messages carry it.
"""

from __future__ import annotations

import logging
from pathlib import Path

log = logging.getLogger("fleetvoice.driving")

DRIVING_NOTE = ("[Driving mode: the user is driving and hears your reply aloud. Answer in at most two short sentences, "
                "no lists, tables, code or links unless they ask. Navigation phrases in their words, like "
                "\"in 500 feet turn right\", are background audio from their maps app, not theirs.]")


def with_note(text: str, on: bool) -> str:
    """The owner's words, plus the driving note when on. Slash commands and an empty text unchanged."""
    if not on or not text or text.lstrip().startswith("/") or text.rstrip().endswith(DRIVING_NOTE):
        return text
    return f"{text}\n{DRIVING_NOTE}"


def motion_step(auto, current: bool, want: bool, at: int, last_at: int | None) -> tuple[bool, str]:
    """(apply, why) for a detector report: change drivingMode to want, or why not."""
    if auto is False:
        return False, "automatic is off"
    if last_at is not None and at < last_at:
        return False, "older than the last report"
    if bool(current) == bool(want):
        return False, "already so"
    return True, "applied"


def is_on(config_dir: Path) -> bool:
    from .settings import SettingsStore  # stdlib only
    try:
        return SettingsStore(Path(config_dir) / "settings.json").value("drivingMode") is True
    except Exception:  # a broken settings file never blocks a message
        return False


try:
    from fastapi import APIRouter, Request
    from fastapi.responses import JSONResponse
except ImportError:  # pragma: no cover
    router = None
else:
    router = APIRouter()

    async def _switch(request: Request, want: bool | None):
        from .remotebutton import button_key
        from .settings import SettingError, announce, _store
        rb = getattr(request.app.state, "remote_buttons", None)
        key = rb.keys.verify(button_key(request)) if rb else None
        if not key:
            return JSONResponse(status_code=401, content={"detail": "a button key is needed (Authorization: Button <key>)"})
        store = _store(request)
        if want is not None:
            try:
                out = store.put("global", {"drivingMode": want}, f"shortcut:{key['name']}")
            except SettingError as e:
                return JSONResponse(status_code=e.status, content=e.body())
            announce(request, out.get("changed") or [])
            log.info("driving mode %s by key %s (%s)", "on" if want else "off", key["id"], key["name"])
        on = store.value("drivingMode") is True
        return {"ok": True, "drivingMode": on, "said": "Driving mode on" if on else "Driving mode off"}

    @router.post("/api/driving/motion")
    async def driving_motion(request: Request):
        """The phone's motion detector changed its verdict: {device, driving, at (ms)}."""
        from .settings import SettingError, announce, _store
        try:
            body = await request.json()
        except Exception:  # noqa: BLE001
            body = None
        if not isinstance(body, dict) or not isinstance(body.get("driving"), bool):
            return JSONResponse(status_code=400, content={"ok": False, "detail": "{device, driving: bool, at}"})
        device = str(body.get("device") or "phone")[:80]
        at = body.get("at")
        at = int(at) if isinstance(at, (int, float)) and not isinstance(at, bool) else 0
        store = _store(request)
        last = getattr(request.app.state, "driving_motion_at", None)
        ok, why = motion_step(store.value("drivingAuto"), store.value("drivingMode") is True, body["driving"], at, last)
        if why != "older than the last report":
            request.app.state.driving_motion_at = max(at, last or 0)
        if ok:
            try:
                out = store.put("global", {"drivingMode": body["driving"]}, f"motion:{device}")
            except SettingError as e:
                return JSONResponse(status_code=e.status, content=e.body())
            announce(request, out.get("changed") or [])
        log.info("driving motion %s from %s: %s", "on" if body["driving"] else "off", device, why)
        return {"ok": True, "applied": ok, "why": why, "drivingMode": store.value("drivingMode") is True,
                "drivingAuto": store.value("drivingAuto") is not False}

    # GET as well as POST: Shortcuts' "Get Contents of URL" defaults to GET. The custom
    # Authorization header is never sent by a browser on its own, so a link cannot switch it.
    @router.get("/api/driving")
    async def driving_get(request: Request):
        return await _switch(request, None)

    @router.api_route("/api/driving/on", methods=["GET", "POST"])
    async def driving_on(request: Request):
        return await _switch(request, True)

    @router.api_route("/api/driving/off", methods=["GET", "POST"])
    async def driving_off(request: Request):
        return await _switch(request, False)
