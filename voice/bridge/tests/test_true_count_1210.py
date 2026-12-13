"""The number is true and the round is never stuck, bridge side (Dec 10, 2026; app/liveround.py).

Casey, about 12:20 PM, the bolt at 3, all three loops of The Surveyor, which had said nothing because
it was busy: [the owner's words, omitted]
About 12:30 PM: [the owner's words, omitted]

.

- round_ready(nothing) is refused (409, code unsettled) while a loop the round named for that agent still
  counts by its own file (the fleet's "still"), unless its Context does not fit where he is now.
- An accepted "nothing" names the loops it settled (view and event), for SETTLED_KEEP_S.
- A prepare that timed out is asked again after TIMEOUT_AGAIN_S (not 10 minutes), unless busy.
The fleet run is a stub: no session, inbox or ssh is touched.
"""
import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import liveround as R
from app import livehandoff as H

from test_liveround import Clock, stop, book


def test_nothing_is_refused_while_a_named_loop_still_counts(tmp_path):
    c = Clock()
    b = book(tmp_path, c)
    b.start([stop("s1", "OperatorLab", ids=("L-208", "L-210", "L-247"))], fresh=True)
    code, out = b.ready({"session_id": "s1"}, nothing=True, still=[{"id": "L-208"}, {"id": "L-247"}, {"id": "L-300"}])
    assert code == 409 and out["code"] == "unsettled"
    assert [x["id"] for x in out["left"]] == ["L-208", "L-247"]  # L-300 was not named: not this round's
    assert b.view()["agents"][0]["status"] == "asked"  # nothing kept
    ev = [json.loads(x) for x in (tmp_path / "rounds.jsonl").read_text().splitlines()]
    assert ev[-1]["event"] == "round-nothing-refused" and ev[-1]["left"] == ["L-208", "L-247"]


def test_nothing_is_accepted_once_each_loop_is_settled_and_names_them(tmp_path):
    c = Clock()
    b = book(tmp_path, c)
    b.start([stop("s1", "OperatorLab", ids=("L-208", "L-210"))], fresh=True)
    # L-208 deferred with loop_defer, L-210 closed: neither still counts
    code, out = b.ready({"session_id": "s1"}, nothing=True, still=[{"id": "L-99"}])
    assert code == 200 and out["status"] == "nothing"
    a = b.view()["agents"][0]
    assert a["settled"] == ["L-208", "L-210"] and a["loops"] == ["L-208", "L-210"]
    c.t += R.SETTLED_KEEP_S + 1
    assert "settled" not in b.view()["agents"][0]


def test_a_loop_that_does_not_fit_where_he_is_is_settled_by_its_context(tmp_path):
    b = book(tmp_path)
    b.start([stop("s1", "TeamClip", ids=("L-7",))], fresh=True)
    still = [{"id": "L-7", "context": "shop"}]
    assert b.ready({"session_id": "s1"}, nothing=True, still=still, held=lambda it: it.get("context") == "shop")[0] == 200


def test_an_older_fleet_without_still_is_taken_as_before(tmp_path):
    b = book(tmp_path)
    b.start([stop("s1", "DeskBot")], fresh=True)
    code, out = b.ready({"session_id": "s1"}, nothing=True)
    assert code == 200 and out["status"] == "nothing"
    assert "settled" not in b.view()["agents"][0]


def test_a_timed_out_prepare_is_asked_again_soon_unless_busy(tmp_path):
    c = Clock()
    b = book(tmp_path, c)
    b.start([stop("s1", "OperatorLab"), stop("s2", "Zest")], fresh=True)
    c.t += R.READY_S + 1
    assert {a["status"] for a in b.view()["agents"]} == {"timeout"}
    assert b.start([stop("s1", "OperatorLab"), stop("s2", "Zest")]) == []  # too soon
    c.t = 1000.0 + R.TIMEOUT_AGAIN_S
    busy = {"s2"}
    got = b.start([stop("s1", "OperatorLab"), stop("s2", "Zest")], busy=lambda sid: sid in busy)
    assert [s["agent"] for s in got] == ["OperatorLab"]  # s2 is in a turn: its message waits in its inbox
    assert R.TIMEOUT_AGAIN_S < R.ASK_AGAIN_S


def test_the_loops_keep_their_since_for_the_old_mark():
    assert R._loops([{"id": "L-2", "title": "Domain", "since": "2026-11-02"}, {"id": "L-3", "since": "soon"}]) == [
        {"id": "L-2", "title": "Domain", "since": "2026-11-02"}, {"id": "L-3", "title": ""}]


@pytest.fixture
def wired(tmp_path, monkeypatch):
    monkeypatch.setattr(R, "LOG_PATH", tmp_path / "rounds.jsonl")
    monkeypatch.setattr(H, "LOG_PATH", None)

    class M:
        config_dir = str(tmp_path)
        _last_rows = []

        def __init__(self):
            self.sent = []

        def broadcast_all(self, ev):
            self.sent.append(ev)
    app = FastAPI()
    app.include_router(R.router)
    app.state.mgr = M()

    async def preparer(targets, rid):
        return {"ok": True, "asked": [t["agent"] for t in targets], "failed": {}}
    app.state.round_preparer = preparer

    class Feed:
        read_at = 999.0
        fast_until = 0.0
    app.state.loopfeed = Feed()
    return app


def test_http_refusal_then_honest_nothing_reads_the_feed_again(wired):
    c = TestClient(wired)
    c.post("/api/round/start", json={"stops": [stop("s1", "OperatorLab", ids=("L-208",))], "fresh": True})
    r = c.post("/api/round/ready", json={"caller": {"session_id": "s1"}, "nothing": True, "still": [{"id": "L-208"}]})
    assert r.status_code == 409 and r.json()["code"] == "unsettled" and r.json()["left"] == [{"id": "L-208", "title": "t L-208"}]
    assert wired.state.loopfeed.read_at == 999.0
    r = c.post("/api/round/ready", json={"caller": {"session_id": "s1"}, "nothing": True, "still": []})
    assert r.status_code == 200 and r.json()["status"] == "nothing"
    assert wired.state.loopfeed.read_at == 0.0 and wired.state.loopfeed.fast_until > 0
    assert wired.state.mgr.sent[-1]["settled"] == ["L-208"]
