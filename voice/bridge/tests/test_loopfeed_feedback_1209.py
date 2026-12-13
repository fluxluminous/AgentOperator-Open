"""A note from the app's feedback box is not talk: it never holds that agent's loops out of the
round (L-217, Dec 9, 2026).

The logged sequence (client.log, voice/bridge/config/delivery.json):
  6:26:48 AM  his feedback note fb-20261209-062648-b703 to OperatorLab (typed through the ordinary
              send path, so a plain ledger entry: no kind, no loop)
  6:26:59 AM  the next loop read marks OperatorLab's loops talk_held; the round's next stop
              (OperatorLab, a loop) vanishes and the queue is empty
Fails on the code before: talk_sids skipped only entries with `loop` or `kind`.
The clock is pinned (never the wall clock)."""
from app import loopfeed as L

SID = "00dc4b9a-0000-4000-8000-000000000000"
NOTE = 1796823408.886  # 6:26:48.9 AM
READ = 1796823419.0    # 6:26:59 AM


def working():
    return [{"session_id": SID, "persona": "OperatorLab", "machine": "redmac", "live": True,
             "state": "working", "last_active": int((NOTE - 30) * 1000)}]


def note(**kw):
    return {"key": "fb-20261209-062648-b703", "id": "fb-20261209-062648-b703", "turn_id": "a1b2c3d4e5f6",
            "sid": SID, "state": "delivered", "created": NOTE, **kw}


def test_a_feedback_note_does_not_hold_a_working_agents_loops():
    assert L.talk_sids([note()], working(), READ, READ) == set()


def test_by_key_alone_or_by_id_alone():
    assert L.talk_sids([note(id=None)], working(), READ, READ) == set()
    assert L.talk_sids([note(key="turn:a1b2c3d4e5f6")], working(), READ, READ) == set()


def test_a_plain_message_still_holds():
    plain = {"key": "m-4ccc", "id": "m-4ccc", "turn_id": "19b906a1bc05", "sid": SID, "state": "delivered", "created": NOTE}
    assert L.talk_sids([plain], working(), READ, READ) == {SID}


def test_a_plain_message_before_the_note_still_holds():
    """The note is passed over, never taken as his latest talk: an earlier plain message keeps its hold."""
    # 40 s before the read: within the talk hold's limit (60 s since Dec 9; the test used 70 s then).
    plain = {"key": "m-4ccc", "id": "m-4ccc", "turn_id": "19b906a1bc05", "sid": SID, "state": "delivered", "created": NOTE - 30}
    assert L.talk_sids([plain, note()], working(), READ, READ) == {SID}
