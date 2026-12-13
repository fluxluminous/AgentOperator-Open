"""Names for dictation (Dec 8, 2026): GET /api/dictation-names serves the fleet's names list for
the phone's transcriber, agents first, then the newest, at most 100. Fictional names only."""
import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import dictnames


def ent(name, kind, at):
    return {"name": name, "kind": kind, "added_at": at, "updated_at": at, "added_by": {"name": "AnnaBot"}}


@pytest.fixture
def C(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_FLEET_DIR", str(tmp_path))
    app = FastAPI()
    app.include_router(dictnames.router)
    c = TestClient(app)
    c.dir = tmp_path
    return c


def write(C, entries):
    (C.dir / "names.json").write_text(json.dumps({"v": 1, "entries": {e["name"].casefold(): e for e in entries}}))


def test_no_list_answers_empty(C):
    r = C.get("/api/dictation-names")
    assert r.status_code == 200 and r.json() == {"ok": True, "names": [], "count": 0}
    (C.dir / "names.json").write_text("not json")
    assert C.get("/api/dictation-names").json()["names"] == []


def test_agents_first_then_newest_and_cap(C):
    rows = [ent("OldFriend", "person", 100), ent("Helper", "agent", 50), ent("NewPlace", "place", 300),
            ent("Bot2", "agent", 200)] + [ent(f"Name{i:03d}", "person", 1000 + i) for i in range(150)]
    write(C, rows)
    body = C.get("/api/dictation-names").json()
    assert body["count"] == 100 == len(body["names"])
    assert body["names"][:3] == ["Bot2", "Helper", "Name149"]
    assert "OldFriend" not in body["names"]
    write(C, rows[:4])
    assert C.get("/api/dictation-names").json()["names"] == ["Bot2", "Helper", "NewPlace", "OldFriend"]
