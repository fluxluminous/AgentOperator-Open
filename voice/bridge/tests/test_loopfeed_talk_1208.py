"""A loop he has just settled in plain chat is not read to him from a read made before that
(Dec 8, 2026, AntiChat L-21; Casey: [the owner's words, omitted]
).

The logged sequence (bridge.err.log, client.log, the delivery ledger, AntiChat's git log):
  1:58:36.6 AM  his [the owner's words, omitted] to AntiChat (untagged, ledger turn 19b906a1bc05)
  1:59:18 AM    AntiChat rewrites L-21: Waits on self, no Question line (commit 9e5fa1f)
  1:59:23.7 AM  its turn ends
  1:59:33 AM    the round brings L-19 (read made before 1:59:18), he answers it (tagged) at 1:59:47
  1:59:48 AM    the follow-on brings L-21 with its old question; he presses No longer relevant
  1:59:59 AM    the first read without L-21 is logged
The clock is pinned everywhere (never the wall clock)."""
import json

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import loopfeed as L
from app.delivery import DeliveryLedger

SID = "b98b29a6-0000-c8e7-fe0d-c0799023ae79"
SENT = 1796720316.62       # 1:58:36.6 AM, his plain answer
TURN_END = 1796720363.684  # 1:59:23.7 AM, the agent's turn on it ends
READ_OLD = 1796720330.0    # 1:58:50 AM, a read begun before the agent rewrote L-21
L19_ANSWER = 1796720387.83 # 1:59:47.8 AM, his tagged answer to L-19
ARRIVE = 1796720388.145    # 1:59:48.1 AM, the follow-on to L-21
READ_NEW = 1796720392.0    # 1:59:52 AM, the read that no longer has L-21

L19 = {"ref": "ProChat@redmac/L-19", "id": "L-19", "agent": "ProChat", "machine": "redmac",
       "line": "Have you installed antiChat on the iPad?", "source": "question", "sig": "a19",
       "due": "", "since": "2026-12-07"}
L21 = {"ref": "ProChat@redmac/L-21", "id": "L-21", "agent": "ProChat", "machine": "redmac",
       "line": "Should post mode time count toward your daily hour?", "source": "question",
       "sig": "a21", "due": "", "since": "2026-12-08"}
OTHER = {"ref": "TeamClip@greenmac/L-7", "id": "L-7", "agent": "TeamClip", "machine": "greenmac",
         "line": "Q?", "source": "question", "sig": "c7", "due": "", "since": "2026-12-08"}
RES_OLD = {"items": [L19, L21, OTHER], "excluded": {}, "by_agent": {}, "at": READ_OLD}
RES_NEW = {"items": [L19, OTHER], "excluded": {}, "by_agent": {}, "at": READ_NEW}


def row(state="done", last=TURN_END):
    return {"session_id": SID, "persona": "ProChat", "machine": "redmac", "live": True,
            "state": state, "last_active": int(last * 1000)}


ROWS_AFTER_TURN = [row(), {"session_id": "cv", "persona": "TeamClip", "machine": "greenmac", "live": True}]


def plain(created=SENT, state="delivered"):
    return {"key": "4ccc", "turn_id": "19b906a1bc05", "sid": SID, "state": state, "created": created}


def tagged(created=L19_ANSWER):
    return {"key": "4b46", "turn_id": "2a0bc7e08452", "sid": SID, "state": "delivered",
            "created": created, "loop": True}


def test_the_incident_read_is_held_and_the_next_read_is_not():
    # The read that served 1:59:48 began before the agent was done with his message: held.
    assert L.talk_sids([plain()], ROWS_AFTER_TURN, READ_OLD, ARRIVE - 1) == {SID}
    out = L.shape(RES_OLD, ROWS_AFTER_TURN, {}, ARRIVE - 1, talking={SID})
    held = {i["ref"] for i in out["items"] if i.get("talk_held")}
    assert held == {L19["ref"], L21["ref"]}
    assert {i["ref"] for i in out["items"]} == {L19["ref"], L21["ref"], OTHER["ref"]}  # every count kept
    # A read begun after his turn ended (the agent idle): nothing held, and L-21 is gone from it.
    assert L.talk_sids([plain()], ROWS_AFTER_TURN, TURN_END + 1, TURN_END + 20) == set()


def test_still_working_or_not_started_or_queued_holds():
    assert L.talk_sids([plain()], [row("working", SENT + 5)], SENT + 30, SENT + 40) == {SID}
    assert L.talk_sids([plain()], [row("idle", SENT - 100)], SENT + 30, SENT + 40) == {SID}  # not begun
    assert L.talk_sids([plain(state="queued")], [row()], TURN_END + 5, TURN_END + 10) == {SID}


def test_loop_answers_and_old_talk_never_hold():
    # His tagged answers (and dismissals) at loop stops: the follow-on is untouched.
    assert L.talk_sids([tagged()], [row("working", L19_ANSWER + 1)], READ_OLD, ARRIVE) == set()
    # A message older than TALK_HOLD_S: nothing (a turn that never ended cannot hold for ever).
    assert L.talk_sids([plain()], [row("working")], READ_OLD, SENT + L.TALK_HOLD_S + 1) == set()
    # Fleet notes (kind) and other sessions do not count.
    assert L.talk_sids([dict(plain(), kind="feedback")], [row("working")], READ_OLD, ARRIVE) == set()
    assert SID not in L.talk_sids([dict(plain(), sid="other")], ROWS_AFTER_TURN, READ_OLD, ARRIVE)
    assert L.talk_sids(None, ROWS_AFTER_TURN, READ_OLD, ARRIVE) == set()


def test_more_words_at_a_loop_stop_keep_the_follow_on():
    # He answers a loop (tagged), then adds a line at the same stop: the agent's next loop follows.
    more = plain(created=L19_ANSWER + 40)
    assert L.talk_sids([tagged(), more], [row("working", L19_ANSWER + 41)], READ_OLD, L19_ANSWER + 50) == set()
    # Past CONTINUE_S it is talk again; and a talk before the loop answer (the incident) still holds.
    late = plain(created=L19_ANSWER + L.CONTINUE_S + 1)
    assert L.talk_sids([tagged(), late], [row("working")], READ_OLD, L19_ANSWER + L.CONTINUE_S + 5) == {SID}
    # (Since Dec 9 only within the talk hold's limit while the agent works: 50 s after, held; 72 s, not.)
    assert L.talk_sids([plain(), tagged()], [row("working", L19_ANSWER + 1)], READ_OLD, SENT + 50) == {SID}
    assert L.talk_sids([plain(), tagged()], [row("working", L19_ANSWER + 1)], READ_OLD, ARRIVE) == set()


def test_the_ledger_marks_messages_addressed_to_a_loop(tmp_path):
    d = DeliveryLedger(tmp_path / "delivery.json", now=lambda: SENT)
    assert "loop" not in d.add(SID, "t1", "Yeah, I might as well.")
    assert d.add(SID, "t2", "[loop L-19] I have, and so far it looks right.")["loop"] is True
    assert d.add(SID, "t3", "  [loop L-21] No longer relevant (Casey, 2:00 AM).")["loop"] is True
    assert DeliveryLedger(tmp_path / "delivery.json").find("t2")["loop"] is True  # kept on disk


def test_the_route_replays_the_incident(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_FLEET_DIR", str(tmp_path))
    clock = {"t": READ_OLD}
    monkeypatch.setattr(L.time, "time", lambda: clock["t"])
    res = {"r": RES_OLD}

    async def runner():
        return res["r"]

    class D:
        items = {"4ccc": plain(), "4b46": tagged()}

    class M:
        _last_rows = ROWS_AFTER_TURN
        delivery = D()
    app = FastAPI()
    app.include_router(L.router)
    app.state.mgr = M()
    app.state.loopfeed = L.Feed(runner=runner, store=L.AnswerStore(tmp_path / "loop-answers.json"))
    monkeypatch.setattr(L, "mode", lambda request: "all")
    c = TestClient(app)
    c.get("/api/loops/owner")  # the read begun at 1:58:50 AM
    assert app.state.loopfeed.res_read_at == READ_OLD
    clock["t"] = ARRIVE - 1  # the page's read just before the follow-on
    j = c.get("/api/loops/owner").json()
    assert {i["ref"] for i in j["items"] if i.get("talk_held")} == {L19["ref"], L21["ref"]}
    assert not any(i.get("talk_held") for i in j["items"] if i["agent"] == "TeamClip")
    # The next read (begun 1:59:52 AM, the agent done with his 1:58:36 message): L-21 is gone and
    # L-19 comes again (the follow-on's agent idle after the tagged answer).
    res["r"] = RES_NEW
    clock["t"] = READ_NEW
    app.state.loopfeed.read_at = 0
    c.get("/api/loops/owner")
    clock["t"] = READ_NEW + 2
    j = c.get("/api/loops/owner").json()
    assert app.state.loopfeed.res_read_at == READ_NEW
    assert {i["ref"] for i in j["items"]} == {L19["ref"], OTHER["ref"]}
    assert not any(i.get("talk_held") for i in j["items"])


def test_without_a_ledger_nothing_changes(tmp_path, monkeypatch):
    out = L.shape(RES_OLD, ROWS_AFTER_TURN, {}, ARRIVE)
    assert not any("talk_held" in i for i in out["items"])
    assert json.dumps(L.shape(RES_OLD, ROWS_AFTER_TURN, {}, ARRIVE, talking=set())) == json.dumps(out)
