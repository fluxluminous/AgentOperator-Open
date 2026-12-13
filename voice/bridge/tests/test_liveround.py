"""The live Lightning round on the bridge (L-240, Dec 9, 2026; app/liveround.py): a round start asks
the agents of the page's stops to prepare (once), their round_ready makes them ready or nothing,
an agent that does not answer in READY_S is left out (and joins when it answers late), a presented
opening is used and joins the agent's history, and every step is logged. The fleet run is a stub:
no session, inbox or ssh is touched."""
import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import liveround as R
from app import livehandoff as H


class Clock:
    def __init__(self, t=1000.0):
        self.t = t

    def __call__(self):
        return self.t


def stop(sid, agent, machine="redmac", ids=("L-1",), name=None):
    return {"session_id": sid, "name": name or agent, "agent": agent, "machine": machine,
            "loops": [{"id": i, "title": f"t {i}"} for i in ids]}


def book(tmp_path, clock=None):
    return R.RoundBook(tmp_path / "round.json", log_path=tmp_path / "rounds.jsonl", clock=clock or Clock())


def events(tmp_path):
    return [json.loads(x) for x in (tmp_path / "rounds.jsonl").read_text().splitlines()]


def test_start_asks_each_agent_once_and_ready_answers(tmp_path):
    c = Clock()
    b = book(tmp_path, c)
    ask = b.start([stop("s1", "DeskBot", ids=("L-1", "L-2")), stop("s2", "ZestFX", "bluemac"), {"agent": "x"}], fresh=True)
    assert [s["agent"] for s in ask] == ["DeskBot", "ZestFX"]
    rid = b.round["id"]
    assert b.on() and {a["status"] for a in b.view()["agents"]} == {"asked"}
    c.t += 12
    code, out = b.ready({"session_id": "s1", "name": "DeskBot"}, "[quiet] DeskBot here. Matte or gloss?", "L-2")
    assert code == 200 and out["status"] == "ready" and out["n"] == 1 and out["opening"] == "DeskBot here. Matte or gloss?"
    code, out = b.ready({"session_id": "other", "name": "ZestFX", "machine": "bluemac"}, nothing=True)
    assert code == 200 and out["status"] == "nothing"  # matched by name on its Mac
    v = {a["session_id"]: a for a in b.view()["agents"]}
    assert v["s1"]["opening"] == "DeskBot here. Matte or gloss?" and v["s1"]["loop"] == "L-2"
    assert "opening" not in v["s2"]
    # The same round again (more stops, or his reload): nobody is asked twice.
    assert b.start([stop("s1", "DeskBot", ids=("L-1", "L-2")), stop("s2", "ZestFX", "bluemac")]) == []
    assert b.round["id"] == rid
    ev = events(tmp_path)
    assert [e["event"] for e in ev] == ["round-start", "round-ask", "round-ready", "round-nothing", "round-ask"]
    assert ev[2]["after_s"] == 12.0 and ev[2]["loop"] == "L-2"
    assert ev[4]["kept"] == {"ready": 1, "nothing": 1}


def test_refusals(tmp_path):
    b = book(tmp_path)
    assert b.ready({"session_id": "s1"}, "Hi.")[0] == 409  # never asked
    b.start([stop("s1", "DeskBot")], fresh=True)
    assert b.ready({"session_id": "s1"}, "  ")[0] == 400
    assert b.ready({"session_id": "s9", "name": "Someone"}, "Hi.")[0] == 409


def test_timeout_then_a_late_ready_joins(tmp_path):
    c = Clock()
    b = book(tmp_path, c)
    b.start([stop("s1", "DeskBot")], fresh=True)
    c.t += R.READY_S + 1
    assert b.view()["agents"][0]["status"] == "timeout"
    code, out = b.ready({"session_id": "s1"}, "DeskBot here. One thing?")
    assert code == 200 and out["status"] == "ready"
    ev = events(tmp_path)
    assert ev[-2]["event"] == "round-timeout" and ev[-2]["after_s"] == R.READY_S + 1
    assert ev[-1]["event"] == "round-ready" and ev[-1]["late"] is True


def test_asked_again_only_after_a_while_or_for_a_new_loop(tmp_path):
    c = Clock()
    b = book(tmp_path, c)
    b.start([stop("s1", "DeskBot"), stop("s2", "Flex")], fresh=True)
    b.ready({"session_id": "s1"}, nothing=True)
    c.t += R.READY_S + 1  # s2 timed out
    c.t += 60
    # He turns the round off and on: neither is woken again so soon.
    b.end("off")
    assert b.start([stop("s1", "DeskBot"), stop("s2", "Flex")], fresh=True) == []
    # A loop it was not asked about: asked again.
    assert [s["agent"] for s in b.start([stop("s1", "DeskBot", ids=("L-1", "L-5"))])] == ["DeskBot"]
    c.t += R.ASK_AGAIN_S
    assert [s["agent"] for s in b.start([stop("s2", "Flex")], fresh=True)] == ["Flex"]


def test_ready_of_an_earlier_round_is_asked_again_and_used_once(tmp_path):
    c = Clock()
    b = book(tmp_path, c)
    b.start([stop("s1", "DeskBot")], fresh=True)
    b.ready({"session_id": "s1"}, "DeskBot here. Yes or no?")
    b.end("off")
    # Until Dec 12 a ready opening was kept across rounds. The re-ask gates (roundgates.py gate 1, his word
    # Dec 12): an opening of an earlier round is never presented; the new round asks the agent again.
    assert [s["agent"] for s in b.start([stop("s1", "DeskBot")], fresh=True)] == ["DeskBot"]
    assert b.view()["agents"][0]["status"] == "asked"
    b.ready({"session_id": "s1"}, "DeskBot here. Yes or no?")  # given again in this round (n 2): not his answer yet
    assert b.view()["agents"][0]["status"] == "ready"
    assert b.landed("s1", 1) is None  # not that opening
    c.t += 5
    e = b.landed("s1", 2)
    assert e and e["status"] == "used" and b.landed("s1", 2) is None
    assert b.answered("s1", 2) and not b.answered("nobody", 2)
    # His talk is done: the agent may prepare its next opening for a later pass.
    code, out = b.ready({"session_id": "s1"}, "DeskBot again. And the booth?")
    assert code == 200 and out["n"] == 3
    ev = events(tmp_path)
    assert [e["event"] for e in ev if e["event"] in ("round-landed", "round-answered")] == ["round-landed", "round-answered"]
    assert next(e for e in ev if e["event"] == "round-landed")["waited_s"] == 5.0


def test_a_cleared_agent_keeps_its_entry_under_its_new_session(tmp_path):
    b = book(tmp_path)
    b.start([stop("old", "DeskBot")], fresh=True)
    b.ready({"session_id": "old"}, "DeskBot here. Q?")
    assert b.start([stop("new", "DeskBot")]) == []
    assert [a["session_id"] for a in b.view()["agents"]] == ["new"]


def test_unreached_is_asked_again_and_survives_a_restart(tmp_path):
    c = Clock()
    b = book(tmp_path, c)
    ask = b.start([stop("s1", "DeskBot"), stop("s2", "Ghost")], fresh=True)
    b.sent({"ok": True, "asked": ["DeskBot"], "failed": {"Ghost": "no session"}}, ask)
    st = {a["session_id"]: a["status"] for a in b.view()["agents"]}
    assert st == {"s1": "asked", "s2": "unreached"}
    b2 = book(tmp_path, c)  # a bridge restart
    assert b2.on() and {a["session_id"]: a["status"] for a in b2.view()["agents"]} == st
    assert [s["agent"] for s in b2.start([stop("s2", "Ghost")])] == ["Ghost"]
    b2.sent({"error": "TimeoutError"}, [{"to": {"session_id": "s2"}, "agent": "Ghost"}])
    assert {a["session_id"]: a["status"] for a in b2.view()["agents"]}["s2"] == "unreached"
    assert [e["event"] for e in events(tmp_path)].count("round-unreached") == 2


def test_a_restart_mid_round_keeps_the_round_and_every_ready_opening(tmp_path):
    # Dec 9, 6:55 PM: a deploy restarted the bridge in the middle of his first live round (12 ready).
    c = Clock()
    b = book(tmp_path, c)
    b.start([stop("s1", "DeskBot"), stop("s2", "PlannerBot")], fresh=True)
    b.ready({"session_id": "s1"}, "DeskBot here. Q?", "L-1")
    b.ready({"session_id": "s2"}, "PlannerBot here. Redesign talk now?", "L-58")
    rid = b.round["id"]
    c.t += R.KEEP_S - 60  # kept for KEEP_S after the last change
    b2 = book(tmp_path, c)  # the restart
    v = b2.view()
    assert v["on"] and v["round"]["id"] == rid
    assert {a["session_id"]: (a["status"], a["opening"]) for a in v["agents"]} == {
        "s1": ("ready", "DeskBot here. Q?"), "s2": ("ready", "PlannerBot here. Redesign talk now?")}
    # The page's next read (its start again after a reload) asks nobody twice and keeps the round.
    assert b2.start([stop("s1", "DeskBot"), stop("s2", "PlannerBot")]) == [] and b2.round["id"] == rid
    c.t += 120  # past KEEP_S with the round on: a ready opening he has not heard is kept (L-290)
    assert len(book(tmp_path, c).view()["agents"]) == 2
    b3 = book(tmp_path, c)
    b3.end("off")
    c.t += R.KEEP_S + 60  # the round ended: gone after KEEP_S
    assert book(tmp_path, c).view()["agents"] == []


def test_a_used_opening_keeps_its_words_and_when_it_was_said(tmp_path):
    # The page keeps the agent's own prepare reply (and the fleet's verdict on it) from coming back as
    # a stop after a reload: it needs the opening and when it was presented.
    c = Clock()
    b = book(tmp_path, c)
    b.start([stop("s1", "PlannerBot")], fresh=True)
    b.ready({"session_id": "s1"}, "PlannerBot here. Q?")
    c.t += 3
    b.landed("s1", 1)
    a = b.view()["agents"][0]
    assert a["status"] == "used" and a["opening"] == "PlannerBot here. Q?" and a["landed_at"] == c.t


def test_again_asks_a_used_agent_at_once_for_the_round_for_one_agent(tmp_path):
    c = Clock()
    b = book(tmp_path, c)
    b.start([stop("s1", "DeskBot")], fresh=True)
    b.ready({"session_id": "s1"}, "DeskBot here. Q?")
    b.landed("s1", 1)
    assert b.start([stop("s1", "DeskBot")]) == []  # within ASK_AGAIN_S: not woken again
    assert [s["agent"] for s in b.start([stop("s1", "DeskBot")], again=True)] == ["DeskBot"]
    assert b.start([stop("s1", "DeskBot")], again=True) == []  # asked now: not twice
    b.ready({"session_id": "s1"}, "DeskBot again. Q2?")
    assert b.start([stop("s1", "DeskBot")], again=True) == []  # ready: kept
    assert b.view()["agents"][0]["n"] == 2


def test_stop_open_while_an_opening_was_just_said_or_answered(tmp_path):
    c = Clock(5000.0)
    b = book(tmp_path, c)
    p = tmp_path / "round.json"
    b.start([stop("s1", "DeskBot")], fresh=True)
    b.ready({"session_id": "s1"}, "DeskBot here. Q?")
    assert not R.stop_open(p, c.t)  # ready, not presented
    b.landed("s1", 1)
    assert R.stop_open(p, c.t + R.STOP_OPEN_S - 1)
    assert not R.stop_open(p, c.t + R.STOP_OPEN_S + 1)
    c.t += 200
    b.answered("s1", 1)
    assert R.stop_open(p, c.t + R.TALK_OPEN_S - 1) and not R.stop_open(p, c.t + R.TALK_OPEN_S + 1)
    b.end("off")
    assert not R.stop_open(p, c.t)  # the round off: never holds a deploy
    assert not R.stop_open(tmp_path / "missing.json") and not R.stop_open(None)


def test_end_logs_the_counts(tmp_path):
    b = book(tmp_path)
    b.start([stop("s1", "A"), stop("s2", "B")], fresh=True)
    b.ready({"session_id": "s1"}, "A here. Q?")
    assert b.end("off") and not b.end("off")
    last = events(tmp_path)[-1]
    assert last["event"] == "round-end" and last["counts"] == {"ready": 1, "asked": 1} and last["why"] == "off"


def test_round_opening_joins_the_history_as_a_normal_reply(tmp_path):
    hb = H.HandoffBook(tmp_path / "h.json", log_path=None, clock=Clock(2000.0))
    assert hb.said_extra("s1", "round-ab12-s1-1", "[quiet] A here. Q?", tag="round")
    assert not hb.said_extra("s1", "round-ab12-s1-1", "again")
    items = H.merge_openings([{"role": "user", "text": "hi", "ts": "1970-01-01T00:00:00.000Z"}], hb.said_for("s1"))
    it = items[-1]
    assert it["turn_id"] == "handoff-round-ab12-s1-1" and it["round_opening"] is True and "handoff_opening" not in it
    assert it["text"] == "A here. Q?"
    assert H.HandoffBook(tmp_path / "h.json", log_path=None).said_for("s1")[0]["tag"] == "round"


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
    calls = []

    async def preparer(targets, rid):
        calls.append((targets, rid))
        return {"ok": True, "asked": [t["agent"] for t in targets if t["agent"] != "Ghost"], "failed": {"Ghost": "gone"}}
    app.state.round_preparer = preparer

    async def no_synth(*a, **k):
        return None
    monkeypatch.setattr(H, "_presynth", no_synth)

    class O:
        pass
    o = O()
    o.c, o.app, o.calls = TestClient(app), app, calls
    return o


def test_prepare_targets_carry_where_he_is(wired, monkeypatch):
    """Dec 10: each prepare target carries where he is now in words (herenow.where_now), and the round's
    log keeps only the coarse label."""
    from app import herenow
    line = "Where he is now: at home. He can talk; he cannot do hands-on work at the shop."
    monkeypatch.setattr(herenow, "where_now", lambda request: {"place": "home", "line": line})
    rows = []
    monkeypatch.setattr(R.RoundBook, "_log", lambda self, row: rows.append(row))
    wired.c.post("/api/round/start", json={"stops": [stop("s1", "DeskBot")], "fresh": True, "why": "tap"})
    targets, _ = wired.calls[0]
    assert targets[0]["where"] == {"place": "home", "line": line}
    assert [r for r in rows if r["event"] == "round-where"][0]["place"] == "home"
    # unread or the filter off (no line): no "where" at all, the message as before
    monkeypatch.setattr(herenow, "where_now", lambda request: {"place": "", "line": ""})
    wired.c.post("/api/round/start", json={"stops": [stop("s3", "CoinBot")], "fresh": True, "why": "tap"})
    assert "where" not in wired.calls[-1][0][0]


def test_http_round(wired):
    c = wired.c
    j = c.post("/api/round/start", json={"stops": [stop("s1", "DeskBot"), stop("s2", "Ghost")], "fresh": True,
                                         "device": "dev-1", "why": "tap"}).json()
    assert j["ok"] and j["on"] and sorted(j["asked"]) == ["s1", "s2"] and j["ready_s"] == R.READY_S
    assert len(wired.calls) == 1
    targets, rid = wired.calls[0]
    assert rid == j["round"]["id"] and targets[0] == {"agent": "DeskBot", "machine": "redmac", "name": "DeskBot",
                                                      "loops": [{"id": "L-1", "title": "t L-1"}],
                                                      # no settings or places store here: unknown, never a guess (Dec 10)
                                                      "where": {"place": "unknown",
                                                                "line": "Where he is now: unknown (the app cannot tell right now)."}}
    st = {a["session_id"]: a["status"] for a in c.get("/api/round").json()["agents"]}
    assert st == {"s1": "asked", "s2": "unreached"}
    r = c.post("/api/round/ready", json={"caller": {"session_id": "s1", "name": "DeskBot"}, "opening": "DeskBot here. Q?",
                                         "loop": "L-1"})
    assert r.status_code == 200 and r.json()["n"] == 1
    assert wired.app.state.mgr.sent[-1] == {"type": "round_ready", "session_id": "s1", "status": "ready", "n": 1,
                                            "opening": "DeskBot here. Q?", "say": R.speech_of("DeskBot here. Q?"),
                                            "loop": "L-1", "agent": "DeskBot", "machine": "redmac"}  # the page makes an item of it (Dec 9)
    assert c.post("/api/round/ready", json={"caller": {"session_id": "zz"}, "opening": "x"}).status_code == 409
    turn = f"round-{j['round']['id']}-s1-1"
    land = c.post("/api/round/landed", json={"session_id": "s1", "n": 1, "turn": turn}).json()
    assert land == {"ok": True, "landed": True, "turn_id": f"handoff-{turn}"}
    assert c.post("/api/round/landed", json={"session_id": "s1", "n": 1}).json()["landed"] is False
    assert H.book_for(wired.app).said_for("s1")[0]["hid"] == turn
    assert c.post("/api/round/answered", json={"session_id": "s1", "n": 1}).json()["logged"] is True
    assert c.post("/api/round/end", json={"why": "off"}).json()["ended"] is True
    assert c.get("/api/round").json()["on"] is False


# Casey, Dec 10, 2026, 11:08 AM, after an agent's long opening came cut at 320 characters ("...
# at the beginn" and dots, said that way too): [the owner's words, omitted]
# 
THEO = ("Here's the shop note in your words:\n```copy\nHey team, sorry for the delay! I had a post go viral and "
         "I've been completely flooded with messages and orders. I'm in the middle of a new production run that "
         "adds touch interactivity, expected to land at the end of the month, so your now upgraded unit will "
         "likely be available at the beginning of January.\n```\nPin that on the shop board?")


def test_a_long_opening_is_kept_whole_with_its_copy_block_and_spoken_whole(tmp_path):
    b = book(tmp_path)
    b.start([stop("s1", "PlannerBot")], fresh=True)
    code, out = b.ready({"session_id": "s1"}, THEO, "L-9")
    assert code == 200 and out["opening"] == THEO and len(THEO) > 320
    v = b.view()["agents"][0]
    assert v["opening"] == THEO
    said = " ".join(v["say"])
    # every sentence is said, the copy block's words included, and its fences are not
    assert v["say"] == out["say"] and "```" not in said and "copy" not in said.split()
    assert "beginning of January" in said and said.endswith("Pin that on the shop board?")
    assert "..." not in said


def test_a_runaway_opening_is_refused_never_cut(tmp_path):
    b = book(tmp_path)
    b.start([stop("s1", "PlannerBot")], fresh=True)
    code, out = b.ready({"session_id": "s1"}, "word " * 5000)
    assert code == 400 and out["code"] == "too_long" and "Nothing was kept" in out["detail"]
    assert b.view()["agents"][0]["status"] == "asked"
    assert b.ready({"session_id": "s1"}, "x" * H.MAX_OPENING)[0] == 200


def test_a_round_opening_keeps_its_lines_in_the_history(tmp_path):
    hb = H.HandoffBook(tmp_path / "h.json", log_path=None, clock=Clock(2000.0))
    assert hb.said_extra("s1", "round-ab12-s1-2", THEO, tag="round")
    assert hb.said_for("s1")[0]["text"] == THEO
