"""A long [ack] is news (trial, Dec 10, 2026): [the owner's words, omitted]
(quietmode.long_ack, setting
longAckIsNews). Run: nice -n 19 python3 -m pytest tests/test_longack_1210.py -q (from voice/bridge)."""

import asyncio
import json
import logging

from app import quietmode as qm
from app.settings import SCHEMA, SettingsStore
from app.transcript import read_transcript

from test_origin import FLEET_NUDGE, HUMAN_TYPED
from test_relay import FakeTmux, _a, collect, make_mgr, tool_turn

# 2DBot's two silenced replies of Dec 10 (3:34 PM and 3:45 PM), shortened.
PLAN = ("A helper is re-reading the current concept row now and will list every run you swapped. "
        "It will also confirm the new proposal hasn't changed. Once both are done, I'll add an A/B switch.")
ANSWER = ("You're right, that picture doesn't make it clear. Every strip is green, so inside and outside look alike.\n\n"
          "I've asked the helper to add a toggle that colours inside strips red and outside blue.")
END = {"type": "system", "subtype": "turn_duration"}


def test_sentences_counted_as_heard():
    assert qm.spoken_sentences("Got it, will do.") == 1
    assert qm.spoken_sentences("Noted. I will push it tonight.") == 2
    assert qm.spoken_sentences(PLAN) == 3 and qm.spoken_sentences(ANSWER) == 3
    # A code block is left out; each list item is one sentence, however many it holds.
    assert qm.spoken_sentences("Done.\n```py\nx = 1\nprint(x). y.\n```") == 1
    assert qm.spoken_sentences("- one. two.\n- three\n2. four. five.") == 3
    # Abbreviations do not split (the speech splitter's own rule).
    assert qm.spoken_sentences("Noted, e.g. the vias. Will do.") == 2
    # A copy block is read aloud, so its words count.
    assert qm.spoken_sentences("Here it is.\n```copy\nHi Lee. See you at noon.\n```") == 3


def test_long_ack_rule():
    assert qm.long_ack("Got it, will do.") is None
    assert qm.long_ack("Noted. I will push it tonight.") is None  # two sentences stay an ack
    up = qm.long_ack(PLAN)
    assert up["why"] == "long-ack" and up["sentences"] == 3 and up["words"] > 20
    assert qm.long_ack("Got it. Want me to push it?")["why"] == "ack-question"  # asks him: at least news
    assert qm.long_ack('Got it, the note asks "is it done?" so I will reply.') is None  # quoted
    assert qm.long_ack("Noted. I asked Casey whether it ships?", "Casey") is None  # about him, not to him
    assert qm.first_sentence(PLAN).startswith("A helper is re-reading")


def test_live_turn_first_block():
    t = qm.TurnMode("agent", True)  # a turn he did not start, quiet by policy
    assert t.block("[ack]\n" + PLAN) == PLAN
    assert t.quiet is False
    assert t.fields() == {"attention": True, "declared": "news", "marked": "ack", "kind_why": "long-ack"}
    t = qm.TurnMode("him", True)
    t.block("[ack]\nNoted. Will do.")
    assert t.fields() == {"declared": "ack"} and t.upgrade is None  # short: an ack as before
    t = qm.TurnMode("him", True)
    t.block("[ack]\nGot it. Push now?")
    assert t.fields()["declared"] == "news" and t.fields()["kind_why"] == "ack-question"


def test_live_turn_split_over_blocks_and_headline_not_counted():
    t = qm.TurnMode("agent", True)
    t.block("Checking the log. Then the board. Then the deploy.")  # an unmarked headline: not counted
    assert t.quiet is True
    t.block("[ack]\nOne. Two.")
    assert t.fields() == {"quiet": True, "declared": "ack"}
    t.block("Three.")  # the same [ack] reply runs past two sentences: news, lifted like [news]
    assert t.quiet is False and t.fields()["declared"] == "news" and t.fields()["marked"] == "ack"


def test_switch_off_and_quiet_first_block():
    t = qm.TurnMode("agent", True, long_ack=False)
    t.block("[ack]\n" + PLAN)
    assert t.quiet is True and t.fields() == {"quiet": True, "declared": "ack"}
    t = qm.TurnMode("agent", True)
    t.block("[quiet]\nProgress.")
    t.block("[ack]\n" + PLAN)  # a [quiet] first block keeps the turn quiet, as before
    assert t.quiet is True and "marked" not in t.fields()
    t = qm.TurnMode("agent", True, handed=True)
    t.block("[ack]\n" + PLAN)
    assert "marked" not in t.fields()


def test_setting_schema_and_reader(tmp_path):
    s = SCHEMA[qm.LONG_ACK_SETTING]
    assert s["scope"] == "global" and s["type"] == "bool" and s["default"] is True
    assert "\u2014" not in s["label"]
    assert qm.long_ack_on(tmp_path) is True and qm.long_ack_on(None) is True
    SettingsStore(tmp_path / "settings.json").put("global", {"longAckIsNews": False}, "test")
    assert qm.long_ack_on(tmp_path) is False


def test_history(tmp_path):
    p = tmp_path / "s.jsonl"
    recs = [HUMAN_TYPED, _a("h1", [{"type": "text", "text": "[ack]\n" + PLAN}], "end_turn"), END,
            HUMAN_TYPED, _a("h2", [{"type": "text", "text": "[ack]\nGot it, will do."}], "end_turn"), END,
            FLEET_NUDGE, _a("f1", [{"type": "text", "text": "[ack]\n" + ANSWER}], "end_turn"), END,
            FLEET_NUDGE, _a("f2", [{"type": "text", "text": "[ack]\nNoted."}], "end_turn"), END]
    p.write_text("\n".join(json.dumps(r) for r in recs) + "\n")
    out = [r for r in qm.apply_history(read_transcript(p, 50), policy=True) if r["role"] == "assistant"]
    assert [r.get("declared") for r in out] == ["news", "ack", "news", "ack"]
    assert [r.get("marked") for r in out] == ["ack", None, "ack", None]
    assert [r.get("kind_why") for r in out] == ["long-ack", None, "long-ack", None]
    assert [bool(r.get("quiet")) for r in out] == [False, False, False, True]  # the fleet one is lifted
    assert not any("long_ack" in r for r in out)
    off = [r for r in qm.apply_history(read_transcript(p, 50), policy=True, long_ack=False) if r["role"] == "assistant"]
    assert [r.get("declared") for r in off] == ["ack", "ack", "ack", "ack"]
    assert [bool(r.get("quiet")) for r in off] == [False, False, True, True]
    assert not any("marked" in r for r in off)


def test_report_lists_a_days_upgrades(tmp_path, capsys):
    from app import longacks
    rec = {"sid": "abcd1234", "agent": "2DBot", "why": "long-ack", "sentences": 3, "words": 55,
           "origin": "him", "first": "A helper is re-reading the row."}
    log = tmp_path / "bridge.err.log"
    log.write_text("\n".join([
        "2026-12-10 15:34:23,100 INFO fleetvoice.relay: reply-kind-upgraded " + json.dumps(rec),
        "2026-12-10 15:35:00,000 INFO fleetvoice.relay: relay attached x",
        "2026-12-09 09:00:00,000 INFO fleetvoice.relay: reply-kind-upgraded " + json.dumps(rec)]) + "\n")
    assert longacks.main(["2026-12-10", str(log)]) == 0
    out = capsys.readouterr().out
    assert "3:34:23 PM  2DBot  long-ack  3 sentences, 55 words, him: A helper is re-reading the row." in out
    assert "1 upgraded on 2026-12-10: 2DBot 1" in out


async def test_follower_upgrades_and_logs(tmp_path, caplog):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    m = make_mgr(tmp_path, FakeTmux(jsonl, tool_turn, delay=0.01))
    q = m.subscribe("relay-1")
    await m.send("relay-1", "what is the board status")
    await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=8)
    await asyncio.sleep(0.7)
    caplog.set_level(logging.INFO, logger="fleetvoice.relay")
    with open(jsonl, "a") as fh:
        for r in (HUMAN_TYPED, _a("h1", [{"type": "text", "text": "[ack]\n" + PLAN}], "end_turn"), END):
            fh.write(json.dumps(r) + "\n")
    evs = await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=5)
    sents = [e for e in evs if e["type"] == "sentence"]
    assert len(sents) == 3 and all(e["declared"] == "news" and e["marked"] == "ack" for e in sents)
    end = next(e for e in evs if e["type"] == "turn_end")
    assert end["declared"] == "news" and end["kind_why"] == "long-ack"
    assert m.receipts.receipts("relay-1")[-1]["declared"] == "news"
    lines = [r.getMessage() for r in caplog.records if "reply-kind-upgraded" in r.getMessage()]
    assert len(lines) == 1
    rec = json.loads(lines[0].split(" ", 1)[1])
    assert rec["sentences"] == 3 and rec["why"] == "long-ack" and rec["first"].startswith("A helper")
    await m.shutdown()
