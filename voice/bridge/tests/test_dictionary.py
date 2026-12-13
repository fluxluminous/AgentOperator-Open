"""The dictionary on the phone (Dec 12, 2026): GET/POST /api/dictionary and /api/dictionary/remove,
and the agent names always in the transcriber's list but never on the screen. Fictional names only."""
import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import dictionary, dictnames, heardas


class Mgr:
    def __init__(self, rows):
        self.rows = rows

    async def roster(self):
        return self.rows


ROSTER = [
    {"session_id": "a", "name": "DeskBot (minimac)", "name_source": "claude", "nicknames": ["Desky"]},
    {"session_id": "b", "name": "project-folder", "name_source": "folder", "expected_name": "Pathfinder"},
    {"session_id": "c", "name": "Scratchy", "name_source": "claude", "scratch": True},
]


@pytest.fixture
def C(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_FLEET_DIR", str(tmp_path))
    monkeypatch.setattr(dictionary, "_words", lambda: frozenset({"calm", "spot", "ordinary"}))
    app = FastAPI()
    app.include_router(dictionary.router)
    app.include_router(dictnames.router)
    app.state.mgr = Mgr(ROSTER)
    c = TestClient(app)
    c.dir = tmp_path
    return c


def doc(C):
    return json.loads((C.dir / "names.json").read_text())


def test_agent_names_from_the_roster():
    assert dictionary.agent_names(ROSTER) == ["DeskBot", "Desky", "Pathfinder"]


def test_yes_to_an_edit_learns_the_correction_and_it_is_used(C):
    r = C.post("/api/dictionary", json={"heard": "DeskPot", "meant": "DeskBot", "learned": True}).json()
    assert r == {"ok": True, "meant": "DeskBot", "heard": "DeskPot"}
    e = doc(C)["entries"]["deskbot"]
    assert e["heard_as"] == ["DeskPot"] and e["learned_heard"] == ["DeskPot"] and e["kind"] == "agent"
    rows = C.get("/api/dictionary").json()["entries"]
    assert rows == [{"heard": "DeskPot", "meant": "DeskBot", "learned": True}]
    # later dictation: the bridge puts the heard form back to the name
    rx, to = heardas.build(doc(C)["entries"], words=frozenset())
    assert heardas.correct("ask deskpot to check", rx=rx, to=to)[0] == "ask DeskBot to check"
    assert (C.dir / "names.jsonl").read_text().count('"learned"') == 1


def test_ordinary_heard_words_add_only_the_name(C):
    r = C.post("/api/dictionary", json={"heard": "calm spot", "meant": "Zorblax", "learned": True}).json()
    assert r["ok"] and r["heard"] == "" and "ordinary words" in r["note"]
    assert doc(C)["entries"]["zorblax"]["heard_as"] == []
    assert C.get("/api/dictionary").json()["entries"] == [{"heard": "", "meant": "Zorblax", "learned": True}]


def test_added_by_hand_and_removed_with_one_tap(C):
    assert C.post("/api/dictionary", json={"heard": "Kwelly", "meant": "Quelly"}).json()["ok"]
    assert C.get("/api/dictionary").json()["entries"] == [{"heard": "Kwelly", "meant": "Quelly", "learned": False}]
    assert C.post("/api/dictionary/remove", json={"heard": "Kwelly", "meant": "Quelly"}).json()["ok"]
    # the name added by hand stays as its own row; one more tap takes it away
    assert C.get("/api/dictionary").json()["entries"] == [{"heard": "", "meant": "Quelly", "learned": False}]
    assert C.post("/api/dictionary/remove", json={"heard": "", "meant": "Quelly"}).json()["ok"]
    assert C.get("/api/dictionary").json()["entries"] == []
    assert C.post("/api/dictionary/remove", json={"heard": "", "meant": "Quelly"}).status_code == 404


def test_a_learned_name_goes_with_its_only_correction(C):
    C.post("/api/dictionary", json={"heard": "Brixelt", "meant": "Brixel", "learned": True})
    C.post("/api/dictionary/remove", json={"heard": "Brixelt", "meant": "Brixel"})
    assert "brixel" not in doc(C)["entries"]


def test_agent_names_hidden_on_the_screen_but_first_for_the_transcriber(C):
    (C.dir / "names.json").write_text(json.dumps({"v": 1, "entries": {
        "helperbot": {"name": "HelperBot", "kind": "agent", "heard_as": []},
        "comsy": {"name": "Desky", "kind": "other", "heard_as": []},
        "mira": {"name": "Mira", "kind": "person", "heard_as": [], "updated_at": 5}}}))
    assert C.get("/api/dictionary").json()["entries"] == [{"heard": "", "meant": "Mira", "learned": False}]
    names = C.get("/api/dictation-names").json()["names"]
    assert names[:3] == ["DeskBot", "Desky", "Pathfinder"] and "HelperBot" in names and "Mira" in names
    assert len(names) == len(set(n.casefold() for n in names))


def test_bad_names_are_refused(C):
    r = C.post("/api/dictionary", json={"heard": "x", "meant": "someone@example.com"})
    assert r.status_code == 400 and not r.json()["ok"]
