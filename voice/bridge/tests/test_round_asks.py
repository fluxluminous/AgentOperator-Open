"""Asks and hard blocks in the live Lightning round (Dec 9, 2026, late evening). Since 9:45 PM an open
ask (ask_owner) or a hard block (blocked_on_owner) is no round stop by itself (its headline is the
fleet's words, never read to him in a round), so its agent must be asked to prepare its own opening;
until now a start carried only loops and list items, so an agent whose only reason was a fresh ask or a
hard block was never asked. The page now posts each stop's asks ({id, title, kind}); a new ask or
block id asks a known agent again at once, like a new loop id; a reply waiting on him (no id) never
does. Each test names what the code before did. Fakes only: no session, inbox or ssh."""
import json

from app import liveround as R


class Clock:
    def __init__(self, t=1796880600.0):
        self.t = t

    def __call__(self):
        return self.t


def stop(sid, agent, loops=(), asks=()):
    return {"session_id": sid, "name": agent, "agent": agent, "machine": "bluemac",
            "loops": [{"id": i, "title": f"t {i}"} for i in loops], "asks": list(asks)}


BLOCK = {"id": "A-131", "title": "Join the test board to the shop Wi-Fi", "kind": "block"}
ASK = {"id": "A-129", "title": "The Zierick email", "kind": "ask"}
WAIT = {"id": "", "title": "Approve the booth invoice?", "kind": "waiting"}


def book(tmp_path, c):
    return R.RoundBook(tmp_path / "round.json", log_path=tmp_path / "rounds.jsonl", clock=c)


def test_an_agent_with_only_a_hard_block_is_asked_and_its_asks_reach_the_prepare(tmp_path):
    c = Clock()
    b = book(tmp_path, c)
    ask = b.start([stop("vec", "sketch2cnc", asks=[ASK, BLOCK])], fresh=True)
    assert [s["agent"] for s in ask] == ["sketch2cnc"]
    assert ask[0]["asks"] == [BLOCK, ASK]  # blocks first; old: the stop had no asks at all
    assert b.agents["vec"]["ids"] == ["A-131", "A-129"]
    row = [json.loads(x) for x in (tmp_path / "rounds.jsonl").read_text().splitlines()][-1]
    assert row["event"] == "round-ask" and row["ids"] == {"sketch2cnc": ["A-131", "A-129"]}


def test_the_prepare_targets_carry_the_asks(tmp_path):
    import asyncio
    c = Clock()
    b = book(tmp_path, c)
    ask = b.start([stop("vec", "sketch2cnc", loops=("L-4",), asks=[BLOCK])], fresh=True)
    seen = {}

    async def runner(targets, rid):
        seen["targets"] = targets
        return {"ok": True, "asked": ["sketch2cnc"], "failed": {}}

    class Req:
        class app:  # noqa: N801
            class state:  # noqa: N801
                round_preparer = staticmethod(runner)

    asyncio.run(R._prepare(Req, b, ask))
    assert seen["targets"] == [{"agent": "sketch2cnc", "machine": "bluemac", "name": "sketch2cnc",
                                "loops": [{"id": "L-4", "title": "t L-4"}], "asks": [BLOCK]}]


def test_a_new_block_on_an_agent_that_said_nothing_asks_it_again_at_once(tmp_path):
    c = Clock()
    b = book(tmp_path, c)
    b.start([stop("vec", "sketch2cnc", loops=("L-4",))], fresh=True)
    b.ready({"session_id": "vec"}, nothing=True)
    c.t += 60
    assert b.start([stop("vec", "sketch2cnc", loops=("L-4",))], why="refill") == []  # ASK_AGAIN_S holds it
    # Blocked a minute later: asked at once (old: the block was never posted, so not before 10 minutes).
    assert [s["agent"] for s in b.start([stop("vec", "sketch2cnc", loops=("L-4",), asks=[BLOCK])], why="more")] == ["sketch2cnc"]
    b.ready({"session_id": "vec"}, "Sketch to CNC here. Can you join the board to the Wi-Fi?", "A-131")
    c.t += 30
    # The same block again: kept (ready), nobody woken twice.
    assert b.start([stop("vec", "sketch2cnc", loops=("L-4",), asks=[BLOCK])], why="more") == []


def test_a_reply_waiting_on_him_never_asks_again_by_itself(tmp_path):
    c = Clock()
    b = book(tmp_path, c)
    assert [s["agent"] for s in b.start([stop("biz", "DeskBot", asks=[WAIT])], fresh=True)] == ["DeskBot"]
    b.ready({"session_id": "biz"}, nothing=True)
    c.t += 60
    # Its own prepare turn's end, read by the fleet as waiting on him again, must not loop a re-ask.
    assert b.start([stop("biz", "DeskBot", asks=[WAIT])], why="refill") == []
    assert b.agents["biz"]["ids"] == []


def test_asks_are_cleaned_and_capped():
    out = R._asks([{"id": "A-1", "kind": "ask"}, {"id": "", "kind": "ask"}, {"id": "A-2", "kind": "weird"},
                   {"id": "x", "kind": "waiting", "title": "w"}, {"id": "A-3", "kind": "BLOCK"}, "junk",
                   {"id": "A-1", "kind": "ask"}])
    assert out == [{"id": "A-3", "title": "", "kind": "block"}, {"id": "A-1", "title": "", "kind": "ask"},
                   {"id": "", "title": "w", "kind": "waiting"}]
    assert len(R._asks([{"id": f"A-{i}", "kind": "ask"} for i in range(30)])) == R.MAX_ASKS
    assert R._stop({"session_id": "s", "agent": "A"})["asks"] == []  # an old page: no asks, as before
