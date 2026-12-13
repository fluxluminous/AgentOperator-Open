"""The talk hold, narrowed (L-217, Dec 9, 2026).

Casey, about 12:36 PM, of the bolt's 6 while all of OperatorLab's loops were held: [the owner's words, omitted]
About 12:45 PM, of a short
hold while the agent thinks: [the owner's words, omitted]



So a plain message holds that agent's loops only while it is still on it, at most TALK_HOLD_S (60 s;
it was 600), or, once its turn ended within that limit, until a fleet read begun after that end (at
most TALK_HOLD_S after the end: the Dec 8 stale-question case). Each item carries talk_until, so the
page ends the hold at the limit even between reads. 0 turns the hold off. Fails on the code before
(a working agent's loops held for 10 minutes; no talk_until; no talk_hold_s). Clock pinned."""
from app import loopfeed as L

SID = "00dc4b9a-0000-4000-8000-000000000000"
SENT = 1796847663.0  # 12:21:03 PM, his first send to OperatorLab


def rows(state="working", last=SENT + 5):
    return [{"session_id": SID, "persona": "OperatorLab", "machine": "redmac", "live": True,
             "state": state, "last_active": int(last * 1000)}]


def plain(created=SENT):
    return {"key": "m-1", "id": "m-1", "turn_id": "t1", "sid": SID, "state": "delivered", "created": created}


def test_the_limit_is_sixty_seconds():
    assert L.TALK_HOLD_S == 60.0


def test_a_working_agent_is_held_only_up_to_the_limit():
    assert L.talk_holds([plain()], rows(), SENT, SENT + 30) == {SID: SENT + 60}
    assert L.talk_holds([plain()], rows(), SENT, SENT + 59) == {SID: SENT + 60}
    # The old code held this until 600 s (OperatorLab's long turns kept its loops out of the round).
    assert L.talk_holds([plain()], rows(), SENT, SENT + 61) == {}
    assert L.talk_sids([plain()], rows(), SENT, SENT + 300) == set()


def test_turn_ended_and_a_fresh_read_is_in_nothing_is_held():
    ended = rows("done", SENT + 20)
    assert L.talk_holds([plain()], ended, SENT + 21, SENT + 25) == {}


def test_turn_ended_but_the_read_is_older_than_its_end_held_until_a_fresh_read_at_most_the_limit():
    ended = rows("done", SENT + 47)
    assert L.talk_holds([plain()], ended, SENT + 10, SENT + 72) == {SID: SENT + 47 + 60}  # the Dec 8 case
    assert L.talk_holds([plain()], ended, SENT + 10, SENT + 47 + 61) == {}
    # A turn that ran past the limit was already let go; its end does not hold again.
    long_turn = rows("done", SENT + 90)
    assert L.talk_holds([plain()], long_turn, SENT + 10, SENT + 95) == {}


def test_zero_turns_the_hold_off():
    assert L.talk_holds([plain()], rows(), SENT, SENT + 1, 0) == {}
    assert L.talk_holds([plain()], rows("done", SENT + 5), SENT, SENT + 6, 0) == {}


def test_shape_carries_talk_until_and_the_limit():
    it = {"ref": "OperatorLab@redmac/L-168", "id": "L-168", "agent": "OperatorLab", "machine": "redmac",
          "line": "Q?", "source": "question", "sig": "s", "due": "", "since": "2026-12-08"}
    res = {"items": [it], "excluded": {}, "by_agent": {}, "at": SENT}
    out = L.shape(res, rows(), {}, SENT + 30, talking={SID: SENT + 60})
    assert out["items"][0]["talk_held"] is True
    assert out["items"][0]["talk_until"] == SENT + 60
    assert out["talk_hold_s"] == L.TALK_HOLD_S
    # A plain set (older callers) still marks, without an end.
    out = L.shape(res, rows(), {}, SENT + 30, talking={SID})
    assert out["items"][0]["talk_held"] is True and "talk_until" not in out["items"][0]
