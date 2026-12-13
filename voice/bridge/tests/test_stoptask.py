"""Stop the agent's current task (app/stoptask.py): one Escape, only while it works, never
into a dialog, confirmed by the pane. A fake tmux shows real pane captures (fleet/tests/
fixtures/panes; the stop_* ones from a throwaway Claude Code 2.1.322 session, 2026-11-12)."""

import asyncio
import json
from pathlib import Path

import pytest

from app import paneprompts as ppm
from app import stoptask as st
from app.delivery import QUEUED

from test_sessions import client  # noqa: F401  (fixture)

FIX = Path(__file__).resolve().parents[3] / "fleet" / "tests" / "fixtures" / "panes"
SID, PANE = "sess-term", "%7"


def cap(name):
    return (FIX / f"{name}.txt").read_text()


class Pane:
    """One capture at a time; `moves` maps (screen, key) to the next screen."""

    def __init__(self, screen="stop_busy_tool", moves=None):
        self.name, self.moves, self.keys = screen, moves or {}, []

    async def capture(self, pane):
        assert pane == PANE
        return cap(self.name)

    async def alive(self, pane):
        return pane == PANE

    async def list_panes(self):
        return {1836: PANE}

    async def windows(self):
        return {}

    async def send_key(self, pane, key):
        assert pane == PANE
        self.keys.append(key)
        self.name = self.moves.get((self.name, key), self.name)

    async def send_text(self, pane, text):
        raise AssertionError("stop never types text")


@pytest.fixture
def rig(client, monkeypatch):  # noqa: F811
    c, m = client
    pane = Pane()
    status = {"v": "busy"}

    async def panes(agents, own):
        return {SID: PANE}

    async def agents():
        return [{"sessionId": SID, "pid": 1836, "cwd": "/tmp/probe", "status": status["v"]}]
    m.pane_finder = panes
    m.tmux = pane
    m.agents_fetcher = agents
    monkeypatch.setattr(st, "CONFIRM_S", 0.4)
    monkeypatch.setattr(st, "STEP_S", 0.01)
    monkeypatch.setattr(st, "_last_escape", {})
    c.app.state.action_rate = ppm.RateLimit()
    return c, m, pane, status


def log_rows():
    try:
        return [json.loads(x) for x in ppm.ACTION_LOG.read_text().splitlines()]
    except OSError:
        return []


def stop(c, **kw):
    return c.post(f"/api/sessions/{SID}/stop", **kw)


# -- the pane, read ----------------------------------------------------------------
def test_reading_real_captures():
    assert st.pane_running(cap("stop_busy_tool")) and st.pane_running(cap("stop_streaming"))
    assert st.pane_running(cap("busy"))  # a custom status line hides the hint; the spinner shows
    assert not st.pane_running(cap("stop_interrupted")) and not st.pane_running(cap("idle_empty"))
    assert st.cli_queued(cap("stop_busy_queued")) and not st.cli_queued(cap("stop_busy_tool"))
    assert st.marks(cap("stop_interrupted")) == 1 and st.marks(cap("stop_busy_tool")) == 0
    assert st.marks(cap("stop_after_queued")) >= 1


# -- stops -------------------------------------------------------------------------
def test_one_escape_stops_a_running_turn(rig):
    c, m, pane, _ = rig
    pane.moves = {("stop_busy_tool", "Escape"): "stop_interrupted"}
    q = m.subscribe(SID)
    r = stop(c)
    assert r.status_code == 200, r.text
    b = r.json()
    assert (b["outcome"], b["stopped"], b["message"], b["how"]) == ("stopped", True, "Stopped.", "escape")
    assert pane.keys == ["Escape"]  # one Escape, never C-c
    assert log_rows()[-1]["kind"] == "stop_task" and log_rows()[-1]["outcome"] == "stopped"
    assert {"type": "stopped", "session_id": SID, "by": "app"} in [q.get_nowait() for _ in range(q.qsize())]


def test_streaming_reply_is_stopped_too(rig):
    c, m, pane, _ = rig
    pane.name, pane.moves = "stop_streaming", {("stop_streaming", "Escape"): "stop_interrupted"}
    assert stop(c).json()["stopped"] is True and pane.keys == ["Escape"]


def test_half_typed_text_stays_and_the_turn_stops(rig):
    c, m, pane, _ = rig
    pane.name = "stop_busy_typed"
    pane.moves = {("stop_busy_typed", "Escape"): "stop_interrupted"}
    assert stop(c).json()["stopped"] is True and pane.keys == ["Escape"]


def test_a_queued_message_goes_in_next_and_the_answer_says_so(rig):
    c, m, pane, _ = rig
    # After Escape the CLI runs the queued message at once: a new turn, a new marker.
    pane.name, pane.moves = "stop_busy_queued", {("stop_busy_queued", "Escape"): "stop_after_queued"}
    m.delivery.add(SID, "t-wait", "and then check the tests")  # still in the bridge's queue
    m.delivery.update("t-wait", state=QUEUED)
    b = stop(c).json()
    assert b["stopped"] is True and b["queued"] == 2
    assert b["message"] == "Stopped. Your 2 queued messages go in next."


def test_escape_that_changes_nothing_is_reported_truthfully(rig):
    c, m, pane, _ = rig
    b = stop(c).json()  # the pane keeps showing the spinner
    assert (b["outcome"], b["stopped"]) == ("not_confirmed", False)
    assert "still shows as working" in b["message"] and pane.keys == ["Escape"]


def test_never_a_second_escape_right_after_one(rig):
    c, m, pane, _ = rig
    stop(c)
    b = stop(c).json()
    assert b["outcome"] == "just_stopped" and pane.keys == ["Escape"]  # two would open /rewind


# -- refuses -------------------------------------------------------------------------
def test_idle_session_gets_no_key(rig):
    c, m, pane, status = rig
    status["v"], pane.name = "idle", "idle_empty"
    b = stop(c).json()
    assert (b["outcome"], b["message"]) == ("not_running", "Nothing was running.") and pane.keys == []


@pytest.mark.parametrize("screen,code", [("prompt_bash", "question"), ("exit_background_tasks", "question"),
                                         ("prompt_trust", "question"), ("prompt_theme", "question")])
def test_a_dialog_is_never_answered_by_stop(rig, screen, code):
    c, m, pane, _ = rig
    pane.name = screen
    r = stop(c)
    assert r.status_code == 409 and r.json()["code"] in ("question", "menu")
    assert "not working" in r.json()["message"] and pane.keys == []
    assert log_rows()[-1]["outcome"] in ("question", "menu")


def test_a_turn_on_screen_counts_even_when_the_cli_list_lags(rig):
    c, m, pane, status = rig
    status["v"] = "idle"  # `claude agents` has not caught up with a turn that just started
    pane.moves = {("stop_busy_tool", "Escape"): "stop_interrupted"}
    assert stop(c).json()["stopped"] is True and pane.keys == ["Escape"]


def test_busy_cli_but_no_turn_on_screen_is_background_work(rig):
    c, m, pane, _ = rig
    pane.name = "idle_empty"  # the CLI says busy (a background shell); nothing on screen runs
    b = stop(c).json()
    assert b["outcome"] == "not_running" and "background" in b["message"]
    assert pane.keys == ["Escape"]  # one Escape at an idle prompt does nothing (tried live)


def test_waits_for_a_message_being_typed_then_refuses_plainly(rig, monkeypatch):
    c, m, pane, _ = rig
    from app import panesend as ps
    from app import relay as relay_mod
    monkeypatch.setattr(st, "LOCK_WAIT_S", 0.2)
    held = ps.lock_acquire(PANE, 1.0, relay_mod.PANE_LOCK_DIR)
    try:
        r = stop(c)
    finally:
        ps.lock_release(held)
    assert r.status_code == 409 and r.json()["code"] == "typing" and pane.keys == []


def test_session_without_a_pane(rig):
    c, m, pane, _ = rig
    r = c.post("/api/sessions/sess-nowhere/stop")
    assert r.status_code == 409 and r.json()["code"] == "no_pane"


def test_agent_caller_is_logged(rig):
    c, m, pane, _ = rig
    pane.moves = {("stop_busy_tool", "Escape"): "stop_interrupted"}
    assert stop(c, json={"by": "agent:OperatorLab"}).json()["stopped"] is True
    assert log_rows()[-1]["by"] == "agent:OperatorLab"
    assert "Interrupted" not in ppm.ACTION_LOG.read_text()  # never pane text


# -- hosted (SDK) --------------------------------------------------------------------
class FakeClient:
    def __init__(self, turn, ends=True):
        self.turn, self.ends, self.calls = turn, ends, 0

    async def interrupt(self):
        self.calls += 1
        if self.ends:
            self.turn.done.set()


def _hosted(m, ends=True):
    from app.sessions import BridgeSession, Turn
    s = BridgeSession(m, "sess-hosted", "/tmp/h", False, "Hosted")
    s.attached, s.turn = True, Turn("t1")
    s.client = FakeClient(s.turn, ends)
    m.sessions["sess-hosted"] = s
    return s


def test_hosted_session_uses_the_sdk_interrupt(rig):
    c, m, _, _ = rig
    s = _hosted(m)
    s.queue.put_nowait(("t2", "next please"))
    b = c.post("/api/sessions/sess-hosted/stop").json()
    assert (b["how"], b["stopped"], b["queued"]) == ("sdk", True, 1) and s.client.calls == 1
    assert b["message"] == "Stopped. Your queued message goes in next."


def test_hosted_session_that_does_not_stop(rig):
    c, m, _, _ = rig
    _hosted(m, ends=False)
    b = c.post("/api/sessions/sess-hosted/stop").json()
    assert b["outcome"] == "not_confirmed" and b["stopped"] is False


def test_hosted_session_idle(rig):
    c, m, _, _ = rig
    s = _hosted(m)
    s.turn = None
    assert c.post("/api/sessions/sess-hosted/stop").json()["outcome"] == "not_running" and s.client.calls == 0


def test_follower_ends_the_turn_on_an_interrupt_without_a_user_bubble():
    from app.relay import Follower

    class M:
        def __init__(self):
            self.events = []

        def broadcast(self, sid, ev):
            self.events.append(ev)

    class S:
        session_id = "s1"
        follow_done, prompt_seen, turn_text_seen = {}, set(), set()
        last_voice_at = 0.0
        page_ended = None

        def __init__(self):
            self.mgr = M()

        def claims(self, text, keep=False):
            return None

    s = S()
    f = Follower(s, None)
    f.feed({"type": "user", "message": {"content": "do the long thing"}})
    f.feed({"type": "assistant", "message": {"content": [{"type": "text", "text": "Working on it."}]}})
    f.feed({"type": "user", "message": {"content": [{"type": "text", "text": "[Request interrupted by user for tool use]"}]}})
    kinds = [e["type"] for e in s.mgr.events]
    assert "turn_end" in kinds and kinds[-1] == "interrupted"
    assert not any(e["type"] == "user_message" and "interrupted" in e.get("text", "") for e in s.mgr.events)
    assert f.turn is None


# -- after a stop: the turn is over everywhere (the pill went back to "Thinking", 2026-11-12) --
def test_after_a_stop_the_roster_reads_idle_until_a_new_turn(rig, tmp_path, monkeypatch):
    import time as _t
    import app.sessions as sm
    c, m, pane, _ = rig
    real = sm.merge_roster
    monkeypatch.setattr(sm, "merge_roster", lambda *a, **kw: real(*a, alive_check=lambda pid: True, **kw))
    log = tmp_path / "status.jsonl"
    m.status_log, m.attn_cache = log, tmp_path / "attn.json"

    def hook(event, t):
        with log.open("a") as f:
            f.write(json.dumps({"ts": t, "event": event, "session_id": SID}) + "\n")

    def state():
        return next(r for r in c.get("/api/sessions").json() if r["session_id"] == SID)["state"]

    hook("UserPromptSubmit", _t.time() - 5)
    assert state() == "working"  # and the CLI says busy
    pane.moves = {("stop_busy_tool", "Escape"): "stop_interrupted"}
    assert stop(c).json()["stopped"] is True
    assert SID in m.turn_stops
    assert state() == "idle"  # no Stop hook fires on an interrupt; the CLI may still say busy
    hook("UserPromptSubmit", _t.time() + 1)  # his next message: a new turn
    assert state() == "working"


class _Bus:
    def __init__(self):
        self.events = []

    def broadcast(self, sid, ev):
        self.events.append(ev)


class _Sess:
    session_id = "s1"
    page_ended = None
    last_voice_at = 0.0

    def __init__(self):
        self.mgr = _Bus()
        self.follow_done, self.prompt_seen, self.turn_text_seen = {}, set(), set()

    def claims(self, text, keep=False):
        return "t1" if text == "do the long thing" else None

    def _deliv(self, *a, **kw):
        pass

    def _typed(self, *a):
        pass


def test_a_confirmed_stop_ends_a_turn_the_transcript_never_closes():
    # An interrupt before the first reply block writes no "[Request interrupted" record: the
    # follower kept the turn and the page kept "Thinking" (OperatorLab, 2:55:40 PM).
    from app.relay import Follower, RelaySession, RelayTurn
    s = _Sess()
    s.follower = Follower(s, None)
    s.follower.feed({"type": "user", "message": {"content": "do the long thing"}})
    mine = RelayTurn("t1")
    s.turn = mine
    running = RelaySession.running_turns(s)
    assert running == (mine, "t1")
    RelaySession.end_stopped(s, *running)
    kinds = [e["type"] for e in s.mgr.events]
    assert kinds[-2:] == ["turn_end", "interrupted"] and mine.stopped and s.follower.turn is None
    # the marker arriving later ends nothing more
    s.follower.feed({"type": "user", "message": {"content": "[Request interrupted by user]"}})
    assert [e["type"] for e in s.mgr.events] == kinds


def test_a_turn_that_began_after_the_escape_is_left_alone():
    from app.relay import Follower, RelaySession, RelayTurn
    s = _Sess()
    s.follower = Follower(s, None)
    s.follower.feed({"type": "user", "message": {"content": "do the long thing"}})  # the next turn: t1
    RelaySession.end_stopped(s, RelayTurn("t0"), "t0")  # the Escape stopped t0
    assert s.follower.turn is not None and not s.mgr.events
    # his message typed behind the running turn (Claude Code queues it): its wait goes on
    queued = RelayTurn("t1")
    RelaySession.end_stopped(s, queued, "t-running")
    assert not queued.stopped
