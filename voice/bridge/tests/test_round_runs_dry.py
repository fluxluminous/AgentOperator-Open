"""The live round ran dry (Dec 9, 2026, 9:03 to 9:06 PM, round 263d7f73). Casey, 9:05 PM: [the owner's words, omitted]
Every opening of the 8:57 PM start
had been presented and answered (live-rounds.jsonl: round-landed, round-answered for TideOS,
COMETS-BLUEMAC, DeskBot, okrbot, ProChat, one more agent, sketch2cnc) and stayed "used": nothing asked an
answered agent for its next opening, and a start could not ask a used agent again for ASK_AGAIN_S (10
minutes). Now his answer itself asks (the page's app note, web liveround.js NEXT_ASK): the agent is
"asked" from his answer, round_ready makes it ready n + 1, and one that does not answer is asked by a
real prepare message once NEXT_GRACE_S passed and its session is not in a turn. Each test names what
the code before did. Fakes only: no session, inbox or ssh."""
import json

from app import liveround as R


class Clock:
    def __init__(self, t=1796875039.0):  # 8:57:19 PM
        self.t = t

    def __call__(self):
        return self.t


def stop(sid, agent, ids=("L-1",)):
    return {"session_id": sid, "name": agent, "agent": agent, "machine": "goldmac",
            "loops": [{"id": i, "title": f"t {i}"} for i in ids]}


def events(tmp_path):
    return [json.loads(x) for x in (tmp_path / "rounds.jsonl").read_text().splitlines()]


def presented_and_answered(tmp_path, c):
    b = R.RoundBook(tmp_path / "round.json", log_path=tmp_path / "rounds.jsonl", clock=c)
    b.start([stop("biz", "DeskBot", ("L-56", "L-59")), stop("flow", "TideOS", ("L-12",))], fresh=True)
    c.t += 4
    b.ready({"session_id": "biz"}, "DeskBot here. Q?", "L-59")
    b.ready({"session_id": "flow"}, "TideOS here. Q?", "L-12")
    c.t += 44
    assert b.landed("biz", 1)
    c.t += 14
    assert b.answered("biz", 1)
    return b


def test_his_answer_asks_the_agent_for_its_next_opening(tmp_path):
    c = Clock()
    b = presented_and_answered(tmp_path, c)
    v = {a["session_id"]: a for a in b.view()["agents"]}
    assert v["biz"]["status"] == "asked"  # old: "used" until a start 10 minutes later
    assert v["biz"]["asked_s"] == 0.0
    ev = events(tmp_path)
    assert [e["event"] for e in ev][-2:] == ["round-answered", "round-ask-next"]
    # Its round_ready in the same turn: the next opening, n 2, a stop on a later pass.
    c.t += 12
    code, out = b.ready({"session_id": "biz"}, "DeskBot again. The booth?", "L-56")
    assert code == 200 and out["status"] == "ready" and out["n"] == 2
    # Nobody else is woken twice by it: a start keeps it ready.
    assert b.start([stop("biz", "DeskBot", ("L-56", "L-59"))], why="refill") == []


def test_an_answer_to_an_old_opening_or_with_the_round_off_asks_nothing(tmp_path):
    c = Clock()
    b = presented_and_answered(tmp_path, c)
    c.t += 5
    b.ready({"session_id": "biz"}, "DeskBot again.", "L-56")  # n 2, ready
    assert b.answered("biz", 1)  # a late post for n 1: n 2 stays ready
    assert {a["session_id"]: a for a in b.view()["agents"]}["biz"]["status"] == "ready"
    b.landed("flow", 1)
    b.end("tap")
    assert b.answered("flow", 1)
    assert {a["session_id"]: a for a in b.view()["agents"]}["flow"]["status"] == "used"


def test_no_answer_to_the_note_a_real_prepare_message_after_the_grace_never_mid_turn(tmp_path):
    c = Clock()
    b = presented_and_answered(tmp_path, c)
    s = [stop("biz", "DeskBot", ("L-56", "L-59"))]
    assert b.start(s, why="refill") == []  # still asked by his answer: never a second message behind its turn
    c.t += R.READY_S + 1
    assert {a["session_id"]: a for a in b.view()["agents"]}["biz"]["status"] == "timeout"
    assert b.start(s, why="refill") == []  # within NEXT_GRACE_S
    c.t += R.NEXT_GRACE_S
    assert b.start(s, why="refill", busy=lambda sid: sid == "biz") == []  # its session in a turn: later
    ask = b.start(s, why="refill", busy=lambda sid: False)
    assert [x["agent"] for x in ask] == ["DeskBot"]  # old: only after ASK_AGAIN_S (10 minutes)
    e = b.agents["biz"]
    assert e["status"] == "asked" and "via" not in e
    # Asked once: no loop of re-asking. A timeout of the real message waits ASK_AGAIN_S as before.
    c.t += R.READY_S + 1
    b.view()
    assert b.start(s, why="refill", busy=lambda sid: False) == []
    c.t += R.ASK_AGAIN_S
    assert [x["agent"] for x in b.start(s, why="refill")] == ["DeskBot"]


def test_nothing_and_a_skipped_opening_still_wait_ask_again(tmp_path):
    c = Clock()
    b = presented_and_answered(tmp_path, c)
    b.landed("flow", 1)  # presented, he skipped it: no answer
    c.t += 60
    assert b.start([stop("flow", "TideOS", ("L-12",))], why="refill") == []  # what he passed on is not read again at once
    b.start([stop("ns", "Quiet")])
    b.ready({"session_id": "ns"}, nothing=True)
    c.t += 120
    assert b.start([stop("ns", "Quiet")], why="refill") == []
    assert [x["agent"] for x in b.start([stop("ns", "Quiet", ("L-1", "L-9"))], why="refill")] == ["Quiet"]  # a new loop id: at once
    c.t += R.ASK_AGAIN_S
    assert [x["agent"] for x in b.start([stop("flow", "TideOS", ("L-12",))], why="refill")] == ["TideOS"]


def test_the_start_route_passes_the_bridges_busy_sessions(tmp_path):
    class Mgr:
        def busy_sessions(self):
            return ["biz"]

    class Req:
        class app:  # noqa: N801
            class state:  # noqa: N801
                mgr = Mgr()

    busy = R._busy_of(Req)
    assert busy("biz") and not busy("flow")

    class Broken:
        class app:  # noqa: N801
            class state:  # noqa: N801
                mgr = None

    assert R._busy_of(Broken)("biz") is False
