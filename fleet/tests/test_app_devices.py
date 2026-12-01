"""app_devices MCP tool: the real bridge module (voice/bridge/app/devstatus.py) over HTTP, fed
by a fake phone's report, read back compactly with 12-hour AM/PM times."""

import json
import re
import sys
import threading
import time
import urllib.request
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402
from test_ble import _free_port, tools  # noqa: E402,F401  (fixture)


@pytest.fixture
def bridge(tmp_path, monkeypatch):
    pytest.importorskip("fastapi")
    uvicorn = pytest.importorskip("uvicorn")
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "voice" / "bridge"))
    from fastapi import FastAPI
    from app import devstatus
    app = FastAPI()
    app.include_router(devstatus.router)
    app.state.devstatus = devstatus.DeviceStatusBook(tmp_path / "device_status.json",
                                                     active_device=lambda: {"id": "dev-phone"})
    port = _free_port()
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error"))
    th = threading.Thread(target=server.run, daemon=True)
    th.start()
    end = time.time() + 10
    while not server.started and time.time() < end:
        time.sleep(0.02)
    base = f"http://127.0.0.1:{port}"
    monkeypatch.setenv("FLEET_BLE_URL", base)
    yield base
    server.should_exit = True
    th.join(5)


def test_app_devices_lists_builds(tools, bridge):  # noqa: F811
    req = urllib.request.Request(bridge + "/api/device/hello", method="POST", headers={"Content-Type": "application/json"},
                                 data=json.dumps({"device_id": "dev-phone", "name": "iPhone", "shell": "ios",
                                                  "native_build": 2611111755, "web_version": "abc123",
                                                  "features": {"voice_core": True, "ble_lab": False, "ptt_on": True},
                                                  "ota_latest": 2611111900, "update_pending": True}).encode())
    urllib.request.urlopen(req, timeout=10).read()
    out = json.loads(tools["app_devices"]())
    assert out["ok"]
    (d,) = out["devices"]
    assert d["name"] == "iPhone" and d["active"] is True and d["native_build"] == 2611111755
    assert d["update_pending"] is True and d["features"] == ["voice_core"] and d["ptt_on"] is True
    assert re.fullmatch(r"[A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} (AM|PM) \(\d+s ago\)", d["last_seen"])
    assert d["last_seen_iso"].endswith("+00:00")


def test_app_devices_bridge_down(tools, monkeypatch):  # noqa: F811
    monkeypatch.setenv("FLEET_BLE_URL", f"http://127.0.0.1:{_free_port()}")
    out = json.loads(tools["app_devices"]())
    assert out["ok"] is False and out["code"] == "bridge_down"


def test_ampm():
    import datetime as dt
    ts = dt.datetime(2026, 11, 11, 17, 5).timestamp()
    assert fleet._ampm(ts) == "Nov 11, 5:05 PM"
    assert fleet._ampm(dt.datetime(2026, 11, 11, 0, 30).timestamp()) == "Nov 11, 12:30 AM"
