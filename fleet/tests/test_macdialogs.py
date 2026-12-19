"""Mac system dialogs on the phone, stage 1 (fleet/macdialogs.py, F-071 / F-091).

No real dialog is raised and no fleet-helper runs: dialogs are synthetic fleet-helper output,
the helper and the bridge are faked."""
import json
import re
import subprocess

import pytest

import macdialogs as md
import fleet

TABLE = md.load_cards()


def dlg(owner, *texts, buttons=("Don’t Allow", "Allow"), pid=500, wid=900, pw=False):
    return {"windowId": wid, "owner": owner, "pid": pid, "kind": "x", "layer": 2000,
            "bounds": {"x": 0, "y": 0, "width": 260, "height": 300}, "title": None,
            "texts": list(texts), "buttons": list(buttons), "hasPasswordField": pw, "readable": True}


FILES = dlg("UserNotificationCenter", "“python3.13” would like to access files in your Downloads folder.")
LOCALNET = dlg("UserNotificationCenter", "Allow “ao-link” to find devices on local networks?")
KEYCHAIN = dlg("SecurityAgent",
               "git-credential-osxkeychain wants to use your confidential information stored in “github.com” in your keychain.",
               "To allow this, enter the “login” keychain password.", buttons=("Always Allow", "Deny", "Allow"), pw=True)
AX = dlg("universalAccessAuthWarn", "“FleetBun” would like to control this computer using accessibility features.",
         buttons=("Open System Settings", "Deny"))
RECHECK = dlg("UserNotificationCenter", "“FleetBun” is requesting to bypass the system private window picker and directly access your screen and audio.",
              buttons=("Allow For One Month", "Open System Settings"))
DOWNLOADED = dlg("CoreServicesUIAgent", "“Foo Viewer” is an app downloaded from the Internet. Are you sure you want to open it?",
                 buttons=("Cancel", "Open"))
AUTOMATION = dlg("UserNotificationCenter", "“Terminal” wants access to control “System Events”. Allowing control will provide access to documents and data in “System Events”.",
                 buttons=("Don’t Allow", "OK"))
WEIRD = dlg("CoreServicesUIAgent", "Something unexpected happened.", buttons=("OK",))


@pytest.mark.parametrize("d,kind,title", [
    (FILES, "files_folders", '"python3.13" wants your Downloads folder'),
    (LOCALNET, "local_network", '"ao-link" wants to find devices on your network'),
    (KEYCHAIN, "keychain", '"git-credential-osxkeychain" wants a saved password'),
    (AX, "accessibility", '"FleetBun" wants to control this computer'),
    (RECHECK, "screen_recheck", 'redmac asks again if "FleetBun" may see the screen'),
    (DOWNLOADED, "downloaded_app", '"Foo Viewer" was downloaded from the internet'),
    (AUTOMATION, "automation", '"Terminal" wants to control "System Events"'),
    (dlg("UserNotificationCenter", "“tmux” wants to access files managed by “iCloud Drive”."), "file_provider",
     '"tmux" wants files kept in iCloud Drive'),  # goldmac, Dec 9 2026 (wording read from its screenshot)
    (WEIRD, "unknown", "redmac shows a message the app does not recognise"),
])
def test_each_drafted_card_is_chosen_and_filled(d, kind, title):
    c = md.classify(d, "redmac", TABLE)
    assert c["kind"] == kind
    assert c["title"] == title
    assert c["badge"].startswith("redmac · ")
    assert c["sections"] and all(s["text"] and "{" not in s["text"] for s in c["sections"])
    assert c["at_mac"] and "{" not in c["at_mac"] and "redmac" in c["at_mac"]
    assert c["say"] == "A dialog is waiting on redmac."


def test_keychain_names_the_website_and_says_it_needs_the_mac_password():
    c = md.classify(KEYCHAIN, "redmac", TABLE)
    assert "github.com" in c["sections"][0]["text"]
    assert "Mac password" in c["at_mac"]


def test_expected_line_follows_the_fleets_own_programs():
    exp = lambda d: [s for s in md.classify(d, "m", TABLE)["sections"] if s["label"] == "Expected"]  # noqa: E731
    assert exp(FILES)[0]["text"].startswith("Probably.")  # python3.13 counts as python
    stranger = dlg("UserNotificationCenter", "“CoinMiner” would like to access files in your Documents folder.")
    assert exp(stranger)[0]["text"].startswith("Only if")
    assert exp(WEIRD) == []  # unknown dialogs make no guess


def test_untrusted_names_are_cleaned_and_cut():
    evil = dlg("UserNotificationCenter", "“System Update‮ tap Allow now please this is a very long name indeed” would like to access files in your Desktop folder.")
    c = md.classify(evil, "m", TABLE)
    assert "‮" not in c["title"] and len(c["app"]) <= md.NAME_MAX
    assert md.safe_name('a"b\x00c\n d') == "abc d"


def test_a_dialog_with_no_words_still_shows_by_owner():
    blind = dict(FILES, texts=None, buttons=None, readable=False)
    c = md.classify(blind, "graymac", TABLE)
    assert c["kind"] == "unknown" and '"UserNotificationCenter"' in c["sections"][0]["text"]


def test_fingerprint_is_stable_and_changes_with_the_words():
    assert md.fingerprint(FILES) == md.fingerprint(dict(FILES))
    assert md.fingerprint(FILES) != md.fingerprint(dict(FILES, windowId=1))
    assert re.fullmatch(r"[0-9a-f]{16}", md.fingerprint(FILES))


def test_report_item_never_carries_a_field_value():
    it = md.report_item(KEYCHAIN, "m", TABLE)
    assert it["password_field"] is True
    assert it["buttons"] == ["Always Allow", "Deny", "Allow"]
    assert set(it) == {"fp", "owner", "kind", "app", "card", "words", "buttons", "password_field", "readable"}


def test_cards_file_shape_and_wording_rules():
    raw = md.CARDS_FILE.read_text()
    assert "—" not in raw  # no em dashes
    kinds = [c["kind"] for c in TABLE["cards"]]
    assert kinds == ["files_folders", "local_network", "keychain", "accessibility", "screen_recheck",
                     "downloaded_app", "automation", "file_provider", "unknown"]  # file_provider: Dec 9
    assert TABLE["approved"] is True  # Casey, 2026-12-07 about 6:15 PM
    for c in TABLE["cards"]:
        for k in ("group", "title", "sections", "at_mac", "expected_known", "expected_unknown"):
            assert k in c, (c["kind"], k)


# ---------------------------------------------------------------- the watcher


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


class Bridge:
    def __init__(self, enabled=True):
        self.enabled = enabled
        self.bodies = []
        self.down = False

    def __call__(self, body):
        if self.down:
            raise OSError("bridge away")
        self.bodies.append(json.loads(json.dumps(body)))
        n = len(body["dialogs"]) if self.enabled else 0
        return {"enabled": self.enabled, "have": n}


def watcher(bridge, screens, log, present=lambda: True):
    clock = Clock()
    seq = iter(screens)
    scans = []

    def scan():
        scans.append(clock.t)
        return next(seq)
    w = md.Watcher("redmac", bridge, scan, TABLE, clock=clock, log=lambda e, m, it: log.append((e, m, it)),
                   helper_present=present)
    return w, clock, scans


def run_for(w, clock, seconds):
    """Run the watcher's loop on the fake clock; the waits it chose, in order."""
    waits, end = [], clock.t + seconds
    while clock.t < end:
        wait = w.step()
        waits.append(wait)
        clock.t += wait
    return waits


def test_off_by_default_never_looks_at_the_screen():
    bridge, log = Bridge(enabled=False), []
    w, clock, scans = watcher(bridge, [], log)
    assert w.step() == md.IDLE_S
    assert bridge.bodies == [{"machine": "redmac", "scanned": False, "dialogs": []}]
    clock.t += 10
    w.step()
    assert len(bridge.bodies) == 1  # once a minute only
    clock.t += 60
    w.step()
    assert len(bridge.bodies) == 2 and scans == [] and log == []


def test_appear_and_go_are_reported_and_logged():
    bridge, log = Bridge(enabled=True), []
    w, clock, scans = watcher(bridge, [[FILES], [FILES], [FILES, KEYCHAIN], []], log)
    assert w.step() == md.SCAN_S  # learns it is on
    assert w.step() == md.SCAN_S
    assert [d["kind"] for d in bridge.bodies[-1]["dialogs"]] == ["files_folders"]
    n = len(bridge.bodies)
    clock.t += 5
    w.step()  # unchanged: not sent again
    assert len(bridge.bodies) == n
    clock.t += 5
    w.step()
    assert [d["kind"] for d in bridge.bodies[-1]["dialogs"]] == ["files_folders", "keychain"]
    clock.t += 5
    w.step()
    assert bridge.bodies[-1]["dialogs"] == []
    assert [(e, it["kind"]) for e, _, it in log] == [
        ("appeared", "files_folders"), ("appeared", "keychain"), ("gone", "files_folders"), ("gone", "keychain")]


def test_heartbeat_resends_an_unchanged_list():
    bridge, log = Bridge(enabled=True), []
    w, clock, _ = watcher(bridge, [[FILES]] * 5, log)
    w.step()
    w.step()
    n = len(bridge.bodies)
    clock.t += md.HEARTBEAT_S + 1
    w.step()
    assert len(bridge.bodies) == n + 1


def test_a_failed_helper_changes_nothing():
    bridge, log = Bridge(enabled=True), []
    w, clock, _ = watcher(bridge, [[FILES], None, [FILES]], log)
    w.step()
    w.step()
    n = len(bridge.bodies)
    clock.t += 5
    w.step()  # helper failed
    assert len(bridge.bodies) == n and [e for e, _, _ in log] == ["appeared"]


def test_missing_helper_still_hears_the_setting_go_off():
    bridge, log = Bridge(enabled=True), []
    w, clock, scans = watcher(bridge, [None] * 100, log, present=lambda: False)
    assert run_for(w, clock, 30) == [md.SCAN_S, md.IDLE_S]  # learns it is on, no helper: slows at once
    bridge.enabled = False
    run_for(w, clock, 65)
    assert w.enabled is False  # heard "off" within about a minute
    n = len(scans)
    run_for(w, clock, 600)
    assert len(scans) == n  # and stopped looking
    assert [e for e, _, _ in log] == ["helper_missing"]  # logged once, not every tick
    assert all(b["dialogs"] == [] for b in bridge.bodies)


def test_failing_helper_slows_to_a_minute_and_still_hears_off():
    bridge, log = Bridge(enabled=True), []
    w, clock, scans = watcher(bridge, [[FILES]] + [None] * 100, log)
    waits = run_for(w, clock, 400)
    assert waits[:5] == [md.SCAN_S] * 4 + [md.IDLE_S]  # two misses retried at 5 s, the third slows it
    assert set(waits[4:]) == {md.IDLE_S}
    gaps = {round(b - a) for a, b in zip(scans[4:], scans[5:])}
    assert gaps == {60}
    assert [e for e, _, _ in log] == ["appeared", "helper_failing", "cleared"]
    sent = bridge.bodies[-1]
    assert sent["scanned"] is True and sent["dialogs"] == []  # its old card goes, nothing invented
    assert len(bridge.bodies) >= 6  # one report a minute while failing
    bridge.enabled = False
    run_for(w, clock, 65)
    assert w.enabled is False
    n = len(scans)
    run_for(w, clock, 600)
    assert len(scans) == n


def test_helper_recovers_back_to_five_seconds():
    bridge, log = Bridge(enabled=True), []
    w, clock, _ = watcher(bridge, [None] * 3 + [[FILES]] * 10, log)
    waits = run_for(w, clock, 85)
    assert waits[:6] == [md.SCAN_S, md.SCAN_S, md.SCAN_S, md.IDLE_S, md.SCAN_S, md.SCAN_S]
    assert [e for e, _, _ in log] == ["helper_failing", "helper_recovered", "appeared"]
    assert [d["kind"] for d in bridge.bodies[-1]["dialogs"]] == ["files_folders"]
    assert w.fails == 0 and w.helper_state == "ok"


def test_bridge_away_then_back_sends_again():
    bridge, log = Bridge(enabled=True), []
    w, clock, _ = watcher(bridge, [[FILES]] * 4, log)
    w.step()
    w.step()
    bridge.down = True
    clock.t += 5
    w.step()  # nothing changed, nothing sent
    clock.t += md.HEARTBEAT_S
    w.step()  # heartbeat fails
    bridge.down = False
    n = len(bridge.bodies)
    clock.t += 5
    w.step()
    assert len(bridge.bodies) == n + 1


def test_turned_off_clears_what_it_knew():
    bridge, log = Bridge(enabled=True), []
    w, clock, _ = watcher(bridge, [[FILES], [FILES]], log)
    w.step()
    w.step()
    bridge.enabled = False
    clock.t += md.HEARTBEAT_S + 1
    w.step()  # the bridge says off
    assert w.enabled is False
    w.step()
    assert w.known == {} and log[-1][0] == "cleared"


def test_log_has_no_words(tmp_path):
    p = tmp_path / "m.jsonl"
    it = md.report_item(KEYCHAIN, "redmac", TABLE)
    md.log_event("appeared", "redmac", it, path=p, now=5.0)
    row = json.loads(p.read_text())
    assert row == {"ts": 5.0, "event": "appeared", "machine": "redmac", "owner": "SecurityAgent",
                   "app": "git-credential-osxkeychain", "kind": "keychain", "fp": it["fp"], "password_field": True}
    assert "confidential" not in p.read_text()


def test_list_dialogs_runs_only_the_read_only_helper(tmp_path, monkeypatch):
    helper = tmp_path / "fleet-helper"
    helper.write_text("#!/bin/sh\n")
    seen = {}

    def run(argv, **kw):
        seen["argv"], seen["env"] = argv, kw["env"]
        return subprocess.CompletedProcess(argv, 0, json.dumps({"ok": True, "dialogs": [FILES]}).encode(), b"")
    monkeypatch.setenv("TMUX", "/tmp/x")
    assert md.list_dialogs(helper, run=run) == [FILES]
    assert seen["argv"] == ["/usr/bin/nice", "-n", "10", str(helper), "dialogs"]
    assert seen["env"]["FLEET_WHO"] == "mac-dialogs" and "TMUX" not in seen["env"]


def test_list_dialogs_failures_are_none(tmp_path):
    assert md.list_dialogs(tmp_path / "missing") is None
    helper = tmp_path / "fh"
    helper.write_text("")
    bad = lambda argv, **kw: subprocess.CompletedProcess(argv, 1, b'{"ok": false, "error": "x"}', b"")  # noqa: E731
    assert md.list_dialogs(helper, run=bad) is None
    junk = lambda argv, **kw: subprocess.CompletedProcess(argv, 0, b"not json", b"")  # noqa: E731
    assert md.list_dialogs(helper, run=junk) is None

    def slow(argv, **kw):
        raise subprocess.TimeoutExpired(argv, 10)
    assert md.list_dialogs(helper, run=slow) is None


def test_the_loop_has_no_prompting_calls():
    """Nothing the watcher runs can prompt: no screencapture, security, claude or permission request."""
    src = md.__file__ and open(md.__file__).read()
    code = "\n".join(ln for ln in src.splitlines() if not ln.lstrip().startswith("#"))
    body = code.split('"""', 2)[2]  # past the module docstring
    for bad in ("screencapture", "security ", "request-permissions", "keychain", "osascript"):
        assert bad not in body.lower(), bad
    assert '"claude"' not in body


def test_switches():
    assert md.switched_off({"FLEET_MAC_DIALOGS": "0"}, {})
    assert md.switched_off({}, {"mac_dialogs": "off"})
    assert not md.switched_off({}, {})


def test_the_dashboard_no_longer_starts_a_scanning_watcher(monkeypatch, capsys):
    """Stage 2 (Dec 9): no timers, no polling. The dashboard starts no thread."""
    import threading
    started = []
    monkeypatch.setattr(threading.Thread, "start", lambda self: started.append(self.name))
    fleet._start_mac_dialog_watcher()
    assert started == [] and "no watcher" in capsys.readouterr().out


# ---------------------------------------------------------------- stage 2: look, press, stall

ICLOUD = dlg("UserNotificationCenter", "“tmux” wants to access files managed by “iCloud Drive”.", wid=4242)


def test_summaries_are_short_facts_with_file_names_only():
    assert md.summarize_call("publish_file", {"path": "/Users/x/Agent Outputs/diagram.png", "title": "Board diagram",
                                              "draft": False}) == "publish_file: diagram.png, Board diagram"
    assert md.summarize_call("message_session", {}) == "message_session"
    long = md.summarize_call("t", {"a": "x" * 500, "b": "y" * 500, "c": "z" * 500, "d": "w"})
    assert len(long) <= md.SUMMARY_MAX and "w" not in long.split(", ")[-1][:1]
    c = md.cause_of("publish_file", {"path": "/a/b.png"}, {"session_id": "54feedb7", "name": "Sketch2CNC"}, 12.5, "goldmac")
    assert c == {"session_id": "54feedb7", "agent": "Sketch2CNC", "machine": "goldmac", "tool": "publish_file",
                 "summary": "publish_file: b.png", "since": 12.5}


def test_look_marks_what_a_tap_may_press():
    items = md.look("goldmac", scan=lambda: [ICLOUD, KEYCHAIN, dict(FILES, readable=False, texts=None)], table=TABLE)
    assert [it["kind"] for it in items] == ["file_provider", "keychain", "unknown"]
    assert [it["pressable"] for it in items] == [True, False, False]  # never a password dialog, never unread
    assert items[0]["window"] == 4242
    assert items[0]["card"]["press_hint"] == "Tap its answer below, or answer it at goldmac."
    assert md.look("m", scan=lambda: None) is None  # a failed look never clears a card
    assert md.card_id("goldmac", items[0]["fp"]) == __import__("hashlib").sha256(
        f"goldmac|{items[0]['fp']}".encode()).hexdigest()[:20]


class Helper:
    """fake fleet-helper: records argv; press-dialog removes the dialog from the screen."""

    def __init__(self, screen, press=None, acquire=True):
        self.screen, self.calls, self.acquire = screen, [], acquire
        self.press = press or (lambda argv: {"ok": True, "method": "ax-press", "gone": True})

    def run(self, argv, **kw):
        self.calls.append(argv[1:])
        assert kw["env"]["FLEET_WHO"] == md.PRESS_WHO and "TMUX" not in kw["env"]
        cmd = argv[1]
        if cmd == "acquire":
            out = {"ok": True} if self.acquire else {"ok": False, "error": "lease held by Casey"}
        elif cmd == "press-dialog":
            out = self.press(argv)
            if out.get("ok") and out.get("gone"):
                self.screen.clear()
        else:
            out = {"ok": True}
        return subprocess.CompletedProcess(argv, 0, json.dumps(out).encode(), b"")


def _press(screen, button, helper, fp=None):
    log, learned = [], []
    items = md.look("goldmac", scan=lambda: list(screen), table=TABLE)
    fp = fp or items[0]["fp"]
    out = md.press("goldmac", fp, button, {"device": "Phone", "id": "d1"}, scan=lambda: list(screen),
                   run=helper.run, table=TABLE, log=log.append, learn_fn=lambda *a: learned.append(a))
    return out, log, learned


def test_press_checks_the_same_dialog_then_presses_exactly_that_button_and_releases():
    screen = [ICLOUD]
    h = Helper(screen)
    out, log, learned = _press(screen, "Allow", h)
    assert out.pop("item")["kind"] == "file_provider"  # for the message to the agent; fleet.py strips it
    assert out == {"ok": True, "state": "pressed"}
    assert [c[0] for c in h.calls] == ["acquire", "press-dialog", "release"]
    assert h.calls[1] == ["press-dialog", "--window", "4242", "--button", "Allow", "--click", "--who", "phone-tap"]
    assert log[0]["state"] == "pressed" and log[0]["button"] == "Allow" and log[0]["by"]["device"] == "Phone"
    assert learned == [("UserNotificationCenter/file_provider", "pressed", "ax-press")]


def test_press_refuses_and_says_so_in_plain_words():
    # gone already, changed words, a label it does not have, a password dialog, lease busy
    out, log, _ = _press([], "Allow", Helper([]), fp="0" * 16)
    assert out["state"] == "gone" and "no longer" in out["say"]
    out, _, _ = _press([ICLOUD], "Allow", Helper([ICLOUD]), fp="f" * 16)
    assert out["state"] == "gone"
    h = Helper([ICLOUD])
    out, _, _ = _press([ICLOUD], "OK", h)
    assert out["state"] == "changed" and h.calls == []
    h = Helper([KEYCHAIN])
    out, _, _ = _press([KEYCHAIN], "Allow", h)
    assert out == {"ok": False, "state": "show_only", "say": "Answer this one at the Mac."} and h.calls == []
    h = Helper([ICLOUD], acquire=False)
    out, log, _ = _press([ICLOUD], "Allow", h)
    assert out["state"] == "busy" and "using this Mac's screen" in out["say"] and [c[0] for c in h.calls] == ["acquire"]


def test_a_press_macos_ignores_is_reported_and_learned_and_release_always_runs():
    screen = [ICLOUD]
    h = Helper(screen, press=lambda argv: {"ok": True, "method": "click", "gone": False})
    out, log, learned = _press(screen, "Allow", h)
    assert out["state"] == "not_taken" and out["say"] == "The Mac did not take the press. Answer this one at the Mac."
    assert learned == [("UserNotificationCenter/file_provider", "not_taken", "click")]
    h = Helper([ICLOUD], press=lambda argv: {"ok": False, "error": "unknown command 'press-dialog'. Run: fleet-helper help"})
    out, _, learned = _press([ICLOUD], "Allow", h)
    assert out["state"] == "failed" and "too old" in out["say"] and h.calls[-1][0] == "release"


def test_the_describe_message_states_facts_and_forbids_answering():
    items = md.look("goldmac", scan=lambda: [ICLOUD], table=TABLE)
    cause = md.cause_of("publish_file", {"path": "/x/diagram.png"}, {"session_id": "s", "name": "Sketch2CNC"}, 1, "goldmac")
    t = md.describe_text("ab" * 10, "goldmac", items[0], cause, to_cause=True)
    assert t.startswith(f"[mac dialog {'ab' * 10}]") and "iCloud Drive" in t and "Don’t Allow / Allow" in t
    assert "your fleet tool call publish_file: diagram.png" in t
    assert "dialog_describe(dialog_id=" in t and "Never guess." in t and "Do not answer or press" in t
    t2 = md.describe_text("ab" * 10, "goldmac", items[0], cause, to_cause=False)
    assert "Sketch2CNC's fleet tool call" in t2


class FakeTimer:
    def __init__(self, s, fn):
        self.s, self.fn, self.cancelled, self.started = s, fn, False, False

    def start(self):
        self.started = True

    def cancel(self):
        self.cancelled = True


def test_stall_watch_looks_once_after_the_wait_and_once_more_when_the_call_ends():
    seen = []
    timers = []
    mk = lambda s, fn: timers.append(FakeTimer(s, fn)) or timers[-1]  # noqa: E731
    w = md.StallWatch(lambda: seen.append("stall"), lambda: seen.append("end"), timer=mk)
    assert timers[0].s == md.STALL_LOOK_S and timers[0].started
    timers[0].fn()  # the call is still running after STALL_LOOK_S
    w.done()
    assert seen == ["stall", "end"]
    w.done()  # never twice
    assert seen == ["stall", "end"]
    seen.clear()
    w2 = md.StallWatch(lambda: seen.append("stall"), lambda: seen.append("end"), timer=mk)
    w2.done()  # ended in time: no look at all
    timers[-1].fn()  # a late fire after the end does nothing
    assert seen == [] and timers[-1].cancelled


def test_every_fleet_tool_call_is_watched_and_the_dialog_tools_are_not(monkeypatch):
    made = []

    class W:
        def __init__(self, name):
            self.name, self.ended = name, False

        def done(self):
            self.ended = True
    monkeypatch.setattr(fleet, "_mac_dialog_stall_watch", lambda name, args: made.append(W(name)) or made[-1])
    mcp = fleet.build_mcp()
    import asyncio
    asyncio.run(mcp.call_tool("list_personas", {"machine": fleet._this_machine()}))
    assert [w.name for w in made] == ["list_personas"] and made[0].ended
    monkeypatch.undo()
    assert fleet._mac_dialog_stall_watch("mac_dialogs", {}) is None
    assert fleet._mac_dialog_stall_watch("dialog_describe", {}) is None
    monkeypatch.setenv("FLEET_MAC_DIALOGS", "0")
    assert fleet._mac_dialog_stall_watch("publish_file", {}) is None


def test_a_look_reports_to_the_bridge_and_asks_the_waiting_session_to_describe(monkeypatch, tmp_path):
    posted = []
    monkeypatch.setattr(md, "list_dialogs", lambda *a, **k: [ICLOUD])
    monkeypatch.setattr(fleet, "_ble", lambda m, path, body=None, timeout=30, **k: posted.append((m, path, body)) or
                        {"enabled": True, "have": 1, "new": [md.card_id(fleet._this_machine(), body["dialogs"][0]["fp"])]})
    monkeypatch.setattr(fleet, "INBOX_DIR", tmp_path)
    monkeypatch.setattr(fleet, "_log_message", lambda row: None)
    cause = md.cause_of("publish_file", {"path": "/x/diagram.png"}, {"session_id": "54feedb7-1111", "name": "Sketch2CNC"},
                        1.0, fleet._this_machine())
    out = fleet._mac_dialog_look(cause)
    (m, path, body), = posted
    assert (m, path) == ("POST", "/api/macdialogs/report") and body["mode"] == "look" and body["cause"] == cause
    assert out["ok"] and out["dialogs"][0]["pressable"] and out["new"] == [out["dialogs"][0]["id"]]
    (row,) = [json.loads(x) for x in (tmp_path / "54feedb7-1111.jsonl").read_text().splitlines()]
    assert row["priority"] == 1 and row["driven"] == "mac-dialog" and "dialog_describe" in row["text"]
    told = []
    monkeypatch.setattr(fleet, "_hard_block_tell_operator", lambda text, sender, priority=3, policy="": told.append(
        (priority, policy)) or {"status": "woken"})
    fleet._mac_dialog_look({})  # no session known: the operator is asked
    assert told == [(1, "mac-dialog")]
    fleet._mac_dialog_look(cause, ask=False)
    assert told == [(1, "mac-dialog")]


def test_a_failed_look_posts_nothing(monkeypatch):
    posted = []
    monkeypatch.setattr(md, "list_dialogs", lambda *a, **k: None)
    monkeypatch.setattr(fleet, "_ble", lambda *a, **k: posted.append(a) or {})
    out = fleet._mac_dialog_look({})
    assert out["ok"] is False and posted == []


def test_no_fleet_tool_presses_a_dialog():
    """Only `fleet.py mac-dialogs press` (run by the bridge for a paired phone's tap) reaches
    macdialogs.press; no MCP tool's code calls it."""
    import inspect
    src = inspect.getsource(fleet)
    tools = src[src.index("def build_mcp():"):]
    assert "md.press(" not in tools and ".press(here" not in tools and "press-dialog" not in tools
    assert "md.press(here, fp, button" in inspect.getsource(fleet.cmd_mac_dialogs)


# Casey, 2026-12-17: his Allow on took, but the step had
# already timed out, nobody ran it again, and the agent told him the prompt went unanswered.
CONTACTS = dlg("UserNotificationCenter", "“tmux” wants access to control “Contacts”. Allowing control will provide "
               "access to documents and data in “Contacts”, and to perform actions within that app.",
               buttons=("Don’t Allow", "Allow"), wid=3673)


def _press_v(screen, button, helper, verified, learned=None):
    log, taught, checked = [], [], []

    def verify(item):
        checked.append(item)
        return verified
    out = md.press("goldmac", md.look("goldmac", scan=lambda: list(screen), table=TABLE, learned={})[0]["fp"],
                   button, {"device": "iPhone"}, scan=lambda: list(screen), run=helper.run, table=TABLE,
                   log=log.append, learn_fn=lambda *a: taught.append(a), verify=verify, learned=learned or {})
    return out, log, taught, checked


def test_an_allow_on_an_automation_dialog_is_checked_with_macos_and_verified():
    screen = [CONTACTS]
    out, log, taught, checked = _press_v(screen, "Allow", Helper(screen), "allowed")
    assert out["state"] == "pressed" and out["ok"] and out["verified"] == "allowed"
    assert checked[0]["app"] == "tmux" and checked[0]["card"]["target"] == "Contacts"
    assert out["item"]["kind"] == "automation"
    assert ("UserNotificationCenter/automation", "verified", "ax-press") in taught
    assert log[0]["verified"] == "allowed"


def test_an_allow_macos_did_not_record_comes_back_saying_it_needs_the_mac():
    for verdict in ("denied", "undecided"):
        screen = [CONTACTS]
        out, log, taught, _ = _press_v(screen, "Allow", Helper(screen), verdict)
        assert out["ok"] is False and out["state"] == "not_taken" and out["verified"] == verdict
        assert "needs a tap on goldmac itself" in out["say"]
        assert taught == [("UserNotificationCenter/automation", "not_taken", "ax-press")]


def test_an_unknown_check_or_a_dont_allow_is_not_called_a_failure():
    screen = [CONTACTS]
    out, _, _, _ = _press_v(screen, "Allow", Helper(screen), "unknown")
    assert out["state"] == "pressed" and out["verified"] == "unknown"
    screen = [CONTACTS]
    out, _, _, checked = _press_v(screen, "Don’t Allow", Helper(screen), "denied")
    assert out["state"] == "pressed" and checked == [] and "verified" not in out


def test_a_kind_macos_never_took_from_the_phone_says_so_from_the_start():
    learned = {"UserNotificationCenter/automation": {"not_taken": 1}}
    (it,) = md.look("goldmac", scan=lambda: [CONTACTS], table=TABLE, learned=learned)
    assert it["pressable"] is False and "only from a tap on goldmac itself" in it["card"]["at_mac"]
    learned["UserNotificationCenter/automation"]["verified"] = 1  # it has worked from the phone: offer it
    (it,) = md.look("goldmac", scan=lambda: [CONTACTS], table=TABLE, learned=learned)
    assert it["pressable"] is True


def test_the_verify_runs_as_tmux_and_never_asks():
    calls = []

    def run(argv, **kw):
        calls.append(argv)
        return subprocess.CompletedProcess(argv, 0, b"0\n", b"")
    item = {"app": "tmux", "card": {"target": "Contacts"}}
    assert md.verify_automation(item, run=run, bundle=lambda n: "com.apple.AddressBook") == "allowed"
    assert calls[0][:2] == ["tmux", "run-shell"] and "aepermission.py" in calls[0][2]
    assert "com.apple.AddressBook" in calls[0][2]
    for raw, want in ((b"-1743", "denied"), (b"-1744", "undecided"), (b"-600", "unknown"), (b"", "unknown")):
        assert md.verify_automation(item, run=lambda a, **k: subprocess.CompletedProcess(a, 0, raw, b""),
                                    bundle=lambda n: "com.apple.AddressBook") == want
    assert md.verify_automation({"app": "Terminal", "card": {"target": "Contacts"}}, run=run) == "unknown"
    src = md.AE_CHECK.read_text()
    assert "ctypes.c_bool(False)" in src  # askUserIfNeeded false: the check can never raise a dialog


def test_the_agent_hears_what_his_tap_did_and_runs_the_step_again():
    item = md.look("goldmac", scan=lambda: [CONTACTS], table=TABLE, learned={})[0]
    t = md.after_press_text("ab" * 10, "goldmac", item, "Allow", "pressed", "allowed", 0)
    assert t.startswith("[mac dialog abababab") and "tapped Allow" in t and "confirms the permission now holds" in t
    assert "run it once more now" in t and "Do not ask him about this dialog again" in t
    t = md.after_press_text("ab" * 10, "goldmac", item, "Allow", "not_taken", "undecided", 0)
    assert "did not record his answer" in t and "needs a tap on goldmac itself" in t


def test_the_press_command_tells_the_waiting_session_and_prints_no_dialog_words(monkeypatch, capsys):
    item = md.look("goldmac", scan=lambda: [CONTACTS], table=TABLE, learned={})[0]
    told = []
    monkeypatch.setattr(fleet, "_this_machine", lambda: "goldmac")
    monkeypatch.setattr(fleet, "_macdialogs_mod", lambda: md)
    monkeypatch.setattr(md, "press", lambda *a, **k: {"ok": True, "state": "pressed", "verified": "allowed",
                                                       "item": {k2: item[k2] for k2 in ("owner", "kind", "app", "card")}})
    monkeypatch.setattr(fleet, "_mac_dialog_tell_after_press", lambda sid, text: told.append((sid, text)) or "woken")
    fleet.cmd_mac_dialogs(["press", "--fp", item["fp"], "--button", "Allow", "--for-session", "97a4a924-7882-4231"])
    out = json.loads(capsys.readouterr().out)
    assert out == {"ok": True, "state": "pressed", "verified": "allowed", "told": "woken"}
    assert told[0][0] == "97a4a924-7882-4231" and "run it once more now" in told[0][1]
    told.clear()
    fleet.cmd_mac_dialogs(["press", "--fp", item["fp"], "--button", "Allow"])  # no session known: nobody told
    assert told == [] and "told" not in json.loads(capsys.readouterr().out)
