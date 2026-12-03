import json
import os
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import main
from app.sessions import SessionManager, find_terminal_owner, merge_roster
from app.transcript import read_transcript
from app.voices import VoiceStore

FIX = Path(__file__).parent / "fixtures"
AGENTS = json.loads((FIX / "agents.json").read_text())
INFOS = json.loads((FIX / "sdk_sessions.json").read_text())

ALIVE = lambda pid: True  # noqa: E731


def voices_fn(tmp_path):
    vs = VoiceStore(tmp_path / "voices.json")
    vs.set("sess-scratch", "am_michael", 1.3)
    return vs


def test_roster_merge(tmp_path):
    vs = voices_fn(tmp_path)
    bridge = {"sess-bridge": {"attached": True, "busy": True, "cwd": "/x/scratch/b", "name": None}}
    rows = merge_roster(AGENTS, INFOS, bridge, vs.get, own_pids={4242},
                        meta={"sess-new": {"name": "fresh", "cwd": "/x/scratch/fresh", "created": 1.0}},
                        alive_check=lambda pid: pid != 9999)
    by = {r["session_id"]: r for r in rows}

    term = by["sess-term"]
    assert term["live"] and term["owner"] == "terminal" and term["status"] == "idle"
    assert term["name"] == "DesignBot" and term["cwd"] == "/Users/x/code/Design-Bot"
    assert term["summary"] == "Build the CSV exporter"  # from SDK metadata
    assert term["attachable"] is False and "pid 1836" in term["reason"]

    own = by["sess-bridge"]  # our SDK child shows up in claude agents
    assert own["live"] and own["owner"] == "bridge" and own["attachable"]
    assert own["status"] == "busy" and own["attached"] is True

    assert "sess-dead" not in by  # agents lists a pid that is gone, no SDK metadata

    off = by["sess-scratch"]
    assert off["live"] is False and off["attachable"] and off["name"] == "my scratch"
    assert off["voice"] == "am_michael" and off["speed"] == 1.3

    assert by["sess-new"]["name"] == "fresh" and by["sess-new"]["voice"] == "af_heart"
    assert by["sess-old"]["name"] == "old"  # falls back to cwd basename

    # live sessions sort first
    live_flags = [r["live"] for r in rows]
    assert live_flags == sorted(live_flags, reverse=True)
    for r in rows:
        for k in ("session_id", "name", "cwd", "live", "owner", "status", "summary",
                  "voice", "speed", "attachable"):
            assert k in r


def test_find_terminal_owner():
    own = lambda pid, s: pid in s  # noqa: E731
    assert find_terminal_owner("sess-term", AGENTS, set(), own, ALIVE)["pid"] == 1836
    assert find_terminal_owner("sess-bridge", AGENTS, {4242}, own, ALIVE) is None
    assert find_terminal_owner("nope", AGENTS, set(), own, ALIVE) is None
    assert find_terminal_owner("sess-dead", AGENTS, set(), own, lambda p: p != 9999) is None


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")

    async def agents():
        return AGENTS

    m = SessionManager(VoiceStore(tmp_path / "voices.json"), tmp_path / "config",
                       scratch_root=tmp_path / "scratch", agents_fetcher=agents,
                       sdk_lister=lambda: INFOS)
    main.app.state.mgr = m
    with TestClient(main.app) as c:
        yield c, m
    del main.app.state.mgr


def test_attach_refused_when_terminal_owns(client, monkeypatch):
    c, m = client
    # Fake the owner's process (pid 1836 in the fixture) as alive and not ours. The liveness
    # check is a default argument of find_terminal_owner, bound when the module loads, so
    # patching app.sessions._pid_alive alone never reached it and the real os.kill decided.
    import app.sessions as sessions_mod
    real_owner = sessions_mod.find_terminal_owner
    monkeypatch.setattr(sessions_mod, "find_terminal_owner",
                        lambda sid, agents, own, **kw: real_owner(sid, agents, own, alive_check=lambda pid: True))
    monkeypatch.setattr("app.sessions._parent_pid", lambda pid: 1)
    r = c.post("/api/sessions/sess-term/attach")
    assert r.status_code == 409
    assert r.json()["pid"] == 1836
    r = c.post("/api/sessions/sess-term/send", json={"text": "hi"})
    assert r.status_code == 409
    assert "sess-term" not in m.sessions


def test_create_requires_scratch_cwd(client, tmp_path):
    c, m = client
    r = c.post("/api/sessions", json={"cwd": str(tmp_path / "elsewhere"), "name": "x"})
    assert r.status_code == 400
    r = c.post("/api/sessions", json={"cwd": str(tmp_path / "scratch" / "../escape"), "name": "x"})
    assert r.status_code == 400
    r = c.post("/api/sessions", json={"name": "demo one"})
    assert r.status_code == 201
    body = r.json()
    assert body["cwd"] == os.path.realpath(tmp_path / "scratch" / "demo-one")
    assert os.path.isdir(body["cwd"])
    assert body["session_id"] in m.meta
    roster = c.get("/api/sessions").json()
    assert any(x["session_id"] == body["session_id"] and x["name"] == "demo one" for x in roster)


def test_voice_roundtrip_and_clamp(client):
    c, _ = client
    assert c.get("/api/sessions/abc/voice").json() == {"voice": "af_heart", "speed": 1.0}
    r = c.put("/api/sessions/abc/voice", json={"voice": "bm_george", "speed": 9})
    assert r.json() == {"voice": "bm_george", "speed": 4.0}  # clamped to 0.5 to 4
    assert c.get("/api/sessions/abc/voice").json()["voice"] == "bm_george"


def test_voice_change_reaches_every_open_page(client):
    """An agent's set_session_voice (a PUT from outside the page) must reach pages that already
    read the voice, on any session's stream (otherwise an open page keeps the old voice)."""
    c, m = client
    q = m.subscribe("sess-scratch")  # a page on another session
    c.put("/api/sessions/abc/voice", json={"voice": "my:warm-narrator", "speed": 1.25})
    assert q.get_nowait() == {"type": "voice_changed", "session_id": "abc", "voice": "my:warm-narrator", "speed": 1.25}


def test_health_reports_voice_service_down(client, monkeypatch):
    c, _ = client

    async def down():
        return False
    monkeypatch.setattr("app.proxy.voice_service_ok", down)
    h = c.get("/api/health").json()
    assert h["bridge"] == "ok" and h["voice_service"] is False
    assert len(h["web_version"]) == 10 and h["draining"] is False


def test_transcript_parsing(tmp_path):
    p = tmp_path / "s.jsonl"
    recs = [
        {"type": "user", "message": {"role": "user", "content": "hello"}, "timestamp": "t1"},
        {"type": "assistant", "message": {"id": "m1", "content": [{"type": "thinking", "thinking": "hm"}]}},
        {"type": "assistant", "message": {"id": "m1", "content": [{"type": "text", "text": "Hi."}]}, "timestamp": "t2"},
        {"type": "assistant", "message": {"id": "m1", "content": [{"type": "tool_use", "name": "Bash", "input": {}}]}},
        {"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "content": "x"}]}},
        {"type": "assistant", "message": {"id": "m2", "content": [{"type": "text", "text": "Done."}]}, "timestamp": "t3"},
        {"type": "assistant", "isSidechain": True, "message": {"id": "m9", "content": [{"type": "text", "text": "sub"}]}},
        {"type": "file-history-snapshot", "whatever": 1},
        {"type": "user", "isMeta": True, "message": {"role": "user", "content": "meta"}},
        {"type": "user", "message": {"role": "user", "content": "<command-name>/mcp</command-name>"}},
    ]
    p.write_text("\n".join(json.dumps(r) for r in recs) + "\nnot json\n")
    out = read_transcript(p, 50)
    assert [(o["role"], o["text"]) for o in out] == [("user", "hello"), ("assistant", "Hi."),
                                                       ("assistant", "Done.")]
    assert read_transcript(p, 1) == [{"role": "assistant", "text": "Done.", "ts": "t3"}]


def test_voice_follows_project_dir_when_session_id_changes(tmp_path):
    vs = VoiceStore(tmp_path / "voices.json")
    vs.set("old-id", "bm_george", 1.2, cwd="/h/code/Design-Bot/")
    assert vs.get("new-id", "/h/code/Design-Bot") == {"voice": "bm_george", "speed": 1.2}
    assert vs.get("new-id") == {"voice": "af_heart", "speed": 1.0}  # no dir, no fallback
    vs.set("new-id", None, 0.9, cwd="/h/code/Design-Bot")
    assert vs.get("new-id", "/h/code/Design-Bot") == {"voice": "bm_george", "speed": 0.9}
    again = VoiceStore(tmp_path / "voices.json")  # persisted
    assert again.get("other", "/h/code/Design-Bot")["speed"] == 0.9


def test_voice_endpoint_uses_session_cwd(client):
    c, m = client
    rows = c.get("/api/sessions").json()  # learns sess-term's cwd from the roster
    assert any(r["session_id"] == "sess-term" for r in rows)
    c.put("/api/sessions/sess-term/voice", json={"voice": "af_nova", "speed": 1.1})
    assert m.voices.get("brand-new", "/Users/x/code/Design-Bot")["voice"] == "af_nova"


def test_versioned_client_paths(client):
    c, _ = client
    r = c.get("/")
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
    ver = c.get("/api/health").json()["web_version"]
    assert f'<base href="/v/{ver}/">' in r.text
    js = c.get(f"/v/{ver}/app.js")
    assert js.status_code == 200 and "import" in js.text
    assert js.headers["cache-control"] == "no-cache"
    assert c.get("/v/0123456789/api/health").json()["bridge"] == "ok"  # any hash maps back
    assert c.get(f"/v/{ver}/").text == r.text
    with c.websocket_connect(f"/v/{ver}/api/sessions/x/stream"):
        pass


def test_drain_refuses_sends_and_warns_subscribers(client):
    c, m = client
    q = m.subscribe("sess-scratch")
    r = c.post("/api/admin/drain?timeout=0.2")
    assert r.status_code == 200 and r.json()["still_busy"] == []
    assert q.get_nowait() == {"type": "restarting", "turn_in_flight": False}
    assert c.get("/api/health").json()["draining"] is True
    r = c.post("/api/sessions/sess-scratch/send", json={"text": "hi"})
    assert r.status_code == 503 and r.json()["updating"] is True
    c.post("/api/admin/undrain")
    assert c.get("/api/health").json()["draining"] is False


def test_client_log_appends(client, tmp_path, monkeypatch):
    c, _ = client
    monkeypatch.setattr(main, "LOG_DIR", tmp_path / "logs")
    r = c.post("/api/clientlog", json={"session_id": "s", "events": [{"t": 1, "ev": "mic-stalled", "gap": 1600}]})
    assert r.status_code == 200
    line = (tmp_path / "logs" / "client.log").read_text().strip()
    assert '"mic-stalled"' in line and '"session_id": "s"' in line


def test_send_with_repeated_utterance_id_is_dropped(client, monkeypatch):
    c, m = client
    calls = []

    async def fake_send(sid, text, utterance_id=None):
        calls.append(utterance_id)
        m._utterances.setdefault(sid, {})[utterance_id] = "turn-a"
        return "turn-a"
    monkeypatch.setattr(m, "send", fake_send)
    r1 = c.post("/api/sessions/sess-scratch/send", json={"text": "hi", "utterance_id": "u1"})
    r2 = c.post("/api/sessions/sess-scratch/send", json={"text": "hi", "utterance_id": "u1"})
    assert r1.json() == {"turn_id": "turn-a"} and r2.json() == {"turn_id": "turn-a", "duplicate": True}
    assert calls == ["u1"]


def test_attention_states(tmp_path):
    from app.sessions import attention_state, fleet_states
    log = tmp_path / "status.jsonl"
    lines = [
        {"ts": 100, "event": "UserPromptSubmit", "session_id": "a"},
        {"ts": 110, "event": "Stop", "session_id": "a"},
        {"ts": 120, "event": "Notification", "session_id": "b"},
        {"ts": 130, "event": "UserPromptSubmit", "session_id": "c"},
        {"ts": 140, "event": "Stop", "session_id": "d"},
        {"ts": 150, "event": "Stop", "session_id": "e"},
    ]
    log.write_text("\n".join(json.dumps(x) for x in lines) + "\n")
    cache = tmp_path / "attn.json"
    cache.write_text(json.dumps({"a": {"since": 111, "verdict": "blocked"}, "d": {"since": 141, "verdict": "done"},
                                 "e": {"since": 10, "verdict": "blocked"}}))  # e: stale verdict
    hooks = fleet_states(log, cache)
    got = {}
    for sid in "abcde":
        r = {"session_id": sid, "live": True, "status": "idle", "last_active": 0}
        attention_state(r, hooks.get(sid))
        got[sid] = r["state"]
    assert got == {"a": "blocked", "b": "needs_attention", "c": "working", "d": "done", "e": "idle"}
    # need_at: when the ask came, so the app tells a second prompt from the first (web blockedvoice.js)
    r = {"session_id": "b", "live": True, "status": "idle", "last_active": 0}
    attention_state(r, hooks.get("b"))
    assert r["need_at"] == 120
    r = {"session_id": "a", "live": True, "status": "idle", "last_active": 0}
    attention_state(r, hooks.get("a"))
    assert "need_at" not in r
    r = {"session_id": "z", "live": False}
    attention_state(r, None)
    assert r["state"] == "closed"
    r = {"session_id": "y", "live": True, "status": "busy", "last_active": 5}
    attention_state(r, {"state": "idle", "ts": 200})
    assert r["state"] == "working" and r["last_active"] == 200000


def test_drain_waits_for_owner_to_finish_talking(client):
    import threading
    import time as _t
    c, m = client
    c.post("/api/activity", json={"client": "phone", "recording": True})
    assert m.recording_clients() == ["phone"]

    def done_talking():
        _t.sleep(0.6)
        m.note_activity("phone", False)
    threading.Thread(target=done_talking).start()
    t0 = _t.monotonic()
    r = c.post("/api/admin/drain?timeout=5").json()
    assert 0.5 < _t.monotonic() - t0 < 4 and r["still_recording"] == []
    c.post("/api/admin/undrain")


def test_admin_activity_says_whether_owner_is_talking(client):
    """fleet.py holds the operator's automatic wakes while this says recording."""
    c, m = client
    assert c.get("/api/admin/activity").json()["recording"] is False
    c.post("/api/activity", json={"client": "phone", "recording": True})
    r = c.get("/api/admin/activity").json()
    assert r["recording"] is True and r["clients"] == ["phone"] and r["quiet_for_s"] == 0
    m.note_activity("phone", False)
    assert c.get("/api/admin/activity").json()["recording"] is False


def test_deploy_waits_for_a_quiet_spell(client):
    import threading
    import time as _t
    c, m = client
    m.note_activity("phone", True)   # a reply playing
    threading.Thread(target=lambda: (_t.sleep(0.5), m.note_activity("phone", False))).start()
    t0 = _t.monotonic()
    r = c.post("/api/admin/drain?timeout=1&quiet=1.5&quiet_timeout=10").json()
    took = _t.monotonic() - t0
    assert 1.8 < took < 6 and r["quiet_wait_s"] >= 1.5, (took, r)  # 0.5 s busy + 1.5 s quiet
    c.post("/api/admin/undrain")
    t0 = _t.monotonic()
    m.note_activity("phone", True)
    r = c.post("/api/admin/drain?timeout=1&quiet=5&quiet_timeout=1").json()  # cap reached
    # The owner is still talking at the cap: never cut them off, defer (and do not drain).
    assert _t.monotonic() - t0 < 4 and r["quiet_wait_s"] <= 3 and r["deferred"] is True
    assert c.get("/api/health").json()["draining"] is False


def test_at_cap_gap_waits_for_the_next_gap(client):
    import threading
    import time as _t
    c, m = client
    m.gap_settle_s = 2.0  # 20 s in production (test_at_cap_gap_is_20s_of_quiet)
    m.note_activity("phone", True)   # talking past the cap
    threading.Thread(target=lambda: (_t.sleep(1.5), m.note_activity("phone", False))).start()
    t0 = _t.monotonic()
    r = c.post("/api/admin/drain?timeout=1&quiet=30&quiet_timeout=0.5&at_cap=gap").json()
    took = _t.monotonic() - t0
    assert "deferred" not in r and 3.4 < took < 7 and r["still_recording"] == [], (took, r)  # 1.5 s + 2 s gap
    c.post("/api/admin/undrain")


def test_at_cap_gap_is_20s_of_quiet(client):
    # The final quiet before a restart at the cap is 20 s: a restart a few seconds after a
    # reply ended could land in the pause before the owner's next press and cut that message off.
    import asyncio
    _, m = client
    assert m.gap_settle_s == 20.0
    m.note_activity("phone", True)
    m.note_activity("phone", False)  # a reply just ended
    assert asyncio.run(m.wait_gap(timeout=3.0)) is False  # 3 s of quiet is no gap any more


def test_at_cap_gap_counts_every_page_and_short_bursts(client):
    # Any connected page's activity restarts the quiet (the phone idle, the Mac page busy), and
    # a burst that starts and ends between two polls still counts (the last busy moment).
    import threading
    import time as _t
    c, m = client
    m.gap_settle_s = 1.5
    m.note_activity("phone", True)
    def other_page():
        _t.sleep(0.3)
        m.note_activity("phone", False)
        _t.sleep(0.9)
        m.note_activity("mac", True)   # a hold on the Mac page, over in a moment
        m.note_activity("mac", False)
    threading.Thread(target=other_page).start()
    t0 = _t.monotonic()
    r = c.post("/api/admin/drain?timeout=1&quiet=30&quiet_timeout=0.1&at_cap=gap").json()
    took = _t.monotonic() - t0
    assert "deferred" not in r and took >= 1.2 + 1.5 - 0.1, (took, r)
    c.post("/api/admin/undrain")


def test_at_cap_never_restarts_during_an_open_utterance(client):
    # At the cap an utterance (or a send) in progress is waited for, bounded; if it never ends
    # within the bound nothing restarts (deferred, not draining).
    import asyncio
    _, m = client
    m.gap_settle_s = 0.5
    m.note_activity("phone", True)
    r = asyncio.run(m.drain(timeout=0.5, quiet=30, quiet_timeout=0.2, at_cap="gap", gap_timeout=1.0))
    assert r["deferred"] is True and r["still_recording"] == ["phone"] and not m.draining, r
    # It ends within the bound: the restart follows its gap.
    import threading
    import time as _t
    threading.Thread(target=lambda: (_t.sleep(0.6), m.note_activity("phone", False))).start()
    t0 = _t.monotonic()
    r = asyncio.run(m.drain(timeout=0.5, quiet=30, quiet_timeout=0.2, at_cap="gap", gap_timeout=5.0))
    took = _t.monotonic() - t0
    assert "deferred" not in r and r["still_recording"] == [] and 1.0 < took < 3, (took, r)
    m.undrain()


def test_drain_never_restarts_under_a_recording(client):
    c, m = client
    m.note_activity("phone", True)
    r = c.post("/api/admin/drain?timeout=0.5").json()  # no quiet wait asked, but the owner is talking
    assert r["deferred"] is True and c.get("/api/health").json()["draining"] is False
    m.note_activity("phone", False)


def test_dedupe_by_text_and_across_restart(tmp_path):
    from app.sessions import SessionManager
    import time as _t

    def fresh():
        m = SessionManager.__new__(SessionManager)
        m.config_dir = tmp_path
        m._utterances = {}
        m._recent_text = {}
        m._dedupe_file = tmp_path / "sent_dedupe.json"
        m._load_dedupe()
        return m

    m = fresh()
    text = "I would like to start also scheduling weekly oven checks with MabelBot"
    assert m.duplicate_of("s", "u1", text) is None
    m._utterances.setdefault("s", {})["u1"] = "turn-1"
    m._recent_text.setdefault("s", []).append([m._norm_text(text), _t.time(), "turn-1"])
    m._save_dedupe()
    m2 = fresh()  # a bridge restart (deploy)
    assert m2.duplicate_of("s", "u1", text) == "turn-1"  # same recording id
    assert m2.duplicate_of("s", "u2", text.upper() + " ") == "turn-1"  # same words, new id, within 2 min
    assert m2.duplicate_of("s", "u3", "yes") is None  # short lines may repeat
    assert m2.duplicate_of("other", "u4", text) is None  # another session


def test_active_device_endpoints(client):
    c = client[0] if isinstance(client, tuple) else client
    r = c.post("/api/device/active", json={"device_id": "phone-1", "name": "iPhone"})
    assert r.status_code == 200 and r.json()["id"] == "phone-1"
    g = c.get("/api/device/active").json()
    assert g["id"] == "phone-1" and g["name"] == "iPhone"
    c.post("/api/device/active", json={"device_id": "mac-1", "name": "studiomac"})
    assert c.get("/api/device/active").json()["name"] == "studiomac"


def test_reload_now_reaches_every_subscriber(client):
    c, m = client
    q = m.subscribe("sess-scratch")
    r = c.post("/api/admin/reload-now")
    assert r.status_code == 200 and r.json()["notified"] >= 1
    assert q.get_nowait() == {"type": "reload_now"}


def test_stream_opens_with_the_turn_in_progress(client):
    """Web W2: a stream that connects mid-turn gets `turn_open` first (SDK sessions)."""
    from app.sessions import Turn

    class S:
        turn = None
    c, m = client
    s = S()
    m.sessions["sess-mid"] = s
    s.turn = Turn("t-1", blocks=["First block."], open_text={1: ["Second ", "half"]}, tools=["Read"])
    from app.sessions import BridgeSession
    snap = BridgeSession.open_turn(s)
    assert snap == {"type": "turn_open", "turn_id": "t-1", "text": "First block.\n\nSecond half", "tools": ["Read"]}
    s.open_turn = lambda: snap
    with c.websocket_connect("/api/sessions/sess-mid/stream") as ws:
        assert ws.receive_json() == snap
    s.open_turn = lambda: None
    assert m.open_turn("sess-mid") is None
    m.sessions.pop("sess-mid")


def test_internal_cwd_is_the_fleet_home_folder(tmp_path):
    from app.sessions import internal_cwd
    home = tmp_path / "me"
    assert internal_cwd(str(home / ".agentoperator" / "fleet"), home)
    assert internal_cwd(str(home / ".agentoperator" / "fleet" / "runs"), home)
    assert internal_cwd("/Users/sam/.agentoperator/fleet", home)  # another Mac's home
    assert not internal_cwd("/Users/sam/.agentoperator/operator", home)  # the operator belongs to the owner
    assert not internal_cwd("/Users/sam/.agentoperator/fleetwork", home)
    assert not internal_cwd("/Users/x/code/fleet", home)
    assert not internal_cwd(None, home) and not internal_cwd("", home)


def test_roster_marks_fleet_runs_internal(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")
    infos = INFOS + [{"session_id": "sess-fleetrun", "summary": "", "last_modified": 1794122963000,
                      "custom_title": None, "first_prompt": "You judge whether",
                      "cwd": str(Path.home() / ".agentoperator" / "fleet")}]

    async def agents():
        return AGENTS

    m = SessionManager(VoiceStore(tmp_path / "voices.json"), tmp_path / "config",
                       scratch_root=tmp_path / "scratch", agents_fetcher=agents, sdk_lister=lambda: infos)
    main.app.state.mgr = m
    try:
        with TestClient(main.app) as c:
            rows = c.get("/api/sessions").json()
            rows = rows.get("sessions", rows) if isinstance(rows, dict) else rows
            by = {r["session_id"]: r for r in rows}
            assert by["sess-fleetrun"]["internal"] is True
            assert by["sess-term"]["internal"] is False
    finally:
        del main.app.state.mgr


def test_a_stuck_recording_flag_cannot_hold_deploys_forever(client):
    # A page can report "recording" without a break for a long time (a paused reply's
    # queue), so no deploy could land. Past stuck_after_s (20 min) with no change the
    # bridge logs it and treats that page as not recording; the drain result names it.
    import asyncio
    import time as _t
    _, m = client
    assert m.stuck_after_s == 20 * 60
    m.gap_settle_s = 0.3
    m.note_activity("phone", True)
    m.note_activity("mac", False)
    assert m.recording_clients() == ["phone"] and m.stuck_clients() == []
    # Recording without a break since 21 min ago (heartbeats keep it fresh).
    m._rec_since["phone"] = _t.monotonic() - 21 * 60
    m.note_activity("phone", True)  # a heartbeat: the stretch is not restarted
    assert m.stuck_clients() == ["phone"] and m.recording_clients() == []
    m.client_activity["mac"] = (False, _t.monotonic(), _t.monotonic() - 60)
    assert m.quiet_for() >= 59  # the stuck page's heartbeats are not activity
    r = asyncio.run(m.drain(timeout=0.5, quiet=1, quiet_timeout=0.5))
    assert "deferred" not in r and r["still_recording"] == [] and r["ignored_stuck"] == ["phone"], r
    m.undrain()
    # A break in the report ends the stretch: the next recording counts again.
    m.note_activity("phone", False)
    m.note_activity("phone", True)
    assert m.recording_clients() == ["phone"] and m.stuck_clients() == []


def test_recording_under_the_ceiling_still_holds(client):
    import asyncio
    import time as _t
    _, m = client
    m.note_activity("phone", True)
    m._rec_since["phone"] = _t.monotonic() - 19 * 60
    assert m.recording_clients() == ["phone"]
    r = asyncio.run(m.drain(timeout=0.3, quiet=1, quiet_timeout=0.3))
    assert r["deferred"] is True and r["still_recording"] == ["phone"] and r["ignored_stuck"] == [], r


def test_hidden_fleet_agents_are_kept_out_of_the_public_list():
    """A persona whose fleet registry entry says hidden (the operator's support agent) is marked
    hidden_agent and internal, and public_rows (the app's list, wake names, live handoff) drops it."""
    from app import sessions as sm
    reg = {"sys1": {"name": "system-agent", "hidden": True, "pane": "%9"},
           "a1": {"name": "atlasbot", "pane": "%3"}}
    hidden = {"session_id": "sys1", "persona": "system-agent"}
    cleared = {"session_id": "sys2", "pane": "%9"}  # after a /clear: found by its pane
    plain = {"session_id": "a1", "persona": "atlasbot"}
    other = {"session_id": "x9"}
    assert sm.is_hidden_row(hidden, reg) and sm.is_hidden_row(cleared, reg)
    assert not sm.is_hidden_row(plain, reg) and not sm.is_hidden_row(other, reg) and not sm.is_hidden_row(hidden, {})
    rows = [dict(hidden, hidden_agent=True), plain, other]
    assert [r["session_id"] for r in sm.public_rows(rows)] == ["a1", "x9"]
