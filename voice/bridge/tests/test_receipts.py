"""Read-awareness: receipts from a fake player, and the note on the next message."""

import asyncio
import json
import re

from fastapi.testclient import TestClient

from app import main
from app.receipts import NOT_SEEN_FLAG, ReceiptStore, shared_with_agents
from app.settings import SettingsStore
from test_relay import FakeTmux, _a, _u, collect, make_mgr


def feed(store, sid, tid, sentences):
    for i, s in enumerate(sentences):
        store.on_event(sid, {"type": "sentence", "turn_id": tid, "index": i, "text": s})
    store.on_event(sid, {"type": "turn_end", "turn_id": tid, "text": " ".join(sentences)})


FIVE = ["One is done.", "Two is done.", "Still open for AtlasBot: the overdue list export.",
        "Four.", "Five."]


def test_flag_only_when_neither_heard_nor_seen(tmp_path):
    assert NOT_SEEN_FLAG == "[the owner has not seen or heard your last reply]"
    st = ReceiptStore(tmp_path / "r.json")
    feed(st, "s", "t1", FIVE)
    st.report("s", "t1", heard=[0, 1, 2, 3, 4], seen=False)
    assert st.note_for_next("s") is None  # heard all
    feed(st, "s", "t2", FIVE)
    st.report("s", "t2", heard=[0, 1], unheard=[2, 3, 4], seen=False)
    assert st.note_for_next("s") is None  # heard some: nothing, even unseen
    feed(st, "s", "t3", FIVE)
    st.report("s", "t3", unheard=[0, 1, 2, 3, 4], seen=True)
    assert st.note_for_next("s") is None  # heard none but shown on screen
    feed(st, "s", "t4", FIVE)
    st.report("s", "t4", unheard=[0, 1, 2, 3, 4])
    assert st.note_for_next("s") is None  # seen unknown: no guess
    feed(st, "s", "t5", ["Never played."])  # client never reported (page closed): unknown
    assert st.note_for_next("s") is None
    feed(st, "s", "t6", FIVE)
    st.report("s", "t6", unheard=[0, 1, 2, 3, 4], seen=False)
    assert st.note_for_next("s") == NOT_SEEN_FLAG  # neither heard nor seen
    assert st.note_for_next("s") is None  # told once
    again = ReceiptStore(tmp_path / "r.json")  # persisted, reported flag included
    assert [r["turn_id"] for r in again.receipts("s")][-1] == "t6"
    assert again.note_for_next("s") is None


def test_flag_skips_turns_seen_elsewhere(tmp_path):
    st = ReceiptStore()
    feed(st, "s", "ext-1", ["Typed in the terminal."])
    st.report("s", "ext-1", unheard=[0], seen=False)
    assert st.note_for_next("s") is None  # another source, not read aloud here: seen there


def test_heard_wins_over_unheard_and_seen_sticks(tmp_path):
    st = ReceiptStore()
    feed(st, "s", "t", ["A.", "B."])
    st.report("s", "t", unheard=[0, 1], seen=True)
    st.report("s", "t", heard=[0], seen=False)
    r = st.receipts("s")[-1]
    assert r["heard"] == 1 and r["unheard_index"] == [1] and r["seen"] is True


async def _relay_three_turns(tmp_path, share):
    """Three messages; the second reply was neither heard nor seen. Returns what was typed."""
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")

    def script(p):
        return [_u(p, promptSource="typed", origin={"kind": "human"}),
                _a("m-" + p[-6:], [{"type": "text", "text": " ".join(FIVE)}], "end_turn"),
                {"type": "system", "subtype": "turn_duration"}]
    tmux = FakeTmux(jsonl, script, delay=0.01)
    m = make_mgr(tmp_path, tmux)
    if share is not None:
        SettingsStore(m.config_dir / "settings.json").put("global", {"shareSeenStateWithAgents": share}, "test")
    q = m.subscribe("relay-1")
    t1 = await m.send("relay-1", "status please")
    await collect(q, lambda ev, _: ev["type"] == "turn_end")
    # fake player: two sentences played, then the owner spoke over it (barge-in): no prefix
    m.receipts.report("relay-1", t1, heard=[0, 1], unheard=[2, 3, 4], seen=False)
    t2 = await m.send("relay-1", "what about the export")
    await collect(q, lambda ev, _: ev["type"] == "turn_end")
    # nothing played and the app was not in front: the one flag (when shared)
    m.receipts.report("relay-1", t2, unheard=[0, 1, 2, 3, 4], seen=False)
    await m.send("relay-1", "thanks")
    await collect(q, lambda ev, _: ev["type"] == "turn_end")
    typed = [x[2] for x in tmux.log if x[0] == "text"]
    await m.shutdown()
    return typed


async def test_relay_prefixes_next_message_only_when_not_heard_or_seen(tmp_path):
    typed = await _relay_three_turns(tmp_path, True)
    assert typed[:2] == ["status please", "what about the export"]
    assert typed[2].startswith(NOT_SEEN_FLAG) and typed[2].endswith("thanks")
    assert "voice:" not in " ".join(typed)


async def test_seen_state_never_reaches_agents_when_off(tmp_path):
    """shareSeenStateWithAgents off (the default, or set false): the same unseen reply sends
    no flag and no placeholder; the owner's words go as they are."""
    for share in (None, False):
        d = tmp_path / str(share)
        d.mkdir()
        typed = await _relay_three_turns(d, share)
        assert typed[:3] == ["status please", "what about the export", "thanks"]
        assert not re.search(r"seen|heard|unknown", " ".join(typed), re.I)


def test_shared_with_agents_follows_the_setting(tmp_path):
    assert shared_with_agents(tmp_path) is False  # default off
    s = SettingsStore(tmp_path / "settings.json")
    s.put("global", {"shareSeenStateWithAgents": True}, "dev-1")
    assert shared_with_agents(tmp_path) is True
    s.put("global", {"shareSeenStateWithAgents": False}, "dev-1")
    assert shared_with_agents(tmp_path) is False
    (tmp_path / "settings.json").write_text("{broken")
    assert shared_with_agents(tmp_path) is False


def test_receipts_http(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")
    m = make_mgr(tmp_path, FakeTmux(tmp_path / "x.jsonl", lambda p: []))
    feed(m.receipts, "relay-1", "t1", FIVE[:3])
    main.app.state.mgr = m
    try:
        with TestClient(main.app) as c:
            r = c.post("/api/sessions/relay-1/receipts", json={"turn_id": "t1", "heard": [0], "unheard": [1, 2], "seen": True})
            assert r.status_code == 200 and r.json()["heard"] == 1
            got = c.get("/api/sessions/relay-1/receipts").json()
            assert got[-1]["turn_id"] == "t1" and got[-1]["sentences"] == 3 and got[-1]["seen"] is True
    finally:
        del main.app.state.mgr


def test_muted_follows_the_same_rule(tmp_path):
    st = ReceiptStore()
    feed(st, "s", "t1", FIVE[:2])
    st.report("s", "t1", unheard=[0, 1], seen=True, muted=True)
    assert st.note_for_next("s") is None  # muted but shown
    feed(st, "s", "t2", ["One."])
    st.report("s", "t2", unheard=[0], muted=True)
    assert st.note_for_next("s") is None  # muted, seen unknown
    feed(st, "s", "t3", ["One."])
    st.report("s", "t3", unheard=[0], seen=False, muted=True)
    assert st.note_for_next("s") == NOT_SEEN_FLAG  # muted and not shown


def test_t0_is_arrival_and_reports_do_not_move_it(tmp_path, monkeypatch):
    """The web client's caught-up marker compares a reply's arrival (t0) with the owner's last
    message; a later heard/unheard report must not make an old reply look new."""
    clock = [1000.0]
    monkeypatch.setattr("app.receipts.time.time", lambda: clock[0])
    st = ReceiptStore()
    feed(st, "s", "t", ["A.", "B."])
    clock[0] = 2000.0
    st.report("s", "t", unheard=[0, 1])
    r = st.receipts("s")[-1]
    assert r["t0"] == 1000.0 and r["ts"] == 2000.0
    old = {"turn_id": "x", "sentences": ["Old."], "heard": [], "unheard": [], "seen": None,
           "ended": True, "reported": False, "ts": 5.0}
    assert ReceiptStore.summary(old)["t0"] is None  # stored before t0 existed: the client uses ts
