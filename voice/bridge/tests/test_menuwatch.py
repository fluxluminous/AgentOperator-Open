"""menuwatch: a session at a menu that fires no hook (the account menu, 2026-12-09) needs him.
Real pane captures (fleet/tests/fixtures/panes); a fake tmux and a fake ssh; nothing pressed."""

import asyncio
import re
from pathlib import Path

from app import menuwatch as mw
from app import paneprompts as ppm

FIX = Path(__file__).resolve().parents[3] / "fleet" / "tests" / "fixtures" / "panes"


def cap(name):
    return (FIX / f"{name}.txt").read_text()


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


class Tmux:
    def __init__(self, screens):
        self.screens = screens
        self.keys = []

    async def capture(self, pane):
        return self.screens[pane]

    async def send_key(self, pane, key):  # never called: the watch only reads
        self.keys.append(key)


class Mgr:
    def __init__(self, rows, tmux, remote_index=None):
        self.machine = "redmac"
        self._last_rows = rows
        self.tmux = tmux
        self.remote_index = remote_index or {}
        self.events = []

    def broadcast_all(self, ev):
        self.events.append(ev)


def row(sid, state="idle", machine="redmac", pane="%1"):
    return {"session_id": sid, "state": state, "live": True, "mode": "relay", "pane": pane, "machine": machine}


def run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


def test_an_idle_row_at_the_account_menu_needs_him_once():
    clock = Clock()
    w = mw.MenuWatch(now=clock)
    rows = [row("a", pane="%1"), row("b", pane="%2"), row("c", state="working", pane="%3")]
    tmux = Tmux({"%1": cap("menu_account"), "%2": cap("idle_empty"), "%3": cap("menu_account")})
    m = Mgr(rows, tmux)
    assert run(mw.sweep(m, w, ppm.pp.read, None)) == ["a"]
    assert set(w.seen) == {"a"}  # the working one is not read at all; the idle box asks nothing
    fresh = [dict(r) for r in rows]
    w.apply(fresh)
    a = fresh[0]
    assert (a["state"], a["need"], a["need_at"], a["menu_waiting"]) == (
        "needs_attention", "This agent was started under a different Claude account", 1000.0, True)
    assert fresh[1]["state"] == "idle" and fresh[2]["state"] == "working"
    # The same menu on the next sweep: not new, and its time stays (announced once).
    clock.t += 20
    m._last_rows = fresh
    assert run(mw.sweep(m, w, ppm.pp.read, None)) == []
    again = [dict(r, state="idle") for r in rows]
    w.apply(again)
    assert again[0]["need_at"] == 1000.0
    assert tmux.keys == []


def test_answered_or_stale_the_row_is_left_as_its_hooks_say():
    clock = Clock()
    w = mw.MenuWatch(now=clock)
    tmux = Tmux({"%1": cap("menu_account")})
    m = Mgr([row("a")], tmux)
    run(mw.sweep(m, w, ppm.pp.read, None))
    tmux.screens["%1"] = cap("idle_empty")
    m._last_rows = [dict(row("a"), state="needs_attention", menu_waiting=True)]
    run(mw.sweep(m, w, ppm.pp.read, None))
    assert "a" not in w.seen
    rows = [row("a")]
    w.apply(rows)
    assert rows[0]["state"] == "idle"
    # A read too old is not trusted.
    tmux.screens["%1"] = cap("menu_account")
    m._last_rows = [row("a")]
    run(mw.sweep(m, w, ppm.pp.read, None))
    clock.t += mw.FRESH_S + 1
    rows = [row("a")]
    w.apply(rows)
    assert rows[0]["state"] == "idle"


def test_another_macs_panes_are_read_in_one_ssh():
    calls = []

    async def ssh(target, script, timeout=10):
        calls.append((target, script))
        tok = re.search(r"@@AOPANE-\w+", script).group(0)
        return 0, f"{tok} %0\n{cap('menu_account')}\n{tok} %4\n{cap('idle_empty')}\n"
    rows = [row("x", machine="goldmac", pane="%0"), row("y", machine="goldmac", pane="%4")]
    idx = {"x": {"target": "goldmac@goldmac", "pane": "%0"}, "y": {"target": "goldmac@goldmac", "pane": "%4"}}
    m = Mgr(rows, Tmux({}), idx)
    w = mw.MenuWatch(now=Clock())
    assert run(mw.sweep(m, w, ppm.pp.read, ssh)) == ["x"]
    assert len(calls) == 1 and calls[0][0] == "goldmac@goldmac"
    assert "send-keys" not in calls[0][1] and calls[0][1].count("capture-pane") == 2


def test_a_password_prompt_counts_and_a_busy_screen_does_not():
    for name, asks in (("prompt_login_paste", True), ("prompt_bash", True), ("busy", False), ("idle_after_reply", False)):
        assert mw.asking(ppm.pp.read(cap(name))) is asks, name
    assert mw.need_words(ppm.pp.read(cap("prompt_login_paste"))) == "Its terminal asks for a password or code"


def test_a_password_prompt_whose_screen_scrolls_is_announced_once():
    """Review fix, 2026-12-09: the key is the prompt's own (prompt_key), not the screen fingerprint,
    which for a password prompt is its last 12 lines and moves with any output above it."""
    clock = Clock()
    w = mw.MenuWatch(now=clock)
    first = cap("prompt_login_paste").rstrip("\n")
    tmux = Tmux({"%1": first})
    m = Mgr([row("a")], tmux)
    assert run(mw.sweep(m, w, ppm.pp.read, None)) == ["a"]
    moved = "\n".join([first.split("Paste code here")[0].rstrip("\n")] + ["new output line %d" % i for i in range(5)]
                      + ["Paste code here if prompted >"])
    assert ppm.pp.read(moved)["fingerprint"] != ppm.pp.read(first)["fingerprint"]  # the screen moved
    assert mw.asking(ppm.pp.read(moved))
    tmux.screens["%1"] = moved
    clock.t += 20
    assert run(mw.sweep(m, w, ppm.pp.read, None)) == []  # the same prompt: not new
    assert w.seen["a"]["at"] == 1000.0
    tmux.screens["%1"] = moved.replace("Paste code here if prompted >", "Enter passphrase for key '/x/id':")
    clock.t += 20
    assert run(mw.sweep(m, w, ppm.pp.read, None)) == ["a"]  # another prompt: new


UNREAD = "\n".join(["Some Claude Code view with no input box", "", "  scroll with the arrows",
                    "  more lines that keep changing 1"])


def test_a_screen_it_cannot_read_needs_him_while_a_message_of_his_waits_behind_it():
    """Dec 12, FitBot: from 5:05 PM its pane showed neither an input box nor a readable menu.
    His sends were held behind it for a day and its row never said it needed him, so no round stop
    and no blocked line. Now, while a message of his is held there (delivery code "menu"), the
    unreadable screen counts as a question (the card shows its generic "is asking something"),
    working or idle, announced once while its lines move on. Nothing is pressed."""
    import types
    clock = Clock()
    w = mw.MenuWatch(now=clock)
    rows = [row("h", state="working", pane="%26"), row("q", pane="%27")]
    tmux = Tmux({"%26": UNREAD, "%27": UNREAD})
    m = Mgr(rows, tmux)
    v = ppm.pp.read(UNREAD)
    assert v["state"] == "none" and not mw.asking(v)  # the reader cannot name it
    assert run(mw.sweep(m, w, ppm.pp.read, None)) == []  # no message waits: left alone
    m.delivery = types.SimpleNamespace(pending=lambda: [{"sid": "h", "code": "menu"}, {"sid": "q", "code": None}])
    assert run(mw.sweep(m, w, ppm.pp.read, None)) == ["h"]
    fresh = [dict(r) for r in rows]
    w.apply(fresh)
    assert (fresh[0]["state"], fresh[0]["need"], fresh[0]["need_at"]) == ("needs_attention", "Its terminal is showing a menu", 1000.0)
    assert fresh[1]["state"] == "idle"
    clock.t += 20
    tmux.screens["%26"] = UNREAD.replace("1", "2")  # its lines move on: the same stop
    assert run(mw.sweep(m, w, ppm.pp.read, None)) == []
    m.delivery = types.SimpleNamespace(pending=lambda: [])  # delivered: back to its hooks
    run(mw.sweep(m, w, ppm.pp.read, None))
    assert "h" not in w.seen and tmux.keys == []


def test_the_same_menu_back_after_a_missed_pass_keeps_its_first_time():
    # Dec 15 (SproutBot, "is blocked and needs your help" again and again): the bridge log had the
    # same unanswered account menu "new" 17 times in five hours, and eight sessions at once at
    # 6:12 PM, each with a new need_at. A row out of one sweep, or one read without the menu, must
    # not make the same prompt a new block.
    clock = Clock()
    w = mw.MenuWatch(now=clock)
    tmux = Tmux({"%1": cap("menu_account")})
    m = Mgr([row("a")], tmux)
    assert run(mw.sweep(m, w, ppm.pp.read, None)) == ["a"]
    clock.t += 20
    m._last_rows = []  # one roster pass without the row (a Mac that missed a poll, a state flicker)
    run(mw.sweep(m, w, ppm.pp.read, None))
    assert "a" not in w.seen
    clock.t += 20
    m._last_rows = [row("a")]
    assert run(mw.sweep(m, w, ppm.pp.read, None)) == []  # not news
    rows = [row("a")]
    w.apply(rows)
    assert rows[0]["need_at"] == 1000.0
    # One read without the menu, then the menu again: still the same block.
    tmux.screens["%1"] = cap("idle_empty")
    clock.t += 20
    run(mw.sweep(m, w, ppm.pp.read, None))
    tmux.screens["%1"] = cap("menu_account")
    clock.t += 20
    assert run(mw.sweep(m, w, ppm.pp.read, None)) == []
    rows = [row("a")]
    w.apply(rows)
    assert rows[0]["need_at"] == 1000.0


def test_after_his_answer_or_a_long_time_the_same_menu_is_new():
    clock = Clock()
    w = mw.MenuWatch(now=clock)
    tmux = Tmux({"%1": cap("menu_account")})
    m = Mgr([row("a")], tmux)
    run(mw.sweep(m, w, ppm.pp.read, None))
    w.answered("a")  # his answer on the card (paneprompts answer and keys routes)
    clock.t += 20
    assert run(mw.sweep(m, w, ppm.pp.read, None)) == ["a"]  # it blocked again: new
    rows = [row("a")]
    w.apply(rows)
    assert rows[0]["need_at"] == 1020.0
    # Gone longer than REMEMBER_S, unanswered: a new block (one reminder after a long time).
    m._last_rows = []
    run(mw.sweep(m, w, ppm.pp.read, None))
    clock.t += mw.REMEMBER_S + 1
    m._last_rows = [row("a")]
    assert run(mw.sweep(m, w, ppm.pp.read, None)) == ["a"]


def test_an_answer_through_the_card_route_tells_the_watch():
    w = mw.MenuWatch()
    w.seen["a"] = {"fp": "k", "at": 1.0, "checked": 1.0, "need": ""}

    class M:
        def __init__(self):
            self.menu_watch = w
            self.sent = []

        def broadcast(self, sid, ev):
            self.sent.append(ev)

    mm = M()
    ppm._notify(mm, "a", "answered")
    assert "a" not in w.seen and "a" not in w.gone
    assert mm.sent and mm.sent[0]["event"] == "answered"


def test_a_session_stopped_at_a_startup_screen_is_read_and_needs_him():
    """Dec 15, 10:42 PM: TideOS sat at the development channels warning after a restart; its row was a
    starting row (not live, no hook state), so the watch never read it and no card reached him."""
    clock = Clock()
    w = mw.MenuWatch(now=clock)
    start = {"session_id": "f", "live": False, "mode": "relay", "pane": "%7", "machine": "redmac",
             "starting": {"since": 900, "what": "", "ended": False}}
    ended = {"session_id": "g", "live": False, "mode": None, "pane": None, "machine": "redmac",
             "starting": {"since": 900, "what": "", "ended": True}}
    tmux = Tmux({"%7": cap("prompt_dev_channels")})
    m = Mgr([start, ended], tmux)
    assert run(mw.sweep(m, w, ppm.pp.read, None)) == ["f"]
    rows = [dict(start), dict(ended)]
    w.apply(rows)
    assert rows[0]["state"] == "needs_attention" and rows[0]["need_at"] == 1000.0 and rows[0]["menu_waiting"]
    assert "state" not in rows[1]
    assert tmux.keys == []
