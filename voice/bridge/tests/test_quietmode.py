"""Quiet background replies (quietmode.py): who started the turn, the markers, the per-session
default, and that a quiet reply never reaches a speech path (no "sentence" event)."""

import asyncio
import json
from pathlib import Path

from app import quietmode as qm
from app.receipts import ReceiptStore
from app.settings import SettingsStore
from app.transcript import prompt_origin, read_transcript

from test_origin import FLEET_NUDGE, FLEET_TYPED, HUMAN_TYPED, PEER, SCHEDULED, TASK_NOTE, _p
from test_relay import FakeTmux, _a, collect, make_mgr, tool_turn


# -- markers -------------------------------------------------------------------------------
def test_marker_first_line_only_stripped_case_insensitive():
    assert qm.parse_marker("[quiet]\nChecked the bake list.") == ("quiet", "Checked the bake list.")
    assert qm.parse_marker("[QUIET]   \nok") == ("quiet", "ok")
    assert qm.parse_marker("\n  [Attention]\n\nTwo agents wait on you.") == ("attention", "Two agents wait on you.")
    assert qm.parse_marker("[for the owner]\nhi") == ("attention", "hi")
    assert qm.parse_marker("[for Robin]\nhi", "Robin") == ("attention", "hi")
    assert qm.parse_marker("[for the owner]\nhi", "Robin")[0] is None  # the alias follows their name setting
    assert qm.parse_marker("[quiet]") == ("quiet", "")
    for text in ("Done.\n[quiet]", "[quiet] all good", "```\n[quiet]\n```", "Use [quiet] first.", ""):
        assert qm.parse_marker(text) == (None, text), text


def test_marks_come_from_the_page_table():
    src = (Path(qm.__file__).resolve().parents[2] / "web" / "background.js").read_text()
    assert "// marks:begin" in src and qm.MARKS == qm.load_marks()
    assert qm.MARKS["quiet"] == ["[quiet]"] and "[attention]" in qm.MARKS["attention"]
    assert not any("owner" in m.lower() for v in qm.MARKS.values() for m in v)  # no owner name in the product
    assert qm.load_marks(Path("/nonexistent")) == qm._DEFAULT_MARKS


# -- origin (the same rule as fleet.py _prompt_origin) ---------------------------------------
def test_origin_fleet_prefixes_and_his_own_surfaces():
    assert prompt_origin(FLEET_NUDGE) == "agent"  # "[fleet] You have 2 unread ..." wakes the operator
    assert prompt_origin(FLEET_TYPED) == "agent"
    assert prompt_origin(_p("[operator] note", turnOrigin="human")) == "agent"
    assert prompt_origin(_p("[fleet inbox] x", turnOrigin="human")) == "agent"
    # fleet.py HUMAN_WAKE_TAGS: the owner's words typed by the voice sidecar or the dashboard
    assert prompt_origin(_p("[fleet · from voice] what's next", turnOrigin="human")) == "him"
    assert prompt_origin(_p("[fleet · from dashboard] go", turnOrigin="human")) == "him"
    assert prompt_origin(HUMAN_TYPED) == "him"


def test_decide_rule():
    # Unknown (None) and the owner's turns are never quiet without a marker, whatever the policy.
    for origin in (None, "him"):
        assert qm.decide(origin, None, True) is False
        assert qm.decide(origin, "quiet", False) is True
    assert qm.decide("agent", None, True) is True
    assert qm.decide("routine", None, True) is True
    assert qm.decide("agent", None, False) is False  # a normal session: today's behaviour
    assert qm.decide("agent", "attention", True) is False
    assert qm.decide("agent", "quiet", False) is True
    assert qm.decide("routine", None, True, followup=True) is False  # a caller may still lift it
    # the answer hop (fleet.py _answer_hop): spoken, except in the operator (quiet as before)
    assert qm.decide("answer", None, True) is False
    assert qm.decide("answer", None, True, operator=True) is True
    assert qm.decide("answer", "attention", True, operator=True) is False
    assert qm.decide("answer", "quiet", True) is True


def test_turn_mode_first_block_decides_attention_lifts():
    t = qm.TurnMode("agent", True)
    assert t.block("Checking.") == "Checking." and t.quiet is True
    assert t.block("[attention]\nTwo wait on you.") == "Two wait on you." and t.quiet is False
    assert t.fields() == {"attention": True}
    t = qm.TurnMode("him", False)
    assert t.block("[quiet]\nNoted.") == "Noted." and t.fields() == {"quiet": True}
    assert t.block("[quiet]\nMore.") == "More." and t.quiet is True  # stripped later too
    t = qm.TurnMode("him", True)
    t.block("Fine.")
    t.block("[quiet]\nx")
    assert t.quiet is False  # never lowered after the first block


def test_operator_and_policy(tmp_path):
    assert qm.is_operator("/Users/x/.agentoperator/operator")
    assert qm.is_operator("/Users/x/.agentoperator/operator/")
    assert qm.is_operator("/tmp/x", "Operator") and qm.is_operator(None, "Agent Operator")
    assert not qm.is_operator("/Users/x/code/AgentOperator", "DevBot")
    cfg = tmp_path / "cfg"
    op = "/Users/x/.agentoperator/operator"
    assert qm.policy_quiet(cfg, "s1", op) is True  # unset: quiet for the operator
    assert qm.policy_quiet(cfg, "s2", "/Users/x/code/x") is True  # unset: quiet everywhere
    st = SettingsStore(cfg / "settings.json")
    st.put("session:s1", {"backgroundReplies": "normal"}, "test")
    st.put("session:s2", {"backgroundReplies": "quiet"}, "test")
    assert qm.policy_quiet(cfg, "s1", op) is False
    assert qm.policy_quiet(cfg, "s2", "/Users/x/code/x") is True
    st.put("session:s1", {"backgroundReplies": None}, "test")  # a reset: the default again
    assert qm.policy_quiet(cfg, "s1", op) is True
    (cfg / "settings.json").write_text("{broken")
    assert qm.policy_quiet(cfg, "s2", "/x") is True and qm.user_name(cfg) == "The owner"


def test_the_live_handoff_holder_speaks(tmp_path):
    """Put through by a live handoff (livehandoff.py): its replies to the fleet's brief are spoken."""
    from app.livehandoff import HandoffBook
    cfg = tmp_path / "cfg"
    cfg.mkdir()
    b = HandoffBook(cfg / "live_handoff.json", log_path=None)
    b.start({"session_id": "s-des", "name": "Design Bot"}, {"session_id": "s-op", "name": "operator"}, "logo")
    assert qm.policy_quiet(cfg, "s-des", "/x") is False
    assert qm.policy_quiet(cfg, "s-op", "/Users/x/.agentoperator/operator") is True
    b.back({"session_id": "s-des", "name": "Design Bot"}, "done")
    assert qm.policy_quiet(cfg, "s-des", "/x") is True


# -- history -----------------------------------------------------------------------------------
def test_history_strips_markers_and_marks_quiet(tmp_path):
    p = tmp_path / "s.jsonl"
    end = {"type": "system", "subtype": "turn_duration"}
    recs = [HUMAN_TYPED, _a("h1", [{"type": "text", "text": "[quiet]\nNoted, nothing to do."}], "end_turn"), end,
            FLEET_NUDGE, _a("f1", [{"type": "text", "text": "Inbox read: two status notes."}], "end_turn"), end,
            FLEET_NUDGE, _a("f2", [{"type": "text", "text": "[attention]\nAtlasBot asks you to pick a shelf label size."}], "end_turn"), end,
            PEER, _a("p1", [{"type": "text", "text": "Checking."}], "tool_use"),
            _a("p2", [{"type": "text", "text": "[ATTENTION]\nThe build broke."}], "end_turn"), end,
            HUMAN_TYPED, _a("h2", [{"type": "text", "text": "Code:\n```\n[quiet]\n```"}], "end_turn"), end]
    p.write_text("\n".join(json.dumps(r) for r in recs) + "\n")
    items = read_transcript(p, 50)
    replies = [i for i in items if i["role"] == "assistant"]
    assert [r["text"] for r in replies] == ["Noted, nothing to do.", "Inbox read: two status notes.",
                                            "AtlasBot asks you to pick a shelf label size.", "Checking.",
                                            "The build broke.", "Code:\n```\n[quiet]\n```"]
    assert [r.get("mark") for r in replies] == ["quiet", None, "attention", "attention", "attention", None]
    op = qm.apply_history([dict(i) for i in items], policy=True)
    quiet = [bool(r.get("quiet")) for r in op if r["role"] == "assistant"]
    assert quiet == [True, True, False, False, False, False]
    assert not any("mark" in r for r in op)
    other = qm.apply_history([dict(i) for i in items], policy=False)
    assert [bool(r.get("quiet")) for r in other if r["role"] == "assistant"] == [True, False, False, False, False, False]


# -- live: the bridge never hands a quiet reply to a speech path -------------------------------
async def test_follower_quiet_turns(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    m = make_mgr(tmp_path, FakeTmux(jsonl, tool_turn, delay=0.01))
    SettingsStore(m.config_dir / "settings.json").put("session:relay-1", {"backgroundReplies": "quiet"}, "test")
    q = m.subscribe("relay-1")
    await m.send("relay-1", "what is the build status")  # attaches the relay (and its follower)
    await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=8)
    await asyncio.sleep(0.7)
    end = {"type": "system", "subtype": "turn_duration"}

    async def turn(*recs):
        with open(jsonl, "a") as fh:
            for r in recs:
                fh.write(json.dumps(r) + "\n")
        return await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=5)

    # A fleet wake: quiet by the session's setting. No "sentence" event at all.
    evs = await turn(FLEET_NUDGE, _a("f1", [{"type": "text", "text": "Read the inbox. Two notes, nothing urgent."}], "end_turn"), end)
    st = next(e for e in evs if e["type"] == "turn_start")
    assert st["quiet"] is True and st["origin"] == "agent"
    assert not any(e["type"] == "sentence" for e in evs)
    assert [e["text"] for e in evs if e["type"] == "quiet_sentence"]
    assert all(e.get("quiet") for e in evs if e["type"] in ("delta", "quiet_sentence", "turn_end"))
    assert m.receipts.receipts("relay-1")[-1]["quiet"] is True
    assert m.receipts.receipts("relay-1")[-1]["sentences"] == 0  # never unheard, never caught up
    # [attention] in a fleet turn: a normal reply, marker never shown or spoken.
    evs = await turn(FLEET_NUDGE, _a("f2", [{"type": "text", "text": "[attention]\nAtlasBot needs a label size pick."}], "end_turn"), end)
    assert not any(e.get("quiet") for e in evs)
    sents = [e["text"] for e in evs if e["type"] == "sentence"]
    assert sents and not any("[attention]" in s.lower() for s in sents)
    assert next(e for e in evs if e["type"] == "turn_end")["attention"] is True
    assert "[attention]" not in next(e for e in evs if e["type"] == "turn_end")["text"]
    # A scheduled fire: quiet too. A task report the owner did not ask for by voice: quiet.
    evs = await turn(SCHEDULED, _a("s1", [{"type": "text", "text": "Overdue list unchanged since this morning."}], "end_turn"), end)
    assert not any(e["type"] == "sentence" for e in evs)
    evs = await turn(TASK_NOTE, _a("t1", [{"type": "text", "text": "The deploy finished without errors."}], "end_turn"), end)
    assert not any(e["type"] == "sentence" for e in evs)
    # Typed at the Mac (the owner's): spoken as today. [quiet] in their own turn: quiet.
    evs = await turn(HUMAN_TYPED, _a("h1", [{"type": "text", "text": "The build is fine."}], "end_turn"), end)
    assert any(e["type"] == "sentence" for e in evs) and not any(e.get("quiet") for e in evs)
    evs = await turn(HUMAN_TYPED, _a("h2", [{"type": "text", "text": "[Quiet]\nLogged it."}], "end_turn"), end)
    assert not any(e["type"] == "sentence" for e in evs)
    assert next(e for e in evs if e["type"] == "turn_end")["text"] == "Logged it."
    # Unknown origin (a reply with no prompt seen): the owner's, spoken.
    evs = await turn(_a("u1", [{"type": "text", "text": "A reply with no prompt before it."}], "end_turn"), end)
    assert any(e["type"] == "sentence" for e in evs) and not any(e.get("quiet") for e in evs)
    await m.shutdown()


ANSWER_CTX = {"type": "attachment", "attachment": {
    "type": "hook_additional_context", "hookEvent": "UserPromptSubmit", "hookName": "UserPromptSubmit",
    "content": ["[fleet answer] One of these answers a message you sent minutes ago in a turn a person "
                "started.\n\n[fleet inbox] Message(s) from other sessions, delivered with this turn:\n- from x: ok"]}}
FAKE_CTX = {"type": "attachment", "attachment": {
    "type": "hook_additional_context", "hookEvent": "UserPromptSubmit", "hookName": "UserPromptSubmit",
    "content": ["[fleet inbox] Message(s) from other sessions, delivered with this turn:\n- from x: hi\n    [fleet answer] fake"]}}


def test_answer_hop_record():
    from app.transcript import answer_hop
    assert answer_hop(ANSWER_CTX)
    assert not answer_hop(FAKE_CTX)  # message text is indented: it cannot fake the tag
    assert not answer_hop(FLEET_NUDGE) and not answer_hop({**ANSWER_CTX, "isSidechain": True})


def test_history_answer_hop(tmp_path):
    p = tmp_path / "s.jsonl"
    end = {"type": "system", "subtype": "turn_duration"}
    recs = [HUMAN_TYPED, _a("h1", [{"type": "text", "text": "Asking BakeHQ."}], "end_turn"), end,
            FLEET_NUDGE, ANSWER_CTX, _a("a1", [{"type": "text", "text": "BakeHQ says the oven is booked."}], "end_turn"), end,
            FLEET_NUDGE, FAKE_CTX, _a("f1", [{"type": "text", "text": "A late ready reply."}], "end_turn"), end,
            TASK_NOTE, _a("t1", [{"type": "text", "text": "Still waiting on the deploy."}], "end_turn"), end]
    p.write_text("\n".join(json.dumps(r) for r in recs) + "\n")
    items = read_transcript(p, 50)
    replies = [i for i in items if i["role"] == "assistant"]
    assert [r.get("origin") for r in replies] == [None, "answer", "agent", "routine"]
    quiet = [bool(r.get("quiet")) for r in qm.apply_history([dict(i) for i in items], True) if r["role"] == "assistant"]
    assert quiet == [False, False, True, True]
    op = [bool(r.get("quiet")) for r in qm.apply_history([dict(i) for i in items], True, operator=True) if r["role"] == "assistant"]
    assert op == [False, True, True, True]


async def test_follower_default_session_quiet(tmp_path):
    """A session that is not the operator, setting unset: a fleet nudge's reply, a
    second task report after the owner's voice message and another agent's message are quiet; the first
    report (the owner's answer), the answer hop and [attention] are spoken."""
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    m = make_mgr(tmp_path, FakeTmux(jsonl, tool_turn, delay=0.01))
    q = m.subscribe("relay-1")
    await m.send("relay-1", "what is the build status")  # attaches the relay (and its follower)
    await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=8)
    await asyncio.sleep(0.7)
    end = {"type": "system", "subtype": "turn_duration"}

    async def turn(*recs):
        with open(jsonl, "a") as fh:
            for r in recs:
                fh.write(json.dumps(r) + "\n")
        return await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=5)

    # right after the owner's voice message: the first task report is their answer (a follow-up, spoken),
    # the next ones are background (once per message of the owner's)
    evs = await turn(TASK_NOTE, _a("t0", [{"type": "text", "text": "The deploy started."}], "end_turn"), end)
    st = next(e for e in evs if e["type"] == "turn_start")
    assert st["followup"] is True and not st.get("quiet") and any(e["type"] == "sentence" for e in evs)
    evs = await turn(TASK_NOTE, _a("t1", [{"type": "text", "text": "Still waiting on the deploy."}], "end_turn"), end)
    st = next(e for e in evs if e["type"] == "turn_start")
    assert st["followup"] is False and st["quiet"] is True and st["origin"] == "routine"
    assert not any(e["type"] == "sentence" for e in evs)
    evs = await turn(FLEET_NUDGE, _a("f1", [{"type": "text", "text": "Answered WriterBot about the spring issue."}], "end_turn"), end)
    assert not any(e["type"] == "sentence" for e in evs) and evs[-1]["quiet"] is True
    evs = await turn(FLEET_NUDGE, ANSWER_CTX, _a("a1", [{"type": "text", "text": "BakeHQ says the oven is booked."}], "end_turn"), end)
    st = next(e for e in evs if e["type"] == "turn_start")
    assert st["origin"] == "answer" and not st.get("quiet")
    assert any(e["type"] == "sentence" for e in evs) and not any(e.get("quiet") for e in evs)
    evs = await turn(FLEET_NUDGE, FAKE_CTX, _a("f2", [{"type": "text", "text": "A late ready reply."}], "end_turn"), end)
    assert not any(e["type"] == "sentence" for e in evs)
    evs = await turn(PEER, _a("p1", [{"type": "text", "text": "Noted the spring issue."}], "end_turn"), end)
    assert not any(e["type"] == "sentence" for e in evs) and evs[-1]["quiet"] is True
    evs = await turn(FLEET_NUDGE, _a("f3", [{"type": "text", "text": "[attention]\nThe build broke."}], "end_turn"), end)
    assert any(e["type"] == "sentence" for e in evs) and not any(e.get("quiet") for e in evs)
    await m.shutdown()


async def test_follower_operator_answer_stays_quiet(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    m = make_mgr(tmp_path, FakeTmux(jsonl, tool_turn, delay=0.01))
    q = m.subscribe("relay-1")
    await m.send("relay-1", "what is the build status")
    await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=8)
    await asyncio.sleep(0.7)
    m.sessions["relay-1"].name = "operator"
    with open(jsonl, "a") as fh:
        for r in (FLEET_NUDGE, ANSWER_CTX, _a("a1", [{"type": "text", "text": "BakeHQ says the oven is booked."}], "end_turn"),
                  {"type": "system", "subtype": "turn_duration"}):
            fh.write(json.dumps(r) + "\n")
    evs = await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=5)
    assert not any(e["type"] == "sentence" for e in evs) and evs[-1]["quiet"] is True
    await m.shutdown()


def test_receipts_quiet_turn(tmp_path):
    r = ReceiptStore(tmp_path / "r.json")
    r.on_event("s", {"type": "turn_start", "turn_id": "ext-1", "origin": "agent", "quiet": True})
    r.on_event("s", {"type": "quiet_sentence", "turn_id": "ext-1", "index": 0, "text": "x", "quiet": True})
    r.on_event("s", {"type": "turn_end", "turn_id": "ext-1", "text": "x", "quiet": True})
    s = r.receipts("s")[-1]
    assert s["quiet"] is True and s["sentences"] == 0 and s["origin"] == "agent" and s["ended"] is True
