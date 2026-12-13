"""Receipts for every session (A9, 2026-12-06): the bridge follows every session it could relay,
so a reply of a session no page opened (PlannerBot, SproutBot, TeamClip, Dicebot) is in the receipts
the page's notices and Lightning round read."""

import asyncio
import json

from app import followall
from tests.test_relay import FakeTmux, _a, _u, make_mgr, tool_turn


def test_pick_skips_followed_paneless_and_recent_failures():
    cands = [
        {"sid": "a", "kind": "local", "pane": "%1"},
        {"sid": "b", "kind": "local", "pane": None},  # outside tmux: nothing to relay
        {"sid": "c", "kind": "remote", "pane": "%3"},
        {"sid": "a", "kind": "remote", "pane": "%9"},  # listed twice: once
        {"sid": "d", "kind": "remote", "pane": "%4"},
        {"sid": "e", "kind": "local", "pane": "%5"},
    ]
    got = followall.pick(cands, have={"c"}, failed={"d": 1000.0}, now=1000.0 + 60, limit=5)
    assert [c["sid"] for c in got] == ["a", "e"]
    later = followall.pick(cands, have={"c"}, failed={"d": 1000.0}, now=1000.0 + followall.RETRY_S, limit=5)
    assert [c["sid"] for c in later] == ["a", "d", "e"]
    assert len(followall.pick(cands, set(), {}, 0.0, limit=2)) == 2  # paced: a few per pass


async def test_a_session_no_page_opened_gets_receipts(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text(json.dumps(_u("old history")) + "\n")
    m = make_mgr(tmp_path, FakeTmux(jsonl, tool_turn, delay=0.01))
    assert "relay-1" not in m.sessions  # no page opened it, nobody subscribed
    started = await m.follow_all_once()
    assert started == ["relay-1"]
    assert await m.follow_all_once() == []  # already followed
    await asyncio.sleep(0.7)  # the follower opened its tail at the end of the file
    with open(jsonl, "a") as fh:  # PlannerBot answers in its own terminal
        for r in (_u("[fleet] a message for you", promptSource="typed"),
                  _a("x1", [{"type": "text", "text": "Two drafts are ready for Casey. Shall I send them?"}], "end_turn"),
                  {"type": "system", "subtype": "turn_duration"}):
            fh.write(json.dumps(r) + "\n")
    for _ in range(50):
        rows = m.receipts.receipts("relay-1")
        if rows and rows[-1]["ended"]:
            break
        await asyncio.sleep(0.1)
    rows = m.receipts.receipts("relay-1")
    assert rows and rows[-1]["turn_id"].startswith("ext-") and rows[-1]["ended"]
    assert rows[-1]["heard"] == 0 and "Shall I send them?" in " ".join(rows[-1]["texts"])
    assert "relay-1" in m.receipts.latest()["sessions"]  # what the page's Lightning round reads
    assert not m.tmux.log  # nothing was typed into the pane
    await m.shutdown()


async def test_never_starts_a_session_the_bridge_would_own(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    m = make_mgr(tmp_path, FakeTmux(jsonl, tool_turn))

    async def no_panes(agents, own):
        return {}
    m.pane_finder = no_panes  # a terminal session outside tmux, or none at all
    assert await m.follow_all_once() == []
    assert m.sessions == {}


async def test_nothing_while_draining(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    m = make_mgr(tmp_path, FakeTmux(jsonl, tool_turn))
    import time
    m.draining_until = time.monotonic() + 60
    assert await m.follow_all_once() == []
