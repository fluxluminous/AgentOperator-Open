"""fleet.py typing into a Claude Code pane (_type_into_pane, _wake_pane): one bracketed
paste, Enter retried only while our words sit in the box, never typed over other text,
stuck messages alerted, later ones waiting in the inbox. A fake tmux; no real pane, no
real alert, no real inbox."""
import json
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402
import panesend as ps  # noqa: E402

RULE = "─" * 40
ACCOUNT_MENU = (Path(__file__).resolve().parent / "fixtures" / "panes" / "menu_account.txt").read_text()


class FakePane:
    """A Claude Code pane: a paste lands in the box, Enter submits it (unless eaten) and
    appends a user record to the transcript."""

    def __init__(self, jsonl: Path, box: str = "", eat: int = 0, menu: bool = False,
                 account_on_enter: bool = False):
        self.jsonl = jsonl
        self.box = box
        self.eat = eat
        self.menu = menu
        self.account_on_enter = account_on_enter  # Claude's "belongs to another account" menu opens
        self.account = False
        self.enters = 0
        self.buffers = {}
        self.log = []

    def screen(self):
        if self.account:
            return ACCOUNT_MENU
        if self.menu:
            return "\n".join([RULE, " Do you want to proceed?", " ❯ 1. Yes", "   2. No"])
        return "\n".join(["⏺ earlier reply", "", RULE, "❯ " + self.box, RULE, "  status"])

    def run(self, argv, **kw):
        args = argv[1:]
        self.log.append(tuple(args) if args[0] != "set-buffer" else ("set-buffer", args[-1]))
        out = ""
        if args[0] == "capture-pane":
            out = self.screen()
        elif args[0] == "set-buffer":
            self.buffers[args[2]] = args[-1]
        elif args[0] == "paste-buffer":
            self.box += self.buffers.pop(args[args.index("-b") + 1])
        elif args[0] == "send-keys" and args[-1] == "Enter":
            self.enters += 1
            if self.account:
                self.log.append(("ENTER_ON_ACCOUNT_MENU",))  # would pick "Exit Claude Code"
            elif self.account_on_enter and self.box:
                self.account = True
            elif self.eat:
                self.eat -= 1
            elif self.box and not self.menu:
                with self.jsonl.open("a") as f:
                    f.write(json.dumps({"type": "user", "message": {"content": self.box}}) + "\n")
                self.box = ""
        return subprocess.CompletedProcess(argv, 0, out, "")

    def pastes(self):
        return [x[1] for x in self.log if x[0] == "set-buffer"]


@pytest.fixture
def rig(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")  # the owner's name comes from settings
    jsonl = tmp_path / "s.jsonl"
    jsonl.write_text("")
    alerts, inbox, pending = [], [], {}
    monkeypatch.setattr(ps, "LOCK_DIR", tmp_path / "locks")
    monkeypatch.setattr(ps, "RETRY_AT", (0.5, 1.0))
    monkeypatch.setattr(ps, "STUCK_AFTER", 1.6)
    monkeypatch.setattr(ps, "NOT_SUBMITTED_AT", 0.8)
    monkeypatch.setattr(ps, "NOT_SEEN_AFTER", 2.0)
    monkeypatch.setattr(fleet, "_session_jsonl", lambda sid: jsonl)
    monkeypatch.setattr(fleet, "_alert_owner", lambda msg, *a, **kw: alerts.append(msg))
    monkeypatch.setattr(fleet, "_inbox_and_notify",
                        lambda sid, m, s, why, *a: inbox.append((sid, m, why)) or {"mode": "inbox", "why": why})
    monkeypatch.setattr(fleet, "_edit_pending", lambda f: f(pending))
    monkeypatch.setattr(fleet, "WAKE_STUCK_STATE", tmp_path / "wake-stuck.json")

    def make(**kw):
        p = FakePane(jsonl, **kw)
        monkeypatch.setattr(subprocess, "run", p.run)
        return p
    return make, alerts, inbox, pending


def wake(text="hello from cron"):
    return fleet._wake_pane("sid-1", {"name": "FitBot", "pane": "%4"}, "%4",
                            f"[fleet · from cron] {text}", text, "cron")


def test_delivered_is_confirmed_and_typed_once(rig):
    make, alerts, inbox, _ = rig
    p = make()
    r = wake()
    assert r["mode"] == "tmux" and r["delivered"] is True
    assert p.pastes() == ["[fleet · from cron] hello from cron"] and p.box == ""
    assert alerts == [] and inbox == []


def test_long_text_goes_in_whole(rig):
    make, *_ = rig
    p = make()
    long = "word " * 600  # 3000 chars: send-keys -l lost the first 1022 of these
    wake(long)
    assert p.pastes() == ["[fleet · from cron] " + " ".join(long.split())]
    assert not any(x[0] == "send-keys" and "-l" in x for x in p.log)


def test_eaten_enter_is_pressed_again(rig):
    make, alerts, *_ = rig
    p = make(eat=1)
    r = wake()
    assert r["delivered"] is True and p.box == "" and alerts == []
    assert len(p.pastes()) == 1


def test_stuck_is_left_in_the_box_and_owner_is_alerted(rig):
    make, alerts, inbox, _ = rig
    p = make(eat=99)
    r = wake()
    assert r["mode"] == "tmux" and r["delivered"] is False and r["stuck"] is True
    assert p.box == "[fleet · from cron] hello from cron"  # never cleared, never retyped
    assert len(p.pastes()) == 1
    assert len(alerts) == 1 and "Press Enter" in alerts[0]  # an owner's fleet keeps its words
    assert r["note"] == "typed but not submitted; left in the box, Casey alerted"
    # the next wake does not type on top of it: it waits in the inbox, with a nudge queued
    r2 = wake("second")
    assert r2["mode"] == "inbox" and "unsent text" in r2["why"]
    assert len(p.pastes()) == 1 and inbox[-1][1] == "second"


def test_leftover_text_gets_only_the_clear_keys_and_never_a_paste_on_top(rig):
    # Dec 15 reversal (F-021): text that is not ours is cleared (here the fake box ignores the
    # keys, so after the tries it falls back to the inbox); never pasted over, never sent.
    make, alerts, inbox, pending = rig
    p = make(box="half a thought")
    r = wake()
    assert r["mode"] == "inbox" and p.box == "half a thought"
    keys = [x for x in p.log if x[0] == "send-keys"]
    assert p.pastes() == [] and keys and all(("C-u" in x) or ("C-k" in x) for x in keys)
    assert "sid-1" in pending  # the inbox nudge types it once the box is clear


def test_menu_is_never_typed_into(rig):
    make, alerts, inbox, _ = rig
    p = make(menu=True)
    r = wake()
    assert r["mode"] == "inbox" and "menu" in r["why"] and p.pastes() == []


def test_two_wakers_at_the_same_minute_are_serialized(rig, tmp_path):
    """11:00 FitBot: two launchd jobs woke the same pane at once and their texts merged
    into one prompt. With the pane lock the second waits for the first, then sees a clear
    box and types its own."""
    make, *_ = rig
    p = make()
    held = ps.lock_acquire("%4", 1, tmp_path / "locks")
    r = fleet._type_into_pane("%4", "blocked", "sid-1", lock_wait=0.3)
    assert r == {"state": "not_ready", "why": "another message is being typed into this pane"}
    ps.lock_release(held)
    assert fleet._type_into_pane("%4", "now free", "sid-1")["state"] == "delivered"


# ---- Dec 9, 2026: the account menu, and one alert per stuck session (L-207)
def test_a_wake_that_opens_the_account_menu_never_alerts_and_never_presses_again(rig):
    """After an account change, a submit into a session started under the old account opens
    "This session belongs to another account", whose default is Exit Claude Code. The wake
    alerted "Press Enter there" (that Enter would end the session). Now: no alert (the menu is
    its own Needs you card) and no Enter once it is open."""
    make, alerts, inbox, _ = rig
    p = make(account_on_enter=True)
    r = wake()
    assert r["stuck"] is True and r["note"] == ("the submit opened Claude's account menu; it is Casey's, "
                                              "on its Needs you card, and nothing more is typed there")
    assert alerts == []
    assert ("ENTER_ON_ACCOUNT_MENU",) not in p.log and p.enters == 1


def test_a_stuck_wake_alerts_once_per_session_until_one_lands(rig):
    make, alerts, inbox, _ = rig
    p = make(eat=99)
    wake()
    p.box = ""  # cleared by hand; the next wake sticks again
    r = wake("second")
    assert len(alerts) == 1 and r["note"] == "typed but not submitted; Casey was already told about this session"
    p.eat, p.box = 0, ""
    assert wake("third")["delivered"] is True  # one landed: the next stuck one may tell him again
    p.eat = 99
    wake("fourth")
    assert len(alerts) == 2


def test_wake_state_names_the_account_menu(monkeypatch):
    monkeypatch.setattr(subprocess, "run",
                        lambda argv, **kw: subprocess.CompletedProcess(argv, 0, ACCOUNT_MENU, ""))
    state, why = fleet._pane_wake_state("%9")
    assert state == "account_menu" and "Needs you card" in why


def test_stuck_alert_on_a_stock_install_sends_no_one_to_a_terminal(rig, monkeypatch):
    import fleet
    monkeypatch.setattr(fleet, "_stock_operator", lambda: True)
    make, alerts, *_ = rig
    make(eat=99)
    wake()
    assert len(alerts) == 1 and "Tap Send it on FitBot's card" in alerts[0] and "terminal" not in alerts[0]
