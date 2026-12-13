"""His "No longer relevant" and Later on a loop (loopfeed.py; Casey, Dec 6, 2026, about 10:30 PM and
10:50 PM): out of the round and the list at once, the agent told through the session's send, a
rewritten question back, the undo, and the fleet's held loops shown as held."""
import json
import time

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import loopfeed as L

ITEM = {"ref": "TideOS@bluemac/L-10", "id": "L-10", "agent": "TideOS", "machine": "bluemac",
        "line": "Can you unlock Wren's iPad?", "source": "question", "sig": "s10", "due": "", "since": ""}
OTHER = {"ref": "DeskBot@redmac/L-3", "id": "L-3", "agent": "DeskBot", "machine": "redmac",
         "line": "Matte or gloss?", "source": "question", "sig": "s3", "due": "", "since": ""}
HELD = {"ref": "TideOS@bluemac/L-41", "id": "L-41", "agent": "TideOS", "machine": "bluemac",
        "line": "Renew the domain?", "sig": "s41", "why": "stale",
        "held": {"reason": "stale", "touched": "2026-11-16", "fresh_days": 3}}
RES = {"items": [ITEM, OTHER], "excluded": {"stale": 1}, "by_agent": {}, "at": 1.0,
       "all": [dict(ITEM, why=""), dict(OTHER, why=""), HELD]}
ROWS = [{"session_id": "flow-sid", "persona": "TideOS", "machine": "bluemac", "live": True}]
TEXT = ("[loop L-10] No longer relevant (Casey, 10:31 PM). Close this loop, or correct who it waits on. "
        "Then recheck every other loop of yours that waits on Casey: close what is done, delegated or "
        "answered, and put a Deferred until date on what is parked.")


class Mgr:
    _last_rows = ROWS

    def __init__(self):
        self.sent = []
        self.delivery = None

    async def send(self, sid, text, utterance_id=None, message_id=None, **kw):
        if message_id in [m for _, _, m in self.sent]:
            return "t-dup"
        self.sent.append((sid, text, message_id))
        return f"t{len(self.sent)}"


@pytest.fixture
def C(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_FLEET_DIR", str(tmp_path))

    async def runner():
        return json.loads(json.dumps(RES))
    app = FastAPI()
    app.include_router(L.router)
    app.state.mgr = Mgr()
    app.state.loopfeed = L.Feed(runner=runner, store=L.AnswerStore(tmp_path / "loop-answers.json"))
    monkeypatch.setattr(L, "mode", lambda request: "all")
    c = TestClient(app)
    c.app_ = app
    c.tmp = tmp_path
    return c


def refs(c, path="/api/loops/owner"):
    return [i["ref"] for i in c.get(path).json()["items"]]


def test_dismiss_takes_it_out_at_once_and_tells_the_agent(C):
    assert sorted(refs(C)) == ["DeskBot@redmac/L-3", "TideOS@bluemac/L-10"]
    r = C.post("/api/loops/dismiss", json={**{k: ITEM[k] for k in ("ref", "sig", "id", "agent", "machine")},
                                           "how": "press", "text": TEXT, "line": ITEM["line"]}).json()
    assert r["ok"] and r["delivered"] is True
    assert refs(C) == ["DeskBot@redmac/L-3"]  # the round, every device, before the fleet is read again
    assert C.get("/api/loops/owner").json()["excluded"]["dismissed"] == 1
    every = C.get("/api/loops/all").json()
    assert "TideOS@bluemac/L-10" not in [i["ref"] for i in every["items"]]
    assert every["dismissed"][0]["ref"] == "TideOS@bluemac/L-10"  # the undo list
    sent = C.app_.state.mgr.sent
    assert sent == [("flow-sid", TEXT, sent[0][2])] and sent[0][2].startswith("loop-dismiss-")
    log = [json.loads(x) for x in (C.tmp / "loop-gate.jsonl").read_text().splitlines()]
    assert [x["event"] for x in log] == ["loop-dismissed", "loop-dismiss-delivered"]
    store = json.loads((C.tmp / "loop-dismissed.json").read_text())
    assert store["TideOS@bluemac/L-10#s10"]["delivered"] is True and store["TideOS@bluemac/L-10#s10"]["how"] == "press"


def test_a_rewritten_question_comes_back_and_undo_brings_it_back(C):
    C.post("/api/loops/dismiss", json={"ref": ITEM["ref"], "sig": "s10", "id": "L-10", "deliver": False})
    assert "TideOS@bluemac/L-10" not in refs(C)
    RES2 = dict(RES, items=[dict(ITEM, sig="s10b"), OTHER])
    C.app_.state.loopfeed.res = RES2  # the agent rewrote its question
    assert "TideOS@bluemac/L-10" in refs(C)
    C.app_.state.loopfeed.res = RES
    assert "TideOS@bluemac/L-10" not in refs(C)
    assert C.post("/api/loops/undismiss", json={"key": "TideOS@bluemac/L-10#s10"}).json()["found"]
    assert "TideOS@bluemac/L-10" in refs(C)
    assert C.app_.state.mgr.sent == []  # deliver false: the page sent it as his answer


def test_no_session_leaves_it_to_the_fleet(C):
    r = C.post("/api/loops/dismiss", json={"ref": OTHER["ref"], "sig": "s3", "id": "L-3", "text": TEXT.replace("L-10", "L-3")}).json()
    assert r["delivered"] is False and r["why"] == "no session"
    store = json.loads((C.tmp / "loop-dismissed.json").read_text())
    assert store["DeskBot@redmac/L-3#s3"]["delivered"] is False  # the gate pass sends it


def test_a_message_for_another_loop_is_refused(C):
    r = C.post("/api/loops/dismiss", json={"ref": ITEM["ref"], "sig": "s10", "id": "L-10", "text": "[loop L-11] hi"})
    assert r.status_code == 400


def test_held_loops_are_listed_with_why_and_never_offered(C):
    every = C.get("/api/loops/all").json()
    h = next(i for i in every["items"] if i["ref"] == HELD["ref"])
    assert h["held"]["reason"] == "stale"
    assert HELD["ref"] not in refs(C)


def test_later_hides_until_the_time_and_tells_the_agent(C):
    until = time.time() + 3600
    r = C.post("/api/loops/later", json={"ref": ITEM["ref"], "sig": "s10", "id": "L-10", "agent": "TideOS",
                                         "machine": "bluemac", "until": until, "how": "list",
                                         "text": "[loop L-10] Later (Casey, 10:51 PM): until today 11:51 PM."}).json()
    assert r["ok"] and r["delivered"] is True
    assert refs(C) == ["DeskBot@redmac/L-3"]
    assert ITEM["ref"] not in [i["ref"] for i in C.get("/api/loops/all").json()["items"]]
    # any text: a rewrite during the wait stays hidden
    C.app_.state.loopfeed.res = dict(RES, items=[dict(ITEM, sig="other"), OTHER])
    assert ITEM["ref"] not in refs(C)
    # past the time: back
    store = json.loads((C.tmp / "loop-later.json").read_text())
    store[ITEM["ref"]]["until"] = time.time() - 1
    (C.tmp / "loop-later.json").write_text(json.dumps(store))
    assert ITEM["ref"] in refs(C)
    assert C.post("/api/loops/later", json={"ref": ITEM["ref"], "sig": "s10", "id": "L-10", "until": time.time() - 5}).status_code == 400
