"""His answer reaches the agents that track the loop: bridge side (Dec 12, 2026).

Casey, Dec 10: [the owner's words, omitted]. When he answers a loop (a live round stop,
or a loop stop), the bridge starts `fleet.py loop-tracked` with his words (detached, low priority), which
tells every agent whose loop Tracks it or carries the same List item. Here the teller is a recorder: no
fleet read and no message is ever sent from a test. A covered to-do never joins the purge.
Neutral names only.
"""
import time
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import liveround as R
from app import loopfeed as L

from test_liveround import stop, wired  # noqa: F401  (the fixture)


@pytest.fixture(autouse=True)
def _own_fleet_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_FLEET_DIR", str(tmp_path))


def res():
    return {"items": [{"ref": "CoinBot@mac1/L-88", "agent": "CoinBot", "machine": "mac1", "id": "L-88",
                       "title": "Otters", "sig": "s88", "why": "", "list_item": "otters"}],
            "all": [{"ref": "OKRbot@mac1/L-108", "agent": "OKRbot", "machine": "mac1", "id": "L-108",
                     "title": "Otters to-do", "sig": "s108", "why": "covered-by", "todo": True},
                    {"ref": "OKRbot@mac1/L-109", "agent": "OKRbot", "machine": "mac1", "id": "L-109",
                     "title": "Other to-do", "sig": "s109", "why": "to-do", "todo": True}],
            "at": time.time()}


def test_a_covered_todo_is_not_in_the_purge():
    assert [x["id"] for x in L.todo_loops(res(), "OKRbot")] == ["L-109"]


def test_a_live_answer_tells_the_trackers(wired, tmp_path):
    told = []
    wired.app.state.tell_trackers = lambda *a: told.append(a) or True
    f = L.Feed(store=L.AnswerStore(tmp_path / "loop-answers.json"))
    f.res = res()
    wired.app.state.loopfeed = f
    wired.c.post("/api/round/start", json={"stops": [stop("s1", "CoinBot", machine="mac1", ids=("L-88",))], "fresh": True})
    b = R.book_for(wired.app)
    assert b.ready({"session_id": "s1"}, opening="Did the Otters pay all of it?", loop="L-88")[0] == 200
    b.landed("s1", 1)
    wired.c.post("/api/round/answered", json={"session_id": "s1", "n": 1,
                                             "text": "Yes, the full amount.\n(App note: Casey is answering ...)"})
    assert told == [("CoinBot", "mac1", "L-88", "Yes, the full amount.", "round")]
    wired.c.post("/api/round/answered", json={"session_id": "s1", "n": 1, "text": "What do you mean?"})
    assert len(told) == 1  # a request for context is no answer


def test_a_loop_stop_answer_tells_the_trackers(tmp_path):
    app = FastAPI()
    app.include_router(L.router)
    f = L.Feed(store=L.AnswerStore(tmp_path / "loop-answers.json"))

    async def noter(*a):
        return {"ok": True}
    f.noter = noter
    f.res = res()
    app.state.loopfeed = f
    told = []
    app.state.tell_trackers = lambda *a: told.append(a) or True
    c = TestClient(app)
    c.post("/api/loops/answered", json={"ref": "CoinBot@mac1/L-88", "sig": "s88", "text": "All of it."})
    assert told == [("CoinBot", "mac1", "L-88", "All of it.", "loop-stop")]


def test_the_real_teller_starts_the_fleet_command_detached(monkeypatch):
    calls = []
    monkeypatch.setattr("subprocess.Popen", lambda args, **kw: calls.append((args, kw)) or SimpleNamespace())
    assert L._spawn_tracked("CoinBot", "mac1", "l88", "All of it.", "round") is True
    args, kw = calls[0]
    assert args[:3] == ["nice", "-n", "10"] and args[4:9] == [str(L.FLEET_SRC / "fleet.py"), "loop-tracked", "CoinBot", "L-88", "All of it."]
    assert args[-4:] == ["--machine", "mac1", "--via", "round"] and kw["start_new_session"] is True
    assert L._spawn_tracked("CoinBot", "mac1", "L-88", "Which?", "round") is False and len(calls) == 1
