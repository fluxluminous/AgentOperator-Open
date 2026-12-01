"""Which app build each of the owner's devices runs (web/devicereport.js).

Every device posts a light report (POST /api/device/hello) each minute, on load and when it
comes back to the front: native build and bundle version, shell kind, OS, web version, native
feature switches, the OTA build on offer. The last report per device is kept in memory and in
config/device_status.json (the auto-updater restarts the bridge often). GET /api/devices/status
lists them with last_seen and which one is active. Agents read it with fleet's app_devices().
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

from fastapi import APIRouter, Request
from pydantic import BaseModel

router = APIRouter()

MAX_DEVICES = 50
FEATURES = ("voice_core", "bg_voice", "phone_stt", "ble_lab", "button_link", "action_button", "ptt", "ptt_on", "phonemes")


def _s(v, n: int) -> str | None:
    return None if v is None or v == "" else str(v)[:n]


def _int(v) -> int | None:
    try:
        return int(v) if v is not None and v != "" else None
    except (TypeError, ValueError):
        return None


def clean(body: dict) -> dict:
    """Only the known fields, bounded, so nothing else the page sends is ever kept."""
    f = body.get("features") if isinstance(body.get("features"), dict) else {}
    return {
        "device_id": re.sub(r"[^A-Za-z0-9_.-]", "", str(body.get("device_id") or ""))[:64],
        "name": _s(body.get("name"), 40) or "",
        "shell": _s(body.get("shell"), 16) or "browser",
        "native_build": _int(body.get("native_build")),
        "bundle_version": _s(body.get("bundle_version"), 40),
        "os_version": _s(body.get("os_version"), 40),
        "web_version": _s(body.get("web_version"), 32),
        "features": {k: (None if f.get(k) is None else bool(f.get(k))) for k in FEATURES},
        "ota_latest": _int(body.get("ota_latest")),
        "update_pending": bool(body.get("update_pending")),
    }


def _iso(t: float) -> str:
    return datetime.fromtimestamp(t, timezone.utc).isoformat(timespec="seconds")


class DeviceStatusBook:
    def __init__(self, path: Path, active_device: Callable[[], dict] = lambda: {},
                 now: Callable[[], float] = time.time):
        self.path, self.active_device, self.now = Path(path), active_device, now
        self._lock = threading.Lock()
        try:
            data = json.loads(self.path.read_text())
            self.devices: dict[str, dict] = data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            self.devices = {}

    def hello(self, body: dict, ip: str | None = None) -> dict:
        rec = clean(body if isinstance(body, dict) else {})
        if not rec["device_id"]:
            return {"ok": False}
        rec["t"] = self.now()
        rec["ip"] = _s(ip, 64)
        with self._lock:
            self.devices[rec["device_id"]] = rec
            if len(self.devices) > MAX_DEVICES:
                for k in sorted(self.devices, key=lambda k: self.devices[k].get("t", 0))[:-MAX_DEVICES]:
                    del self.devices[k]
            self._save()
        return {"ok": True}

    def _save(self) -> None:
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.devices))
            os.replace(tmp, self.path)
        except OSError:
            pass

    def status(self) -> list[dict]:
        now = self.now()
        act = (self.active_device() or {}).get("id")
        with self._lock:
            recs = sorted(self.devices.values(), key=lambda r: -r.get("t", 0))
        out = []
        for r in recs:
            t = r.get("t", 0)
            d = {k: v for k, v in r.items() if k != "t"}
            d["last_seen"] = _iso(t)
            d["last_seen_ts"] = t
            d["seconds_ago"] = max(0, int(now - t))
            d["active"] = bool(act) and r["device_id"] == act
            out.append(d)
        return out


class HelloReq(BaseModel):
    model_config = {"extra": "allow"}
    device_id: str = ""


def _book(request: Request) -> DeviceStatusBook:
    return request.app.state.devstatus


@router.post("/api/device/hello")
async def device_hello(req: HelloReq, request: Request):
    """A device says which build it runs (web/devicereport.js)."""
    return _book(request).hello(req.model_dump(), request.client.host if request.client else None)


@router.get("/api/devices/status")
async def devices_status(request: Request):
    """Each device's last report: native build, web version, features, last_seen, active."""
    return {"devices": _book(request).status()}
