"""The live Lightning round's prepare acknowledgement is never a reply to him (Dec 9, 2026).

7:48 PM, SproutBot (session 867ec1ca, goldmac): asked to prepare, it called round_ready and wrote
"[quiet] Opening ready." on one line, as the fleet's own instruction then said. A marker counts only
alone on its line, the relay had not seen the turn's prompt (origin unknown counts as his), so the
line was a normal reply: shown as a bubble ("reply · background") and spoken to him at the live stop.
And at 6:54 PM, before the reply was made question-free, every agent wrote "[quiet]" and its opening
again; that question lifted the reply out of quiet (needs_him), so the old opening stayed in its chat
as a reply that needs him, and was read to him before the new opening at the next round.
"""

import json

from app import quietmode as qm
from app.receipts import ReceiptStore
from app.transcript import read_transcript

from test_meant_for_him import END, _relay, _say
from test_origin import FLEET_NUDGE
from test_relay import _a

ROUND_READY = _a("rr", [{"type": "tool_use", "id": "toolu_RR", "name": "mcp__fleet__round_ready", "input": {}}], "tool_use")
OLD_OPENING = ("[quiet]\nSproutBot here. First coaching hour: still Thursday at 4 over the voice app, "
               "or push to Tuesday the 15th at 4 since you're sick?")


def test_prepare_ack_in_every_form():
    for text in ("[quiet] Opening ready.", "[quiet]\nOpening ready.", "[QUIET]  opening ready",
                 "Opening ready.", "[quiet] Nothing for him.", "[quiet]\nNothing for him.",
                 "[quiet] Opening not kept."):
        assert qm.prepare_ack(text) in ("Opening ready.", "Nothing for him.", "Opening not kept."), text
    for text in ("Opening ready. Also, should I push it?", "SproutBot here. Thursday at 4?",
                 "[quiet]\nStill running checks.", "", None):
        assert qm.prepare_ack(text) is None, text


def test_a_one_line_prepare_ack_is_quiet_whatever_started_the_turn():
    # The logged case: origin unknown (the relay had not seen the prompt) counts as his.
    for origin in (None, "him", "agent"):
        t = qm.TurnMode(origin, True)
        assert t.block("[quiet] Opening ready.") == "Opening ready."
        assert t.quiet is True and t.fields() == {"quiet": True}
    t = qm.TurnMode(None, True)
    assert t.block("[quiet] Nothing for him.") == "Nothing for him." and t.quiet is True


def test_a_prepare_ack_after_his_answer_is_dropped_and_never_quiets_his_reply():
    # At a live stop he answers; the agent replies, calls round_ready for its next opening, and ends
    # with the acknowledgement: his reply stays his (spoken, can ask back), the ack is not shown.
    t = qm.TurnMode("him", True)
    assert t.block("Got it, two weeks out. Want the invite moved too?") == "Got it, two weeks out. Want the invite moved too?"
    assert t.block("[quiet]\nOpening ready.") == ""
    assert t.quiet is False and "quiet" not in t.fields()


def test_history_folds_both_the_one_line_ack_and_an_old_opening_after_round_ready(tmp_path):
    p = tmp_path / "s.jsonl"
    recs = [FLEET_NUDGE, ROUND_READY, _say("o1", OLD_OPENING), END,
            FLEET_NUDGE, ROUND_READY, _say("o2", "[quiet] Opening ready."), END]
    p.write_text("\n".join(json.dumps(r) for r in recs) + "\n")
    items = read_transcript(p, 50)
    out = [r for r in qm.apply_history([dict(i) for i in items], True) if r["role"] == "assistant"]
    assert [bool(r.get("quiet")) for r in out] == [True, True]  # the old opening was lifted by its question
    assert out[1]["text"] == "Opening ready."  # never "[quiet] Opening ready." on screen
    # Origin unknown (no prompt seen) or his: the one-line ack is still folded.
    p.write_text("\n".join(json.dumps(r) for r in [_say("o3", "[quiet] Opening ready."), END]) + "\n")
    out = [r for r in qm.apply_history([dict(i) for i in read_transcript(p, 50)], True) if r["role"] == "assistant"]
    assert out[0].get("quiet") is True and out[0]["text"] == "Opening ready."


def test_receipts_count_a_kept_one_line_ack_as_quiet(tmp_path):
    # Tonight's acks were recorded as replies (sentence events); read back they are quiet: never
    # unheard, never a reply for him.
    st = ReceiptStore(tmp_path / "r.json")
    st.on_event("s", {"type": "sentence", "turn_id": "ext-c169d3c677", "index": 0, "text": "[quiet] Opening ready."})
    st.on_event("s", {"type": "turn_end", "turn_id": "ext-c169d3c677", "text": "[quiet] Opening ready."})
    assert st.receipts("s")[0].get("quiet") is True


async def test_relay_never_speaks_a_prepare_reply(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    m, turn = await _relay(tmp_path, jsonl)
    # the old form: [quiet] and the opening again, after round_ready (its question no longer lifts it)
    evs = await turn(FLEET_NUDGE, ROUND_READY, _say("o1", OLD_OPENING), END)
    assert not any(e["type"] == "sentence" for e in evs) and evs[-1]["quiet"] is True
    # the one-line form
    evs = await turn(FLEET_NUDGE, ROUND_READY, _say("o2", "[quiet] Opening ready."), END)
    assert not any(e["type"] == "sentence" for e in evs) and evs[-1]["quiet"] is True
    assert [e["text"] for e in evs if e["type"] == "delta" and e.get("text", "").strip()] == ["Opening ready."]
    await m.shutdown()
