"""Text left in an agent's input box never blocks it (Dec 17, L-299, F-021): one leftover rule
(submit ours, clear a copy, set aside anything else) for the delivery path and the unsent-text
pass, a prompt suggestion (dim ghost text) never read as text, and a person typing never robbed.
A fake tmux pane; no real pane, alert or inbox."""
import json
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402
import panesend as ps  # noqa: E402
from test_wake_pane import RULE, FakePane  # noqa: E402

SID = "sid-1"


class Pane(FakePane):
    """FakePane whose line-kill keys clear the box (as Claude Code's do); `typing` changes the
    box on every capture (a person at the keyboard); `dim` draws the box as a prompt suggestion."""

    def __init__(self, jsonl, box="", typing=False, dim=False, busy=False, **kw):
        super().__init__(jsonl, box=box, **kw)
        self.typing, self.dim, self.busy, self.reads = typing, dim, busy, 0

    def screen(self):
        self.reads += 1
        if self.typing:
            self.box = self.box + "x"
        box = f"\x1b[2m{self.box}\x1b[0m" if self.dim else self.box
        top = ["⏺ earlier reply", "", "✻ Pondering… (3s)" if self.busy else ""]
        return "\n".join(top + [RULE, "❯\xa0" + box, RULE, "  status"])

    def run(self, argv, **kw):
        args = argv[1:]
        if args[0] == "send-keys" and args[-1] in ("C-u", "C-k"):
            self.log.append(tuple(args))
            self.box = ""
            return subprocess.CompletedProcess(argv, 0, "", "")
        return super().run(argv, **kw)


@pytest.fixture
def rig(tmp_path, monkeypatch):
    jsonl = tmp_path / "s.jsonl"
    jsonl.write_text("")
    alerts, nudges = [], []
    monkeypatch.setattr(ps, "LOCK_DIR", tmp_path / "locks")
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "UNSENT_STATE", tmp_path / "unsent.json")
    monkeypatch.setattr(fleet, "UNSENT_REPORTED", tmp_path / "told.json")
    monkeypatch.setattr(fleet, "MESSAGES_LOG", tmp_path / "messages.jsonl")
    monkeypatch.setattr(fleet, "UNSENT_STILL_S", 0)
    monkeypatch.setattr(fleet, "_session_jsonl", lambda sid: jsonl)
    monkeypatch.setattr(fleet, "_personas", lambda: {SID: {"name": "Sketch2CNC", "pane": "%20"}})
    monkeypatch.setattr(fleet, "_verified_pane", lambda sid, e, *a, **k: ("%20", ""))
    monkeypatch.setattr(fleet, "_bridge_sent_rows", lambda sid: [])
    monkeypatch.setattr(fleet, "_session_name", lambda sid: "Sketch2CNC")
    monkeypatch.setattr(fleet, "_alert_owner", lambda msg, *a, **kw: alerts.append((msg, kw)))
    monkeypatch.setattr(fleet, "_inbox_stats", lambda sid: {"n": 1})
    monkeypatch.setattr(fleet, "_nudge_local", lambda sid: nudges.append(sid) or {"state": "delivered"})
    monkeypatch.setattr(fleet.time, "sleep", lambda s: None)

    def make(**kw):
        p = Pane(jsonl, **kw)
        monkeypatch.setattr(subprocess, "run", p.run)
        return p
    return make, jsonl, alerts, nudges, tmp_path


def log_rows(tmp_path):
    return [json.loads(x) for x in (tmp_path / "messages.jsonl").read_text().splitlines()]


def test_rule_table():
    assert ps.leftover_rule("[fleet] You have 1 unread fleet inbox message; ...", False, True) == "submit"
    assert ps.leftover_rule("check the build", True, False) == "submit"
    assert ps.leftover_rule("check the build", True, True) == "clear"
    assert ps.leftover_rule("check the build", False, True) == "clear"
    assert ps.leftover_rule("Hand it to Nora.", False, False) == "set_aside"


def test_a_prompt_suggestion_is_an_empty_box_for_every_reader(rig):
    make, *_ = rig
    make(box="Hand it to Nora.", dim=True)
    assert fleet._pane_ready("%20") == (True, "")
    out = fleet._unsent_pass(0)
    assert out == []  # nothing to resolve: nobody typed anything


def test_our_own_message_that_never_became_a_turn_is_submitted_and_verified(rig):
    make, jsonl, alerts, _, tmp = rig
    fleet._note_fleet_typed(SID, "[fleet · from cron] run the tests")
    p = make(box="[fleet · from cron] run the tests", eat=1)  # the first Enter is eaten
    out = fleet._unsent_pass(0)
    assert out[0]["rule"] == "submit" and out[0]["outcome"] == "sent" and out[0]["presses"] == 2
    assert p.box == "" and "run the tests" in jsonl.read_text()
    assert alerts == [] and log_rows(tmp)[-1]["rule"] == "submit"


def test_a_copy_of_a_delivered_turn_is_cleared_never_sent_again(rig):
    make, jsonl, alerts, nudges, tmp = rig
    jsonl.write_text(json.dumps({"type": "user", "message": {"content": "please check the build"}}) + "\n")
    fleet._note_fleet_typed(SID, "please check the build")
    p = make(box="please check the build")
    out = fleet._unsent_pass(0)
    assert out[0]["rule"] == "clear" and out[0]["outcome"] == "cleared"
    assert p.enters == 0 and p.box == "" and alerts == []
    assert nudges == [SID]  # what was queued for it goes now
    assert not (tmp / "set-aside.jsonl").exists()


def test_unknown_text_is_set_aside_cleared_and_told_once_never_sent(rig):
    make, jsonl, alerts, nudges, tmp = rig
    p = make(box="Hand it to Nora.")
    out = fleet._unsent_pass(0)
    assert out[0]["rule"] == "set_aside" and out[0]["outcome"] == "cleared"
    assert p.enters == 0 and p.box == "" and jsonl.read_text() == ""
    saved = ps.set_aside_rows(tmp / "set-aside.jsonl")
    assert [(r["sid"], r["pane"], r["text"]) for r in saved] == [(SID, "%20", "Hand it to Nora.")]
    assert len(alerts) == 1 and "Hand it to Nora." in alerts[0][0] and saved[0]["id"] in alerts[0][0]
    assert alerts[0][1].get("priority") == 1 and alerts[0][1].get("sid") == SID
    assert nudges == [SID]
    fleet._unsent_pass(0)
    assert len(alerts) == 1  # told once


def test_a_person_typing_is_left_alone(rig):
    make, *_, alerts, nudges, tmp = rig
    p = make(box="I am still wri", typing=True)
    assert fleet._unsent_pass(0) == []
    assert p.enters == 0 and not any(x[-1] in ("C-u", "C-k") for x in p.log)
    assert not (tmp / "set-aside.jsonl").exists() and alerts == []


def test_text_younger_than_the_wait_is_left_then_resolved_when_it_held_still(rig, monkeypatch):
    make, *_, alerts, nudges, tmp = rig
    p = make(box="half a thought")
    assert fleet._unsent_pass() == [] and p.box == "half a thought"  # first seen now
    state = json.loads((tmp / "unsent.json").read_text())
    state[SID]["first"] -= 61
    (tmp / "unsent.json").write_text(json.dumps(state))
    assert fleet._unsent_pass()[0]["rule"] == "set_aside"


def test_a_busy_session_is_never_touched(rig):
    make, *_ = rig
    p = make(box="queued while it works", busy=True)
    assert fleet._unsent_pass(0) == [] and p.box == "queued while it works"


def test_the_delivery_path_sets_unknown_text_aside_before_clearing_it(rig):
    make, jsonl, alerts, _, tmp = rig
    p = make(box="half a thought")
    r = fleet._type_into_pane("%20", "[fleet] new note", SID)
    assert r["state"] == "delivered" and "new note" in jsonl.read_text()
    assert [x["text"] for x in ps.set_aside_rows(tmp / "set-aside.jsonl")] == ["half a thought"]


def test_the_delivery_path_waits_on_a_person_typing(rig):
    make, *_, tmp = rig
    p = make(box="I am still wri", typing=True)
    r = fleet._type_into_pane("%20", "[fleet] new note", SID, ready_wait=0)
    assert r == {"state": "not_ready", "why": "someone is typing in its box"}
    assert not (tmp / "set-aside.jsonl").exists()
