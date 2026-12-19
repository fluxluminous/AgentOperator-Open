"""Review-code devices (X-AO-Link-Scope: review) cannot touch access; normal requests are untouched."""

import json

import pytest
from fastapi import FastAPI, WebSocket
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app import linkpair, reviewscope
from app.main import app as main_app

REVIEW = {"X-AO-Link-Device": "a" * 64, "X-AO-Link-Scope": "review"}


def make():
    app = FastAPI()

    @app.api_route("/{path:path}", methods=["GET", "POST", "PUT", "DELETE"])
    async def any_route(path: str):
        return {"reached": path}

    @app.websocket("/api/devices/ws")
    async def ws(w: WebSocket):
        await w.accept()
        await w.send_text("hi")
        await w.close()

    app.add_middleware(reviewscope.ReviewScopeGate)
    return TestClient(app)


@pytest.mark.parametrize("method,path", [
    ("GET", "/api/link/devices"), ("POST", "/api/link/pair"), ("DELETE", "/api/link/devices/x"),
    ("GET", "/api/devices"), ("POST", "/api/devices/pair"), ("DELETE", "/api/devices/abc"),
    ("GET", "/api/clients"), ("DELETE", "/api/clients/c1"), ("POST", "/api/client/pair"),
    ("GET", "/api/admin/health"), ("GET", "/API/Devices"),
    ("POST", "/api/deploy/release"), ("POST", "/api/switch"), ("POST", "/api/switch/claim/1"),
    ("POST", "/api/macs/add"), ("PUT", "/api/machines"),
])
def test_review_device_is_refused_access_routes(method, path):
    r = make().request(method, path, headers=REVIEW)
    assert r.status_code == 403
    assert r.json()["code"] == "review_scope"
    assert r.headers["cache-control"] == "no-store"


@pytest.mark.parametrize("method,path", [
    ("GET", "/api/sessions"), ("POST", "/api/sessions/s1/send"), ("GET", "/api/approvals"),
    ("POST", "/api/approvals/x/answer"), ("GET", "/api/machines"), ("PUT", "/api/settings"),
    ("GET", "/api/devicesx"), ("GET", "/api/health"),
])
def test_review_device_uses_the_app(method, path):
    r = make().request(method, path, headers=REVIEW)
    assert r.status_code == 200, (method, path)


def test_doubled_slashes_do_not_slip_past():
    assert reviewscope.denied("GET", "//api//devices")
    assert reviewscope.denied("POST", "/api//deploy/release")


def test_without_the_header_nothing_is_narrowed():
    c = make()
    for h in ({}, {"X-AO-Link-Scope": "owner"}, {"X-AO-Link-Device": "a" * 64}):
        assert c.get("/api/devices", headers=h).status_code == 200
        assert c.post("/api/deploy/release", headers=h).status_code == 200


def test_review_websocket_to_a_denied_path_is_closed():
    c = make()
    with pytest.raises(WebSocketDisconnect):
        with c.websocket_connect("/api/devices/ws", headers=REVIEW) as w:
            w.receive_text()
    with c.websocket_connect("/api/devices/ws") as w:
        assert w.receive_text() == "hi"


def test_the_gate_is_installed_in_the_bridge():
    assert any(m.cls is reviewscope.ReviewScopeGate for m in main_app.user_middleware)


def test_link_device_list_shows_review_devices(tmp_path, monkeypatch):
    monkeypatch.setenv("AO_LINK_HOME", str(tmp_path))
    (tmp_path / "devices.json").write_text(json.dumps({"devices": [
        {"id": "a" * 64, "name": "Owner phone", "paired_at": 1},
        {"id": "b" * 64, "name": "Review iPhone", "paired_at": 2, "review": "1a2b3c4d", "until": 99},
    ]}))
    d = linkpair.devices(tmp_path)
    assert d[0] == {"id": "a" * 64, "name": "Owner phone", "paired_at": 1}
    assert d[1]["review"] == "1a2b3c4d" and d[1]["until"] == 99
