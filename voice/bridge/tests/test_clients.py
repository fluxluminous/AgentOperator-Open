import json

from fastapi.testclient import TestClient

from app import main
from app.clients import ClientRegistry


def test_registry_and_endpoint(tmp_path, monkeypatch):
    reg = ClientRegistry(tmp_path / "clients.json")
    (tmp_path / "latest.json").write_text(json.dumps({"build": 200}))
    monkeypatch.setattr(main, "CLIENTS", reg)
    monkeypatch.setattr(main, "NATIVE_DIR", tmp_path)
    reg.connect("1.2.3.4", "iPhone")
    reg.hello("1.2.3.4", "iPhone", {"shellBuild": 100, "webVersion": "abc"})
    reg.connect("5.6.7.8", "Mac")
    reg.hello("5.6.7.8", "Mac", {"shellBuild": 200, "webVersion": "abc"})
    reg.connect("9.9.9.9", "Chrome")
    reg.hello("9.9.9.9", "Chrome", {"shellBuild": None})
    with TestClient(main.app) as c:
        r = c.get("/api/admin/clients").json()
    assert r["latest_build"] == 200
    by = {x["ua"]: x for x in r["clients"]}
    assert by["iPhone"]["upToDate"] is False and by["iPhone"]["connected"] is True
    assert by["Mac"]["upToDate"] is True
    assert by["Chrome"]["upToDate"] is None
    reg.disconnect("1.2.3.4", "iPhone")
    assert reg.clients[reg.key("1.2.3.4", "iPhone")]["connected"] is False
    # persisted, and nothing is connected after a restart
    again = ClientRegistry(tmp_path / "clients.json")
    assert again.clients[again.key("1.2.3.4", "iPhone")]["shellBuild"] == 100
    assert not any(e["connected"] for e in again.clients.values())
