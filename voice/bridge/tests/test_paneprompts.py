"""Answering a terminal prompt, clearing unsent text and restarting a session from the app
(app/paneprompts.py, app/restarts.py). A fake tmux showing real pane captures (fleet/tests/
fixtures/panes, Claude Code 2.1.322); no real pane, no fleet.py, no real approvals log.
"""

import asyncio
import logging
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
    pane.typed = ["tell me the plan for tomorrow morning"]
    v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()
    assert (v["state"], v["whose"], v["can_clear"], v["can_answer"]) == ("typed", "other", True, False)
    assert v["typed"] == "tell me the plan for tomorrow morning"
    e = m.delivery.add(SID, "t1", "Tell me the plan for tomorrow morning.")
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
    assert "touch notes.md" not in raw and auth["Authorization"][7:] not in raw  # no pane text, no token
    assert {"type": "pane_prompt", "session_id": SID, "event": "answered"} in [q.get_nowait() for _ in range(q.qsize())]


def test_a_prompt_beside_a_side_panel_reads_plain_and_answers_with_the_right_digit(rig):
    # 2026-11-29 (CoinProjects): the /diff panel's text had leaked into the question and the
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
    assert r.json()["screen"]["question"] == "Do you want to create haiku.txt?"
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


def test_a_prompt_for_a_secret_is_never_picked_or_typed_in_the_clear(rig):
    c, m, pane, auth, _ = rig
    pane.name = "prompt_login_paste"
    v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()
    assert v["needs_mac"] is True and v["can_answer"] is False and v["lines"] and v["mac_say"]
    assert v["phone"] == "secret" and v["can_keys"] is True and v["prompt_key"]
    for body in ({"choice": 1}, {"key": "enter"}):
        r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": v["fingerprint"], **body}, headers=auth)
        assert r.status_code == 403 and r.json()["code"] == "needs_secret"
    r = c.post(f"/api/sessions/{SID}/keys", json={"fingerprint": v["fingerprint"], "text": "abc123"}, headers=auth)
    assert r.status_code == 403 and r.json()["code"] == "needs_secret"
    assert pane.keys == []
    assert "abc123" not in ppm.ACTION_LOG.read_text()


def test_the_sign_in_menu_is_his_to_answer_from_the_phone(rig):
    """2026-12-09: "Select login method" was kept at the Mac; now his tap picks it."""
    c, m, pane, auth, _ = rig
    pane.name = "prompt_login_method"
    v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()
    assert (v["kind"], v["can_answer"], v["phone"], v["needs_mac"]) == ("choice", True, "choice", True)
    pane.moves = {("prompt_login_method", "1"): "idle_empty"}
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": v["fingerprint"], "choice": 1}, headers=auth)
    assert r.status_code == 200 and r.json()["taken"] is True and pane.keys == ["1"]


QUESTION = {("prompt_question_live", "4"): "prompt_question_typing",
            ("prompt_question_typing", "text:Rabbit"): "prompt_question_typed",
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
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "choice": 2, "text": "Rabbit"}, headers=auth)
    assert r.status_code == 400 and r.json()["code"] == "no_text" and pane.keys == []
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "choice": 4, "text": "  Rabbit "}, headers=auth)
    assert r.status_code == 200 and r.json()["taken"] is True and r.json()["label"] == "Rabbit"
    assert pane.keys == ["4", "Enter"] and pane.texts == ["Rabbit"]
    row = log_rows()[-1]
    assert row["choice"] == "(typed answer)" and row["chars"] == 6 and "Rabbit" not in ppm.ACTION_LOG.read_text()


def test_a_typed_answer_that_does_not_show_is_not_sent(rig):
    c, m, pane, auth, _ = rig
    pane.name = "prompt_question_live"
    pane.moves = {k: v for k, v in QUESTION.items() if not k[1].startswith("text:")}  # the paste is lost
    f = fp(c, auth)
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "choice": 4, "text": "Rabbit"}, headers=auth)
    assert r.json()["taken"] is False and pane.keys == ["4"]  # never Enter on the empty field


def test_cancel_a_question(rig):
    c, m, pane, auth, _ = rig
    pane.name, pane.moves = "prompt_question_live", QUESTION
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": fp(c, auth), "key": "escape"}, headers=auth)
    assert r.json()["taken"] is True and pane.keys == ["Escape"]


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
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "choice": 4, "text": "Rabbit", "by": "agent:helper"}, headers=agent)
    assert r.json()["taken"] is True
    assert log_rows()[-1]["device"] == {"id": "agent:helper", "name": "agent:helper"}
    # his unsent text: never an agent's to send or clear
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
    m.remote_index["sess-far"] = {"machine": "bluemac", "target": "u@bluemac", "cwd": "/x", "pane": PANE,
                                  "home": "/Users/u", "name": "FarBot"}
    v = c.get("/api/sessions/sess-far/screen", headers=auth).json()
    assert v["machine"] == "bluemac" and v["name"] == "FarBot" and v["kind"] == "choice"
    r = c.post("/api/sessions/sess-far/answer", json={"fingerprint": v["fingerprint"], "choice": 1}, headers=auth)
    assert r.json()["taken"] is True
    assert made[-1][0] == "u@bluemac" and made[-1][1].keys == ["1"] and pane.keys == []
    assert log_rows()[-1]["machine"] == "bluemac"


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
    why = "Not restarted: it is running a scheduled task (FABCO watch, every 2 hours) that a restart would stop."
    answers["restart"] = {"state": "held", "why": why, "held": {"tasks": [{"id": "4f5fd0bb"}], "background": []}}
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
    m.remote_index["sess-far"] = {"machine": "bluemac", "target": "u@bluemac", "cwd": "/x", "pane": PANE,
                                  "home": "/Users/u", "name": "FarBot"}
    r = c.post("/api/sessions/sess-far/restart", json={"mode": "now"}, headers=auth).json()
    assert r["ok"] is True and calls[-1] == (["restart", "sess-far", "--mode", "now"], "u@bluemac")
    assert log_rows()[-1]["machine"] == "bluemac"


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
    hosts.write_text(json.dumps({"graymac": {"ssh": "graymac", "fleet": "~/src/AO/fleet/fleet.py"},
                                 "bluemac": {"ssh": "u@bluemac"}, "odd": {"ssh": "odd", "fleet": "x; rm -rf ~"}}))
    monkeypatch.setattr(rst.remote_mod, "HOSTS", hosts)
    assert rst.remote_fleet("graymac") == "~/src/AO/fleet/fleet.py"
    assert rst.remote_fleet("u@bluemac") == rst.REMOTE_FLEET and rst.remote_fleet("odd") == rst.REMOTE_FLEET
    seen = []

    async def ssh(target, script, timeout=10, deadline=None):
        seen.append((target, script))
        return 0, '{"can": true, "kind": "persona"}'
    monkeypatch.setattr(rst.remote_mod, "ssh", ssh)
    assert asyncio.run(rst._run_fleet(["restart", "sid-1", "--plan"], 5, "graymac"))["can"] is True
    assert seen == [("graymac", "python3 ~/src/AO/fleet/fleet.py restart sid-1 --plan")]


def test_a_stopped_persona_on_another_mac_is_restarted_there(book):
    c, m, pane, auth, dev, calls, _ = book
    m.remote_cache["graymac"] = {"ok": True, "target": "graymac", "personas": [{"session_id": "sess-gone", "name": "Garden"}]}
    try:
        p = c.get("/api/sessions/sess-gone/restart", headers=auth).json()
        assert p["machine"] == "graymac" and calls[-1] == (["restart", "sess-gone", "--plan"], "graymac")
        r = c.post("/api/sessions/sess-gone/restart", json={"mode": "now"}, headers=auth).json()
        assert r["ok"] is True and calls[-1] == (["restart", "sess-gone", "--mode", "now"], "graymac")
    finally:
        del m.remote_cache["graymac"]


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


# -- a session moved to another Mac, waiting there at the folder trust question (2026-12-08) --
# TheCurator moved from redmac to goldmac under the same session id. The old relay here
# still held that id with its dead local pane, won in locate(), and the card read nothing.

def _moved_rig(rig, monkeypatch, *, moved: bool, local_alive: bool):
    c, m, pane, auth, _ = rig
    monkeypatch.setattr(m, "machine", "redmac")  # the old Mac; the real hostname may be goldmac
    made = []

    class Far(Pane):
        def __init__(self, target):
            super().__init__("prompt_trust", TRUST)
            made.append(target)

    class Live:
        def done(self):
            return False
    monkeypatch.setattr(ppm.remote_mod, "RemoteTmux", Far)
    pane.live = local_alive
    pane.name = "idle_empty"  # whatever the old pane here would show
    s = RelaySession(m, "sess-moved", "/Users/u/code/Archive", "Archive", PANE, pane)
    s.task = Live()
    m.sessions["sess-moved"] = s
    rec = {"to": "goldmac", "phase": "waiting"} if moved else {}
    monkeypatch.setattr(m, "_move_record", lambda sid: rec if sid == "sess-moved" else {}, raising=False)
    m.remote_index["sess-moved"] = {"machine": "goldmac", "target": "u@goldmac", "cwd": "/Users/u/code/Archive",
                                    "pane": PANE, "home": "/Users/u", "name": "Archive", "starting": True}
    return c, m, auth, made


@pytest.mark.parametrize("moved,local_alive", [(True, True), (False, False)])
def test_a_moved_session_shows_its_trust_question_from_the_new_mac(rig, monkeypatch, moved, local_alive):
    c, m, auth, made = _moved_rig(rig, monkeypatch, moved=moved, local_alive=local_alive)
    try:
        v = c.get("/api/sessions/sess-moved/screen", headers=auth).json()
        assert v["machine"] == "goldmac" and made and made[-1] == "u@goldmac"
        assert v["state"] == "none" and v["kind"] == "choice" and v["screen_id"] == "trust_folder"
        assert [o["label"] for o in v["options"]] == ["No, exit", "Yes, I trust this folder"]
        assert v["gate"] and v["owner_only"]
    finally:
        del m.sessions["sess-moved"]


def test_a_live_relay_here_still_wins_when_nothing_moved(rig, monkeypatch):
    c, m, auth, made = _moved_rig(rig, monkeypatch, moved=False, local_alive=True)
    try:
        v = c.get("/api/sessions/sess-moved/screen", headers=auth).json()
        assert v["machine"] == m.machine and not made
    finally:
        del m.sessions["sess-moved"]


# -- the phone notification's Allow and Deny (2026-12-01) -------------------------------
# A permission prompt reaches his phone as a notification with two buttons. /screen says
# which real option each button is; the buttons answer through /answer with the fingerprint,
# so a changed or gone prompt is refused exactly as a stale card is.

def test_screen_offers_allow_and_deny_for_a_plain_permission_prompt(rig):
    c, m, pane, auth, _ = rig
    v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()
    n = v["notice"]
    assert n["allow"] == 1 and n["deny"] == 4  # "Yes" and "No"; never an "always allow"
    assert n["allow_label"] == "Yes" and n["deny_label"] == "No"
    assert n["fingerprint"] == v["fingerprint"]
    assert n["title"].endswith("needs your permission")
    assert "touch notes.md" in n["body"] and n["body"].startswith("Wants to run")


def test_notice_names_another_mac_and_maps_no_and_tell_claude():
    v = ppm.pp.read(cap("prompt_bash_three"))
    v.update(name="ZestFX", machine="bluemac", session_id="x", can_answer=True)
    n = ppm.notice(v, "redmac")
    assert n["title"] == "ZestFX on bluemac needs your permission"
    assert (n["allow"], n["deny"]) == (1, 3)
    assert "git push upstream release" in n["body"] and "Heads up" in n["body"]
    v.update(machine="redmac")
    assert ppm.notice(v, "redmac")["title"] == "ZestFX needs your permission"


@pytest.mark.parametrize("name", ["prompt_plan", "prompt_trust", "prompt_question", "prompt_theme",
                                  "prompt_switch_model", "prompt_login_method", "prompt_model_short_pane"])
def test_no_buttons_for_anything_but_a_plain_permission_prompt(name):
    v = ppm.pp.read(cap(name))
    v.update(name="A", machine="m", session_id="x", can_answer=v["kind"] == "choice" and not v["secret"])
    assert ppm.notice(v, "m") is None


def test_no_buttons_when_unclear_secret_or_ambiguous():
    base = ppm.pp.read(cap("prompt_bash"))
    base.update(name="A", machine="m", session_id="x", can_answer=True)
    assert ppm.notice(dict(base), "m")
    for k, val in (("unclear", True), ("secret", True), ("hidden", 2), ("can_answer", False), ("gate", False)):
        assert ppm.notice(dict(base, **{k: val}), "m") is None, k
    two_yes = dict(base, options=[dict(o, label="Yes") if o["index"] == 1 else o for o in base["options"]])
    assert ppm.notice(two_yes, "m") is None
    no_no = dict(base, options=[o for o in base["options"] if o["label"] != "No"])
    assert ppm.notice(no_no, "m") is None


def test_a_notification_button_answers_through_the_same_checks(rig):
    c, m, pane, auth, _ = rig
    pane.moves = BASH
    n = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()["notice"]
    r = c.post(f"/api/sessions/{SID}/answer", headers=auth,
               json={"fingerprint": n["fingerprint"], "choice": n["deny"], "via": "notification"})
    assert r.status_code == 200 and r.json()["taken"] is True and r.json()["label"] == "No"
    assert pane.keys == ["4"]
    row = log_rows()[-1]
    assert row["via"] == "notification" and row["outcome"] == "taken"


def test_a_stale_notification_sends_nothing(rig):
    c, m, pane, auth, _ = rig
    n = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()["notice"]
    pane.name = "prompt_write"  # answered at the Mac; another prompt is up now
    r = c.post(f"/api/sessions/{SID}/answer", headers=auth,
               json={"fingerprint": n["fingerprint"], "choice": n["allow"], "via": "notification"})
    assert r.status_code == 409 and r.json()["code"] == "changed" and pane.keys == []
    pane.name = "idle_empty"  # or no prompt at all
    r = c.post(f"/api/sessions/{SID}/answer", headers=auth,
               json={"fingerprint": n["fingerprint"], "choice": n["allow"], "via": "notification"})
    assert r.status_code == 409 and pane.keys == []
    assert c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": n["fingerprint"], "choice": 1,
                                                       "via": "notification"}).status_code == 401
    assert pane.keys == []


def test_an_unknown_via_is_not_logged(rig):
    c, m, pane, auth, _ = rig
    pane.moves = BASH
    f = fp(c, auth)
    c.post(f"/api/sessions/{SID}/answer", headers=auth, json={"fingerprint": f, "choice": 4, "via": "x" * 50})
    assert "via" not in log_rows()[-1]


# -- the self-blocking countdown (2026-12-04, Sketch2CNC) --------------------------------
CD_CMD = "rm -f out/map_a4.pdf out/map_a4.png && make print-map HOST=greenmac"


class Ticking(Pane):
    """An unattended session's permission prompt: "... will automatically block this request in
    1:22 ..." with every read a second later, as Claude Code counts it down."""

    def __init__(self, left=82, command=None):
        super().__init__("prompt_bash_countdown", moves={("prompt_bash_countdown", str(n)): "idle_after_no" for n in (1, 2)})
        self.left, self.command = left, command

    def text(self):
        if self.name != "prompt_bash_countdown":
            return super().text()
        s = cap(self.name).replace("in 1:22,", f"in {self.left // 60}:{self.left % 60:02d},")
        self.left = max(0, self.left - 1)
        return s.replace(CD_CMD, self.command) if self.command else s


def test_a_ticking_countdown_does_not_stop_the_answer(rig):
    c, m, _, auth, _ = rig
    m.tmux = pane = Ticking()
    v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()
    assert v["countdown"] == {"seconds": 82, "exact": True, "text": "1:22"} and v["can_answer"]
    assert v["about"]["target"] == "Rebuild the printable map as PDF and PNG on greenmac"
    assert c.get(f"/api/sessions/{SID}/screen", headers=auth).json()["fingerprint"] == v["fingerprint"]  # 1:21: the same prompt
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": v["fingerprint"], "choice": 1}, headers=auth)
    assert r.status_code == 200 and r.json()["taken"] is True and r.json()["label"] == "Yes"
    assert pane.keys == ["1"]


def test_a_different_command_under_a_countdown_is_still_refused(rig):
    c, m, _, auth, _ = rig
    m.tmux = pane = Ticking()
    f = fp(c, auth)
    pane.command = "rm -rf out && make print-map HOST=greenmac"  # another prompt came up meanwhile
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "choice": 1}, headers=auth)
    assert r.status_code == 409 and r.json()["code"] == "changed"
    assert r.json()["screen"]["about"]["command"] == "rm -rf out && make print-map HOST=greenmac"
    assert pane.keys == []


# -- Claude Code selection menus (2026-12-07) -------------------------------------------
# The account screen Casey met on Retro Core went to "needs you at the Mac" only because one
# option said "login". Now: one button per option, arrows onto the row, the pane read again
# right before Enter, Enter only with the highlight on exactly the words he tapped.
ACCT_ROWS = ["Exit Claude Code", "Change login", "Copy to fleet@example.com and continue",
             "Continue, and don't ask again for owner@example.com →"]


def acct(k):
    """The account screen with the highlight on option k (0-based)."""
    lines = cap("menu_account").splitlines()
    first = next(i for i, ln in enumerate(lines) if "Exit Claude Code" in ln)
    for j, label in enumerate(ACCT_ROWS):
        lines[first + j] = ("  ❯ " if j == k else "    ") + label
    return "\n".join(lines) + "\n"


class MenuPane(Pane):
    """Pane with made-up screens by name (acct0..acct3) besides the fixtures; `script`: what the
    next captures show, one each, before it goes back to the current screen."""

    def __init__(self, *a, **kw):
        super().__init__(*a, **kw)
        self.screens = {f"acct{k}": acct(k) for k in range(4)}
        self.script = []

    def text(self):
        return self.screens.get(self.name) or cap(self.name)

    async def capture(self, pane):
        if self.script:
            name = self.script.pop(0)
            return self.screens.get(name) or cap(name)
        return await super().capture(pane)


ACCT = {("acct0", "Down"): "acct1", ("acct1", "Down"): "acct2", ("acct2", "Down"): "acct3",
        ("acct1", "Up"): "acct0", ("acct2", "Up"): "acct1", ("acct3", "Up"): "acct2",
        ("acct2", "Enter"): "menu_copy_confirm", ("acct0", "Enter"): "idle_empty",
        ("menu_copy_confirm", "Up"): "copy_on_continue", ("copy_on_continue", "Enter"): "idle_empty"}


@pytest.fixture
def menu(rig):
    c, m, pane, auth, dev = rig
    p = MenuPane("acct0", ACCT)
    p.screens["copy_on_continue"] = cap("menu_copy_confirm").replace("    Continue", "  ❯ Continue").replace("  ❯ Go Back", "    Go Back")
    m.tmux = p
    return c, m, p, auth, dev


def test_the_account_menu_is_an_answerable_card_its_sign_in_option_his_alone(menu):
    c, m, pane, auth, _ = menu
    v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()
    assert (v["kind"], v["can_answer"], v["needs_mac"], v["can_cancel"], v["phone"]) == ("choice", True, False, False, "choice")
    assert [o["label"] for o in v["options"]][:3] == ACCT_ROWS[:3]
    assert [o["at_mac"] for o in v["options"]] == [False, True, False, False]
    assert (v["screen_id"], v["owner_only"], v["title"]) == ("account_mismatch", True, "This session belongs to another account")
    assert v["help"]["options"][1] == "Signs this Mac in to a different account."
    assert [o["mac_say"] for o in v["options"]] == ["", "This signs in to an account.", "", ""] and v["mac_say"] == ""
    assert v["plain_menu"] is False  # the plain menu look is off until Casey approves it
    assert pane.keys == []


def test_a_tap_moves_the_highlight_with_arrows_rereads_then_enters_and_the_confirmation_follows(menu):
    c, m, pane, auth, dev = menu
    f = fp(c, auth)
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "choice": 3}, headers=auth)
    out = r.json()
    assert r.status_code == 200 and out["taken"] is True and out["label"] == ACCT_ROWS[2]
    assert pane.keys == ["Down", "Down", "Enter"]
    nxt = out["screen"]  # the follow-up screen is the next card
    assert (nxt["screen_id"], [o["label"] for o in nxt["options"]]) == ("copy_session", ["Continue", "Go Back"])
    row = log_rows()[-1]
    assert (row["outcome"], row["choice"], row["screen_id"], row["machine"], row["session"]) == (
        "taken", ACCT_ROWS[2], "account_mismatch", m.machine, SID)
    assert row["device"]["id"] == dev["id"] and "nagupak42" not in json.dumps({k: v for k, v in row.items() if k != "choice"})
    # the confirmation: Up onto Continue, read again, Enter
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": nxt["fingerprint"], "choice": 1}, headers=auth)
    assert r.json()["taken"] is True and pane.keys[-2:] == ["Up", "Enter"]


def test_no_enter_when_the_screen_changed_before_it(menu):
    c, m, pane, auth, _ = menu
    f = fp(c, auth)
    # After the two Downs land, the read right before Enter shows another screen (answered at
    # the Mac meanwhile): nothing more is pressed and the new screen comes back.
    orig = pane.send_key

    async def send_key(p, key):
        await orig(p, key)
        if pane.name == "acct2":
            pane.script = ["acct2", "menu_copy_confirm"]  # the settle read, then the read before Enter
    pane.send_key = send_key
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "choice": 3}, headers=auth)
    assert r.status_code == 200 and r.json()["taken"] is False
    assert "Enter" not in pane.keys and r.json()["screen"]["screen_id"] == "copy_session"


def test_no_enter_when_the_highlight_moved_off_his_option_before_it(menu):
    c, m, pane, auth, _ = menu
    f = fp(c, auth)
    orig = pane.send_key

    async def send_key(p, key):
        await orig(p, key)
        if pane.name == "acct2":
            pane.script = ["acct2", "acct3"]  # someone pressed Down at the Mac just then
    pane.send_key = send_key
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "choice": 3}, headers=auth)
    assert r.json()["taken"] is False and "Enter" not in pane.keys


def test_an_arrow_that_changes_the_screen_picks_nothing(menu):
    c, m, pane, auth, _ = menu
    f = fp(c, auth)
    pane.moves = {**ACCT, ("acct0", "Down"): "menu_copy_confirm"}
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": f, "choice": 3}, headers=auth)
    assert r.json()["taken"] is False and pane.keys == ["Down"]


def test_his_tap_on_the_sign_in_option_goes_through(menu):
    """2026-12-09: "Change login" was refused from the phone; now his own tap picks it."""
    c, m, pane, auth, _ = menu
    pane.moves = {**ACCT, ("acct1", "Enter"): "prompt_login_method"}
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": fp(c, auth), "choice": 2}, headers=auth)
    assert r.status_code == 200 and r.json()["taken"] is True and pane.keys == ["Down", "Enter"]
    assert log_rows()[-1]["outcome"] == "taken" and log_rows()[-1]["choice"] == "Change login"


def test_continue_and_dont_ask_again_from_the_phone(menu):
    """The live case of 2026-12-09 (five sessions on goldmac): option 4, three Downs, Enter."""
    c, m, pane, auth, _ = menu
    pane.moves = {**ACCT, ("acct3", "Enter"): "idle_empty"}
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": fp(c, auth), "choice": 4}, headers=auth)
    assert r.json()["taken"] is True and pane.keys == ["Down", "Down", "Down", "Enter"]


def test_a_half_drawn_menu_is_answered_with_his_keys_never_a_guessed_tap(menu):
    c, m, pane, auth, _ = menu
    pane.name = "menu_account_partial"
    pane.screens["partial_down"] = cap("menu_account_partial").replace("  ❯ Exit Claude Code", "    Exit Claude Code").replace(
        "    Change login", "  ❯ Change login")
    pane.moves = {("menu_account_partial", "Down"): "partial_down"}
    v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()
    assert (v["needs_mac"], v["mac_why"], v["can_answer"], v["can_cancel"]) == (True, "unsure_partial", False, False)
    assert (v["phone"], v["can_keys"]) == ("keys", True)
    assert v["mac_say"] == "The app could not read this menu for sure. Use the keys below to answer it."
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": v["fingerprint"], "choice": 1}, headers=auth)
    assert r.status_code == 403 and r.json()["code"] == "needs_keys" and pane.keys == []
    for bad in ({"key": "F1"}, {"key": "C-c"}, {}, {"key": "down", "text": "x"}):
        assert c.post(f"/api/sessions/{SID}/keys", json={"fingerprint": v["fingerprint"], **bad}, headers=auth).status_code == 400
    r = c.post(f"/api/sessions/{SID}/keys", json={"fingerprint": "stale", "key": "down"}, headers=auth)
    assert r.status_code == 409 and pane.keys == []
    r = c.post(f"/api/sessions/{SID}/keys", json={"fingerprint": v["fingerprint"], "key": "down"}, headers=auth)
    assert r.status_code == 200 and r.json()["sent"] is True and pane.keys == ["Down"]
    assert [o["selected"] for o in r.json()["screen"]["options"]][:2] == [False, True]
    assert log_rows()[-1]["kind"] == "pane_keys" and log_rows()[-1]["key"] == "down"


def test_a_bare_esc_that_exits_the_agent_is_refused_unless_confirmed(menu):
    """Review fix, 2026-12-09: on the account menu ("Esc to exit") Esc means Exit Claude Code. The
    half-drawn menu has no footer yet but an "Exit ..." row: the same."""
    c, m, pane, auth, _ = menu
    assert c.get(f"/api/sessions/{SID}/screen", headers=auth).json()["esc_exits"] is True  # footer "Esc to exit"
    pane.name = "menu_account_partial"
    v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()
    assert (v["phone"], v["footer"], v["esc_exits"]) == ("keys", "", True)
    r = c.post(f"/api/sessions/{SID}/keys", json={"fingerprint": v["fingerprint"], "key": "escape"}, headers=auth)
    assert r.status_code == 409 and r.json()["code"] == "esc_exits" and pane.keys == []
    assert log_rows()[-1]["outcome"] == "esc_exits"
    r = c.post(f"/api/sessions/{SID}/keys", json={"fingerprint": v["fingerprint"], "key": "escape", "confirm": True}, headers=auth)
    assert r.status_code == 200 and pane.keys == ["Escape"]
    pane.name = "menu_copy_confirm"  # "Esc to cancel": Esc is a plain key
    assert c.get(f"/api/sessions/{SID}/screen", headers=auth).json()["esc_exits"] is False
    pane.name = "prompt_login_paste"  # a password prompt: Cancel is Esc, never refused
    assert c.get(f"/api/sessions/{SID}/screen", headers=auth).json()["esc_exits"] is False


def test_typed_keys_go_as_keystrokes_and_only_their_count_is_logged(menu):
    c, m, pane, auth, _ = menu
    pane.name = "menu_account_partial"
    typed = []

    async def send_literal(p, text):
        typed.append(text)
    pane.send_literal = send_literal
    f = fp(c, auth)
    r = c.post(f"/api/sessions/{SID}/keys", json={"fingerprint": f, "text": "zebra42"}, headers=auth)
    assert r.status_code == 200 and typed == ["zebra42"]
    row = log_rows()[-1]
    assert row["key"] == "text" and row["chars"] == 7 and "zebra42" not in ppm.ACTION_LOG.read_text()


def test_an_agent_never_presses_keys(menu, tmp_path, monkeypatch):
    c, m, pane, auth, _ = menu
    monkeypatch.setattr(ppm, "AGENT_KEY", tmp_path / "bridge-agent.key")
    agent = {"Authorization": f"Agent {ppm.agent_key()}"}
    v = c.get(f"/api/sessions/{SID}/screen?by=agent:helper", headers=agent).json()
    r = c.post(f"/api/sessions/{SID}/keys", json={"fingerprint": v["fingerprint"], "key": "down"}, headers=agent)
    assert r.status_code in (400, 401, 403) and pane.keys == []
    r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": v["fingerprint"], "choice": 2, "by": "agent:helper"},
               headers=agent)
    assert r.status_code == 403 and pane.keys == []


def test_the_card_never_names_an_agent_by_its_first_prompt(menu):
    c, m, pane, auth, _ = menu
    m._last_rows = [{"session_id": SID, "name": "[fleet] You have 1 unread fleet inbox message; they arrive",
                     "persona": "CoinBot"}]
    t = ppm.Target(SID, pane, PANE, m._last_rows[0]["name"], m.machine, True)
    assert ppm.proper_name(m, t) == "CoinBot"
    m._last_rows = [{"session_id": SID, "name": "[fleet] You have mail"}]
    assert ppm.proper_name(m, t) == "An agent"
    assert ppm.proper_name(m, ppm.Target(SID, pane, PANE, "FitBot", m.machine, True)) == "FitBot"


def test_an_agent_never_answers_the_account_menu(menu, tmp_path, monkeypatch):
    c, m, pane, auth, _ = menu
    monkeypatch.setattr(ppm, "AGENT_KEY", tmp_path / "bridge-agent.key")
    agent = {"Authorization": f"Agent {ppm.agent_key()}"}
    v = c.get(f"/api/sessions/{SID}/screen?by=agent:helper", headers=agent).json()
    for choice in (1, 3, 4):
        r = c.post(f"/api/sessions/{SID}/answer", json={"fingerprint": v["fingerprint"], "choice": choice, "by": "agent:helper"},
                   headers=agent)
        assert r.status_code == 403 and r.json()["code"] == "human_only"
    assert pane.keys == []


def test_the_plain_menu_setting_is_read_from_the_settings(menu):
    c, m, pane, auth, _ = menu
    from app.settings import SettingsStore
    SettingsStore(Path(m.config_dir) / "settings.json").put("global", {"menuCardPlain": True}, by="test")
    assert c.get(f"/api/sessions/{SID}/screen", headers=auth).json()["plain_menu"] is True


def test_the_pane_width_is_asked_once_and_kept(menu):
    c, m, pane, auth, _ = menu
    asked = []

    async def run(*args, **kw):
        asked.append(args)
        return 0, "80\n"
    pane._run = run
    ppm._WIDTHS.clear()
    for _ in range(3):
        c.get(f"/api/sessions/{SID}/screen", headers=auth)
    assert asked == [("display-message", "-p", "-t", PANE, "#{pane_width}")]


# -- a password or code from the phone (2026-12-09, step two) ---------------------------
SECRET = "miles2-Sx9!q"


class SecretPane(Pane):
    """The login paste prompt; the value arrives through send_secret (the stdin path's stand-in)."""

    def __init__(self):
        super().__init__("prompt_login_paste", {("prompt_login_paste", "Enter"): "idle_empty"})
        self.secrets = []
        self.shown = None  # a screen to show instead (an echoing terminal)

    def text(self):
        return self.shown if self.shown is not None else super().text()

    async def send_secret(self, pane, value):
        assert pane == PANE
        self.secrets.append(value)


@pytest.fixture
def secret_rig(rig, caplog):
    c, m, pane, auth, dev = rig
    p = SecretPane()
    m.tmux = p
    events = []
    m.taps.append(lambda sid, ev: events.append(ev))
    caplog.set_level(logging.DEBUG)
    ppm._SCRUB.clear()
    return c, m, p, auth, events, caplog


def _everything_written(m, tmp):
    """Every byte the bridge could have kept: the approvals log, files under the config and temp folders."""
    out = []
    for root in {Path(m.config_dir), Path(tmp), ppm.ACTION_LOG.parent}:
        for f in Path(root).rglob("*"):
            if f.is_file():
                try:
                    out.append(f.read_bytes())
                except OSError:
                    pass
    return b"\n".join(out)


def test_a_password_goes_straight_to_the_terminal_and_nowhere_else(secret_rig, tmp_path):
    c, m, pane, auth, events, caplog = secret_rig
    v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()
    assert (v["phone"], v["kind"]) == ("secret", "text") and v["prompt_key"]
    r = c.post(f"/api/sessions/{SID}/secret", json={"fingerprint": v["prompt_key"], "secret": SECRET}, headers=auth)
    assert r.status_code == 200 and r.json()["taken"] is True
    assert pane.secrets == [SECRET] and pane.keys == ["Enter"]
    # Nowhere: not the answer, a log line, an event, the approvals log, a file, or the scrub memory.
    assert SECRET not in r.text
    assert all(SECRET not in rec.getMessage() and SECRET not in repr(rec.args) for rec in caplog.records)
    assert SECRET not in json.dumps(events)
    assert SECRET.encode() not in _everything_written(m, tmp_path)
    assert SECRET not in repr(ppm._SCRUB)
    row = log_rows()[-1]
    assert (row["kind"], row["outcome"]) == ("pane_secret", "taken") and "chars" not in row


def test_an_echoed_password_is_masked_in_every_later_read(secret_rig):
    c, m, pane, auth, events, caplog = secret_rig
    v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()
    c.post(f"/api/sessions/{SID}/secret", json={"fingerprint": v["fingerprint"], "secret": SECRET}, headers=auth)
    pane.shown = cap("prompt_login_paste").replace("Paste code here if prompted >", f"Paste code here if prompted > {SECRET}\nPassword:")
    r = c.get(f"/api/sessions/{SID}/screen", headers=auth)
    assert SECRET not in r.text and "•" * len(SECRET) in r.text


def test_no_enter_when_claudes_input_box_took_the_paste_it_is_cleared_instead(secret_rig, tmp_path):
    """Review fix, 2026-12-09: the prompt went between the check and the paste, and the value landed
    in Claude's own input box. Enter would send it to the model: the box is cleared, "not sent"."""
    c, m, pane, auth, events, caplog = secret_rig
    v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()

    async def into_the_box(p, value):
        pane.secrets.append(value)
        pane.typed = [value]  # the pane now shows Claude's input box holding it
    pane.send_secret = into_the_box
    r = c.post(f"/api/sessions/{SID}/secret", json={"fingerprint": v["prompt_key"], "secret": SECRET}, headers=auth)
    out = r.json()
    assert r.status_code == 200 and (out["taken"], out["sent"], out["cleared"]) == (False, False, True)
    assert out["detail"].startswith("not sent")
    assert "Enter" not in pane.keys and pane.keys == ["C-u"] and pane.typed == []
    assert out["screen"]["state"] == "empty"
    assert SECRET not in r.text and SECRET not in json.dumps(events)
    assert all(SECRET not in rec.getMessage() and SECRET not in repr(rec.args) for rec in caplog.records)
    assert SECRET.encode() not in _everything_written(m, tmp_path)
    assert log_rows()[-1]["outcome"] == "not_sent"


def test_an_echoing_prompt_still_gets_its_enter(secret_rig):
    """A prompt that shows what was pasted after its ask line (masked here) is still that prompt."""
    c, m, pane, auth, events, caplog = secret_rig
    v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()
    echo = cap("prompt_login_paste").replace("Paste code here if prompted >", f"Paste code here if prompted > {SECRET}")

    async def echoes(p, value):
        pane.secrets.append(value)
        pane.shown = echo
    orig = pane.send_key

    async def send_key(p, key):
        pane.shown = None
        await orig(p, key)
    pane.send_secret, pane.send_key = echoes, send_key
    r = c.post(f"/api/sessions/{SID}/secret", json={"fingerprint": v["prompt_key"], "secret": SECRET}, headers=auth)
    assert r.status_code == 200 and r.json()["taken"] is True and pane.keys == ["Enter"]
    assert SECRET not in r.text
    # A different prompt under the paste (the screen moved on to something else): no Enter.
    ppm._SCRUB.clear()
    pane.name, pane.keys = "prompt_login_paste", []
    v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()

    async def gone(p, value):
        pane.shown = cap("idle_after_reply")
    pane.send_secret = gone
    r = c.post(f"/api/sessions/{SID}/secret", json={"fingerprint": v["prompt_key"], "secret": SECRET}, headers=auth)
    assert r.json()["sent"] is False and pane.keys == []


def test_a_password_is_refused_unless_his_phone_sends_it_to_that_prompt(secret_rig, tmp_path, monkeypatch):
    c, m, pane, auth, events, caplog = secret_rig
    v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()
    r = c.post(f"/api/sessions/{SID}/secret", json={"fingerprint": "stale", "secret": SECRET}, headers=auth)
    assert r.status_code == 409 and pane.secrets == []
    for bad in ("", "two\nlines", "x" * 1025):
        assert c.post(f"/api/sessions/{SID}/secret", json={"fingerprint": v["fingerprint"], "secret": bad},
                      headers=auth).status_code == 400
    assert c.post(f"/api/sessions/{SID}/secret", json={"fingerprint": v["fingerprint"], "secret": SECRET}).status_code == 401
    monkeypatch.setattr(ppm, "AGENT_KEY", tmp_path / "bridge-agent.key")
    agent = {"Authorization": f"Agent {ppm.agent_key()}"}
    r = c.post(f"/api/sessions/{SID}/secret", json={"fingerprint": v["fingerprint"], "secret": SECRET}, headers=agent)
    assert r.status_code in (400, 401, 403) and pane.secrets == []
    pane.name = "prompt_bash"  # not a password prompt
    f = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()["fingerprint"]
    r = c.post(f"/api/sessions/{SID}/secret", json={"fingerprint": f, "secret": SECRET}, headers=auth)
    assert r.status_code == 409 and pane.secrets == [] and pane.keys == []
    assert SECRET not in ppm.ACTION_LOG.read_text() and all(SECRET not in rec.getMessage() for rec in caplog.records)


def test_the_value_goes_through_stdin_never_an_argument(monkeypatch):
    """Local tmux and another Mac's tmux over ssh: the value is in no argv (a process list, an
    ssh command line), only on stdin."""
    seen = []

    class Proc:
        returncode = 0

        async def communicate(self, input=None):
            seen[-1]["stdin"] = input
            return b"", b""

    async def fake_exec(*argv, **kw):
        seen.append({"argv": [str(a) for a in argv], "stdin": None})
        return Proc()
    monkeypatch.setattr(asyncio, "create_subprocess_exec", fake_exec)
    from app.relay import Tmux
    from app.remote import RemoteTmux
    for tmux in (Tmux("tmux"), RemoteTmux("goldmac@goldmac")):
        seen.clear()
        t = ppm.Target(SID, tmux, PANE, "X", "m", True)
        asyncio.new_event_loop().run_until_complete(ppm._paste_secret(t, SECRET))
        assert any(s["stdin"] == SECRET.encode() for s in seen), seen
        assert all(SECRET not in " ".join(s["argv"]) for s in seen)
        assert any("paste-buffer" in " ".join(s["argv"]) and "-d" in " ".join(s["argv"]) for s in seen)  # buffer deleted


def test_the_login_link_is_offered_with_the_password_field(secret_rig):
    c, m, pane, auth, events, caplog = secret_rig
    v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()
    assert len(v["links"]) == 1 and v["links"][0].startswith("https://")
    assert ppm.links("\x1b]8;;https://claude.ai/oauth?x=1\x1b\\link\x1b]8;;\x1b\\") == ["https://claude.ai/oauth?x=1"]
    assert ppm.links("\x1b]8;;javascript:alert(1)\x07x\x1b]8;;\x07") == []


# -- review fixes, 2026-12-09 ---------------------------------------------------------------
def test_the_buffer_is_deleted_when_the_paste_times_out_or_is_cancelled(monkeypatch):
    """Finding 5a: a paste-buffer that timed out (or a cancel part way) left the named buffer, which
    holds the value, in tmux. It is always deleted now."""
    class Proc:
        returncode = 0

        async def communicate(self, input=None):
            return b"", b""

    async def fake_exec(*argv, **kw):
        return Proc()
    monkeypatch.setattr(asyncio, "create_subprocess_exec", fake_exec)
    from app.relay import Tmux
    for boom in (asyncio.TimeoutError, asyncio.CancelledError):
        ran = []

        class Slow(Tmux):
            async def _run(self, *args, timeout=5):
                ran.append(args)
                if args[0] == "paste-buffer":
                    raise boom()
                return 0, ""
        t = ppm.Target(SID, Slow("tmux"), PANE, "X", "m", True)
        with pytest.raises((ppm.Secretless, asyncio.CancelledError)):
            asyncio.new_event_loop().run_until_complete(ppm._paste_secret(t, SECRET))
        buf = next(a for a in ran if a[0] == "paste-buffer")[4]
        assert ("delete-buffer", "-b", buf) in ran, ran
    # Another Mac: the ssh that loads and pastes timed out; the buffer is deleted there too.
    from app.remote import RemoteTmux

    class SlowProc(Proc):
        async def communicate(self, input=None):
            raise asyncio.TimeoutError()

    async def slow_exec(*argv, **kw):
        return SlowProc()
    monkeypatch.setattr(asyncio, "create_subprocess_exec", slow_exec)

    async def no_reap(p, *a, **k):
        return None
    monkeypatch.setattr(ppm.procs_mod, "reap", no_reap)
    sshed = []

    async def ssh(target, script, timeout=10, deadline=None):
        sshed.append(script)
        return 0, ""
    monkeypatch.setattr(ppm.remote_mod, "ssh", ssh)
    t = ppm.Target(SID, RemoteTmux("goldmac@goldmac"), PANE, "X", "goldmac", False)
    with pytest.raises(ppm.Secretless):
        asyncio.new_event_loop().run_until_complete(ppm._paste_secret(t, SECRET))
    assert len(sshed) == 1 and "delete-buffer" in sshed[0] and SECRET not in sshed[0]


def test_the_fingerprint_is_made_from_the_masked_screen(secret_rig):
    """Finding 5b: the fingerprint agents see was a hash of the raw screen, echoed value and all."""
    c, m, pane, auth, events, caplog = secret_rig
    t = ppm.Target(SID, pane, PANE, "X", m.machine, True)
    ppm.remember_scrub(t, SECRET)
    echo = cap("prompt_login_paste").replace("Paste code here if prompted >", f"Paste code here if prompted > {SECRET}\nPassword:")
    pane.shown = echo
    v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()
    raw = ppm.pp.read(echo)
    assert v["fingerprint"] != raw["fingerprint"]
    assert v["fingerprint"] == ppm.pp.fingerprint("text", *v["lines"][-12:])
    assert SECRET not in json.dumps(v)
    assert c.get(f"/api/sessions/{SID}/screen", headers=auth).json()["fingerprint"] == v["fingerprint"]  # stable


def test_a_bad_secret_request_never_quotes_the_value(secret_rig):
    """Finding 5c: FastAPI's automatic 422 echoes the submitted body, the password with it."""
    c, m, pane, auth, events, caplog = secret_rig
    for body in ({"secret": SECRET}, {"fingerprint": 5, "secret": SECRET}, {"fingerprint": "x", "secret": {"v": SECRET}},
                 [SECRET], SECRET):
        r = c.post(f"/api/sessions/{SID}/secret", json=body, headers=auth)
        assert r.status_code == 422 and SECRET not in r.text, (body, r.text)
    r = c.post(f"/api/sessions/{SID}/secret", content=b'{"secret": "' + SECRET.encode() + b'", ', headers=auth)
    assert r.status_code == 422 and SECRET not in r.text
    assert pane.secrets == [] and pane.keys == []
    assert all(SECRET not in rec.getMessage() and SECRET not in repr(rec.args) for rec in caplog.records)


def test_the_mask_lasts_while_the_echo_is_still_on_screen():
    """Finding 5d: the mask lasted SCRUB_S from the paste; an echo still on screen after that showed
    again. Now each read that still finds it keeps it masked for SCRUB_S more."""
    ppm._SCRUB.clear()
    t = ppm.Target(SID, None, PANE, "X", "m", True)
    ppm.remember_scrub(t, SECRET, now=0.0)
    view = lambda: {"lines": [f"> {SECRET}"], "kind": "text", "state": "none"}  # noqa: E731
    for at in (ppm.SCRUB_S - 1, 2 * ppm.SCRUB_S - 2, 3 * ppm.SCRUB_S - 3):
        assert SECRET not in json.dumps(ppm.scrub(t, view(), now=at)), at
    # Gone from the screen: the mark ends SCRUB_S after it was last seen.
    assert ppm.scrub(t, {"lines": ["clear"], "kind": "text"}, now=3 * ppm.SCRUB_S)["lines"] == ["clear"]
    assert SECRET in json.dumps(ppm.scrub(t, view(), now=4 * ppm.SCRUB_S))
    assert not ppm._SCRUB


def test_menuwatch_reads_are_masked_too():
    from app import menuwatch as mw
    ppm._SCRUB.clear()
    ppm.remember_scrub(ppm.Target(SID, None, PANE, "X", "redmac", True), SECRET)
    v = mw._masked(ppm.pp.read(f"x\nPassword: {SECRET}\n"), "redmac", PANE)
    assert SECRET not in json.dumps(v)
    ppm._SCRUB.clear()


def test_the_operator_answers_its_hidden_agents_gate_and_no_one_else_does(rig, tmp_path, monkeypatch):
    """Nobody sees the fleet's hidden support agent, so the operator stands in for the owner at
    its terminal: it may answer a permission prompt there. Another agent may not, and the
    operator may not on an ordinary session (ported from the public repo, 4dd7f64)."""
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
    at its hidden support agent's other prompts, is refused here too. The owner's tap works
    (ported from the public repo, 04f57a6)."""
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
