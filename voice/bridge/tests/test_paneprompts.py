"""Answering a terminal prompt, clearing unsent text and restarting a session from the app
(app/paneprompts.py, app/restarts.py). A fake tmux showing real pane captures (fleet/tests/
fixtures/panes, Claude Code 2.1.322); no real pane, no fleet.py, no real approvals log.
"""

import asyncio
import json
from pathlib import Path

import pytest

from app import paneprompts as ppm
from app import restarts as rst
from app.relay import RelaySession

from test_sessions import client  # noqa: F401  (fixture)

FIX = Path(__file__).resolve().parents[3] / "fleet" / "tests" / "fixtures" / "panes"
SID, PANE = "sess-term", "%7"
RULE = "─" * 60


def cap(name):
    return (FIX / f"{name}.txt").read_text()


class Pane:
    """A pane that shows one capture and changes on keys: `moves` maps (screen, key) to the
    next screen. Typed text is a list of lines; Ctrl+U removes the last one."""

    def __init__(self, screen="prompt_bash", moves=None, typed=None):
        self.name = screen
        self.moves = moves or {}
        self.texts = []  # text pasted into a menu's free-text option (moves key: (screen, "text:<it>"))
        self.typed = list(typed) if typed else None
        self.keys = []
        self.live = True

    def text(self):
        if self.typed is not None:
            if not self.typed:
                return cap("idle_empty")
            body = ["❯ " + self.typed[0]] + ["  " + x for x in self.typed[1:]]
            return "\n".join(["⏺ earlier", "", RULE, *body, RULE, "  status"])
        return cap(self.name)

    async def capture(self, pane):
        assert pane == PANE
        return self.text()

    async def alive(self, pane):
        return self.live and pane == PANE

    async def list_panes(self):
        return {1836: PANE}

    async def windows(self):
        return {}

    async def send_key(self, pane, key):
        assert pane == PANE
        self.keys.append(key)
        if self.typed is not None:
            if key == "C-u" and self.typed:
                self.typed.pop()
            elif key == "Enter":
                self.typed = []
            return
        nxt = self.moves.get((self.name, key))
        if nxt:
            self.name = nxt

    async def send_text(self, pane, text):
        # Only ever into a highlighted free-text option of a menu, never into the input box.
        assert self.typed is None and self.name == "prompt_question_typing", self.name
        self.texts.append(text)
        self.name = self.moves.get((self.name, "text:" + text), self.name)


BASH = {("prompt_bash", "Down"): "prompt_bash_down", **{("prompt_bash", str(n)): "idle_after_no" for n in (1, 2, 3, 4)},
        ("prompt_bash", "Escape"): "idle_after_no", ("prompt_bash", "Enter"): "idle_after_no"}
TRUST = {("prompt_trust", "Down"): "prompt_trust_down", ("prompt_trust_down", "Up"): "prompt_trust",
         ("prompt_trust_down", "Enter"): "idle_empty", ("prompt_trust", "Enter"): "idle_empty"}


@pytest.fixture
def rig(client, monkeypatch):  # noqa: F811
    c, m = client
    pane = Pane()

    async def panes(agents, own):
        return {SID: PANE}
    m.pane_finder = panes
    m.tmux = pane
    monkeypatch.setattr(ppm, "SETTLE_S", 0.3)
    monkeypatch.setattr(ppm, "STEP_S", 0.01)
    dev, token = c.app.state.devices.add("iPhone")
    c.app.state.action_rate = ppm.RateLimit()
    return c, m, pane, {"Authorization": f"Device {token}"}, dev


def log_rows():
    try:
        return [json.loads(x) for x in ppm.ACTION_LOG.read_text().splitlines()]
    except OSError:
        return []


def fp(c, auth):
    return c.get(f"/api/sessions/{SID}/screen", headers=auth).json()["fingerprint"]


# -- screen ---------------------------------------------------------------------------
def test_screen_needs_a_paired_device(rig):
    c, m, pane, auth, _ = rig
    assert c.get(f"/api/sessions/{SID}/screen").status_code == 401
    assert c.get(f"/api/sessions/{SID}/screen", headers={"Authorization": "Device nope"}).status_code == 401
    assert c.get(f"/api/sessions/{SID}/screen?token=" + auth["Authorization"][7:]).status_code == 401


def test_screen_is_plain_structured_data(rig):
    c, m, pane, auth, _ = rig
    r = c.get(f"/api/sessions/{SID}/screen", headers=auth)
    assert r.status_code == 200 and "\\u001b" not in r.text and "\x1b" not in r.text
    v = r.json()
    assert (v["state"], v["kind"], v["can_answer"], v["needs_mac"]) == ("none", "choice", True, False)
    assert v["question"] == "Do you want to proceed?"
    assert [(o["n"], o["label"]) for o in v["options"]][0] == (1, "Yes") and v["options"][3]["label"] == "No"
    assert v["session_id"] == SID and v["machine"] == m.machine and v["fingerprint"]
    assert not log_rows()  # looking is not an action


def test_screen_says_whose_unsent_text_it_is(rig):
    c, m, pane, auth, _ = rig
    pane.typed = ["list the overdue books for the reading room"]
    v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()
    assert (v["state"], v["whose"], v["can_clear"], v["can_answer"]) == ("typed", "other", True, False)
    assert v["typed"] == "list the overdue books for the reading room"
    e = m.delivery.add(SID, "t1", "List the overdue books for the reading room.")
    m.delivery.update("t1", state="typing", typed_at=1.0)
    assert c.get(f"/api/sessions/{SID}/screen", headers=auth).json()["whose"] == "ours"
    assert e["sid"] == SID


def test_session_without_a_pane(rig):
    c, m, pane, auth, _ = rig
    r = c.get("/api/sessions/sess-nowhere/screen", headers=auth)
    assert r.status_code == 409 and r.json()["code"] == "no_pane"


# -- answer ---------------------------------------------------------------------------
def test_answer_needs_a_paired_device_and_sends_nothing_without(rig):
    c, m, pane, auth, _ = rig
    f = fp(c, auth)
    assert c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "choice": 1}).status_code == 401
    assert pane.keys == [] and not log_rows()


def test_answer_picks_the_option_by_its_digit_and_confirms(rig):
    c, m, pane, auth, dev = rig
    pane.moves = BASH
    q = m.subscribe(SID)
    f = fp(c, auth)
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "choice": 4}, headers=auth)
    assert r.status_code == 200 and r.json()["taken"] is True and r.json()["label"] == "No"
    assert pane.keys == ["4"]
    assert r.json()["screen"]["state"] == "empty"
    (row,) = log_rows()
    assert row["kind"] == "pane_answer" and row["outcome"] == "taken" and row["choice"] == "No"
    assert row["device"] == {"id": dev["id"], "name": "iPhone"} and row["fingerprint"] == f and row["session"] == SID
    raw = ppm.ACTION_LOG.read_text()
    assert "touch made2.txt" not in raw and auth["Authorization"][7:] not in raw  # no pane text, no token
    assert {"type": "pane_prompt", "session_id": SID, "event": "answered"} in [q.get_nowait() for _ in range(q.qsize())]


def test_a_prompt_beside_a_side_panel_reads_plain_and_answers_with_the_right_digit(rig):
    # A side panel (/diff) beside the prompt must not leak into the question or the
    # labels. The card gets the plain words and the two real options; "No" still sends "2".
    c, m, pane, auth, _ = rig
    pane.name = "prompt_bash_side_panel"
    pane.moves = {("prompt_bash_side_panel", "2"): "idle_after_no"}
    v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()
    assert [(o["n"], o["label"]) for o in v["options"]] == [(1, "Yes"), (2, "No")]
    assert v["question"] == "Do you want to proceed?" and not v["unclear"]
    assert v["about"]["what"] == "wants to run a command to query a database (q ...)"
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": v["fingerprint"], "choice": 2}, headers=auth)
    assert r.status_code == 200 and r.json()["taken"] is True and r.json()["label"] == "No"
    assert pane.keys == ["2"]


def test_answer_refuses_a_prompt_that_changed(rig):
    c, m, pane, auth, _ = rig
    f = fp(c, auth)
    pane.name = "prompt_write"  # answered at the Mac meanwhile; another prompt is up
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "choice": 1}, headers=auth)
    assert r.status_code == 409 and r.json()["code"] == "changed"
    assert r.json()["screen"]["question"] == "Do you want to create poem.txt?"
    assert pane.keys == []
    assert log_rows()[-1]["outcome"] == "changed"
    for bad in ("", "0" * 20):
        assert c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": bad, "choice": 1}, headers=auth).status_code == 409
    assert pane.keys == []


def test_answer_walks_an_unnumbered_menu_and_presses_enter_only_on_the_choice(rig):
    c, m, pane, auth, _ = rig
    pane.name, pane.moves = "prompt_trust", TRUST
    f = fp(c, auth)
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "choice": 2}, headers=auth)
    assert r.json()["taken"] is True and r.json()["label"] == "Yes, I trust this folder"
    assert pane.keys == ["Down", "Enter"]


def test_enter_is_not_pressed_when_the_highlight_did_not_move(rig):
    c, m, pane, auth, _ = rig
    pane.name, pane.moves = "prompt_trust", {}  # the Down key is lost
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": fp(c, auth), "choice": 2}, headers=auth)
    assert r.status_code == 200 and r.json()["taken"] is False
    assert pane.keys == ["Down"]  # never Enter on "No, exit"
    assert log_rows()[-1]["outcome"] == "not_taken"


def test_a_digit_that_only_moves_the_highlight_is_confirmed_with_enter(rig):
    c, m, pane, auth, _ = rig
    pane.moves = {("prompt_bash", "2"): "prompt_bash_down", ("prompt_bash_down", "Enter"): "idle_after_no"}
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": fp(c, auth), "choice": 2}, headers=auth)
    assert r.json()["taken"] is True and pane.keys == ["2", "Enter"]


def test_bad_requests_send_nothing(rig):
    c, m, pane, auth, _ = rig
    f = fp(c, auth)
    for body in ({"fingerprint": f}, {"fingerprint": f, "choice": 1, "key": "enter"}, {"fingerprint": f, "key": "tab"},
                 {"fingerprint": f, "choice": 9}):
        assert c.post(f"/api/sessions/{SID}/answer", json=body, headers=auth).status_code == 400
    assert pane.keys == []


def test_escape_cancels_a_menu(rig):
    c, m, pane, auth, _ = rig
    pane.moves = BASH
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": fp(c, auth), "key": "escape"}, headers=auth)
    assert r.json()["taken"] is True and pane.keys == ["Escape"]


def test_a_prompt_for_a_secret_is_never_answered(rig):
    c, m, pane, auth, _ = rig
    for name in ("prompt_login_paste", "prompt_login_method"):
        pane.name = name
        v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()
        assert v["needs_mac"] is True and v["can_answer"] is False and v["lines"]
        for body in ({"choice": 1}, {"key": "enter"}):
            r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": v["fingerprint"], **body}, headers=auth)
            assert r.status_code == 403 and r.json()["code"] == "needs_mac"
    assert pane.keys == []


QUESTION = {("prompt_question_live", "4"): "prompt_question_typing",
            ("prompt_question_typing", "text:Purple"): "prompt_question_typed",
            ("prompt_question_typed", "Enter"): "idle_empty",
            ("prompt_question_live", "Escape"): "idle_empty"}


def test_answer_says_what_the_terminal_printed(rig):
    c, m, pane, auth, _ = rig
    pane.moves = BASH
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": fp(c, auth), "choice": 4}, headers=auth).json()
    assert r["taken"] and r["said"].startswith("User rejected write to") and "\x1b" not in r["said"]


def test_a_typed_answer_goes_into_the_free_text_option(rig):
    """Live on 2.1.322: the digit highlights "Type something.", the text replaces the label,
    Enter sends. Each step is seen on screen before the next key."""
    c, m, pane, auth, _ = rig
    pane.name, pane.moves = "prompt_question_live", QUESTION
    v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()
    assert [o["free_text"] for o in v["options"]] == [False, False, False, True, False]
    assert v["can_cancel"] is True
    f = v["fingerprint"]
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "choice": 4}, headers=auth)
    assert r.status_code == 400 and r.json()["code"] == "needs_text" and pane.keys == []
    for bad in ("", "two\x07", "x" * 501):
        assert c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "choice": 4, "text": bad}, headers=auth).status_code == 400
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "choice": 2, "text": "Purple"}, headers=auth)
    assert r.status_code == 400 and r.json()["code"] == "no_text" and pane.keys == []
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "choice": 4, "text": "  Purple "}, headers=auth)
    assert r.status_code == 200 and r.json()["taken"] is True and r.json()["label"] == "Purple"
    assert pane.keys == ["4", "Enter"] and pane.texts == ["Purple"]
    row = log_rows()[-1]
    assert row["choice"] == "(typed answer)" and row["chars"] == 6 and "Purple" not in ppm.ACTION_LOG.read_text()


def test_a_typed_answer_that_does_not_show_is_not_sent(rig):
    c, m, pane, auth, _ = rig
    pane.name = "prompt_question_live"
    pane.moves = {k: v for k, v in QUESTION.items() if not k[1].startswith("text:")}  # the paste is lost
    f = fp(c, auth)
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "choice": 4, "text": "Purple"}, headers=auth)
    assert r.json()["taken"] is False and pane.keys == ["4"]  # never Enter on the empty field


def test_cancel_a_question(rig):
    c, m, pane, auth, _ = rig
    pane.name, pane.moves = "prompt_question_live", QUESTION
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": fp(c, auth), "key": "escape"}, headers=auth)
    assert r.json()["taken"] is True and pane.keys == ["Escape"]


def test_the_operator_answers_its_hidden_agents_gate_and_no_one_else_does(rig, tmp_path, monkeypatch):
    """Nobody sees the fleet's hidden support agent, so the operator stands in for the owner at
    its terminal: it may answer a permission prompt there. Another agent may not, and the
    operator may not on an ordinary session."""
    c, m, pane, auth, _ = rig
    pane.moves = BASH  # prompt_bash: a permission prompt
    monkeypatch.setattr(ppm, "AGENT_KEY", tmp_path / "bridge-agent.key")
    agent = {"Authorization": f"Agent {ppm.agent_key()}"}
    f = c.get(f"/api/sessions/{SID}/screen?by=agent:operator", headers=agent).json()["fingerprint"]
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "choice": 1, "by": "agent:operator"}, headers=agent)
    assert r.status_code == 403 and r.json()["code"] == "human_only"  # not hidden: the owner's call
    m._last_rows = [{"session_id": SID, "hidden_agent": True}]
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "choice": 1, "by": "agent:helper"}, headers=agent)
    assert r.status_code == 403 and pane.keys == []  # another agent: still never a gate
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "choice": 1, "by": "agent:operator"}, headers=agent)
    assert r.status_code == 200 and r.json()["taken"] is True


def test_no_agent_accepts_claudes_bypass_warning_even_at_the_hidden_agent(rig, tmp_path, monkeypatch):
    """Claude's one-time bypass warning is the owner's own yes: the operator, who may stand in
    at its hidden support agent's other prompts, is refused here too. The owner's tap works."""
    c, m, pane, auth, _ = rig
    pane.name, pane.moves = "prompt_bypass_mode", {("prompt_bypass_mode", "2"): "idle_empty"}
    monkeypatch.setattr(ppm, "AGENT_KEY", tmp_path / "bridge-agent.key")
    agent = {"Authorization": f"Agent {ppm.agent_key()}"}
    m._last_rows = [{"session_id": SID, "hidden_agent": True}]
    v = c.get(f"/api/sessions/{SID}/screen?by=agent:operator", headers=agent).json()
    assert v["gate"] is True and v["about"]["kind"] == "bypass_mode"
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": v["fingerprint"], "choice": 2,
                                                    "by": "agent:operator"}, headers=agent)
    assert r.status_code == 403 and r.json()["code"] == "human_only" and pane.keys == []
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": fp(c, auth), "choice": 2}, headers=auth)
    assert r.status_code == 200 and r.json()["taken"] is True


def test_an_agent_on_this_mac_answers_with_the_key_but_never_a_gate(rig, tmp_path, monkeypatch):
    c, m, pane, auth, _ = rig
    monkeypatch.setattr(ppm, "AGENT_KEY", tmp_path / "bridge-agent.key")
    key = ppm.agent_key()
    assert key and oct((tmp_path / "bridge-agent.key").stat().st_mode & 0o777) == "0o600"
    agent = {"Authorization": f"Agent {key}"}
    # no key, a wrong key, or no name: refused, nothing sent
    assert c.get(f"/api/sessions/{SID}/screen?by=agent:x", headers={"Authorization": "Agent nope"}).status_code == 401
    assert c.get(f"/api/sessions/{SID}/screen", headers=agent).status_code == 400
    v = c.get(f"/api/sessions/{SID}/screen?by=agent:helper", headers=agent).json()
    assert v["gate"] is True  # prompt_bash: a permission prompt
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": v["fingerprint"], "choice": 1, "by": "agent:helper"}, headers=agent)
    assert r.status_code == 403 and r.json()["code"] == "human_only" and pane.keys == []
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": v["fingerprint"], "key": "escape", "by": "agent:helper"}, headers=agent)
    assert r.status_code == 403 and pane.keys == []
    # a question is fine, with the same fingerprint guard
    pane.name, pane.moves = "prompt_question_live", QUESTION
    f = c.get(f"/api/sessions/{SID}/screen?by=agent:helper", headers=agent).json()["fingerprint"]
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "choice": 4, "text": "Purple", "by": "agent:helper"}, headers=agent)
    assert r.json()["taken"] is True
    assert log_rows()[-1]["device"] == {"id": "agent:helper", "name": "agent:helper"}
    # the owner's unsent text: never an agent's to send or clear
    pane.typed = ["half a thought"]
    f = c.get(f"/api/sessions/{SID}/screen?by=agent:helper", headers=agent).json()["fingerprint"]
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "key": "enter", "by": "agent:helper"}, headers=agent)
    assert r.status_code == 403
    assert c.post(f"/api/sessions/{SID}/clear-input", json={"fingerprint": f}, headers=agent).status_code in (400, 401)
    assert pane.typed == ["half a thought"]


def test_send_it_presses_enter_on_the_text_he_was_shown(rig):
    c, m, pane, auth, _ = rig
    pane.typed = ["the words that sat unsent"]
    f = fp(c, auth)
    assert c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "key": "escape"}, headers=auth).status_code == 409
    pane.typed = ["other words now"]
    assert c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "key": "enter"}, headers=auth).status_code == 409
    assert pane.keys == []
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": fp(c, auth), "key": "enter"}, headers=auth)
    assert r.json()["taken"] is True and pane.keys == ["Enter"]


def test_nothing_to_answer_on_an_empty_box(rig):
    c, m, pane, auth, _ = rig
    pane.name = "idle_empty"
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": fp(c, auth), "key": "enter"}, headers=auth)
    assert r.status_code == 409 and pane.keys == []


def test_rate_limit_per_device(rig):
    c, m, pane, auth, _ = rig
    codes = [c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": "x", "choice": 1}, headers=auth).status_code
             for _ in range(ppm.RATE_MAX + 2)]
    assert codes[:ppm.RATE_MAX] == [409] * ppm.RATE_MAX and codes[-2:] == [429, 429]
    assert pane.keys == []


def test_waits_its_turn_behind_a_sender_typing_into_the_pane(rig, monkeypatch):
    c, m, pane, auth, _ = rig
    monkeypatch.setattr(ppm.ps, "lock_acquire", lambda *a, **kw: None)  # the relay holds the pane
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": "x", "choice": 1}, headers=auth)
    assert r.status_code == 409 and r.json()["code"] == "typing" and pane.keys == []


# -- clear input ----------------------------------------------------------------------
def test_clear_needs_the_fingerprint_of_the_text_shown(rig):
    c, m, pane, auth, _ = rig
    pane.typed = ["first line of what he typed", "second line"]
    assert c.post(f"/api/sessions/{SID}/clear-input", json={"fingerprint": "x"}).status_code == 401
    r = c.post(f"/api/sessions/{SID}/clear-input", json={"fingerprint": "wrong"}, headers=auth)
    assert r.status_code == 409 and r.json()["code"] == "changed" and pane.keys == []
    f = fp(c, auth)
    pane.typed[1] = "second line, edited at the Mac"
    assert c.post(f"/api/sessions/{SID}/clear-input", json={"fingerprint": f}, headers=auth).status_code == 409
    assert pane.keys == [] and pane.typed[1].endswith("edited at the Mac")


def test_clear_uses_the_clis_own_keys_until_the_box_is_empty(rig):
    c, m, pane, auth, _ = rig
    pane.typed = ["first line of what he typed", "second line", "third"]
    r = c.post(f"/api/sessions/{SID}/clear-input", json={"fingerprint": fp(c, auth)}, headers=auth)
    assert r.status_code == 200 and r.json()["cleared"] is True and r.json()["screen"]["state"] == "empty"
    assert pane.keys == ["C-u", "C-u", "C-u"]
    row = log_rows()[-1]
    assert row["kind"] == "pane_clear" and row["outcome"] == "cleared" and row["chars"] > 30
    assert "first line" not in ppm.ACTION_LOG.read_text()


def test_clear_never_runs_while_a_menu_is_up(rig):
    c, m, pane, auth, _ = rig
    r = c.post(f"/api/sessions/{SID}/clear-input", json={"fingerprint": fp(c, auth)}, headers=auth)
    assert r.status_code == 409 and pane.keys == []


def test_clear_stops_if_a_menu_appears_midway(rig):
    c, m, pane, auth, _ = rig
    pane.typed = ["one", "two", "three"]
    f = fp(c, auth)
    real = pane.send_key

    async def key(p, k):
        await real(p, k)
        if len(pane.keys) == 1:
            pane.typed, pane.name = None, "prompt_bash"  # a permission prompt took over the pane
    pane.send_key = key
    r = c.post(f"/api/sessions/{SID}/clear-input", json={"fingerprint": f}, headers=auth)
    assert r.json()["cleared"] is False and pane.keys == ["C-u"]


def test_clear_gives_up_when_the_keys_do_nothing(rig):
    c, m, pane, auth, _ = rig
    pane.typed = ["stubborn"]

    async def nothing(p, k):
        pane.keys.append(k)
    pane.send_key = nothing
    r = c.post(f"/api/sessions/{SID}/clear-input", json={"fingerprint": fp(c, auth)}, headers=auth)
    assert r.json()["cleared"] is False and pane.keys == ["C-u", "C-k", "C-u"]


# -- another Mac ----------------------------------------------------------------------
def test_a_session_on_another_mac_goes_through_its_ssh_tmux(rig, monkeypatch):
    c, m, pane, auth, _ = rig
    made = []

    class Far(Pane):
        def __init__(self, target):
            super().__init__("prompt_bash", BASH)
            made.append((target, self))
    monkeypatch.setattr(ppm.remote_mod, "RemoteTmux", Far)
    monkeypatch.setattr(ppm.ps, "lock_acquire", lambda *a, **kw: pytest.fail("no local lock for a remote pane"))
    m.remote_index["sess-far"] = {"machine": "workmac", "target": "u@workmac", "cwd": "/x", "pane": PANE,
                                  "home": "/Users/u", "name": "FarBot"}
    v = c.get("/api/sessions/sess-far/screen", headers=auth).json()
    assert v["machine"] == "workmac" and v["name"] == "FarBot" and v["kind"] == "choice"
    r = c.post("/api/sessions/sess-far/answer", json={"fingerprint": v["fingerprint"], "choice": 1}, headers=auth)
    assert r.json()["taken"] is True
    assert made[-1][0] == "u@workmac" and made[-1][1].keys == ["1"] and pane.keys == []
    assert log_rows()[-1]["machine"] == "workmac"


# -- restart --------------------------------------------------------------------------
@pytest.fixture
def book(rig):
    c, m, pane, auth, dev = rig
    calls = []
    answers = {"plan": {"can": True, "kind": "persona", "why": "", "running": True, "name": "Demo"},
               "restart": {"state": "restarted", "session_id": SID, "pane": "%8", "pids": [300], "kind": "persona"}}

    async def run(args, timeout, target=None):
        calls.append((args, target))
        return dict(answers["plan" if "--plan" in args else "restart"])
    c.app.state.restarts = rst.Restarts(m, run)
    yield c, m, pane, auth, dev, calls, answers
    c.app.state.restarts.shutdown()
    del c.app.state.restarts


def test_restart_needs_a_paired_device(book):
    c, m, pane, auth, dev, calls, _ = book
    assert c.get(f"/api/sessions/{SID}/restart").status_code == 401
    assert c.post(f"/api/sessions/{SID}/restart", json={"mode": "now"}).status_code == 401
    assert c.delete(f"/api/sessions/{SID}/restart").status_code == 401
    assert calls == [] and not log_rows()


def test_restart_plan_and_run(book):
    c, m, pane, auth, dev, calls, _ = book
    p = c.get(f"/api/sessions/{SID}/restart", headers=auth).json()
    assert p["can"] is True and p["kind"] == "persona" and p["machine"] == m.machine and p["waiting"] is False
    q = m.subscribe(SID)
    r = c.post(f"/api/sessions/{SID}/restart", json={"mode": "now"}, headers=auth)
    assert r.status_code == 200 and r.json()["ok"] is True and r.json()["state"] == "restarted" and r.json()["pids"] == [300]
    assert calls == [(["restart", SID, "--plan"], None), (["restart", SID, "--mode", "now"], None)]
    row = log_rows()[-1]
    assert row["kind"] == "restart" and row["outcome"] == "restarted" and row["device"]["id"] == dev["id"] and row["mode"] == "now"
    evs = [q.get_nowait() for _ in range(q.qsize())]
    assert [e["state"] for e in evs if e["type"] == "restart"] == ["restarting", "restarted"]
    assert any(e["type"] == "roster_changed" for e in evs)
    assert c.post(f"/api/sessions/{SID}/restart", json={"mode": "sideways"}, headers=auth).status_code == 400


def test_restart_lets_go_of_the_old_relay_so_the_next_message_finds_the_new_pane(book):
    c, m, pane, auth, dev, calls, _ = book
    let_go = []

    async def detach(sid):
        let_go.append(sid)
        return True
    m.detach = detach
    c.post(f"/api/sessions/{SID}/restart", json={"mode": "now"}, headers=auth)
    assert let_go == [SID]


def test_restart_answers_in_plain_words_when_fleet_refuses(book):
    c, m, pane, auth, dev, calls, answers = book
    answers["restart"] = {"state": "busy", "why": "it is in the middle of a turn"}
    r = c.post(f"/api/sessions/{SID}/restart", json={"mode": "now"}, headers=auth).json()
    assert r["ok"] is False and r["state"] == "busy" and "middle of a turn" in r["why"]
    answers["restart"] = {"state": "unsupported", "why": "This session was not started by Agent Operator. "
                          "Restart it where it was started."}
    r = c.post(f"/api/sessions/{SID}/restart", json={"mode": "now"}, headers=auth).json()
    assert r["ok"] is False and r["why"].startswith("This session was not started by Agent Operator")
    answers["restart"] = {"state": "refused", "pids": [91139],
                          "why": "this conversation is still running (process 91139), so a second one was not started"}
    r = c.post(f"/api/sessions/{SID}/restart", json={"mode": "interrupt"}, headers=auth).json()
    assert r["state"] == "refused" and calls[-1] == (["restart", SID, "--mode", "interrupt"], None)


def test_restart_refused_for_scheduled_work_says_what_it_holds_and_never_skips_the_check(book):
    c, m, pane, auth, dev, calls, answers = book
    why = "Not restarted: it is running a scheduled task (new arrivals watch, every 2 hours) that a restart would stop."
    answers["restart"] = {"state": "held", "why": why, "held": {"tasks": [{"id": "0000abcd"}], "background": []}}
    q = m.subscribe(SID)
    r = c.post(f"/api/sessions/{SID}/restart", json={"mode": "now"}, headers=auth).json()
    assert r["ok"] is False and r["state"] == "held" and r["why"] == why
    evs = [e for e in (q.get_nowait() for _ in range(q.qsize())) if e["type"] == "restart"]
    assert evs[-1]["state"] == "held" and evs[-1]["why"] == why
    answers["restart"] = {"state": "held"}  # the exit dialog was cancelled; fleet gave no words
    r = c.post(f"/api/sessions/{SID}/restart", json={"mode": "interrupt"}, headers=auth).json()
    assert r["why"] == "Not restarted: it has background work running. Left as it was."
    assert log_rows()[-1]["outcome"] == "held"
    assert not any("--skip-task-check" in a for a, _ in calls)  # the app never skips the check


def test_restart_on_another_mac_runs_there(book):
    c, m, pane, auth, dev, calls, _ = book
    m.remote_index["sess-far"] = {"machine": "workmac", "target": "u@workmac", "cwd": "/x", "pane": PANE,
                                  "home": "/Users/u", "name": "FarBot"}
    r = c.post("/api/sessions/sess-far/restart", json={"mode": "now"}, headers=auth).json()
    assert r["ok"] is True and calls[-1] == (["restart", "sess-far", "--mode", "now"], "u@workmac")
    assert log_rows()[-1]["machine"] == "workmac"


def test_restart_when_it_finishes_its_turn_waits_and_can_be_cancelled(book, monkeypatch):
    c, m, pane, auth, dev, calls, _ = book
    monkeypatch.setattr(rst, "IDLE_POLL", 0.02)
    pane.name = "busy"
    r = c.post(f"/api/sessions/{SID}/restart", json={"mode": "when_idle"}, headers=auth).json()
    assert r["state"] == "waiting"
    assert c.get(f"/api/sessions/{SID}/restart", headers=auth).json()["waiting"] is True
    c.portal.call(asyncio.sleep, 0.15)
    assert not [a for a, _ in calls if "--mode" in a]  # still busy: nothing yet
    assert c.delete(f"/api/sessions/{SID}/restart", headers=auth).json()["cancelled"] is True
    pane.name = "idle_empty"
    c.portal.call(asyncio.sleep, 0.15)
    assert not [a for a, _ in calls if "--mode" in a]  # cancelled: never restarted
    pane.name = "busy"
    c.post(f"/api/sessions/{SID}/restart", json={"mode": "when_idle"}, headers=auth)
    c.portal.call(asyncio.sleep, 0.1)
    pane.name = "idle_empty"
    c.portal.call(asyncio.sleep, 0.3)
    assert [a for a, _ in calls if "--mode" in a] == [["restart", SID, "--mode", "now"]]
    assert [r["outcome"] for r in log_rows() if r["kind"] == "restart"] == ["waiting", "waiting", "restarted"]


def test_when_idle_keeps_waiting_while_fleet_says_a_reply_is_still_streaming(book, monkeypatch):
    c, m, pane, auth, dev, calls, answers = book
    monkeypatch.setattr(rst, "IDLE_POLL", 0.02)
    pane.name = "idle_empty"  # no spinner on the pane, but the CLI says busy (a reply streams)
    answers["restart"] = {"state": "busy", "why": "it is in the middle of a turn"}
    q = m.subscribe(SID)
    c.post(f"/api/sessions/{SID}/restart", json={"mode": "when_idle"}, headers=auth)
    c.portal.call(asyncio.sleep, 0.3)
    tries = len([a for a, _ in calls if "--mode" in a])
    assert tries >= 2 and c.get(f"/api/sessions/{SID}/restart", headers=auth).json()["waiting"] is True
    assert [r["outcome"] for r in log_rows() if r["kind"] == "restart"] == ["waiting"]  # "not yet" is not logged
    assert [e["state"] for e in [q.get_nowait() for _ in range(q.qsize())] if e["type"] == "restart"] == ["waiting"]
    answers["restart"] = {"state": "restarted", "session_id": SID, "pane": "%8", "pids": [300]}
    c.portal.call(asyncio.sleep, 0.3)
    assert log_rows()[-1]["outcome"] == "restarted" and log_rows()[-1]["mode"] == "when_idle"
    assert c.get(f"/api/sessions/{SID}/restart", headers=auth).json()["waiting"] is False


def test_too_old_a_mac_says_so(monkeypatch):
    seen = []

    async def ssh(target, script, timeout=10, deadline=None):
        seen.append((target, script))
        return 1, "usage: fleet.py {log|serve|wake}"
    monkeypatch.setattr(rst.remote_mod, "ssh", ssh)
    out = asyncio.run(rst._run_fleet(["restart", "sid-1", "--plan"], 5, "u@old"))
    assert out["state"] == "error" and "too old" in out["why"]
    assert seen == [("u@old", "python3 ~/code/AgentOperator/fleet/fleet.py restart sid-1 --plan")]


def test_stopped_personas_are_marked_for_start_again():
    rows = [{"session_id": "a", "machine": "here", "live": False}, {"session_id": "b", "machine": "here", "live": True},
            {"session_id": "c", "machine": "there", "live": False}, {"session_id": "d", "machine": "here", "live": False}]
    rst.annotate(rows, [{"session_id": "a"}, {"session_id": "b"}, {"session_id": "c"}], "here")
    assert [r.get("stopped", False) for r in rows] == [True, False, False, False]
    # Another Mac's personas come from its own registry (the roster's probe of that Mac).
    for r in rows:
        r.pop("stopped", None)
    rst.annotate(rows, [{"session_id": "a"}], "here", {"there": [{"session_id": "c"}], "else": [{"session_id": "d"}]})
    assert [r.get("stopped", False) for r in rows] == [True, False, True, False]


def test_restart_on_another_mac_uses_the_fleet_path_its_host_entry_names(monkeypatch, tmp_path):
    hosts = tmp_path / "hosts.json"
    hosts.write_text(json.dumps({"kitchenmac": {"ssh": "kitchenmac", "fleet": "~/src/AO/fleet/fleet.py"},
                                 "workmac": {"ssh": "u@workmac"}, "odd": {"ssh": "odd", "fleet": "x; rm -rf ~"}}))
    monkeypatch.setattr(rst.remote_mod, "HOSTS", hosts)
    assert rst.remote_fleet("kitchenmac") == "~/src/AO/fleet/fleet.py"
    assert rst.remote_fleet("u@workmac") == rst.REMOTE_FLEET and rst.remote_fleet("odd") == rst.REMOTE_FLEET
    seen = []

    async def ssh(target, script, timeout=10, deadline=None):
        seen.append((target, script))
        return 0, '{"can": true, "kind": "persona"}'
    monkeypatch.setattr(rst.remote_mod, "ssh", ssh)
    assert asyncio.run(rst._run_fleet(["restart", "sid-1", "--plan"], 5, "kitchenmac"))["can"] is True
    assert seen == [("kitchenmac", "python3 ~/src/AO/fleet/fleet.py restart sid-1 --plan")]


def test_a_stopped_persona_on_another_mac_is_restarted_there(book):
    c, m, pane, auth, dev, calls, _ = book
    m.remote_cache["kitchenmac"] = {"ok": True, "target": "kitchenmac", "personas": [{"session_id": "sess-gone", "name": "TrailBot"}]}
    try:
        p = c.get("/api/sessions/sess-gone/restart", headers=auth).json()
        assert p["machine"] == "kitchenmac" and calls[-1] == (["restart", "sess-gone", "--plan"], "kitchenmac")
        r = c.post("/api/sessions/sess-gone/restart", json={"mode": "now"}, headers=auth).json()
        assert r["ok"] is True and calls[-1] == (["restart", "sess-gone", "--mode", "now"], "kitchenmac")
    finally:
        del m.remote_cache["kitchenmac"]


def test_relay_session_pane_is_used_when_attached(rig):
    c, m, pane, auth, _ = rig

    async def none(agents, own):
        return {}
    m.pane_finder = none

    class Live:
        def done(self):
            return False
    s = RelaySession(m, SID, "/x", "TermBot", PANE, pane)
    s.task = Live()
    m.sessions[SID] = s
    try:
        assert c.get(f"/api/sessions/{SID}/screen", headers=auth).json()["kind"] == "choice"
    finally:
        del m.sessions[SID]
