"""The Grok Bot chat read for the Grokbot stop (V-181, 2026-12-18): slice names, entries to items,
the open call, which chat, the switch, and that the store is never written. A fake store only."""
import base64
import json
import os

from app import grokchat as G

ACCT = "sand.client.slice.account.github%7Cuser_X."


def fname(key):
    return base64.b32encode(key.encode()).decode().rstrip("=").lower() + ".blob"


def put(d, key, value, mtime=None):
    p = d / fname(key)
    p.write_text(json.dumps({"schemaVersion": 1, "value": value}))
    if mtime:
        os.utime(p, (mtime, mtime))
    return p


ENTRIES = [
    {"kind": "send-message", "id": "tbs0", "message": {"type": "text", "content": "Hi! I'm Grok Bot"}, "timestampMs": 1000, "seq": 1},
    {"kind": "message", "id": "t1u", "role": "user", "content": "typed by him", "timestampMs": 2000, "seq": 2,
     "author": {"kind": "cursor_user", "name": "Casey"}},
    {"kind": "voice-call", "id": "voice-call-call-a", "timestampMs": 9000, "seq": 5,
     "call": {"callId": "call-a", "durationMs": 6000, "endedAtMs": 9000},
     "conversation": {"turns": [{"id": "u1", "speaker": "user", "text": "hello grok", "atMs": 3500},
                                {"id": "a1", "speaker": "assistant", "text": "Hey there", "atMs": 3600}]}},
    {"kind": "message", "id": "t2u", "role": "user", "content": "Look this up", "channel": "voice:call-a",
     "channelSender": "the call", "timestampMs": 4000, "seq": 3},
    {"kind": "send-message", "id": "t2s0", "message": {"type": "widget", "widget": {"prompt": "Pick one",
     "options": [{"label": "A", "value": "a"}, {"label": "B", "value": "b"}]}}, "respondedValue": "a", "timestampMs": 5000, "seq": 4},
    {"kind": "send-message", "id": "t2s1", "message": {"type": "connector", "connector": "gmail"}, "timestampMs": 5100, "seq": 6},
    {"kind": "send-message", "id": "t2s2", "message": {"type": "email-draft", "draft": {"subject": "Hi", "body": "secret body"}},
     "timestampMs": 5200, "seq": 7},
]


def test_slice_key_round_trip():
    k = ACCT + "transcript.replicas.abc"
    assert G.slice_key(fname(k)) == k
    assert G.slice_key("LOCK") is None
    assert G.slice_key("zz!!.blob") is None


def test_items_sides_labels_and_order():
    items = G.items_of(ENTRIES)
    assert [i["at"] for i in items] == sorted(i["at"] for i in items)
    by = {i["k"]: i for i in items}
    assert by["t1u"]["side"] == "him" and by["t1u"]["who"] == "You in Grok Bot"
    assert by["voice-call-call-a#u1"] == {"k": "voice-call-call-a#u1", "side": "him", "who": "You on the call", "text": "hello grok", "at": 3500}
    assert by["voice-call-call-a#a1"]["side"] == "grok" and by["voice-call-call-a#a1"]["who"] == "Grok on the call"
    assert by["t2u"]["side"] == "grok" and by["t2u"]["note"] is True  # the call's hand over is not his own words
    assert by["t2s0"]["text"] == "Pick one\nA / B\nAnswered: a"
    assert by["t2s2"]["text"] == "Email draft: Hi"  # the draft's body is not shown
    assert "t2s1" not in by  # a connector card has no words


def test_long_text_cut():
    e = [{"kind": "send-message", "id": "x", "message": {"type": "text", "content": "w" * (G.MAX_TEXT + 50)}, "timestampMs": 1}]
    t = G.items_of(e)[0]["text"]
    assert t.startswith("w" * 100) and "cut here" in t and len(t) < G.MAX_TEXT + 80


def test_open_call():
    live = [{"kind": "message", "channel": "voice:call-b", "timestampMs": 100_000}]
    assert G.open_call(live, 100_000 + 60_000) is True
    assert G.open_call(live, 100_000 + G.OPEN_CALL_S * 1000 + 1) is False  # gone quiet long ago
    assert G.open_call(ENTRIES, 4_100) is False  # call-a has its end entry


def test_reader_picks_newest_chat_and_names_it(tmp_path):
    put(tmp_path, ACCT + "transcript.replicas.old", {"entries": ENTRIES[:1]}, mtime=1_000_000)
    put(tmp_path, ACCT + "transcript.replicas.new", {"entries": ENTRIES}, mtime=2_000_000)
    put(tmp_path, ACCT + "roster.last-roster", {"rows": [{"id": "new", "name": "Grok Bot"}, {"id": "old", "name": "Other"}]})
    before = {p.name: p.read_bytes() for p in tmp_path.iterdir()}
    r = G.Reader(tmp_path, now=lambda: 10.0).read()
    assert r["found"] and r["name"] == "Grok Bot" and len(r["items"]) == 7
    assert {p.name: p.read_bytes() for p in tmp_path.iterdir()} == before  # never written


def test_reader_ties_go_to_last_selected(tmp_path):
    put(tmp_path, ACCT + "transcript.replicas.a", {"entries": ENTRIES[:1]}, mtime=1_000_000)
    put(tmp_path, ACCT + "transcript.replicas.b", {"entries": ENTRIES[:2]}, mtime=1_000_000)
    put(tmp_path, ACCT + "selection.last-agent", {"agentId": "b"})
    assert len(G.Reader(tmp_path).read()["items"]) == 2


def test_reader_caches_and_keeps_last_good_on_half_write(tmp_path, monkeypatch):
    p = put(tmp_path, ACCT + "transcript.replicas.a", {"entries": ENTRIES})
    rd = G.Reader(tmp_path)
    first = rd.read()
    calls = []
    monkeypatch.setattr(G, "items_of", lambda e: calls.append(1) or [])
    assert rd.read()["items"] == first["items"] and calls == []  # unchanged file: not parsed again
    p.write_text('{"schemaVersion":1,"value":{"entr')
    assert len(rd.read()["items"]) == len(first["items"])


def test_no_store_and_switch(tmp_path, monkeypatch):
    assert G.Reader(tmp_path / "missing").read()["found"] is False
    assert G.served(lambda k: False)["on"] is False
    monkeypatch.setattr(G, "READER", G.Reader(tmp_path))
    out = G.served(lambda k: k == "grokEnabled")
    assert out["on"] is True and out["found"] is False and out["items"] == []
