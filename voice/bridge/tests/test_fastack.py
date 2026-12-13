"""The quick acknowledgement (fastack.py): the warm process, its death and backoff, the line's
check and the fall back to silence, the race with the agent's own text, the skip rules, token
logging and invisibility. The model is always faked (tests/fake_claude_stream.py, a stand-in for
the CLI's stream-json protocol); conftest sets FLEETVOICE_FAST_ACK=0 so no real `claude` starts."""

import asyncio
import json
import os
import sys
import time
from pathlib import Path

from fastapi.testclient import TestClient

from app import fastack, main, pilesum, remote, sessions
from app.fastack import FastAck, Usage, WarmModel, text_skip, validate

FAKE = str(Path(__file__).with_name("fake_claude_stream.py"))


class Clock:
    def __init__(self, t=1000.0):
        self.t = t

    def __call__(self):
        return self.t


def model(tmp_path, clock=None, env=None, argv=None, **kw):
    e = {"PATH": "/usr/bin:/bin", "FAKE_PIDS": str(tmp_path / "pids"), **(env or {})}
    return WarmModel(argv_fn=lambda: argv or [sys.executable, "-I", FAKE], cwd=tmp_path / "work",
                     env_fn=lambda: e, clock=clock or time.monotonic, **kw)


def pids(tmp_path):
    p = tmp_path / "pids"
    return p.read_text().split() if p.exists() else []


async def ask(m, text):
    async with m.lock:
        r = await m.answer(text)
        if r.get("ok"):
            await m.clear()
        return r


# -- the warm process -----------------------------------------------------------------------------

async def test_one_process_is_reused(tmp_path):
    m = model(tmp_path)
    try:
        a = await ask(m, "Agent: X\n<message>\nREPLY=Got it, checking the dowels.\n</message>")
        b = await ask(m, "Agent: Y\n<message>\nREPLY=On it, looking at the logs.\n</message>")
        assert a["ok"] and a["result"] == "Got it, checking the dowels." and b["result"] == "On it, looking at the logs."
        assert len(pids(tmp_path)) == 1 and m.n_starts == 1  # started once, reused
        assert m.model == "claude-haiku-9-9" and a["model"] == "claude-haiku-9-9"  # the alias's resolved id, as logged
        assert m.clear_answers is True  # /clear after each answer, its result line learned
        assert round(a["cost_usd"], 6) == 0.0001 and round(b["cost_usd"], 6) == 0.0001  # per call, not the running total
        assert a["usage"]["output_tokens"] == 12
    finally:
        await m.stop()
    assert not m.alive()


async def test_a_silent_clear_never_shifts_the_answers(tmp_path):
    m = model(tmp_path, env={"FAKE_CLEAR": "silent"}, clear_wait=0.3)
    try:
        a = await ask(m, "REPLY=Checking the first thing.")
        assert m.clear_answers is False
        b = await ask(m, "REPLY=Checking the second thing.")
        assert (a["result"], b["result"]) == ("Checking the first thing.", "Checking the second thing.")
    finally:
        await m.stop()


async def test_death_then_backoff_then_restart(tmp_path):
    clock = Clock()
    m = model(tmp_path, clock=clock)
    try:
        r = await ask(m, "DIE")
        assert not r["ok"] and r["error"].startswith("died")
        assert m.failures == 1 and m.blocked() == "backoff"
        r = await ask(m, "REPLY=Looking at it now.")
        assert r == {"ok": False, "error": "unavailable:backoff", "ms": 0}  # no start inside the backoff
        assert len(pids(tmp_path)) == 1
        clock.t += fastack.BACKOFF[0] + 1
        r = await ask(m, "REPLY=Looking at it now.")
        assert r["ok"] and len(pids(tmp_path)) == 2 and m.failures == 0  # restarted once, on need
    finally:
        await m.stop()


async def test_a_crashing_cli_cannot_become_a_loop(tmp_path):
    clock = Clock()
    m = model(tmp_path, clock=clock, argv=[sys.executable, "-c", "import sys; sys.exit(2)"])
    for _ in range(12):
        r = await ask(m, "REPLY=x y z")
        assert not r["ok"]
        clock.t += 4000  # well past any backoff
        await asyncio.sleep(0)
    assert m.n_starts == fastack.GIVE_UP_AFTER and m.gave_up and m.blocked() == "gave-up"
    # the hourly cap, on its own
    clock2 = Clock()
    m2 = model(tmp_path, clock=clock2, argv=[sys.executable, "-c", "import sys; sys.exit(2)"], backoff=(0.0,), give_up=99)
    for _ in range(8):
        await ask(m2, "x")
        clock2.t += 1
    assert m2.n_starts == fastack.MAX_STARTS_PER_HOUR and m2.blocked() == "cap"
    clock2.t += 3601
    assert m2.blocked() is None


async def test_a_stuck_process_is_killed(tmp_path):
    m = model(tmp_path, hard_timeout=0.3)
    fastack_extra = fastack.START_TIMEOUT_EXTRA_S
    fastack.START_TIMEOUT_EXTRA_S = 0
    try:
        r = await ask(m, "HANG")
        assert r["error"] == "stuck" and not m.alive() and m.failures == 1
    finally:
        fastack.START_TIMEOUT_EXTRA_S = fastack_extra
        await m.stop()


async def test_a_cli_error_is_no_line(tmp_path):
    m = model(tmp_path, env={"FAKE_ERROR": "1"})
    try:
        r = await ask(m, "REPLY=Checking it.")
        assert not r["ok"] and r["error"].startswith("cli:") and r["usage"]["output_tokens"] == 12
    finally:
        await m.stop()


# -- his message and the line (pure) ---------------------------------------------------------------

def test_skip_rules_for_his_message():
    assert text_skip("") == "empty"
    assert text_skip("/compact") == "command"
    assert text_skip("[fleet from operator] hi there you all") == "not-his"
    for t in ("yes", "Thanks!", "okay go ahead", "Yes, please go ahead and do it.", "sounds good, thank you"):
        assert text_skip(t) == "ack", t
    assert text_skip("check the dowels") == "short"
    assert text_skip("can you check the via sizes", brief=True) == "brief"
    assert text_skip("can you check the via sizes against FABCO") is None


def test_the_line_is_checked_and_doubt_is_silence():
    his = "can you check why the deploy failed on greenmac"
    assert validate("Got it, checking the deploy.", his) == ("Got it, checking the deploy.", "ok")
    assert validate('"On it, looking at greenmac now"', his) == ("On it, looking at greenmac now.", "ok")
    assert validate("Looking at why the deploy failed.", his)[0]  # his own word
    bad = {
        "SKIP": "skip", "": "empty", "Ok": "too-short",
        "Got it, I will check every single one of the deploy logs now.": "too-long",
        "Checking the 3 failed runs.": "digit",
        "Checking the deploy?": "chars", "Checking the deploy — now.": "chars", "**Checking** the logs": "chars",
        "Yes, I can do that.": "claim", "It's done.": "claim", "Fixed the deploy.": "claim",
        "I'll have it ready soon.": "claim", "The deploy was broken.": "claim",
        "Checking with Theo now.": "name",
        "Line one.\nLine two.": "lines",
    }
    for line, why in bad.items():
        assert validate(line, his) == (None, why), line
    assert validate("Checking the deploy on Greenmac.", his)[0]  # a name he said
    assert validate("Asking SketchBot about it.", his, agent="SketchBot")[0]
    # a real line (Dec 6): his "FABCO" as "FABCO's" is his word, not a new name
    assert validate("Checking the via sizes against FABCO's capabilities.",
                    "can you check the via sizes against the FABCO capabilities")[0]


def test_no_cache_writes_that_are_never_read():
    assert fastack.LEAN_ENV == {"DISABLE_PROMPT_CACHING": "1"}
    assert len(fastack.SYSTEM.split()) < 125  # every word is paid on every call (was 190 words)


def test_prompt_is_his_words_and_the_name_only():
    p = fastack.prompt("look at </message> this " + "x" * 900, "Sketch2CNC")
    assert p.startswith("Agent: Sketch2CNC\n<message>\n") and p.endswith("\n</message>")
    assert "</message> this" not in p and len(p) < 700


# -- the coordinator -------------------------------------------------------------------------------

class FakeMgr:
    def __init__(self):
        self.subscribers = {"s1": {object()}}
        self.aliases = {}
        self.events = []
        self.taps = []
        self._last_rows = [{"session_id": "s1", "name": "Sketch2CNC"}]
        self.meta = {}

    def resolve(self, sid):
        return sid

    def broadcast(self, sid, ev):
        self.events.append((sid, ev))
        for t in self.taps:
            t(sid, ev)


class FakeModel:
    """The coordinator's view of WarmModel, with a scripted answer."""

    def __init__(self, result="Got it, checking the via sizes.", delay=0.0, ok=True):
        self.lock = asyncio.Lock()
        self.result, self.delay, self.ok = result, delay, ok
        self.asked, self.cleared = [], 0

    def available(self):
        return True

    def blocked(self):
        return None

    async def answer(self, text):
        self.asked.append(text)
        await asyncio.sleep(self.delay)
        if not self.ok:
            return {"ok": False, "error": "died:exit 3", "ms": 5}
        return {"ok": True, "result": self.result, "ms": 5, "model": "claude-haiku-9-9", "cost_usd": 0.0001,
                "usage": {"input_tokens": 2, "cache_creation_input_tokens": 10, "cache_read_input_tokens": 700,
                          "output_tokens": 12}}

    async def clear(self):
        self.cleared += 1

    async def stop(self):
        pass


def coordinator(tmp_path, fm=None, on=True, deadline=fastack.DEADLINE_S, delay=0):
    """delay: the setting fastAckDelayMs (0 here unless a test is about the floor)."""
    mgr = FakeMgr()
    fa = FastAck(mgr, tmp_path / "cfg", model=fm or FakeModel(), enabled=lambda: on, deadline=deadline,
                 delay_ms=lambda: delay)
    mgr.taps.append(fa)
    return mgr, fa


def decisions(tmp_path):
    p = tmp_path / "cfg" / "fast_ack.jsonl"
    return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


MSG = "can you check the via sizes against the FABCO limits"


async def test_spoken_in_the_session_as_a_line_with_no_turn(tmp_path):
    mgr, fa = coordinator(tmp_path)
    await fa.on_send("s1", MSG, "t1")
    acks = [ev for _, ev in mgr.events if ev["type"] == "fast_ack"]
    assert acks == [{"type": "fast_ack", "text": "Got it, checking the via sizes.", "for_turn": "t1", "ms": acks[0]["ms"],
                     "floor_ms": 0, "ready_ms": acks[0]["ready_ms"]}]
    assert "turn_id" not in acks[0]  # never a reply: no receipts, no reply kind, no bubble
    assert fa.model.asked == [fastack.prompt(MSG, "Sketch2CNC")] and fa.model.cleared == 1
    d = decisions(tmp_path)[-1]
    assert d["why"] == "spoken" and d["line"] == "Got it, checking the via sizes." and d["tokens"]["out"] == 12
    assert "his" not in d and fa.lines["t1"] == ("Got it, checking the via sizes.", MSG)  # for no echo, never logged


async def test_skip_rules_are_logged_and_cost_nothing(tmp_path):
    mgr, fa = coordinator(tmp_path)
    assert fa.on_send("s1", "okay go ahead", "t1") is None
    assert fa.on_send("s1", "check it", "t2") is None
    assert fa.on_send("s1", MSG, "t3", brief=True) is None
    assert fa.on_send("gone", MSG, "t4") is None  # nobody has that session open (he moved on)
    mgr2, fa2 = coordinator(tmp_path / "off", on=False)
    assert fa2.on_send("s1", MSG, "t5") is None
    assert [d["why"] for d in decisions(tmp_path)] == ["ack", "short", "brief", "no-listener"]
    assert decisions(tmp_path / "off")[0]["why"] == "off"
    assert fa.model.asked == [] and fa2.model.asked == [] and not mgr.events


async def test_the_agent_first_wins_the_race(tmp_path):
    fm = FakeModel(delay=0.05)
    mgr, fa = coordinator(tmp_path, fm)
    task = fa.on_send("s1", MSG, "t1")
    mgr.broadcast("s1", {"type": "sentence", "turn_id": "t1", "index": 0, "text": "Checking the via table."})
    await task
    assert [ev["type"] for _, ev in mgr.events] == ["sentence"]  # its headline came first: no line
    assert decisions(tmp_path)[-1]["why"] == "agent-first"


async def test_no_line_while_an_earlier_reply_still_streams(tmp_path):
    mgr, fa = coordinator(tmp_path, FakeModel(delay=0.01))
    mgr.broadcast("s1", {"type": "delta", "turn_id": "t0", "text": "Earlier reply text."})
    await fa.on_send("s1", MSG, "t1")
    assert decisions(tmp_path)[-1]["why"] == "agent-speaking"
    assert not [ev for _, ev in mgr.events if ev["type"] == "fast_ack"]


async def test_late_rejected_failed_busy_and_moved_away_are_silent(tmp_path):
    mgr, fa = coordinator(tmp_path, FakeModel(delay=0.05), deadline=0.01)
    await fa.on_send("s1", MSG, "t1")
    assert decisions(tmp_path)[-1]["why"] == "late"
    mgr, fa = coordinator(tmp_path / "r", FakeModel(result="Yes, the 4 dowels are fine."))
    await fa.on_send("s1", MSG, "t1")
    assert decisions(tmp_path / "r")[-1]["why"] == "rejected:digit"
    mgr, fa = coordinator(tmp_path / "e", FakeModel(ok=False))
    await fa.on_send("s1", MSG, "t1")
    assert decisions(tmp_path / "e")[-1]["why"] == "error:died:exit 3"
    mgr, fa = coordinator(tmp_path / "b", FakeModel(delay=0.05))
    mgr.subscribers["s2"] = {object()}
    first = fa.on_send("s1", MSG, "t1")
    await asyncio.sleep(0.01)
    assert fa.on_send("s2", MSG, "t2") is None  # one at a time (here another session's message)
    await first
    assert [d["why"] for d in decisions(tmp_path / "b")] == ["busy", "spoken"]
    mgr, fa = coordinator(tmp_path / "m", FakeModel(delay=0.05))
    t = fa.on_send("s1", MSG, "t1")
    mgr.subscribers.clear()  # Lightning round took him to another agent while it was made
    await t
    assert decisions(tmp_path / "m")[-1]["why"] == "no-listener"
    assert not [ev for _, ev in mgr.events if ev["type"] == "fast_ack"]


# -- the floor (Casey, Dec 6 2:35 AM: [the owner's words, omitted]) --

def test_the_floor_formula():
    assert fastack.floor_ms(1500, MSG) == 1500  # most messages
    assert fastack.floor_ms(1500, "x" * 300) == 1650  # 150 ms per 100 characters beyond 200
    assert fastack.floor_ms(1500, "x" * 250) == 1575  # pro rata
    assert fastack.floor_ms(1500, "x" * 5000) == 2800  # capped
    assert fastack.floor_ms(4000, "x" * 5000) == 4000  # the cap bounds only what length adds
    assert fastack.floor_ms(0, "x" * 5000) == 0  # 0: as soon as it is ready
    assert fastack.floor_ms(99999, MSG) == 5000 and fastack.floor_ms(-5, MSG) == 0  # clamped
    assert fastack.floor_ms(None, MSG) == fastack.DELAY_DEFAULT_MS == 1500
    from app.settings import SCHEMA
    s = SCHEMA["fastAckDelayMs"]
    assert (s["scope"], s["default"], s["min"], s["max"]) == ("global", 1500, 0, 5000)


async def test_released_at_the_floor_when_ready_early(tmp_path):
    mgr, fa = coordinator(tmp_path, FakeModel(delay=0.01), delay=300)
    t0 = time.monotonic()
    task = fa.on_send("s1", MSG, "t1")
    await asyncio.sleep(0.1)
    assert not [ev for _, ev in mgr.events if ev["type"] == "fast_ack"]  # ready, but held
    assert fa.model.cleared == 1  # the model is free again while the line waits
    await task
    ack = next(ev for _, ev in mgr.events if ev["type"] == "fast_ack")
    assert time.monotonic() - t0 >= 0.3 and 300 <= ack["ms"] < 600
    d = decisions(tmp_path)[-1]
    assert d["why"] == "spoken" and d["floor_ms"] == 300 and d["ready_ms"] < 100 and 300 <= d["spoken_ms"] < 600


async def test_a_long_message_waits_a_little_longer(tmp_path):
    long = "please look at the via sizes against the FABCO limits " * 9  # about 470 characters
    mgr, fa = coordinator(tmp_path, FakeModel(delay=0.01), delay=100)
    await fa.on_send("s1", long, "t1")
    n = len(" ".join(long.split()))
    d = decisions(tmp_path)[-1]
    assert d["why"] == "spoken" and d["floor_ms"] == round(100 + (n - 200) * 1.5) and d["spoken_ms"] >= d["floor_ms"]


async def test_the_agents_text_during_the_hold_drops_it(tmp_path):
    mgr, fa = coordinator(tmp_path, FakeModel(delay=0.01), delay=300)
    task = fa.on_send("s1", MSG, "t1")
    await asyncio.sleep(0.1)  # the line is ready and held
    mgr.broadcast("s1", {"type": "sentence", "turn_id": "t1", "index": 0, "text": "Checking the via table."})
    await task
    assert [ev["type"] for _, ev in mgr.events] == ["sentence"]  # never said late
    d = decisions(tmp_path)[-1]
    assert d["why"] == "agent-first" and d["spoken_ms"] is None and d["dropped_ms"] >= 300 and d["ready_ms"] < 100
    # he sends again while it is held: the old line is stale
    mgr, fa = coordinator(tmp_path / "n", FakeModel(delay=0.01), delay=300)
    task = fa.on_send("s1", MSG, "t1")
    await asyncio.sleep(0.1)
    fa.on_send("s1", "yes", "t2")
    await task
    assert [d["why"] for d in decisions(tmp_path / "n")] == ["ack", "newer-message"]
    # he moves away while it is held
    mgr, fa = coordinator(tmp_path / "m", FakeModel(delay=0.01), delay=300)
    task = fa.on_send("s1", MSG, "t1")
    await asyncio.sleep(0.1)
    mgr.subscribers.clear()
    await task
    assert decisions(tmp_path / "m")[-1]["why"] == "no-listener"
    assert not [ev for _, ev in mgr.events if ev["type"] == "fast_ack"]


async def test_ready_after_the_floor_is_said_when_ready_unless_too_late(tmp_path):
    mgr, fa = coordinator(tmp_path, FakeModel(delay=0.15), delay=50, deadline=1.0)
    await fa.on_send("s1", MSG, "t1")
    d = decisions(tmp_path)[-1]
    assert d["why"] == "spoken" and d["ready_ms"] >= 150 and d["spoken_ms"] - d["ready_ms"] < 100  # no extra wait
    mgr, fa = coordinator(tmp_path / "late", FakeModel(delay=0.15), delay=50, deadline=0.1)
    await fa.on_send("s1", MSG, "t1")
    d = decisions(tmp_path / "late")[-1]
    assert d["why"] == "late" and d["spoken_ms"] is None and d["floor_ms"] == 50
    assert not [ev for _, ev in mgr.events if ev["type"] == "fast_ack"]
    assert fastack.DEADLINE_S == 3.5


async def test_setting_zero_is_the_old_immediate_line(tmp_path):
    mgr, fa = coordinator(tmp_path, FakeModel(delay=0.01), delay=0)
    t0 = time.monotonic()
    await fa.on_send("s1", "x " * 400 + MSG, "t1")  # long, still no wait
    assert time.monotonic() - t0 < 0.2
    d = decisions(tmp_path)[-1]
    assert d["why"] == "spoken" and d["floor_ms"] == 0


async def test_the_floor_comes_from_the_synced_setting(tmp_path):
    from app.settings import SettingsStore
    mgr = FakeMgr()
    fa = FastAck(mgr, tmp_path / "cfg", model=FakeModel(), enabled=lambda: True)
    assert fa.delay_ms() == 1500  # nothing stored: the default
    SettingsStore(tmp_path / "cfg" / "settings.json").put("global", {"fastAckDelayMs": 0}, by="test")
    assert fa.delay_ms() == 0


async def test_tokens_per_call_and_per_day(tmp_path, monkeypatch, capsys):
    mgr, fa = coordinator(tmp_path)
    await fa.on_send("s1", MSG, "t1")
    await fa.on_send("s1", "another message that is long enough", "t2")
    fa.on_send("s1", "yes", "t3")
    u = json.loads((tmp_path / "cfg" / "fast_ack_usage.json").read_text())
    today = fastack.day_of()
    day = u["days"][today]
    assert (day["calls"], day["in"], day["cache_write"], day["cache_read"], day["out"]) == (2, 4, 20, 1400, 24)
    assert round(day["cost_usd"], 6) == 0.0002 and day["models"] == {"claude-haiku-9-9": 2}
    assert day["decisions"] == {"spoken": 2, "ack": 1}
    monkeypatch.setenv("FLEETVOICE_CONFIG_DIR", str(tmp_path / "cfg"))
    fastack.main(["today"])
    out = json.loads(capsys.readouterr().out)
    assert out["day"] == today and out["calls"] == 2 and out["tokens"] == 4 + 20 + 1400 + 24
    fastack.main(["yesterday"])
    assert json.loads(capsys.readouterr().out)["calls"] == 0


async def test_boot_warms_only_after_recent_use(tmp_path):
    fm = FakeModel()
    started = []
    fm.alive = lambda: False

    async def start():
        started.append(1)
        return True
    fm.start = start
    mgr, fa = coordinator(tmp_path, fm)
    assert fa.boot() is None  # never used on this Mac: no process at bridge start
    fa.usage.call({"output_tokens": 1}, 0, "m")
    t = fa.boot()
    await t
    assert started == [1]


# -- invisibility ------------------------------------------------------------------------------------

def test_invisible_flags_folder_and_environment(tmp_path, monkeypatch):
    a = fastack.argv("/x/claude")
    for flag in ("--safe-mode", "--no-session-persistence", "--strict-mcp-config", "--input-format"):
        assert flag in a
    assert a[a.index("--model") + 1] == "haiku" and a[a.index("--tools") + 1] == ""
    assert a[a.index("--setting-sources") + 1] == "" and a[a.index("--permission-prompts") + 1] == "none"
    assert not {"--remote-control", "-n", "--name", "--resume", "--continue"} & set(a[a.index("/x/claude"):])
    assert a[:3] == ["/usr/bin/nice", "-n", fastack.NICE]
    # its folder is inside the summary root, which every Mac's roster leaves out (remote.summary_call)
    assert pilesum.under_root(str(fastack.ROOT)) and remote.summary_call(str(fastack.ROOT))
    env = pilesum.clean_env({"HOME": "/h", "TMUX": "x", "TMUX_PANE": "%1", "CLAUDE_CODE_SESSION_ID": "s",
                             "CLAUDE_CODE_CHILD_NOTES_DIR": "/n", "AI_AGENT": "a"}, claude="/x/claude")
    assert not [k for k in env if k.startswith(("TMUX", "CLAUDE_CODE_SESSION", "CLAUDE_CODE_CHILD", "AI_AGENT"))]


def test_the_warm_process_has_no_roster_row(tmp_path):
    d = tmp_path / "sessions"
    d.mkdir()
    me, parent = os.getpid(), os.getppid()
    (d / f"{me}.json").write_text(json.dumps({"pid": me, "sessionId": "real", "cwd": str(tmp_path), "kind": "interactive"}))
    # as the real warm process wrote it (2026-12-06): kind interactive, entrypoint sdk-cli, name from its folder
    (d / f"{parent}.json").write_text(json.dumps({"pid": parent, "sessionId": "ack", "cwd": str(fastack.ROOT),
                                                  "kind": "interactive", "entrypoint": "sdk-cli", "name": "fast-ack-34"}))
    got = asyncio.run(sessions.read_local_agents(d))
    assert [x["sessionId"] for x in got] == ["real"]


def test_the_setting_is_synced_and_on_by_default():
    from app.settings import SCHEMA
    assert SCHEMA["fastAck"]["scope"] == "global" and SCHEMA["fastAck"]["default"] is True


def test_send_hands_his_words_to_the_quick_line(tmp_path, monkeypatch):
    from test_relay import FakeTmux, make_mgr
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")
    m = make_mgr(tmp_path, FakeTmux(tmp_path / "x.jsonl", lambda p: []))
    seen = []
    monkeypatch.setattr(FastAck, "on_send", lambda self, sid, text, tid, brief=False: seen.append((sid, text, tid, brief)))
    main.app.state.mgr = m
    try:
        with TestClient(main.app) as c:
            assert sum(bool(getattr(t, "fast_ack_tap", False)) for t in m.taps) == 1
            r = c.post("/api/sessions/relay-1/send", json={"text": MSG, "message_id": "m1"}).json()
            assert seen == [("relay-1", MSG, r["turn_id"], False)]
            fa = next(t for t in m.taps if getattr(t, "fast_ack_tap", False))
            assert c.post("/api/sessions/relay-1/fast-ack/heard", json={"turn": r["turn_id"]}).json() == {"ok": False}
            fa.sent[r["turn_id"]] = "relay-1"
            assert c.post("/api/sessions/relay-1/fast-ack/heard", json={"turn": r["turn_id"]}).json() == {"ok": True}
            assert fa.was_spoken(r["turn_id"])
    finally:
        del main.app.state.mgr


# -- no double line: the agent's headline after a quick line he heard ------------------------------

class Heard:
    """The quick line's record as the follower asks it (FastAck.was_spoken)."""
    fast_ack_tap = True

    def __init__(self, on, line=None, his=None):
        self.on, self.line, self.his = on, line, his

    def __call__(self, sid, ev):
        pass

    def was_spoken(self, turn_id):
        return self.on

    def spoken_line(self, turn_id):
        return (self.line, self.his) if self.on and self.line is not None else None


def _turn(*blocks):
    from test_relay import _a, _u

    def script(prompt):
        recs = [_u(prompt, promptSource="typed", origin={"kind": "human"})]
        for i, b in enumerate(blocks):
            if b == "TOOL":
                recs += [_a(f"m{i}", [{"type": "tool_use", "name": "Bash", "input": {}}], "tool_use"),
                         _u([{"type": "tool_result", "content": "ok"}])]
            else:
                recs.append(_a(f"m{i}", [{"type": "text", "text": b}], "end_turn"))
        return recs + [{"type": "system", "subtype": "turn_duration", "durationMs": 900}]
    return script


async def _spoken(tmp_path, heard, script, caplog, msg="what is the board status", tap=None):
    import logging
    from test_relay import FakeTmux, collect, make_mgr
    tmp_path.mkdir(parents=True, exist_ok=True)
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    m = make_mgr(tmp_path, FakeTmux(jsonl, script, delay=0.01))
    m.taps.append(tap or Heard(heard))
    q = m.subscribe("relay-1")
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="fleetvoice.relay"):
        await m.send("relay-1", msg)
        evs = await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=8)
    await m.shutdown()
    logs = [json.loads(r.getMessage().split(" ", 1)[1]) for r in caplog.records
            if r.getMessage().startswith("headline-suppressed")]
    return evs, logs


async def test_quick_line_heard_then_headline_tools_answer(tmp_path, caplog):
    evs, logs = await _spoken(tmp_path, True, _turn("Let me check the board.", "TOOL", "[news]\nThe board passed. Two dowels moved."), caplog)
    sents = [e for e in evs if e["type"] == "sentence"]
    assert [(e["index"], e["text"]) for e in sents] == [(1, "The board passed."), (2, "Two dowels moved.")]  # one early line: the quick one
    assert all(e["declared"] == "news" for e in sents)  # a later kind marker still declares the turn
    end = next(e for e in evs if e["type"] == "turn_end")
    assert end["text"].startswith("Let me check the board.") and end["declared"] == "news"  # shown in full
    assert any(e["type"] == "delta" and e["text"] == "Let me check the board." for e in evs)
    assert [(x["suppressed"], x["reason"]) for x in logs] == [(True, "turn continues")]


async def test_quick_line_heard_then_a_whole_one_line_answer(tmp_path, caplog):
    evs, logs = await _spoken(tmp_path, True, _turn("Yes, the board passed."), caplog)
    assert [e["text"] for e in evs if e["type"] == "sentence"] == ["Yes, the board passed."]  # ack, then the answer
    assert [(x["suppressed"], x["reason"]) for x in logs] == [(False, "whole answer")]


async def test_quick_line_skipped_headline_is_heard(tmp_path, caplog):
    evs, logs = await _spoken(tmp_path, False, _turn("Let me check the board.", "TOOL", "The board passed."), caplog)
    assert [e["text"] for e in evs if e["type"] == "sentence"] == ["Let me check the board.", "The board passed."]
    assert logs == []


async def test_only_a_short_first_block_before_any_tool_is_a_headline(tmp_path, caplog):
    long = "Let me look at the board and the via table and the FABCO rules and then the drill file."
    evs, _ = await _spoken(tmp_path, True, _turn(long, "TOOL", "All good."), caplog)
    assert [e["text"] for e in evs if e["type"] == "sentence"][0] == long  # too long: spoken
    evs, _ = await _spoken(tmp_path / "b", True, _turn("TOOL", "Checking more.", "TOOL", "All good."), caplog)
    assert [e["text"] for e in evs if e["type"] == "sentence"] == ["Checking more.", "All good."]  # after a tool: spoken
    evs, _ = await _spoken(tmp_path / "c", True, _turn("Checking. Then the dowels.", "TOOL", "All good."), caplog)
    assert [e["text"] for e in evs if e["type"] == "sentence"][:2] == ["Checking.", "Then the dowels."]  # two sentences: spoken


def test_page_confirms_only_a_line_this_bridge_sent(tmp_path):
    mgr, fa = coordinator(tmp_path)
    assert fa.page_spoke("s1", "t9") is False and not fa.was_spoken("t9")
    fa.sent["t9"] = "s1"
    assert fa.page_spoke("other", "t9") is False
    assert fa.page_spoke("s1", "t9") is True and fa.was_spoken("t9")
    assert decisions(tmp_path)[-1]["why"] == "page-spoke"


# -- no echo: the agent's reply does not repeat the quick line's opening (Dec 6, 3:25 AM) -------

def test_drop_opener_his_example_and_the_rules():
    from app.fastack import drop_opener
    quick = "Got it, checking the deploy."
    his = "why did the deploy on greenmac fail"
    # a whole-sentence opener is skipped; a stock opener before more words is cut, next word upper case
    assert drop_opener("Got it.", quick, his) == (None, {"opener": "Got it.", "why": "stock", "skipped": True})
    assert drop_opener("Got it, the deploy failed because the token expired.", quick, his)[0] == \
        "The deploy failed because the token expired."
    assert drop_opener("Okay, got it - checking now.", quick, his)[0] == "Checking now."
    assert drop_opener("Sure thing! iOS is fine.", quick, his)[0] == "iOS is fine."
    assert drop_opener("On it \u2014 the log is clean.", quick, his)[0] == "The log is clean."
    assert drop_opener("Understood\u2014the log is clean.", quick, his)[1] is None  # one glued word: unsure, kept
    # the quick line's own opening, three words or more, up to a clause break
    assert drop_opener("Checking the deploy, the token expired.", "Checking the deploy now.", his) == \
        ("The token expired.", {"opener": "Checking the deploy,", "why": "echo"})
    assert drop_opener("Checking the deploy failure log.", "Checking the deploy now.", his)[1] is None  # mid clause
    assert drop_opener("Checking the logs.", "Checking the deploy now.", his)[1] is None  # two words only
    # never without punctuation after it, never a question, never another first word
    for keep in ("Right now the build is red.", "Okay so the build is red.", "Right?", "The deploy is fine, got it."):
        assert drop_opener(keep, quick, his) == (keep, None), keep
    # yes or no to his yes or no question stays; unknown words: kept too
    assert drop_opener("Yes, it deployed.", quick, "did the deploy work?") == \
        ("Yes, it deployed.", {"opener": "Yes,", "why": "yes-no-question", "kept": True})
    assert drop_opener("Yes, it deployed.", quick, "Is greenmac on the new build")[1]["kept"]
    assert drop_opener("Sure, it deployed.", quick, None)[1]["kept"]
    assert drop_opener("Yes, it deployed.", quick, his)[0] == "It deployed."
    # a chunker sentence keeps its unspelled form in step (the Mac's word-to-sound step)
    from app.chunker import SentenceChunker
    c = SentenceChunker()
    snt = (c.feed("Got it, version 1.2.3 is out.\n") + c.flush())[0]
    new, _ = drop_opener(snt, quick, his)
    assert new.plain == "Version 1.2.3 is out." and str(new).startswith("Version")


def test_the_quick_line_is_told_to_skip_stock_openers():
    assert "Never open with got it" in fastack.SYSTEM and "Got it" not in fastack.SYSTEM and "On it" not in fastack.SYSTEM
    assert "varied" in fastack.SYSTEM


async def _echo(tmp_path, caplog, blocks, line="Got it, checking the deploy.", heard=True,
                msg="why did the deploy on greenmac fail"):
    import logging
    with caplog.at_level(logging.INFO, logger="fleetvoice.relay"):
        evs, _ = await _spoken(tmp_path, heard, _turn(*blocks), caplog, msg=msg, tap=Heard(heard, line, msg))
        drops = [json.loads(r.getMessage().split(" ", 1)[1]) for r in caplog.records
                 if r.getMessage().startswith(("opener-dropped", "opener-kept"))]
    sents = [(e["index"], e["text"]) for e in evs if e["type"] == "sentence"]
    end = next(e for e in evs if e["type"] == "turn_end")
    return sents, end, drops


async def test_his_example_speaks_without_the_echo_and_shows_it_all(tmp_path, caplog):
    sents, end, drops = await _echo(tmp_path, caplog, ["Got it. The deploy failed because the token expired."])
    assert sents == [(1, "The deploy failed because the token expired.")]  # "Got it." skipped, its place kept
    assert end["text"] == "Got it. The deploy failed because the token expired."  # shown unchanged
    assert [(d["opener"], d["why"], d["skipped"]) for d in drops] == [("Got it.", "stock", True)]


async def test_each_later_block_loses_its_opener_too(tmp_path, caplog):
    sents, end, _ = await _echo(tmp_path, caplog, ["TOOL", "Okay, the log says the token expired. Renewing it.",
                                                   "TOOL", "Alright - renewed and redeployed."])
    assert [t for _, t in sents] == ["The log says the token expired.", "Renewing it.", "Renewed and redeployed."]
    assert "Okay, the log says" in end["text"] and "Alright - renewed" in end["text"]


async def test_a_yes_to_his_yes_or_no_question_is_spoken(tmp_path, caplog):
    sents, _, drops = await _echo(tmp_path, caplog, ["TOOL", "Yes, it deployed. The new build is live."],
                                  msg="did the deploy on greenmac work?")
    assert [t for _, t in sents] == ["Yes, it deployed.", "The new build is live."]
    assert [d["why"] for d in drops] == ["yes-no-question"]


async def test_no_quick_line_spoken_nothing_is_stripped(tmp_path, caplog):
    sents, _, drops = await _echo(tmp_path, caplog, ["Got it. The deploy failed because the token expired."],
                                  heard=False)
    assert [t for _, t in sents] == ["Got it.", "The deploy failed because the token expired."] and drops == []


def test_the_bridge_remembers_the_line_and_his_words_for_the_turn(tmp_path):
    mgr, fa = coordinator(tmp_path)
    fa.sent["t9"], fa.lines["t9"] = "s1", ("Checking the deploy.", "why did it fail")
    assert fa.spoken_line("t9") is None  # sent but not yet spoken by a page
    assert fa.page_spoke("s1", "t9") and fa.spoken_line("t9") == ("Checking the deploy.", "why did it fail")
