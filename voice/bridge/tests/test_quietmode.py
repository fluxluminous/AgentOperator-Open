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
    assert qm.parse_marker("[quiet]\nChecked the board.") == ("quiet", "Checked the board.")
    assert qm.parse_marker("[QUIET]   \nok") == ("quiet", "ok")
    assert qm.parse_marker("\n  [Attention]\n\nTwo agents wait on you.") == ("attention", "Two agents wait on you.")
    assert qm.parse_marker("[for casey]\nhi") == ("attention", "hi")
    assert qm.parse_marker("[for Ana]\nhi", "Ana") == ("attention", "hi")
    assert qm.parse_marker("[for casey]\nhi", "Ana")[0] is None  # the alias follows his name setting
    assert qm.parse_marker("[quiet]") == ("quiet", "")
    for text in ("Done.\n[quiet]", "[quiet] all good", "```\n[quiet]\n```", "Use [quiet] first.", ""):
        assert qm.parse_marker(text) == (None, text), text


def test_marks_come_from_the_page_table():
    src = (Path(qm.__file__).resolve().parents[2] / "web" / "background.js").read_text()
    assert "// marks:begin" in src and qm.MARKS == qm.load_marks()
    assert qm.MARKS["quiet"] == ["[quiet]"] and "[attention]" in qm.MARKS["attention"]
    assert not any("casey" in m.lower() for v in qm.MARKS.values() for m in v)  # no owner name in the product
    assert qm.load_marks(Path("/nonexistent")) == qm._DEFAULT_MARKS


# -- origin (the same rule as fleet.py _prompt_origin) ---------------------------------------
def test_origin_fleet_prefixes_and_his_own_surfaces():
    assert prompt_origin(FLEET_NUDGE) == "agent"  # "[fleet] You have 2 unread ..." wakes the operator
    assert prompt_origin(FLEET_TYPED) == "agent"
    assert prompt_origin(_p("[operator] note", turnOrigin="human")) == "agent"
    assert prompt_origin(_p("[fleet inbox] x", turnOrigin="human")) == "agent"
    # fleet.py HUMAN_WAKE_TAGS: his words typed by the voice sidecar or the dashboard
    assert prompt_origin(_p("[fleet · from voice] what's next", turnOrigin="human")) == "him"
    assert prompt_origin(_p("[fleet · from dashboard] go", turnOrigin="human")) == "him"
    assert prompt_origin(HUMAN_TYPED) == "him"


def test_decide_rule():
    # Unknown (None) and his turns are never quiet without a marker, whatever the policy.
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


def test_operator_and_policy(tmp_path, monkeypatch):
    # The owner's name comes from this install's gitignored voice/config/site.json (a worktree
    # or a fresh checkout has none and says "there"): pinned, so the test reads the same anywhere.
    from app import settings
    monkeypatch.setitem(settings.SCHEMA["userName"], "default", "Casey")
    assert qm.is_operator("/Users/x/.agentoperator/operator")
    assert qm.is_operator("/Users/x/.agentoperator/operator/")
    assert qm.is_operator("/tmp/x", "Operator") and qm.is_operator(None, "Agent Operator")
    assert not qm.is_operator("/Users/x/code/AgentOperator", "OperatorLab")
    cfg = tmp_path / "cfg"
    op = "/Users/x/.agentoperator/operator"
    assert qm.policy_quiet(cfg, "s1", op) is True  # unset: quiet for the operator
    assert qm.policy_quiet(cfg, "s2", "/Users/x/code/x") is True  # unset: quiet everywhere (2026-11-26)
    st = SettingsStore(cfg / "settings.json")
    st.put("session:s1", {"backgroundReplies": "normal"}, "test")
    st.put("session:s2", {"backgroundReplies": "quiet"}, "test")
    assert qm.policy_quiet(cfg, "s1", op) is False
    assert qm.policy_quiet(cfg, "s2", "/Users/x/code/x") is True
    st.put("session:s1", {"backgroundReplies": None}, "test")  # a reset: the default again
    assert qm.policy_quiet(cfg, "s1", op) is True
    (cfg / "settings.json").write_text("{broken")
    assert qm.policy_quiet(cfg, "s2", "/x") is True and qm.user_name(cfg) == "Casey"


def test_the_live_handoff_holder_speaks(tmp_path):
    """Put through by a live handoff (livehandoff.py): its replies to the fleet's brief are spoken."""
    from app.livehandoff import HandoffBook
    cfg = tmp_path / "cfg"
    cfg.mkdir()
    b = HandoffBook(cfg / "live_handoff.json", log_path=None)
    b.start({"session_id": "s-skt", "name": "Sketch"}, {"session_id": "s-op", "name": "operator"}, "dowels")
    assert qm.policy_quiet(cfg, "s-skt", "/x") is False
    assert qm.policy_quiet(cfg, "s-op", "/Users/x/.agentoperator/operator") is True
    b.back({"session_id": "s-skt", "name": "Sketch"}, "done")
    assert qm.policy_quiet(cfg, "s-skt", "/x") is True


# -- history -----------------------------------------------------------------------------------
def test_history_strips_markers_and_marks_quiet(tmp_path):
    p = tmp_path / "s.jsonl"
    end = {"type": "system", "subtype": "turn_duration"}
    recs = [HUMAN_TYPED, _a("h1", [{"type": "text", "text": "[quiet]\nNoted, nothing to do."}], "end_turn"), end,
            FLEET_NUDGE, _a("f1", [{"type": "text", "text": "Inbox read: two status notes."}], "end_turn"), end,
            FLEET_NUDGE, _a("f2", [{"type": "text", "text": "[attention]\nFitBot asks you to pick a vendor."}], "end_turn"), end,
            PEER, _a("p1", [{"type": "text", "text": "Checking."}], "tool_use"),
            _a("p2", [{"type": "text", "text": "[ATTENTION]\nThe build broke."}], "end_turn"), end,
            HUMAN_TYPED, _a("h2", [{"type": "text", "text": "Code:\n```\n[quiet]\n```"}], "end_turn"), end]
    p.write_text("\n".join(json.dumps(r) for r in recs) + "\n")
    items = read_transcript(p, 50)
    replies = [i for i in items if i["role"] == "assistant"]
    assert [r["text"] for r in replies] == ["Noted, nothing to do.", "Inbox read: two status notes.",
                                            "FitBot asks you to pick a vendor.", "Checking.",
                                            "The build broke.", "Code:\n```\n[quiet]\n```"]
    assert [r.get("mark") for r in replies] == ["quiet", None, "attention", "attention", "attention", None]
    op = qm.apply_history([dict(i) for i in items], policy=True)
    quiet = [bool(r.get("quiet")) for r in op if r["role"] == "assistant"]
    assert quiet == [True, True, False, False, False, False]
    assert not any("mark" in r for r in op)
    other = qm.apply_history([dict(i) for i in items], policy=False)
    assert [bool(r.get("quiet")) for r in other if r["role"] == "assistant"] == [True, False, False, False, False, False]


def test_reply_kind_markers(tmp_path):
    """Reply kinds (2026-12-05, web/replykind.js): [needs you] and [news] are for him like
    [attention] and declare their kind; [ack] declares an acknowledgement and leaves the quiet
    rule to the turn's origin. The kind goes out as "declared" on events, receipts and history."""
    assert qm.MARKS["needs"] == ["[needs you]", "[needs]"] and qm.MARKS["news"] == ["[news]"] and qm.MARKS["ack"] == ["[ack]"]
    assert qm.parse_marker("[Needs You]\nWhich vendor?") == ("needs", "Which vendor?")
    assert qm.parse_marker("[news]\nIt is live.") == ("news", "It is live.")
    assert qm.parse_marker("[ack]\nGot it.") == ("ack", "Got it.")
    assert qm.parse_marker("[ack] got it") == (None, "[ack] got it")
    for mark in ("needs", "news"):
        assert qm.decide("agent", mark, True) is False  # shown and spoken in a turn he did not start
    assert qm.decide("agent", "ack", True) is True  # the origin decides, as unmarked
    assert qm.decide("him", "ack", True) is False
    t = qm.TurnMode("agent", True)
    assert t.block("[news]\nThe invoice went out.") == "The invoice went out."
    assert t.quiet is False and t.fields() == {"attention": True, "declared": "news"}
    t = qm.TurnMode("him", True)
    assert t.block("[ack]\nNoted.") == "Noted." and t.fields() == {"declared": "ack"}
    t = qm.TurnMode("agent", True)
    t.block("Checking the board.")
    assert t.quiet is True
    t.block("[needs you]\nI need your login.")
    assert t.quiet is False and t.fields()["declared"] == "needs"  # lifts like [attention]
    # Receipts keep the declared kind for the page's Lightning round.
    st = ReceiptStore(tmp_path / "r.json")
    st.on_event("s", {"type": "sentence", "turn_id": "t1", "index": 0, "text": "Noted.", "declared": "ack"})
    st.on_event("s", {"type": "turn_end", "turn_id": "t1", "text": "Noted.", "declared": "ack"})
    st.on_event("s", {"type": "sentence", "turn_id": "t2", "index": 0, "text": "Plain."})
    rows = {r["turn_id"]: r for r in st.receipts("s")}
    assert rows["t1"]["declared"] == "ack" and "declared" not in rows["t2"]
    # History: the declared kind on each reply of its turn.
    p = tmp_path / "s.jsonl"
    end = {"type": "system", "subtype": "turn_duration"}
    recs = [FLEET_NUDGE, _a("f1", [{"type": "text", "text": "[news]\nThe deploy is live."}], "end_turn"), end,
            HUMAN_TYPED, _a("h1", [{"type": "text", "text": "[ack]\nGot it."}], "end_turn"), end,
            FLEET_NUDGE, _a("f2", [{"type": "text", "text": "[ack]\nNoted."}], "end_turn"), end]
    p.write_text("\n".join(json.dumps(r) for r in recs) + "\n")
    out = [r for r in qm.apply_history(read_transcript(p, 50), policy=True) if r["role"] == "assistant"]
    assert [r["text"] for r in out] == ["The deploy is live.", "Got it.", "Noted."]
    assert [r.get("declared") for r in out] == ["news", "ack", "ack"]
    assert [bool(r.get("quiet")) for r in out] == [False, False, True]
    assert [bool(r.get("attention")) for r in out] == [True, False, False]


def test_later_kind_marker_declares_the_turn(tmp_path):
    """The speak-first headline rule (2026-12-06): an unmarked headline comes first, the final
    reply carries the kind marker. A later kind marker declares the turn's kind when none is
    declared yet; it never makes a turn quiet, and only [needs you] / [news] lift one."""
    # Headline, then [ack]: the turn is an ack; the headline itself went out undeclared (spoken).
    t = qm.TurnMode("him", True)
    assert t.block("Checking the deploy log.") == "Checking the deploy log."
    assert t.fields() == {}  # the headline's sentences: no "declared"
    assert t.block("[ack]\nGot it, noted.") == "Got it, noted."
    assert t.quiet is False and t.fields() == {"declared": "ack"}  # turn_end carries it
    # Headline, then [needs you].
    t = qm.TurnMode("him", True)
    t.block("Looking at the vendors.")
    assert t.block("[needs you]\nWhich vendor?") == "Which vendor?"
    assert t.fields() == {"declared": "needs"}  # his turn: never quiet, no lift needed
    # A turn he did not start, quiet by policy: a later [ack] declares, never lifts.
    t = qm.TurnMode("agent", True)
    t.block("Checked the board.")
    t.block("[ack]\nNoted.")
    assert t.quiet is True and t.fields() == {"quiet": True, "declared": "ack"}
    # [quiet] on the first block keeps its meaning: later text and a later [ack] change nothing.
    t = qm.TurnMode("him", True)
    t.block("[quiet]\nLogged it.")
    t.block("Also wrote the note.")
    t.block("[ack]\nDone.")
    assert t.quiet is True and t.fields() == {"quiet": True}
    # ... lifted as today by [news] / [needs you] (or a question), which then declare.
    t.block("[news]\nThe build broke.")
    assert t.quiet is False and t.fields() == {"attention": True, "declared": "news"}
    # A marker only on the first block: unchanged.
    t = qm.TurnMode("him", True)
    t.block("[news]\nIt is live.")
    t.block("Checks are green.")
    assert t.fields() == {"attention": True, "declared": "news"}
    # Two kind markers: the first wins (a later [needs you] in a quiet turn still lifts it).
    t = qm.TurnMode("him", True)
    t.block("Checking.")
    t.block("[ack]\nNoted.")
    t.block("[news]\nIt is live.")
    assert t.fields() == {"declared": "ack"}
    t = qm.TurnMode("agent", True)
    t.block("[ack]\nNoted.")
    t.block("[needs you]\nI need your login.")
    assert t.quiet is False and t.fields() == {"attention": True, "declared": "ack"}
    # [attention] first is not a kind: a later kind marker declares one.
    t = qm.TurnMode("agent", True)
    t.block("[attention]\nThe build broke.")
    t.block("[ack]\nWill retry.")
    assert t.fields() == {"attention": True, "declared": "ack"}
    # No markers: the fallback as today (nothing declared; the page guesses).
    t = qm.TurnMode("him", True)
    t.block("Checking.")
    t.block("All good.")
    assert t.fields() == {}
    # A marker in the middle of a block, or not alone on its line, is not a marker.
    t = qm.TurnMode("him", True)
    t.block("Checking.")
    assert t.block("Done.\n[ack]") == "Done.\n[ack]"
    assert t.block("[ack] got it") == "[ack] got it"
    assert t.fields() == {}
    # Receipts: the declared kind arrives on turn_end after undeclared headline sentences.
    st = ReceiptStore(tmp_path / "r.json")
    st.on_event("s", {"type": "sentence", "turn_id": "t1", "index": 0, "text": "Checking."})
    st.on_event("s", {"type": "sentence", "turn_id": "t1", "index": 1, "text": "Noted.", "declared": "ack"})
    st.on_event("s", {"type": "turn_end", "turn_id": "t1", "text": "Checking.\n\nNoted.", "declared": "ack"})
    assert st.receipts("s")[-1]["declared"] == "ack"
    # History: the same rule, on every reply of the turn.
    p = tmp_path / "s.jsonl"
    end = {"type": "system", "subtype": "turn_duration"}
    tool = [{"type": "tool_use", "name": "Bash", "input": {}}]
    result = {"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "content": "ok"}]}}
    recs = [HUMAN_TYPED, _a("h1", [{"type": "text", "text": "Checking the log."}] + tool, "tool_use"), result,
            _a("h2", [{"type": "text", "text": "[ack]\nGot it."}], "end_turn"), end,
            HUMAN_TYPED, _a("h3", [{"type": "text", "text": "Looking."}] + tool, "tool_use"), result,
            _a("h4", [{"type": "text", "text": "[needs you]\nWhich one?"}], "end_turn"), end,
            HUMAN_TYPED, _a("h5", [{"type": "text", "text": "[quiet]\nLogged."}] + tool, "tool_use"), result,
            _a("h6", [{"type": "text", "text": "[ack]\nDone."}], "end_turn"), end,
            HUMAN_TYPED, _a("h7", [{"type": "text", "text": "Checking."}] + tool, "tool_use"), result,
            _a("h8", [{"type": "text", "text": "[ack]\nNoted."}] + tool, "tool_use"), result,
            _a("h9", [{"type": "text", "text": "[news]\nIt is live."}], "end_turn"), end,
            HUMAN_TYPED, _a("ha", [{"type": "text", "text": "All good."}], "end_turn"), end]
    p.write_text("\n".join(json.dumps(r) for r in recs) + "\n")
    out = [r for r in qm.apply_history(read_transcript(p, 50), policy=True) if r["role"] == "assistant"]
    assert [r["text"] for r in out] == ["Checking the log.", "Got it.", "Looking.", "Which one?", "Logged.", "Done.",
                                        "Checking.", "Noted.", "It is live.", "All good."]
    assert [r.get("declared") for r in out] == ["ack", "ack", "needs", "needs", None, None,
                                                "ack", "ack", "ack", None]
    assert [bool(r.get("quiet")) for r in out] == [False] * 4 + [True, True] + [False] * 4
    assert not any("kind" in r or "mark" in r for r in out)


async def test_follower_headline_then_kind(tmp_path):
    """Live: the headline is spoken at once without "declared"; the final reply's sentences and
    turn_end carry the kind its marker declared."""
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    m = make_mgr(tmp_path, FakeTmux(jsonl, tool_turn, delay=0.01))
    q = m.subscribe("relay-1")
    await m.send("relay-1", "what is the board status")
    await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=8)
    await asyncio.sleep(0.7)
    tool = [{"type": "tool_use", "name": "Bash", "input": {}}]
    result = {"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "content": "ok"}]}}
    with open(jsonl, "a") as fh:
        for r in (HUMAN_TYPED, _a("h1", [{"type": "text", "text": "Checking the deploy log."}] + tool, "tool_use"),
                  result, _a("h2", [{"type": "text", "text": "[ack]\nGot it, noted."}], "end_turn"),
                  {"type": "system", "subtype": "turn_duration"}):
            fh.write(json.dumps(r) + "\n")
    evs = await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=5)
    sents = [e for e in evs if e["type"] == "sentence"]
    assert [e["text"] for e in sents] == ["Checking the deploy log.", "Got it, noted."]
    assert "declared" not in sents[0] and sents[1]["declared"] == "ack"
    end = next(e for e in evs if e["type"] == "turn_end")
    assert end["declared"] == "ack" and "[ack]" not in end["text"]
    assert m.receipts.receipts("relay-1")[-1]["declared"] == "ack"
    await m.shutdown()


# -- live: the bridge never hands a quiet reply to a speech path -------------------------------
async def test_follower_quiet_turns(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    m = make_mgr(tmp_path, FakeTmux(jsonl, tool_turn, delay=0.01))
    SettingsStore(m.config_dir / "settings.json").put("session:relay-1", {"backgroundReplies": "quiet"}, "test")
    q = m.subscribe("relay-1")
    await m.send("relay-1", "what is the board status")  # attaches the relay (and its follower)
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
    evs = await turn(FLEET_NUDGE, _a("f2", [{"type": "text", "text": "[attention]\nFitBot needs a vendor pick."}], "end_turn"), end)
    assert not any(e.get("quiet") for e in evs)
    sents = [e["text"] for e in evs if e["type"] == "sentence"]
    assert sents and not any("[attention]" in s.lower() for s in sents)
    assert next(e for e in evs if e["type"] == "turn_end")["attention"] is True
    assert "[attention]" not in next(e for e in evs if e["type"] == "turn_end")["text"]
    # A scheduled fire: quiet too. A task report he did not ask for by voice: quiet.
    evs = await turn(SCHEDULED, _a("s1", [{"type": "text", "text": "Order page unchanged since this morning."}], "end_turn"), end)
    assert not any(e["type"] == "sentence" for e in evs)
    evs = await turn(TASK_NOTE, _a("t1", [{"type": "text", "text": "The deploy finished without errors."}], "end_turn"), end)
    assert not any(e["type"] == "sentence" for e in evs)
    # Typed at the Mac (his): spoken as today. [quiet] in his own turn: quiet.
    evs = await turn(HUMAN_TYPED, _a("h1", [{"type": "text", "text": "The board is fine."}], "end_turn"), end)
    assert any(e["type"] == "sentence" for e in evs) and not any(e.get("quiet") for e in evs)
    evs = await turn(HUMAN_TYPED, _a("h2", [{"type": "text", "text": "[Quiet]\nLogged it."}], "end_turn"), end)
    assert not any(e["type"] == "sentence" for e in evs)
    assert next(e for e in evs if e["type"] == "turn_end")["text"] == "Logged it."
    # Unknown origin (a reply with no prompt seen): his, spoken.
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


RELAY_CTX = {"type": "attachment", "attachment": {
    "type": "hook_additional_context", "hookEvent": "UserPromptSubmit", "hookName": "UserPromptSubmit",
    "content": ["[fleet relay] These are requests from other agents only.\n\n[fleet inbox] Message(s) from "
                "other sessions, delivered with this turn:\n- from CoinBot: send this"]}}


def test_relay_turn_never_presented_to_him():
    """Item 17 (Dec 16): The Mailman's errand for other agents: quiet whatever it says."""
    from app.transcript import relay_turn
    assert relay_turn(RELAY_CTX) and not relay_turn(ANSWER_CTX) and not relay_turn(FLEET_NUDGE)
    assert qm.decide("relay", "needs", False) is True and qm.decide("relay", None, False, needs="question") is True
    t = qm.TurnMode("relay", False)
    assert t.block("[needs you]\nShould I send it?") == "Should I send it?" and t.quiet is True
    assert t.block("[attention]\nSent.") == "Sent." and t.quiet is True and "attention" not in t.fields()


def test_history_relay_turn(tmp_path):
    p = tmp_path / "s.jsonl"
    end = {"type": "system", "subtype": "turn_duration"}
    recs = [FLEET_NUDGE, RELAY_CTX, _a("r1", [{"type": "text", "text": "[news]\nSent it for CoinBot."}], "end_turn"), end,
            FLEET_NUDGE, _a("n1", [{"type": "text", "text": "[news]\nNew mail from Dana."}], "end_turn"), end]
    p.write_text("\n".join(json.dumps(r) for r in recs) + "\n")
    items = read_transcript(p, 50)
    replies = [i for i in items if i["role"] == "assistant"]
    assert [r.get("origin") for r in replies] == ["relay", "agent"]
    quiet = [bool(r.get("quiet")) for r in qm.apply_history([dict(i) for i in items], True) if r["role"] == "assistant"]
    assert quiet == [True, False]


def test_answer_hop_record():
    from app.transcript import answer_hop
    assert answer_hop(ANSWER_CTX)
    assert not answer_hop(FAKE_CTX)  # message text is indented: it cannot fake the tag
    assert not answer_hop(FLEET_NUDGE) and not answer_hop({**ANSWER_CTX, "isSidechain": True})


def test_history_answer_hop(tmp_path):
    p = tmp_path / "s.jsonl"
    end = {"type": "system", "subtype": "turn_duration"}
    recs = [HUMAN_TYPED, _a("h1", [{"type": "text", "text": "Asking ZestFX."}], "end_turn"), end,
            FLEET_NUDGE, ANSWER_CTX, _a("a1", [{"type": "text", "text": "ZestFX says it powers up."}], "end_turn"), end,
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
    """A session that is not the operator, setting unset (2026-11-26): a fleet nudge's reply, a
    second task report after his voice message and another agent's message are quiet; the first
    report (his answer), the answer hop and [attention] are spoken."""
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    m = make_mgr(tmp_path, FakeTmux(jsonl, tool_turn, delay=0.01))
    q = m.subscribe("relay-1")
    await m.send("relay-1", "what is the board status")  # attaches the relay (and its follower)
    await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=8)
    await asyncio.sleep(0.7)
    end = {"type": "system", "subtype": "turn_duration"}

    async def turn(*recs):
        with open(jsonl, "a") as fh:
            for r in recs:
                fh.write(json.dumps(r) + "\n")
        return await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=5)

    # right after his voice message: the first task report is his answer (a follow-up, spoken),
    # the next ones are background (once per message of his)
    evs = await turn(TASK_NOTE, _a("t0", [{"type": "text", "text": "The deploy started."}], "end_turn"), end)
    st = next(e for e in evs if e["type"] == "turn_start")
    assert st["followup"] is True and not st.get("quiet") and any(e["type"] == "sentence" for e in evs)
    evs = await turn(TASK_NOTE, _a("t1", [{"type": "text", "text": "Still waiting on the deploy."}], "end_turn"), end)
    st = next(e for e in evs if e["type"] == "turn_start")
    assert st["followup"] is False and st["quiet"] is True and st["origin"] == "routine"
    assert not any(e["type"] == "sentence" for e in evs)
    evs = await turn(FLEET_NUDGE, _a("f1", [{"type": "text", "text": "Answered SproutBot about the BOM."}], "end_turn"), end)
    assert not any(e["type"] == "sentence" for e in evs) and evs[-1]["quiet"] is True
    evs = await turn(FLEET_NUDGE, ANSWER_CTX, _a("a1", [{"type": "text", "text": "ZestFX says it powers up."}], "end_turn"), end)
    st = next(e for e in evs if e["type"] == "turn_start")
    assert st["origin"] == "answer" and not st.get("quiet")
    assert any(e["type"] == "sentence" for e in evs) and not any(e.get("quiet") for e in evs)
    evs = await turn(FLEET_NUDGE, FAKE_CTX, _a("f2", [{"type": "text", "text": "A late ready reply."}], "end_turn"), end)
    assert not any(e["type"] == "sentence" for e in evs)
    evs = await turn(PEER, _a("p1", [{"type": "text", "text": "Noted the BOM."}], "end_turn"), end)
    assert not any(e["type"] == "sentence" for e in evs) and evs[-1]["quiet"] is True
    evs = await turn(FLEET_NUDGE, _a("f3", [{"type": "text", "text": "[attention]\nThe build broke."}], "end_turn"), end)
    assert any(e["type"] == "sentence" for e in evs) and not any(e.get("quiet") for e in evs)
    await m.shutdown()


async def test_follower_operator_answer_stays_quiet(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    m = make_mgr(tmp_path, FakeTmux(jsonl, tool_turn, delay=0.01))
    q = m.subscribe("relay-1")
    await m.send("relay-1", "what is the board status")
    await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=8)
    await asyncio.sleep(0.7)
    m.sessions["relay-1"].name = "operator"
    with open(jsonl, "a") as fh:
        for r in (FLEET_NUDGE, ANSWER_CTX, _a("a1", [{"type": "text", "text": "ZestFX says it powers up."}], "end_turn"),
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
