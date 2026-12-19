"""Bluetooth lab MCP tools (ble_*): they reach the voice bridge's lab (voice/bridge/app/ble.py),
which relays to the iPhone app. Here the real bridge code runs over HTTP and a scripted fake
phone answers its long-poll, so the whole tool -> bridge -> phone -> bridge -> tool path runs."""

import json
import socket
import sys
import threading
import time
import urllib.request
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402

TOOLS = ["ble_status", "ble_scan", "ble_connect", "ble_services", "ble_read", "ble_write", "ble_subscribe",
         "ble_unsubscribe", "ble_log", "ble_disconnect", "ble_allow"]
RING = "00000000-0000-0000-0000-00000000A001"


def _free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


@pytest.fixture
def tools(monkeypatch):
    fastmcp = pytest.importorskip("mcp.server.fastmcp")
    servers = []
    monkeypatch.setattr(fastmcp.FastMCP, "run", lambda self, *a, **k: servers.append(self))
    monkeypatch.delenv("FLEET_MCP_ONLY", raising=False)
    servers.append(fleet.build_mcp())  # the tools the shim serves
    return {t.name: t.fn for t in servers[0]._tool_manager.list_tools()}


@pytest.fixture
def bridge(tmp_path, monkeypatch):
    pytest.importorskip("fastapi")
    uvicorn = pytest.importorskip("uvicorn")
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "voice" / "bridge"))
    from fastapi import FastAPI
    from app import ble
    app = FastAPI()
    app.include_router(ble.router)
    app.state.ble = ble.BleHub(tmp_path, active_device=lambda: {"id": "dev-phone"})
    port = _free_port()
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error"))
    th = threading.Thread(target=server.run, daemon=True)
    th.start()
    end = time.time() + 10
    while not server.started and time.time() < end:
        time.sleep(0.02)
    base = f"http://127.0.0.1:{port}"
    monkeypatch.setenv("FLEET_BLE_URL", base)
    yield {"base": base, "app": app, "tmp": tmp_path}
    server.should_exit = True
    th.join(5)


def _post(base, path, body):
    req = urllib.request.Request(base + path, method="POST", headers={"Content-Type": "application/json"},
                                 data=json.dumps(body).encode())
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read())


class FakePhone:
    """The page in the iPhone app: long-polls, answers with the scripted native results."""

    def __init__(self, base, answer):
        self.base, self.answer, self.seen, self.stop = base, answer, [], False
        _post(base, "/api/ble/hello", {"device": "dev-phone", "name": "iPhone", "status": {"supported": True}})
        self.th = threading.Thread(target=self.loop, daemon=True)
        self.th.start()

    def loop(self):
        while not self.stop:
            with urllib.request.urlopen(f"{self.base}/api/ble/next?device=dev-phone&wait=1", timeout=10) as r:
                cmds = json.loads(r.read())["commands"]
            for c in cmds:
                self.seen.append(c)
                _post(self.base, f"/api/ble/result/{c['id']}", {"device": "dev-phone", **self.answer(c)})


def native(c):
    op, a = c["op"], c["args"]
    if op == "scan":
        return {"ok": True, "data": {"devices": [{"id": RING, "name": "Test Ring", "rssi": -50, "services": ["FFE0"]},
                                                 {"id": "m", "name": "Meter 7", "rssi": -60, "blocked": "glucose meter"}]}}
    if op == "connect":
        return {"ok": True, "data": {"id": a["id"], "connected": True, "services": ["180F", "FFE0"]}}
    if op == "read":
        return {"ok": True, "data": {"hex": "57", "decoded": {"known": "battery 87%"}}}
    if op == "allow":
        return {"ok": True, "data": {"allowed": True, "entry": {"name": a["name"], "identifier": a.get("id")}}}
    if op == "write":
        return {"ok": True, "data": {"written": len(a["hex"]) // 2}}
    return {"ok": True, "data": {}}


def test_all_tools_are_registered(tools):
    assert set(TOOLS) <= set(tools)


def test_sender_is_required_and_nothing_is_sent(tools, monkeypatch):
    monkeypatch.setattr(fleet, "_ble", lambda *a, **k: pytest.fail("no call without a sender"))
    out = json.loads(tools["ble_scan"](sender=""))
    assert out["code"] == "bad_args" and "sender" in out["message"]


def test_bridge_down_is_said_plainly(tools, monkeypatch):
    monkeypatch.setenv("FLEET_BLE_URL", f"http://127.0.0.1:{_free_port()}")
    out = json.loads(tools["ble_status"]())
    assert out["ok"] is False and out["code"] == "bridge_down" and "did not answer" in out["message"]


def test_no_phone_is_said_plainly(tools, bridge):
    out = json.loads(tools["ble_scan"](sender="operator", seconds=1))
    assert out["code"] == "no_phone" and "iPhone" in out["message"]


def test_end_to_end_through_the_real_bridge(tools, bridge):
    phone = FakePhone(bridge["base"], native)
    try:
        out = json.loads(tools["ble_scan"](sender="operator", seconds=2, services="ffe0, 180f"))
        assert out["ok"] and out["data"]["devices"][0]["name"] == "Test Ring"
        assert phone.seen[-1]["args"]["services"] == ["FFE0", "180F"] and phone.seen[-1]["agent"] == "operator"
        blocked = json.loads(tools["ble_connect"](sender="operator", device_id="m"))
        assert blocked["code"] == "blocked" and phone.seen[-1]["op"] == "scan"  # never reached the phone
        assert json.loads(tools["ble_connect"](sender="operator", device_id=RING))["data"]["connected"]
        assert json.loads(tools["ble_read"](sender="operator", device_id=RING, char="2a19"))["data"]["hex"] == "57"
        w = json.loads(tools["ble_write"](sender="operator", device_id=RING, char="FFE1", hex="01"))
        assert w["code"] == "not_allowed" and phone.seen[-1]["op"] == "read"
        a = json.loads(tools["ble_allow"](sender="operator", name="Test Ring", device_id=RING, note="button test"))
        assert a["ok"] and phone.seen[-1]["args"]["name"] == "Test Ring"
        w = json.loads(tools["ble_write"](sender="operator", device_id=RING, char="FFE1", hex="0a ff", with_response=False))
        assert w["data"]["written"] == 2 and phone.seen[-1]["args"] == {"id": RING, "char": "FFE1", "hex": "0aff", "withResponse": False}
        st = json.loads(tools["ble_status"]())
        assert st["phone"]["device"] == "dev-phone" and st["session"]["agent"] == "operator"
        assert st["allow"][0]["identifier"] == RING
        _post(bridge["base"], "/api/ble/log", {"device": "dev-phone", "entries": [
            {"seq": 1, "t": 100, "kind": "notify", "id": RING, "hex": "01"},
            {"seq": 2, "t": 200, "kind": "notify", "id": "other", "hex": "00"}]})
        lg = json.loads(tools["ble_log"](since_ms=50, device_id=RING))
        assert [e["hex"] for e in lg["entries"]] == ["01"]
        assert json.loads(tools["ble_disconnect"](sender="operator", all=True))["ok"]
        assert phone.seen[-1]["args"] == {"all": True}
    finally:
        phone.stop = True
        phone.th.join(5)


def test_device_goes_to_the_bridge_only_when_given(monkeypatch):
    """B-070: ble_* tools take device for one call; without it the bridge picks the lab phone."""
    sent = []
    monkeypatch.setattr(fleet, "_ble", lambda method, path, body=None, timeout=30, **kw: sent.append(body) or {"ok": True})
    fleet._ble_cmd("scan", {"seconds": 1}, "operator")
    fleet._ble_cmd("scan", {"seconds": 1}, "operator", device=" dev-b20e9f98 ")
    assert "device" not in sent[0] and sent[1]["device"] == "dev-b20e9f98"
