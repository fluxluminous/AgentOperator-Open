"""Repeated Lightning round prepares overnight (L-290, Dec 13, 2026; app/liveround.py).

He turned the round on once at 11:39 PM and left the phone page open all night. The page topped the
round up every few seconds, and the bridge dropped a ready opening 30 minutes after it was given
(KEEP_S), so each top-up asked the agent to prepare again: 19 prepare rounds, 32 wakes, the same opening
each time. Now a ready opening of the round on now is kept until he hears or answers it, he messages
that agent, the round ends, or the loop it names no longer waits on him. The fleet is never touched.
"""
from app import liveround as R

from test_liveround import Clock, book, events, stop

OPS = "OperatorLab here. Should the Mill Street order go out on Monday or wait for the new price list?"
BIZ = "DeskBot here. Do you want the bakery invoice sent tonight, or held until you check the totals?"


def asks(tmp_path):
    return [a for e in events(tmp_path) if e["event"] == "round-ask" for a in e["asked"]]


def test_a_round_left_on_all_night_asks_each_agent_once(tmp_path):
    c = Clock()
    b = book(tmp_path, c)
    stops = [stop("s1", "OperatorLab", ids=("L-250",)), stop("s2", "DeskBot", ids=("L-63",))]
    assert [s["agent"] for s in b.start(stops, fresh=True, why="tap")] == ["OperatorLab", "DeskBot"]
    c.t += 12
    assert b.ready({"session_id": "s1"}, OPS, "L-250")[0] == 200
    assert b.ready({"session_id": "s2"}, BIZ, "L-63")[0] == 200
    rid = b.round["id"]
    for _ in range(int(7 * 3600 / 15)):  # seven hours of the page's top-ups, every 15 seconds
        c.t += 15
        assert b.start(stops, why="refill") == []
    v = b.view()
    assert v["on"] and v["round"]["id"] == rid
    assert {a["session_id"]: (a["status"], a["n"]) for a in v["agents"]} == {"s1": ("ready", 1), "s2": ("ready", 1)}
    assert sorted(asks(tmp_path)) == ["DeskBot", "OperatorLab"]
    # A bridge restart in the night keeps them too.
    assert book(tmp_path, c).start(stops, why="more") == []


def test_an_answered_opening_leads_to_a_fresh_prepare(tmp_path):
    c = Clock()
    b = book(tmp_path, c)
    st = [stop("s1", "OperatorLab", ids=("L-250",))]
    b.start(st, fresh=True)
    c.t += 10
    n = b.ready({"session_id": "s1"}, OPS, "L-250")[1]["n"]
    c.t += 3 * 3600  # hours later he comes back to it
    assert b.start(st, why="refill") == []
    assert b.landed("s1", n)
    c.t += 20
    b.heard("s1", c.t)
    assert b.answered("s1", n, "Monday.")
    assert b.agents["s1"]["status"] == "asked"  # his answer's note asks for the next opening
    c.t += R.READY_S + R.NEXT_GRACE_S + 5  # none came: a real prepare message asks it
    assert [s["agent"] for s in b.start(st, why="refill")] == ["OperatorLab"]


def test_his_message_to_the_agent_makes_a_kept_opening_stale_and_asked_again(tmp_path):
    c = Clock()
    b = book(tmp_path, c)
    st = [stop("s1", "OperatorLab", ids=("L-250",))]
    b.start(st, fresh=True)
    c.t += 10
    b.ready({"session_id": "s1"}, OPS, "L-250")
    c.t += 2 * 3600
    b.heard("s1", c.t, "I settled the order with you already.")
    assert b.view()["agents"][0]["status"] == "stale"
    assert [s["agent"] for s in b.start(st, why="refill")] == ["OperatorLab"]


def test_a_closed_loops_opening_is_not_spoken(tmp_path):
    c = Clock()
    b = book(tmp_path, c)
    feed = {"read_at": 0.0, "items": [{"agent": "OperatorLab", "id": "L-250"}, {"agent": "DeskBot", "id": "L-63"}]}
    b.open_loops = lambda: (feed["read_at"], feed["items"])
    b.start([stop("s1", "OperatorLab", ids=("L-250",)), stop("s2", "DeskBot", ids=("L-63",))], fresh=True)
    c.t += 10
    b.ready({"session_id": "s1"}, OPS, "L-250")
    b.ready({"session_id": "s2"}, BIZ, "L-63")
    # A feed read from before the openings were given says nothing about them.
    feed["items"] = [{"agent": "DeskBot", "id": "L-63"}]
    assert {a["session_id"]: a["status"] for a in b.view()["agents"]} == {"s1": "ready", "s2": "ready"}
    # A read after them: OperatorLab's L-250 was closed (agent names as the feed writes them).
    c.t += 60
    feed["read_at"] = c.t
    feed["items"] = [{"agent": "DeskBot@goldmac", "id": "L-63"}]
    v = {a["session_id"]: a for a in b.view()["agents"]}
    assert v["s1"]["status"] == "stale" and "opening" not in v["s1"]
    assert v["s2"]["status"] == "ready" and v["s2"]["opening"] == BIZ
    held = [e for e in events(tmp_path) if e["event"] == "round-stale"]
    assert [(e["agent"], e["why"]) for e in held] == [("OperatorLab", "loop no longer waits on him")]
    # The round ends: every kept opening goes after KEEP_S as before.
    b.end("off")
    c.t += R.KEEP_S + 60
    assert b.view()["agents"] == []
