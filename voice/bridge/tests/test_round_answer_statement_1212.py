"""One spoken statement per Lightning round answer (Casey, Dec 12, 2026, about 7:40 PM: [the owner's words, omitted]

).

The real case: DeskBot, 7:14 PM, his "Yes, file it." to the Hugo invoice: one turn wrote the
headline "Filing the Hugo invoice.", then "Filed and confirmed. Next: the Wade Fern invoice." after the filing, then after
round_ready "[news] The Hugo invoice is filed on the shared drive at 7:14 PM, exactly as you said it. Wade
Fern is next." All three were spoken back to back before the next opening (relay.py ROUND_ANSWER_NOTE).
"""

import json
import logging

from app import relay
from test_fastack import Heard

NOTE = ('Yes, file it. (App note: Casey is answering the opening you gave for Lightning round (L-76): '
        '"Here\'s the Hugo invoice, as you said it." He moves on to the next agent as soon as he has said this, '
        'so keep your reply short: it waits in this chat. Then, in this same turn, call round_ready with your next opening.)')
OPENING = "Wade Fern is asking about garden beds. Send this, or say what you think?"


def _turn(*blocks):
    from test_relay import _a, _u

    def script(prompt):
        recs = [_u(prompt, promptSource="typed", origin={"kind": "human"})]
        for i, b in enumerate(blocks):
            if b in ("TOOL", "READY", "NOTHING"):
                name, inp = ("Bash", {}) if b == "TOOL" else ("mcp__fleet__round_ready",
                                                               {"loop": "L-76", "opening": OPENING} if b == "READY" else {"nothing": True})
                recs += [_a(f"m{i}", [{"type": "tool_use", "name": name, "input": inp}], "tool_use"),
                         _u([{"type": "tool_result", "content": "ok"}])]
            else:
                recs.append(_a(f"m{i}", [{"type": "text", "text": b}], "end_turn"))
        return recs + [{"type": "system", "subtype": "turn_duration", "durationMs": 900}]
    return script


async def _run(tmp_path, script, caplog, msg=NOTE):
    from test_relay import FakeTmux, collect, make_mgr
    tmp_path.mkdir(parents=True, exist_ok=True)
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    m = make_mgr(tmp_path, FakeTmux(jsonl, script, delay=0.01))
    m.taps.append(Heard(False))  # the quick line was not heard: he had moved on
    q = m.subscribe("relay-1")
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="fleetvoice.relay"):
        await m.send("relay-1", msg)
        evs = await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=8)
    await m.shutdown()
    silenced = [json.loads(r.getMessage().split(" ", 1)[1]) for r in caplog.records
                if r.getMessage().startswith("round-answer-silenced")]
    return evs, silenced


def spoken(evs):
    return [e["text"] for e in evs if e["type"] == "sentence"]


def shown(evs):
    return next(e for e in evs if e["type"] == "turn_end")["text"]


DESKBOT = ("Filing the Hugo invoice.", "TOOL", "Filed and confirmed. Next: the Wade Fern invoice.", "TOOL", "READY",
                "[news]\nThe Hugo invoice is filed on the shared drive at 7:14 PM, exactly as you said it. The Wade Fern invoice is next.")


async def test_the_deskbot_triple_says_it_once(tmp_path, caplog):
    evs, silenced = await _run(tmp_path, _turn(*DESKBOT), caplog)
    assert spoken(evs) == ["Filed and confirmed.", "Next: the Wade Fern invoice."]
    # Nothing leaves the chat: all three are shown, in order.
    text = shown(evs)
    assert text.index("Filing the Hugo invoice.") < text.index("Filed and confirmed.") < text.index("The Hugo invoice is filed")
    assert [x["mark"] for x in silenced] == ["news"]
    # Sentence indexes keep their places (the headline is 0, the silenced reply 3 and 4).
    assert [e["index"] for e in evs if e["type"] == "sentence"] == [1, 2]


async def test_the_same_turn_without_the_round_note_is_unchanged(tmp_path, caplog):
    evs, silenced = await _run(tmp_path, _turn(*DESKBOT), caplog, msg="Yes, file it.")
    assert spoken(evs)[0] == "Filing the Hugo invoice." and len(spoken(evs)) == 5
    assert silenced == []


async def test_round_ready_first_then_the_answer_is_spoken(tmp_path, caplog):
    evs, silenced = await _run(tmp_path, _turn("READY", "[news]\nFiled the Hugo invoice on the shared drive."), caplog)
    assert spoken(evs) == ["Filed the Hugo invoice on the shared drive."]
    assert silenced == []


async def test_headline_then_round_ready_then_the_answer(tmp_path, caplog):
    evs, _ = await _run(tmp_path, _turn("Filing the Hugo invoice.", "TOOL", "READY", "[news]\nFiled the Hugo invoice on the shared drive."), caplog)
    assert spoken(evs) == ["Filed the Hugo invoice on the shared drive."]  # the headline is shown only
    assert "Filing the Hugo invoice." in shown(evs)


async def test_a_headline_that_is_the_only_text_is_spoken(tmp_path, caplog):
    evs, _ = await _run(tmp_path, _turn("Filing the Hugo invoice.", "TOOL", "READY", "[quiet]\nOpening ready."), caplog)
    assert spoken(evs) == ["Filing the Hugo invoice."]
    evs, _ = await _run(tmp_path / "b", _turn("Done, it went to Hugo."), caplog)
    assert spoken(evs) == ["Done, it went to Hugo."]


async def test_needs_you_after_round_ready_is_still_spoken(tmp_path, caplog):
    evs, silenced = await _run(tmp_path, _turn(
        "Filing the Hugo invoice.", "TOOL", "Filed and confirmed.", "READY",
        "[needs you]\nThe drive says the Hugo folder is full."), caplog)
    assert spoken(evs) == ["Filed and confirmed.", "The drive says the Hugo folder is full."]
    assert silenced == []


async def test_a_question_or_an_error_after_round_ready_is_still_spoken(tmp_path, caplog):
    evs, _ = await _run(tmp_path, _turn("Filed and confirmed.", "READY", "Should I also file the Wade invoice?"), caplog)
    assert spoken(evs)[-1] == "Should I also file the Wade invoice?"
    evs, _ = await _run(tmp_path / "b", _turn("Filed the Hugo invoice.", "READY", "The drive upload failed, so the invoice is not filed."), caplog)
    assert spoken(evs)[-1] == "The drive upload failed, so the invoice is not filed."


async def test_round_ready_nothing_lines_up_no_opening(tmp_path, caplog):
    # DeskBot 5:17 PM: narration, then round_ready(nothing=true), then the real result: no opening follows, so it is spoken.
    evs, silenced = await _run(tmp_path, _turn(
        "Putting both pages up on goldmac.", "TOOL", "Now bringing Chrome to the front.", "TOOL", "NOTHING",
        "[news]\nBoth pages are up in Chrome. Discord is in front."), caplog)
    assert spoken(evs) == ["Now bringing Chrome to the front.", "Both pages are up in Chrome.", "Discord is in front."]
    assert silenced == []


async def test_a_question_headline_is_never_held(tmp_path, caplog):
    evs, _ = await _run(tmp_path, _turn("Which Hugo, the cousin?", "TOOL", "READY", "[quiet]\nOpening ready."), caplog)
    assert spoken(evs) == ["Which Hugo, the cousin?"]


def test_the_note_and_the_keep_rules():
    assert relay.round_answer_note(NOTE) and not relay.round_answer_note("Yes, file it.")
    assert relay.lines_up({"opening": "x"}) and not relay.lines_up({"nothing": True}) and not relay.lines_up(None)
    assert relay.round_keep("needs", "Sent.") and relay.round_keep(None, "It could not go out.")
    assert not relay.round_keep("news", "The Hugo invoice is filed on the shared drive at 7:14 PM, exactly as you said it.")
