"""The answered hold, bridge side (Dec 10, 2026; app/loopfeed.py, app/liveround.py). His rulings that
day: the number reflects what truly needs him; "the issue of not actually seeing all of the truly open
rounds is definitely important".

- POST /api/loops/answered holds a loop only for an answer: an empty one, a question back or a request
  for context never holds it.
- The live round's path (round-answered) never holds a stored loop.
- A new opening for a loop (round_ready with loop) ends the hold an earlier answer put on it.
Neutral names only (agents builder, planner). Nothing real is read or written: a temporary fleet folder.
"""
import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import liveround as R
from app import livehandoff as H
from app import loopfeed as L

ITEM = {"ref": "builder@mac1/L-4", "id": "L-4", "agent": "builder", "machine": "mac1", "line": "Print now?",
        "source": "question", "sig": "s4", "due": "", "since": "2026-12-01", "qsig": "q4", "confirmed": ""}
ROWS = [{"session_id": "s-b", "persona": "builder", "persona_main": True, "machine": "mac1", "live": True}]


@pytest.fixture
def W(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_FLEET_DIR", str(tmp_path))
    monkeypatch.setattr(R, "LOG_PATH", tmp_path / "rounds.jsonl")
    monkeypatch.setattr(H, "LOG_PATH", None)

    async def runner():
        return {"items": [dict(ITEM)], "all": [dict(ITEM)], "excluded": {}, "by_agent": {}, "at": 0}

    async def no_synth(*a, **k):
        return None
    monkeypatch.setattr(H, "_presynth", no_synth)

    class M:
        config_dir = str(tmp_path)
        _last_rows = ROWS

        def broadcast_all(self, ev):
            pass
    app = FastAPI()
    app.include_router(L.router)
    app.include_router(R.router)
    app.state.mgr = M()
    app.state.loopfeed = L.Feed(runner=runner, store=L.AnswerStore(tmp_path / "loop-answers.json"))

    async def preparer(targets, rid):
        return {"ok": True, "asked": [t["agent"] for t in targets]}
    app.state.round_preparer = preparer
    monkeypatch.setattr(L, "mode", lambda request: "all")

    class O:
        pass
    o = O()
    o.c, o.app, o.tmp = TestClient(app), app, tmp_path
    return o


def refs(W):
    return [i["ref"] for i in W.c.get("/api/loops/owner").json()["items"]]


def stored(W):
    p = W.tmp / "loop-answers.json"
    return json.loads(p.read_text()) if p.exists() else {}


def post(W, text, **kw):
    return W.c.post("/api/loops/answered", json={"ref": ITEM["ref"], "sig": "s4", "sid": "s-b", "text": text,
                                                 "note": False, **kw}).json()


def test_only_an_answer_holds_the_loop(W):
    assert refs(W) == [ITEM["ref"]]
    assert post(W, "") == {"ok": True, "held": False, "empty": True}
    assert post(W, "I need more context") == {"ok": True, "asked_back": True}
    assert post(W, "What are you referring to") == {"ok": True, "asked_back": True}
    assert post(W, "Which kit?") == {"ok": True, "asked_back": True}
    assert stored(W) == {} and refs(W) == [ITEM["ref"]]
    assert post(W, "Yes, print it.") == {"ok": True}
    assert ITEM["ref"] in stored(W) and refs(W) == []


def test_the_live_round_answer_never_holds_a_stored_loop(W):
    c = W.c
    refs(W)
    c.post("/api/round/start", json={"stops": [{"session_id": "s-b", "name": "builder", "agent": "builder",
                                                "machine": "mac1", "loops": [{"id": "L-4", "title": "t"}]}],
                                     "fresh": True, "why": "tap"})
    assert c.post("/api/round/ready", json={"caller": {"session_id": "s-b"}, "opening": "Builder. Print now?",
                                            "loop": "L-4"}).status_code == 200
    c.post("/api/round/landed", json={"session_id": "s-b", "n": 1})
    c.post("/api/round/answered", json={"session_id": "s-b", "n": 1})
    assert stored(W) == {} and refs(W) == [ITEM["ref"]]


def test_a_new_opening_for_the_loop_ends_an_earlier_answer_hold(W):
    c = W.c
    refs(W)
    assert post(W, "Not yet.") == {"ok": True} and refs(W) == []
    W.app.state.loopfeed.store.record("planner@mac1/L-4", "p", 1e12)  # another agent's: kept
    c.post("/api/round/start", json={"stops": [{"session_id": "s-b", "name": "builder", "agent": "builder",
                                                "machine": "mac1", "loops": [{"id": "L-4", "title": "t"}]}],
                                     "fresh": True, "why": "tap"})
    assert c.post("/api/round/ready", json={"caller": {"session_id": "s-b"}, "opening": "Builder. Black or white?",
                                            "loop": "L-4"}).status_code == 200
    assert list(stored(W)) == ["planner@mac1/L-4"]
    assert refs(W) == [ITEM["ref"]]


def test_release_matches_agent_machine_and_loop(tmp_path):
    s = L.AnswerStore(tmp_path / "a.json")
    for r in ("builder@mac1/L-4", "builder@mac2/L-4", "builder@mac1/L-5", "planner@mac1/L-4"):
        s.record(r, "x", 1e12)
    assert s.release("Builder", "mac1", "L-4") == ["builder@mac1/L-4"]
    assert sorted(s.release("builder", "", "l4")) == ["builder@mac2/L-4"]
    assert sorted(s.read()) == ["builder@mac1/L-5", "planner@mac1/L-4"]
    assert s.release("", "mac1", "L-4") == [] and s.release("builder", "mac1", "nope") == []
