"""Quick to-dos in the round, the to-do purge, the return rule: bridge side (L-252, Dec 12, 2026).

Casey's words, relayed by the to-do agent: [the owner's words, omitted]


- A quick to-do he answered in a round is kept in todo-seen.json (POST /api/loops/answered, and the live
  round's POST /api/round/answered with his words) and leaves the page's items at once.
- The round for one agent (a stop marked purge) gets ALL that agent's to-do loops from the loop feed.
The fleet run is a stub: no session, inbox or ssh is touched. Neutral names only.
"""
import time

import pytest

from app import liveround as R
from app import loopfeed as L

from test_liveround import stop, wired  # noqa: F401  (the fixture)


@pytest.fixture(autouse=True)
def _own_fleet_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_FLEET_DIR", str(tmp_path))  # never the live loop-gate.jsonl


def feed_res():
    def it(lid, quick=True, why="", agent="OKRbot"):
        return {"ref": f"{agent}@mac1/{lid}", "agent": agent, "machine": "mac1", "id": lid, "title": f"Do {lid}",
                "sig": f"s{lid}", "why": why, "todo": True, **({"quick": True} if quick else {})}
    items = [it("L-1"), it("L-2")]
    rest = [dict(items[0]), dict(items[1]), it("L-3", quick=False, why="to-do"), it("L-4", quick=False, why="to-do"),
            {"ref": "OKRbot@mac1/L-5", "agent": "OKRbot", "machine": "mac1", "id": "L-5", "title": "A plain loop",
             "sig": "s5", "why": ""},
            it("L-9", agent="CoinBot")]
    return {"items": items, "all": rest, "at": time.time()}


def test_todo_loops_lists_every_todo_of_one_agent():
    got = L.todo_loops(feed_res(), "okrbot", "mac1")
    assert [x["id"] for x in got] == ["L-1", "L-2", "L-3", "L-4"]
    assert L.todo_loops(feed_res(), "OKRbot", "othermac") == []
    gone = {"OKRbot@mac1/L-3#sL-3": {"ref": "OKRbot@mac1/L-3", "sig": "sL-3"}}
    assert [x["id"] for x in L.todo_loops(feed_res(), "OKRbot", "", gone)] == ["L-1", "L-2", "L-4"]


def test_purge_fill_adds_the_todos_and_drops_an_empty_purge():
    s = dict(stop("s1", "OKRbot", machine="mac1", ids=("L-5",)), purge=True)
    out = R.purge_fill([s, stop("s2", "CoinBot", ids=("L-9",))], feed_res())
    assert [x["id"] for x in out[0]["loops"]] == ["L-5", "L-1", "L-2", "L-3", "L-4"]
    assert out[1]["loops"] == [{"id": "L-9", "title": "t L-9"}]  # not a purge: as sent
    empty = dict(stop("s3", "DeskBot", ids=()), purge=True)
    assert R.purge_fill([empty], feed_res()) == []
    st = R._stop(out[0])
    assert st["purge"] is True and len(st["loops"]) == 5
    many = dict(stop("s1", "OKRbot", ids=tuple(f"L-{n}" for n in range(1, 70))), purge=True)
    assert len(R._stop(many)["loops"]) == R.PURGE_LOOPS
    assert len(R._stop(dict(many, purge=False))["loops"]) == R.MAX_LOOPS


def test_a_seen_quick_todo_leaves_the_items_at_once():
    now = time.time()
    seen = L._feed().record_todo_seen({}, "OKRbot@mac1/L-1", now - 60)
    out = L.shape(feed_res(), [], {}, now, todo_seen=seen)
    assert [i["id"] for i in out["items"]] == ["L-2"] and out["excluded"]["to-do-answered"] == 1


def test_own_words_drops_the_app_note():
    assert L.own_words("Do it Friday.\n(App note: Casey is answering ...)") == "Do it Friday."


def test_the_purge_reaches_the_prepare_and_a_live_answer_keeps_the_todo_seen(wired, tmp_path, monkeypatch):
    f = L.Feed(store=L.AnswerStore(tmp_path / "loop-answers.json"))
    f.res = feed_res()
    wired.app.state.loopfeed = f
    s = dict(stop("s1", "OKRbot", machine="mac1", ids=()), purge=True)
    v = wired.c.post("/api/round/start", json={"stops": [s], "again": True, "why": "one"}).json()
    assert v["asked"] == ["s1"]
    targets, _ = wired.calls[0]
    assert targets[0]["purge"] is True and [x["id"] for x in targets[0]["loops"]] == ["L-1", "L-2", "L-3", "L-4"]
    # its opening for L-3 lands and he answers it
    b = R.book_for(wired.app)
    assert b.ready({"session_id": "s1"}, opening="Shall we drop the L-3 errand?", loop="L-3")[0] == 200
    b.landed("s1", 1)
    wired.c.post("/api/round/answered", json={"session_id": "s1", "n": 1,
                                             "text": "Drop it.\n(App note: Casey is answering ...)"})
    assert "OKRbot@mac1/L-3" in f.seen.read()
    # a question back is no answer
    assert b.ready({"session_id": "s1"}, opening="And L-4?", loop="L-4")[0] == 200
    b.landed("s1", 2)
    wired.c.post("/api/round/answered", json={"session_id": "s1", "n": 2, "text": "Which one is that?"})
    assert "OKRbot@mac1/L-4" not in f.seen.read()


def test_answered_in_the_canned_path_keeps_it_seen(tmp_path):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    app = FastAPI()
    app.include_router(L.router)
    f = L.Feed(store=L.AnswerStore(tmp_path / "loop-answers.json"), noter=lambda *a: {"ok": True})
    f.res = feed_res()
    app.state.loopfeed = f

    async def noter(*a):
        return {"ok": True}
    f.noter = noter
    c = TestClient(app)
    c.post("/api/loops/answered", json={"ref": "OKRbot@mac1/L-1", "sig": "sL-1", "text": "Tomorrow."})
    c.post("/api/loops/answered", json={"ref": "OKRbot@mac1/L-5", "sig": "s5", "text": "Yes."})
    assert list(f.seen.read()) == ["OKRbot@mac1/L-1"]  # only a to-do
