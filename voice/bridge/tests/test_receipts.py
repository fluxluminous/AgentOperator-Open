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


FIVE = ["One is done.", "Two is done.", "Still open for FitBot: the photo note timer.",
        "Four.", "Five."]


def test_only_certain_playback_facts_are_told(tmp_path):
    """A19 (2026-12-06): playback facts only, never the "seen" guess (it proved unreliable).
    The old flag said "[Casey has not seen or heard your last reply]" from seen=False."""
    st = ReceiptStore(tmp_path / "r.json")
    feed(st, "s", "t1", FIVE)
    st.report("s", "t1", heard=[0, 1, 2, 3, 4], seen=False)
    assert st.note_for_next("s") is None  # heard all: nothing to say
    feed(st, "s", "t2", FIVE)
    st.report("s", "t2", heard=[0, 1], unheard=[2, 3, 4], seen=True)
    note = st.note_for_next("s")
    assert note.startswith("[Voice: He heard your last reply up to sentence 2 of 5, then it stopped. ")
    assert note.endswith("If your question is still open, ask it again first.]")
    assert "seen" not in note.lower() and NOT_SEEN_FLAG not in note
    feed(st, "s", "t3", FIVE)
    st.report("s", "t3", heard=[0, 3], unheard=[1, 2, 4])
    assert "he heard your last reply 2 of its 5 sentences" in st.note_for_next("s").lower()
    feed(st, "s", "t4", ["Never played."])  # client never reported (page closed)
    feed(st, "s", "t5", FIVE)
    feed(st, "s", "t6", FIVE)
    st.report("s", "t6", unheard=[0, 1, 2, 3, 4], seen=True)  # on screen: still not played
    note = st.note_for_next("s")
    assert note.startswith("[Voice: Your last reply was not played to him. Your 2 replies "
                           "before it were not played to him. He may have read the rest on screen")
    assert st.note_for_next("s") is None  # told once
    again = ReceiptStore(tmp_path / "r.json")  # persisted, reported flag included
    assert [r["turn_id"] for r in again.receipts("s")][-1] == "t6"
    assert again.note_for_next("s") is None


def test_a_summary_he_heard_is_said_as_such(tmp_path):
    st = ReceiptStore()
    feed(st, "s", "t1", FIVE)
    feed(st, "s", "t2", FIVE)
    st.mark_summary_heard("s", ["t1", "t2"])
    note = st.note_for_next("s")
    assert note.startswith("[Voice: He heard only a short summary of your last reply, not its text. "
                           "Of one earlier reply he heard only a short summary.")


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
    # fake player: two sentences played, then Casey spoke over it (barge-in): no prefix
    m.receipts.report("relay-1", t1, heard=[0, 1], unheard=[2, 3, 4], seen=False)
    t2 = await m.send("relay-1", "what about the timer")
    await collect(q, lambda ev, _: ev["type"] == "turn_end")
    # nothing played and the app was not in front: the one flag (when shared)
    m.receipts.report("relay-1", t2, unheard=[0, 1, 2, 3, 4], seen=False)
    await m.send("relay-1", "thanks")
    await collect(q, lambda ev, _: ev["type"] == "turn_end")
    typed = [x[2] for x in tmux.log if x[0] == "text"]
    await m.shutdown()
    return typed


async def test_relay_adds_the_facts_after_his_words_when_shared(tmp_path):
    typed = await _relay_three_turns(tmp_path, True)
    assert typed[0] == "status please"
    # his words first, the facts line after them (the relay types the line break as a space)
    assert re.match(r"what about the timer\s\[Voice: He heard your last reply up to sentence 2 of 5", typed[1])
    assert re.match(r"thanks\s\[Voice: Your last reply was not played to him\.", typed[2])
    assert "voice:" not in " ".join(typed)


async def test_seen_state_never_reaches_agents_when_off(tmp_path):
    """shareSeenStateWithAgents off (the default, or set false): the same unseen reply sends
    no flag and no placeholder; his words go as they are."""
    for share in (None, False):
        d = tmp_path / str(share)
        d.mkdir()
        typed = await _relay_three_turns(d, share)
        assert typed[:3] == ["status please", "what about the timer", "thanks"]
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
    assert st.note_for_next("s") is None  # muted
    feed(st, "s", "t2", ["One."])
    st.report("s", "t2", unheard=[0], muted=True)
    assert st.note_for_next("s") is None  # muted, seen unknown
    feed(st, "s", "t3", ["One."])
    st.report("s", "t3", unheard=[0], seen=False, muted=True)
    assert st.note_for_next("s") is None  # muted: he chose to read, not playing is no news


def test_t0_is_arrival_and_reports_do_not_move_it(tmp_path, monkeypatch):
    """The web client's caught-up marker compares a reply's arrival (t0) with Casey's last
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


def test_latest_all_sessions_in_one_answer(tmp_path, monkeypatch):
    """One read for every session (the Lightning round backlog): the same rows as the
    per-session read, only sessions with a reply in the window, quiet-only sessions left out."""
    clock = [100_000.0]
    monkeypatch.setattr("app.receipts.time.time", lambda: clock[0])
    st = ReceiptStore()
    feed(st, "old", "t0", ["Long ago."])
    clock[0] += 3 * 86400
    feed(st, "a", "t1", ["Done.", "Want me to ship it?"])
    st.report("a", "t1", heard=[0], seen=False)
    feed(st, "b", "ext-1", ["From the terminal."])
    st.on_event("q", {"type": "turn_start", "turn_id": "q1", "quiet": True})
    st.on_event("q", {"type": "quiet_sentence", "turn_id": "q1", "index": 0, "text": "Nothing new.", "quiet": True})
    st.on_event("q", {"type": "turn_end", "turn_id": "q1", "quiet": True})
    got = st.latest()
    assert set(got["sessions"]) == {"a", "b"}  # "old" is outside 48 h, "q" has only a quiet turn
    assert got["sessions"]["a"] == st.receipts("a")  # the per-session shape, unchanged
    row = got["sessions"]["a"][-1]
    assert row["texts"] == ["Done.", "Want me to ship it?"] and row["heard"] == 1 and row["unheard_index"] == [1]
    assert set(st.latest(window_s=4 * 86400)["sessions"]) == {"old", "a", "b"}  # a wider window
    # A quiet turn next to a real one stays in the rows (marked quiet: the page leaves it out).
    st.on_event("a", {"type": "turn_start", "turn_id": "q2", "quiet": True})
    st.on_event("a", {"type": "turn_end", "turn_id": "q2", "quiet": True})
    assert st.latest()["sessions"]["a"][-1]["quiet"] is True


def test_latest_token_moves_with_every_change(tmp_path):
    st = ReceiptStore()
    feed(st, "a", "t1", ["One."])
    t1 = st.latest()["version"]
    assert st.latest()["version"] == t1 == st.token()  # unchanged: the same token
    st.report("a", "t1", heard=[0])
    t2 = st.token()
    assert t2 != t1  # a report moves it
    st.on_event("b", {"type": "sentence", "turn_id": "x", "index": 0, "text": "New."})
    assert st.token() != t2  # a sentence anywhere moves it
    assert st.token(3600) != st.token()  # another window: another token
    assert ReceiptStore().token() != ReceiptStore().token()  # a restart never reuses a token


def test_latest_http_etag(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")
    m = make_mgr(tmp_path, FakeTmux(tmp_path / "x.jsonl", lambda p: []))
    feed(m.receipts, "relay-1", "t1", FIVE[:2])
    feed(m.receipts, "relay-2", "t2", ["Other Mac."])
    main.app.state.mgr = m
    try:
        with TestClient(main.app) as c:
            r = c.get("/api/receipts/latest")
            assert r.status_code == 200
            body = r.json()
            assert set(body["sessions"]) >= {"relay-1", "relay-2"}
            assert body["sessions"]["relay-1"] == c.get("/api/sessions/relay-1/receipts").json()
            etag = r.headers["etag"]
            assert etag == f'W/"{body["version"]}"'
            r2 = c.get("/api/receipts/latest", headers={"If-None-Match": etag})
            assert r2.status_code == 304 and r2.content == b""  # unchanged: nothing sent
            c.post("/api/sessions/relay-1/receipts", json={"turn_id": "t1", "heard": [0]})
            r3 = c.get("/api/receipts/latest", headers={"If-None-Match": etag})
            assert r3.status_code == 200 and r3.headers["etag"] != etag  # changed: the new rows
            assert r3.json()["sessions"]["relay-1"][-1]["heard"] == 1
            assert c.get("/api/receipts/latest?window=3600").headers["etag"] != r3.headers["etag"]
    finally:
        del main.app.state.mgr


def test_summary_heard_is_in_the_page_rows(tmp_path):
    """A pile summary heard to its end (pilesum.py) shows on the turn's row: the page closes an
    answer owed to his ears with it (web/owedanswers.js, Dec 6)."""
    st = ReceiptStore(tmp_path / "r.json")
    feed(st, "s", "t1", FIVE)
    feed(st, "s", "t2", [s.replace(".", " again.") for s in FIVE])  # another reply (the same words at once would be one: _twins)
    assert "summary_heard" not in st.receipts("s")[0]
    assert st.mark_summary_heard("s", ["t1"]) == 1
    rows = {r["turn_id"]: r for r in st.receipts("s")}
    assert rows["t1"]["summary_heard"] is True and rows["t1"]["heard"] == 5
    assert "summary_heard" not in rows["t2"]
    assert ReceiptStore(tmp_path / "r.json").receipts("s")[0]["summary_heard"] is True  # kept


def test_heard_or_seen_under_one_id_counts_for_its_twin(tmp_path, monkeypatch):
    """Dec 9, PromoBot: one reply kept twice (ext-4f09c6746f and ext-cbdb5e6646, begun 0.11 s
    apart, the same four sentences). Heard or seen under either id is heard or seen for both; the
    same words much later, or other words at the same moment, are other replies."""
    import app.receipts as rmod
    clock = [1000.0]
    monkeypatch.setattr(rmod.time, "time", lambda: clock[0])
    st = ReceiptStore(tmp_path / "r.json")
    words = ["One.", "Two.", "Three.", "Four."]
    feed(st, "s", "ext-a", words)
    clock[0] += 0.11
    feed(st, "s", "ext-b", words)
    feed(st, "s", "ext-c", ["Other words."])
    clock[0] += 60
    feed(st, "s", "ext-later", words)
    st.report("s", "ext-a", heard=[0, 1, 2, 3], seen=True)
    rows = {r["turn_id"]: r for r in st.receipts("s")}
    assert rows["ext-b"]["heard"] == 4 and rows["ext-b"]["seen"] is True
    assert rows["ext-c"]["heard"] == 0 and rows["ext-later"]["heard"] == 0
    st2 = ReceiptStore(tmp_path / "r2.json")
    clock[0] = 2000.0
    feed(st2, "s", "x1", words)
    clock[0] += 0.05
    feed(st2, "s", "x2", words)
    assert st2.mark_summary_heard("s", ["x2"]) == 2
    assert all(r["heard"] == 4 for r in st2.receipts("s"))
