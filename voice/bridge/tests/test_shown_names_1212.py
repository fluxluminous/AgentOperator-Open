"""Old names never reach the owner, at the bridge's output boundary (Casey, Dec 12, 2026, 7:34 PM: [the owner's words, omitted]
).

shownnames.py (over fleet/displaynames.py) replaces an agent's recorded former name with its current
one where text is shown or spoken: replies (relay follower, history), phone alerts, approval cards,
openings and the loops lists. Routing is untouched: the item's "agent" stays its identity."""

import asyncio
import json

import pytest

from app import approvals, livehandoff, loopfeed, phonealerts, shownnames
from app.transcript import read_transcript

from test_origin import HUMAN_TYPED
from test_relay import FakeTmux, _a, _u, collect, make_mgr, tool_turn

SID = "5cf21aea-0000-4000-8000-000000000001"
OLD = ("PlanBot", "planbot", "OKRbot", "okrbot")


@pytest.fixture
def renamed(monkeypatch):
    """The table of a Mac where PlanBot became The Planner and okrbot The Taskmaster."""
    D = shownnames._mod()
    t = D.build([{"session_id": SID, "name": "PlanBot", "title": "The Planner"},
                 {"name": "okrbot", "title": "The Taskmaster"}],
                {"PlanBot": "The Planner", "OKRbot": "The Taskmaster"}, D.KNOWN_RENAMES)
    monkeypatch.setattr(shownnames, "_STATE", {"at": 1e18, "table": t, "mgr": None})
    monkeypatch.setattr(shownnames, "TTL_S", 1e30)
    return t


def no_old(text):
    return not any(o.casefold() in str(text).casefold() for o in OLD)


def test_display_and_shown(renamed):
    assert shownnames.display("PlanBot") == "The Planner"
    assert shownnames.display(SID[:8]) == "The Planner"
    assert shownnames.display("Somebody") == "Somebody"
    assert shownnames.shown("PlanBot asks: want a redraft?", "test") == "The Planner asks: want a redraft?"
    assert shownnames.shown("See ~/code/PlanBot/notes.md") == "See ~/code/PlanBot/notes.md"


def test_the_banner_of_dec_12_reads_the_current_name(renamed):
    """The row the fleet wrote that evening (before the fleet fix) still reaches him right."""
    row = {"ts": 1797128400.0, "priority": 2, "quiet": False, "kind": "ask", "sid": SID,
           "message": "Waiting on you: PlanBot (12m): Shall I rewrite the summary with that change?",
           "ask": "Ana asked PlanBot about library hours. Shall I rewrite the summary with that change?"}
    a = phonealerts.judge(row)
    assert a["text"] == "Waiting on you: The Planner (12m): Shall I rewrite the summary with that change?"
    assert no_old(a["ask"])


def test_approval_cards(renamed):
    book = approvals.ApprovalBook()
    r = book.register("a" * 32, "n" * 32, "self_clear", "let okrbot clear its context",
                      "okrbot on goldmac asks to clear its own context.", "goldmac", "okrbot", 60)
    assert r["title"] == "let The Taskmaster clear its context" and no_old(r["question"])
    assert r["requested_by"] == "okrbot"  # its identity


def test_openings(renamed):
    assert livehandoff.clean_opening("[quiet] PlanBot here, about the red light bed.") == \
        "The Planner here, about the red light bed."
    assert no_old(livehandoff.clean_opening("OKRbot: two tasks wait.\nSend this?", lines=True))


def test_loops_lists_carry_the_shown_name_and_keep_the_identity(renamed):
    out = loopfeed.shown_names({"items": [{"agent": "PlanBot@goldmac", "title": "Reply to Matt",
                                           "question": "Shall PlanBot send the reply to Matt?"},
                                          {"agent": "okrbot", "line": "okrbot: 8 tasks"}]})
    a, b = out["items"]
    assert a["shown"] == "The Planner" and a["agent"] == "PlanBot@goldmac"
    assert b["shown"] == "The Taskmaster" and b["agent"] == "okrbot"
    assert no_old(a["question"]) and no_old(b["line"])


def test_history(renamed, tmp_path):
    p = tmp_path / "s.jsonl"
    recs = [HUMAN_TYPED, _a("m1", [{"type": "text", "text": "PlanBot finished the draft."}], "end_turn"),
            {"type": "system", "subtype": "turn_duration"}]
    p.write_text("\n".join(json.dumps(r) for r in recs) + "\n")
    items = read_transcript(p, 50)
    replies = [i["text"] for i in items if i["role"] == "assistant"]
    assert replies == ["The Planner finished the draft."]


async def test_live_replies_are_shown_and_spoken_with_current_names(renamed, tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text(json.dumps(_u("old history")) + "\n")
    m = make_mgr(tmp_path, FakeTmux(jsonl, tool_turn, delay=0.01))
    q = m.subscribe("relay-1")
    await m.attach("relay-1")
    await asyncio.sleep(0.7)
    with open(jsonl, "a") as fh:
        for r in (_u("status?", promptSource="queued", origin={"kind": "human"}),
                  _a("x1", [{"type": "text", "text": "[news]\nPlanBot sent it. okrbot has 8 tasks."}], "end_turn"),
                  {"type": "system", "subtype": "turn_duration"}):
            fh.write(json.dumps(r) + "\n")
    evs = await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=5)
    said = [e["text"] for e in evs if e["type"] in ("sentence", "quiet_sentence")]
    shown = "".join(e["text"] for e in evs if e["type"] == "delta")
    assert said == ["The Planner sent it.", "The Taskmaster has 8 tasks."]
    assert no_old(shown) and no_old(evs[-1]["text"])
    for e in evs:
        if e["type"] == "sentence" and e.get("ph"):
            assert no_old(json.dumps(e))  # what is pronounced too
    await m.shutdown()


def test_no_table_changes_nothing():
    """Without names recorded (a fresh install, the suite's default), text passes through."""
    assert shownnames.shown("PlanBot asks.") == "PlanBot asks."
    assert shownnames.display("PlanBot") == "PlanBot"
