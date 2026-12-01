"""Compaction summaries: Claude Code's "This session is being continued..." record is not
the owner's message. History returns it as one "compaction" item with the boundary's token
counts; the live follower emits a "compaction" event (never user_message, never spoken)."""

import asyncio
import json

from app.transcript import COMPACT_PREFIX, compact_boundary, is_compact_summary, read_transcript

from test_relay import _a, _u, collect, make_mgr, tool_turn, FakeTmux

SUMMARY = COMPACT_PREFIX + ". The summary below covers the earlier portion of the conversation.\n\nSummary: ..."
# Field names as recorded by Claude Code 2.1.319 (a made-up transcript in its shape).
BOUNDARY = {"type": "system", "subtype": "compact_boundary", "content": "Conversation compacted",
            "compactMetadata": {"trigger": "auto", "preTokens": 168671, "postTokens": 20248},
            "timestamp": "2026-11-10T19:28:30.706Z"}
SUMMARY_REC = {"type": "user", "message": {"role": "user", "content": SUMMARY},
               "isVisibleInTranscriptOnly": True, "isCompactSummary": True,
               "timestamp": "2026-11-10T19:27:59.673Z"}


def _write(path, recs):
    path.write_text("".join(json.dumps(r) + "\n" for r in recs))


def test_detection_by_flag_then_prefix():
    assert is_compact_summary(SUMMARY_REC)
    assert is_compact_summary({"type": "user", "message": {"content": [{"type": "text", "text": SUMMARY}]}})  # no flag
    assert not is_compact_summary(_u("please continue from where we were"))
    assert not is_compact_summary({"type": "assistant", "message": {"content": SUMMARY}})
    assert compact_boundary(BOUNDARY)["pre_tokens"] == 168671
    assert compact_boundary(_u("x")) is None


def test_history_returns_one_compaction_item_with_tokens(tmp_path):
    p = tmp_path / "s.jsonl"
    _write(p, [_u("before"), _a("m1", [{"type": "text", "text": "Sure."}], "end_turn"),
               BOUNDARY, SUMMARY_REC, _u("after"), _a("m2", [{"type": "text", "text": "Done."}], "end_turn")])
    items = read_transcript(p, 50)
    assert [i["role"] for i in items] == ["user", "assistant", "compaction", "user", "assistant"]
    c = items[2]
    assert c["pre_tokens"] == 168671 and c["post_tokens"] == 20248 and c["trigger"] == "auto"
    assert c["text"].startswith(COMPACT_PREFIX) and c["ts"] == "2026-11-10T19:28:30.706Z"  # the boundary's time
    assert not any(i["role"] == "user" and i["text"].startswith(COMPACT_PREFIX) for i in items)


def test_history_limit_still_finds_the_boundary(tmp_path):
    """The summary is the oldest item kept: the boundary just before it is still read."""
    p = tmp_path / "s.jsonl"
    _write(p, [BOUNDARY, SUMMARY_REC, _u("after")])
    items = read_transcript(p, 2)
    assert [i["role"] for i in items] == ["compaction", "user"] and items[0]["post_tokens"] == 20248


def test_history_without_flag_or_boundary(tmp_path):
    p = tmp_path / "s.jsonl"
    _write(p, [{"type": "user", "message": {"content": SUMMARY}}, _u("after")])
    items = read_transcript(p, 50)
    assert items[0]["role"] == "compaction" and items[0]["pre_tokens"] is None


async def test_follower_emits_compaction_not_a_user_message(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text(json.dumps(_u("old history")) + "\n")
    m = make_mgr(tmp_path, FakeTmux(jsonl, tool_turn, delay=0.01))
    q = m.subscribe("relay-1")
    await m.attach("relay-1")
    await asyncio.sleep(0.7)
    with open(jsonl, "a") as fh:
        for r in [BOUNDARY, SUMMARY_REC,
                  _a("y1", [{"type": "text", "text": "Picking up where we left off."}], "end_turn"),
                  {"type": "system", "subtype": "turn_duration"}]:
            fh.write(json.dumps(r) + "\n")
    evs = await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=5)
    comp = [e for e in evs if e["type"] == "compaction"]
    assert len(comp) == 1
    assert comp[0]["pre_tokens"] == 168671 and comp[0]["post_tokens"] == 20248
    assert comp[0]["text"].startswith(COMPACT_PREFIX)
    assert not any(e["type"] == "user_message" for e in evs)
    assert not any(e["type"] == "sentence" and COMPACT_PREFIX[:30] in e["text"] for e in evs)
    await m.shutdown()
