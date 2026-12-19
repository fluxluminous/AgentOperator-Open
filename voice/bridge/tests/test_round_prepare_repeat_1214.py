"""Needless Lightning round prepares to an agent with an opening in hand (Dec 14, 2026; app/liveround.py).

2:04 to 2:39 PM: OperatorLab got seven prepare messages. Two came from new round starts (a tap at
2:34:59, a resume at 2:38:53): each start marked its ready, unheard opening "earlier round" and asked it
again, though the loop (L-302) still waited on him and he was at the same place. Three came while an
opening he had landed on was in front of him (used): a new loop id in the page's top-up, or ASK_AGAIN_S
counted from the ask before he landed (2:23:16, one second after he landed). The agent gave the same
opening each time. Now a ready opening that still fits is carried into the new round, and a used one's
pace counts from his landing.
"""
from app import liveround as R

from test_liveround import Clock, book, events, stop

OPS = "On account failover: shall I build the version with separate sign-ins for your three Claude accounts?"


def asks(d):
    return [a for e in events(d) if e["event"] == "round-ask" for a in e["asked"]]


def sub(tmp_path, name):
    d = tmp_path / name
    d.mkdir()
    return d


def ready_ops(d, place="out", loop="L-302"):
    c = Clock()
    b = book(d, c)
    st = [stop("s1", "OperatorLab", ids=("L-300", "L-302", "L-270"))]
    assert b.start(st, fresh=True, why="tap", place=place)
    c.t += 8
    assert b.ready({"session_id": "s1"}, OPS, loop, place=place)[0] == 200
    return c, b, st


def test_a_new_round_start_keeps_a_ready_opening_that_still_fits(tmp_path):
    c, b, st = ready_ops(tmp_path)
    c.t += 11 * 60
    assert b.start(st, fresh=True, why="tap", place="out") == []  # 2:34:59
    c.t += 4 * 60
    b.end("off")
    assert b.start(st, fresh=True, why="resume", place="out") == []  # 2:38:53, another device
    a = b.view()["agents"][0]
    assert (a["status"], a["n"], a["opening"]) == ("ready", 1, OPS)
    assert asks(tmp_path) == ["OperatorLab"]
    assert [e["event"] for e in events(tmp_path)].count("round-carried") == 2
    assert b.landed("s1", 1)


def test_a_new_round_asks_again_when_the_opening_may_not_fit(tmp_path):
    # His place changed: the opening was written for another place.
    c, b, st = ready_ops(sub(tmp_path, "a"))
    assert [s["agent"] for s in b.start(st, fresh=True, place="driving")] == ["OperatorLab"]
    # Its loop is no longer named for it (closed, or held for where he is).
    c, b, st = ready_ops(sub(tmp_path, "b"))
    assert [s["agent"] for s in b.start([stop("s1", "OperatorLab", ids=("L-300",))], fresh=True, place="out")] \
        == ["OperatorLab"]


def test_a_new_round_asks_again_when_in_doubt(tmp_path):
    # Place unknown when given, no loop named, place unknown now.
    for i, (ready_place, loop, now_place) in enumerate([(None, "L-302", "out"), ("out", "", "out"),
                                                        ("out", "L-302", None)]):
        c, b, st = ready_ops(sub(tmp_path, str(i)), place=ready_place, loop=loop)
        assert [s["agent"] for s in b.start(st, fresh=True, place=now_place)] == ["OperatorLab"]
        assert b.view()["agents"][0]["status"] == "asked"


def test_his_message_still_makes_it_stale_across_rounds(tmp_path):
    c, b, st = ready_ops(tmp_path)
    c.t += 60
    b.heard("s1", c.t, "Use the separate sign-ins.")
    c.t += 60
    assert [s["agent"] for s in b.start(st, fresh=True, place="out")] == ["OperatorLab"]


def test_a_used_opening_is_not_asked_again_while_he_is_at_it(tmp_path):
    c = Clock()
    b = book(sub(tmp_path, "a"), c)
    st = [stop("s1", "OperatorLab", ids=("L-300", "L-270"))]
    b.start(st, fresh=True, place="out")
    c.t += 16
    b.ready({"session_id": "s1"}, OPS, "L-302", place="out")
    c.t += 13 * 60  # he reaches it 13 minutes after the ask
    assert b.landed("s1", 1)
    c.t += 1
    assert b.start(st, why="refill", place="out") == []  # 2:23:16: ASK_AGAIN_S counts from his landing
    c.t += 60
    more = [stop("s1", "OperatorLab", ids=("L-300", "L-302", "L-270"))]
    assert b.start(more, why="refill", place="out") == []  # 2:06:40: a new loop, he is still there
    c.t += R.NEXT_GRACE_S
    assert [s["agent"] for s in b.start(more, why="refill", place="out")] == ["OperatorLab"]


def test_a_skipped_opening_waits_ask_again_from_his_landing(tmp_path):
    c = Clock()
    b = book(tmp_path, c)
    st = [stop("s1", "OperatorLab", ids=("L-300",))]
    b.start(st, fresh=True)
    c.t += 10
    b.ready({"session_id": "s1"}, OPS, "L-300")
    c.t += 20 * 60
    assert b.landed("s1", 1)
    c.t += R.ASK_AGAIN_S - 5
    assert b.start(st, why="refill") == []
    c.t += 10
    assert [s["agent"] for s in b.start(st, why="refill")] == ["OperatorLab"]
