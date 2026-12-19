"""Automatic wake of a message's recipient (2026-11-24).

ZestFX on bluemac asked sketch2cnc (redmac) for data with message_session; the message sat
in sketch2cnc's inbox until someone woke it by hand, because message_session only ever wrote
the inbox. Now the recipient's Mac nudges an idle recipient through its live tmux pane, never
over unsent text, never mid-turn, never by relaunching, and tells the sender what happened.
Everything here is fake: a fake pane, fake tmux, temp folders. No real session is touched."""
import json
import subprocess
import time

import pytest

import fleet

RULE = "─" * 40
SCREENS = {
    "ready": "\n".join(["⏺ earlier reply", "", RULE, "❯ ", RULE, "  status"]),
    "placeholder": "\n".join(["⏺ earlier reply", "", RULE, '❯ \x1b[2mTry "fix lint"\x1b[0m', RULE]),
    "busy": "\n".join(["⏺ working", "✻ Thinking… (esc to interrupt)", "", RULE, "❯ ", RULE]),
    "typed": "\n".join(["⏺ earlier reply", "", RULE, "❯ half a thought from Casey", RULE]),
    "menu": "\n".join([RULE, " Do you want to proceed?", " ❯ 1. Yes", "   2. No"]),
    # Modeled on real captures (2026-11-24, private text replaced). Idle at the prompt with
    # background shells and agents: Claude's record said "shell" or "busy" for these.
    "idle_bg": "\n".join([
        "⏺ Running the board check… done, and esc to interrupt was on screen back then.",
        "  Which jumper did you fit?",
        "✻ Sautéed for 22s · done 7:59 PM · 8 shells still running",
        " " * 60 + "✔ Update installed · Restart to update",
        RULE + " Sketch2CNC ─", "❯ ", RULE,
        "  Sketch-to-CNC  master  Fable 5.2  ctx: 14%",
        "  ⏵⏵ bypass permissions on · 8 shells",
        "  ⏺ main",
        "  ◯ fork             Stopping stale benchmark jobs…        3h 9m 30s · ↓ 341.2k tokens",
        "  ◯ general-purpose  Checking release notes…               1h 53m 58s · ↓ 403.5k tokens"]),
    "idle_waiting": "\n".join([
        "  Until then it waits on the agents.",
        "✻ Waiting for 3 background agents to finish",
        " " * 60 + "✔ Update installed · Restart to update",
        RULE + " OperatorLab ─", "❯ ", RULE,
        "  AgentOperator  main  Fable 5.2  ctx: 15%",
        "  ⏵⏵ bypass permissions on · 15 shells · ⧉ 4",
        "  ⏺ main",
        "  ◯ general-purpose  Waiting for micbutton rerun on main     50m 18s · ↓ 209.5k tokens"]),
    "busy_footer": "\n".join(["⏺ Here is the first part of the repl", "", RULE, "❯ ", RULE,
                              "  ⏵⏵ bypass permissions on · esc to interrupt"]),
    "stream_a": "\n".join(["⏺ Here is the first part", "", RULE, "❯ ", RULE]),
    "stream_b": "\n".join(["⏺ Here is the first part of the reply", "", RULE, "❯ ", RULE]),
}


@pytest.fixture()
def rig(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")  # the owner's name comes from settings
    d = tmp_path / "fleet"
    d.mkdir()
    monkeypatch.setattr(fleet, "FLEET_DIR", d)
    monkeypatch.setattr(fleet, "POLICY", d / "policy.json")
    monkeypatch.setattr(fleet, "INBOX_DIR", d / "inbox")
    monkeypatch.setattr(fleet, "MESSAGES_LOG", d / "messages.jsonl")
    monkeypatch.setattr(fleet, "AUTOWAKE_STATE", d / "autowake.json")
    monkeypatch.setattr(fleet, "CLAUDE_SESSIONS", tmp_path / "claude-sessions")
    reg = {"sid-v": {"name": "sketch2cnc", "pane": "%8", "external": True, "cwd": "/w/s2cnc"},
           "sid-cx": {"name": "codexy", "pane": "%9", "harness": "codex"}}
    monkeypatch.setattr(fleet, "_personas", lambda: reg)
    monkeypatch.setattr(fleet, "_predecessors", lambda sid, succ=None: [])
    monkeypatch.setattr(fleet, "_route", lambda ref: ({"sketch2cnc": "sid-v"}.get(ref, ref), None))
    monkeypatch.setattr(fleet, "_this_machine", lambda: "redmac")
    st = {"screen": "ready", "typed": [], "alerts": [], "popen": [], "type_result": "delivered",
          # tmux list-panes: pane, its shell, tmux session, folder, server start (the pane guard)
          "panes": "%8\t801\tv2cnc\t/w/s2cnc\t100\n%9\t901\tso-codexy\t/w/cx\t100\n"
                   "%2\t201\tbizbot\t/w/biz\t100\n"}

    def fake_run(argv, **kw):
        if argv[1] == "capture-pane":
            if st.get("screens"):  # a sequence: one per read, the last one repeats
                st["screen"] = st["screens"].pop(0) if len(st["screens"]) > 1 else st["screens"][0]
            return subprocess.CompletedProcess(argv, 0, SCREENS[st["screen"]], "")
        if argv[1] == "list-panes":
            return subprocess.CompletedProcess(argv, 0, st.get("panes", ""), "")
        raise AssertionError(f"unexpected command {argv}")
    monkeypatch.setattr(subprocess, "run", fake_run)

    def fake_type(pane, text, sid="", ready_wait=6.0, lock_wait=20.0):
        st["typed"].append((pane, text))
        r = st["type_result"]
        return {"state": r} if r != "not_ready" else {"state": r, "why": "the terminal has unsent text"}
    monkeypatch.setattr(fleet, "_type_into_pane", fake_type)
    monkeypatch.setattr(fleet, "_alert_owner", lambda m, *a, **k: st["alerts"].append(m))
    st["held"] = []

    def fake_spawn(sid, watch=False):
        st["popen"].append(["python", "fleet.py", "autowake", sid]
                           + (["--watch"] if watch else ["--after", "2"]))
        if watch:  # the watcher takes its lock and keeps it while it runs
            st["held"].append(fleet._autowake_watch_lock(sid))
    monkeypatch.setattr(fleet, "_spawn_autowake", fake_spawn)
    monkeypatch.setattr(fleet, "AUTOWAKE_STREAM_CHECK_S", 0)
    # the real target finder (conftest replaces it with "no pane" for every other test)
    monkeypatch.setattr(fleet, "_wake_target", REAL_WAKE_TARGET)
    monkeypatch.setattr(fleet, "_pane_alive", lambda pane: pane in ("%8", "%9", "%2"))
    monkeypatch.setattr(fleet, "_pane_taken_by", lambda pane, name, reg: "")
    # a Claude record (_record) runs this test process; its parent is pane %8's shell
    me = __import__("os").getpid()
    monkeypatch.setattr(fleet, "_proc_table", lambda: {me: (801, "", "claude"), 801: (1, "", "zsh")})
    st["d"] = d
    return st


REAL_WAKE_TARGET = fleet._wake_target


def inbox(rig, sid="sid-v", n=1):
    p = rig["d"] / "inbox"
    p.mkdir(exist_ok=True)
    with (p / f"{sid}.jsonl").open("a") as f:
        for i in range(n):
            f.write(json.dumps({"ts": time.time(), "from": "ZestFX", "text": f"m{i}"}) + "\n")


def state(rig, sid="sid-v"):
    return json.loads((rig["d"] / "autowake.json").read_text()).get(sid, {})


# ------------------------------------------------------------------ status paths

def test_idle_persona_is_woken_with_one_nudge(rig):
    inbox(rig, n=2)
    r = fleet._auto_wake("sid-v")
    assert r == {"status": "woken"}
    assert rig["typed"] == [("%8", fleet._nudge_text(2))]
    assert "2 unread" in rig["typed"][0][1]
    assert state(rig)["chain"] == 1 and len(state(rig)["wakes"]) == 1


def test_dim_placeholder_is_not_taken_for_unsent_text(rig):
    rig["screen"] = "placeholder"
    inbox(rig)
    assert fleet._auto_wake("sid-v")["status"] == "woken"


def test_busy_recipient_is_not_typed_into_and_is_woken_when_its_turn_ends(rig):
    rig["screen"] = "busy"
    inbox(rig)
    r = fleet._auto_wake("sid-v")
    assert r["status"] == "queued_busy" and rig["typed"] == []
    assert "retrying every 20 seconds until it is free" in r["why"]
    assert state(rig)["pending_stop"] is True
    assert rig["popen"] == [["python", "fleet.py", "autowake", "sid-v", "--watch"]]
    # the turn ends: the Stop hook starts a detached `fleet.py autowake` and returns
    fleet._autowake_on_hook("Stop", "sid-v")
    assert len(rig["popen"]) == 2 and rig["popen"][1][2:] == ["autowake", "sid-v", "--after", "2"]
    assert state(rig)["pending_stop"] is False
    fleet._autowake_on_hook("Stop", "sid-v")  # a second Stop does not start another
    assert len(rig["popen"]) == 2
    # the detached run, once the pane is idle
    rig["screen"] = "ready"
    assert fleet._auto_wake("sid-v", reason="turn ended")["status"] == "woken"


def _record(tmp_path, status):
    cs = tmp_path / "claude-sessions"
    cs.mkdir(exist_ok=True)
    (cs / "4242.json").write_text(json.dumps({"pid": __import__("os").getpid(), "sessionId": "sid-v",
                                              "status": status, "tmux": "s2cnc:@8.%8"}))


@pytest.mark.parametrize("screen", ["ready", "idle_bg", "idle_waiting"])
def test_claude_saying_shell_does_not_block_an_idle_pane(rig, tmp_path, screen):
    """Claude's record says "shell" while background shells run, idle at the prompt."""
    _record(tmp_path, "shell")
    rig["screen"] = screen
    inbox(rig)
    assert fleet._auto_wake("sid-v")["status"] == "woken" and rig["popen"] == []


@pytest.mark.parametrize("screen", ["ready", "idle_bg", "idle_waiting"])
def test_claude_saying_busy_is_confirmed_by_the_pane(rig, tmp_path, screen):
    """"busy" lingers while background agents run; a steady idle pane is woken."""
    _record(tmp_path, "busy")
    rig["screen"] = screen
    inbox(rig)
    assert fleet._auto_wake("sid-v")["status"] == "woken"


def test_claude_saying_busy_with_a_reply_streaming_waits(rig, tmp_path):
    """No spinner while a reply streams: the screen changing between two reads is busy."""
    _record(tmp_path, "busy")
    rig["screens"] = ["stream_a", "stream_b"]
    inbox(rig)
    r = fleet._auto_wake("sid-v")
    assert r["status"] == "queued_busy" and rig["typed"] == []


@pytest.mark.parametrize("screen,want", [
    ("idle_bg", False), ("idle_waiting", False), ("ready", False), ("typed", False),
    ("busy", True), ("busy_footer", True), ("menu", False)])
def test_mid_turn_reads_only_the_spinner_and_the_footer(screen, want):
    assert fleet._pane_mid_turn(SCREENS[screen]) is want


# ------------------------------------------------------------------ the retry watcher

def _release(rig):
    for f in rig["held"]:
        if f:
            f.close()
    rig["held"].clear()


def _fast(monkeypatch):
    sleeps = []
    monkeypatch.setattr(fleet.time, "sleep", lambda s: sleeps.append(s))
    return sleeps


def test_a_second_message_does_not_start_a_second_watcher(rig):
    rig["screen"] = "busy"
    inbox(rig)
    assert fleet._auto_wake("sid-v")["status"] == "queued_busy"
    inbox(rig)
    r2 = fleet._auto_wake("sid-v")
    assert r2["status"] == "queued_busy" and "retrying every" in r2["why"]
    assert [p for p in rig["popen"] if "--watch" in p] == [
        ["python", "fleet.py", "autowake", "sid-v", "--watch"]]
    assert fleet._autowake_watch("sid-v") == {"status": "already_watching"}
    _release(rig)


def test_watcher_wakes_once_the_pane_is_ready_without_any_stop(rig, monkeypatch):
    sleeps = _fast(monkeypatch)
    rig["screens"] = ["busy", "busy", "busy", "ready"]
    inbox(rig)
    r = fleet._autowake_watch("sid-v")
    assert r == {"status": "woken"} and len(rig["typed"]) == 1
    assert sleeps[:4] == [20, 20, 30, 30] and rig["popen"] == []  # it starts no other watcher
    assert fleet._ensure_autowake_watch("sid-v") and rig["popen"]  # its lock is released
    _release(rig)


def test_watcher_exits_when_the_inbox_is_read(rig, monkeypatch):
    sleeps = _fast(monkeypatch)
    rig["screen"] = "busy"
    inbox(rig)
    fleet._auto_wake("sid-v")
    _release(rig)  # the spawned watcher is the call below
    (rig["d"] / "inbox" / "sid-v.jsonl").unlink()
    r = fleet._autowake_watch("sid-v")
    assert r["status"] == "not_requested" and len(sleeps) == 1 and rig["typed"] == []


def test_watcher_never_types_into_a_menu_and_leftover_text_does_not_hold_it(rig, monkeypatch):
    # Dec 15 reversal (F-021): leftover text is handled by _type_into_pane (ours sent, else cleared).
    _fast(monkeypatch)
    rig["screens"] = ["menu", "menu", "typed"]
    inbox(rig)
    r = fleet._autowake_watch("sid-v")
    assert r["status"] == "woken" and len(rig["typed"]) == 1


def test_watcher_is_bounded(rig, monkeypatch):
    _fast(monkeypatch)
    monkeypatch.setattr(fleet, "AUTOWAKE_WATCH_MAX_S", 0.05)
    rig["screen"] = "busy"
    inbox(rig)
    t = [0.0]

    def clock():
        t[0] += 0.02
        return 1_000_000_000 + t[0]
    monkeypatch.setattr(fleet.time, "time", clock)
    r = fleet._autowake_watch("sid-v")
    assert r["status"] == "queued_busy" and "6 hours" in r["why"]
    assert state(rig)["watch_gave_up"]


def test_sweep_picks_up_recipients_stranded_before_the_watcher(rig):
    """After deploy: pending_stop with unread inbox and no watcher gets one, once."""
    inbox(rig)
    now = time.time()
    fleet._autowake_edit(lambda d: d.__setitem__("sid-v", {
        "pending_stop": True, "last": {"ts": now - 3600, "status": "queued_busy"}}))
    fleet._autowake_edit(lambda d: d.__setitem__("sid-read", {
        "pending_stop": True, "last": {"ts": now - 3600, "status": "queued_busy"}}))
    fleet._autowake_sweep()
    fleet._autowake_sweep()
    assert rig["popen"] == [["python", "fleet.py", "autowake", "sid-v", "--watch"]]
    _release(rig)


def test_sweep_leaves_a_watcher_that_gave_up_until_a_new_message(rig):
    inbox(rig)
    now = time.time()
    fleet._autowake_edit(lambda d: d.__setitem__("sid-v", {
        "pending_stop": True, "watch_gave_up": now, "last": {"ts": now - 60}}))
    fleet._autowake_sweep()
    assert rig["popen"] == []


def test_stop_without_pending_or_inbox_does_nothing(rig):
    fleet._autowake_on_hook("Stop", "sid-v")
    rig["screen"] = "busy"
    inbox(rig)
    fleet._auto_wake("sid-v")
    (rig["d"] / "inbox" / "sid-v.jsonl").unlink()  # read in the meantime
    fleet._autowake_on_hook("Stop", "sid-v")
    assert [p for p in rig["popen"] if "--after" in p] == []  # only the deferral's watcher
    _release(rig)


def test_leftover_text_no_longer_holds_the_wake(rig):
    # Dec 15 reversal (F-021): _type_into_pane sends ours first or clears the rest, then types.
    rig["screen"] = "typed"
    inbox(rig)
    r = fleet._auto_wake("sid-v")
    assert r["status"] == "woken" and len(rig["typed"]) == 1


def test_unsent_text_appearing_at_the_last_moment_still_blocks(rig):
    rig["type_result"] = "not_ready"  # the box filled between our look and the typing
    inbox(rig)
    assert fleet._auto_wake("sid-v")["status"] == "queued_unsent_text"


def test_another_sender_typing_counts_as_busy(rig, monkeypatch):
    monkeypatch.setattr(fleet, "_type_into_pane", lambda *a, **k: {
        "state": "not_ready", "why": "another message is being typed into this pane"})
    inbox(rig)
    r = fleet._auto_wake("sid-v")
    assert r["status"] == "queued_busy" and state(rig)["pending_stop"] is True


def test_menu_waits_for_the_turn_to_end(rig):
    rig["screen"] = "menu"
    inbox(rig)
    r = fleet._auto_wake("sid-v")
    assert r["status"] == "queued_busy" and "menu" in r["why"] and rig["typed"] == []


def test_stuck_nudge_alerts_owner(rig):
    rig["type_result"] = "stuck"
    inbox(rig)
    r = fleet._auto_wake("sid-v")
    assert r["status"] == "queued_cannot_wake" and len(rig["alerts"]) == 1
    assert r["why"] == "the nudge was typed but Enter did not take; Casey was alerted"


def test_empty_inbox_is_not_a_wake(rig):
    assert fleet._auto_wake("sid-v")["status"] == "not_requested" and rig["typed"] == []


# ------------------------------------------------------------------ who can be woken

def test_external_persona_with_dead_pane_is_never_relaunched(rig, monkeypatch):
    monkeypatch.setattr(fleet, "_pane_alive", lambda pane: False)
    rig["panes"] = ""
    inbox(rig)
    r = fleet._auto_wake("sid-v")
    assert r["status"] == "queued_cannot_wake" and "not running on this Mac" in r["why"]
    assert rig["typed"] == [] and rig["popen"] == []


def test_codex_persona_cannot_be_auto_woken(rig):
    inbox(rig, sid="sid-cx")
    r = fleet._auto_wake("sid-cx")
    assert r["status"] == "queued_cannot_wake" and "codex" in r["why"]


def _claude_rec(tmp_path, sid, tmux, pid):
    cs = tmp_path / "claude-sessions"
    cs.mkdir(exist_ok=True)
    (cs / f"{pid}.json").write_text(json.dumps({"pid": pid, "sessionId": sid, "status": "idle",
                                                "tmux": tmux}))


def test_non_persona_in_a_tmux_pane_is_woken_through_claudes_own_record(rig, tmp_path, monkeypatch):
    import os
    me = os.getpid()
    _claude_rec(tmp_path, "sid-plain", "deskbot:@2.%2", me)
    rig["panes"] = "%1\t111\n%2\t5000\n"
    monkeypatch.setattr(fleet, "_proc_table", lambda: {me: (5000, "", "claude"), 5000: (1, "", "zsh")})
    inbox(rig, sid="sid-plain")
    assert fleet._auto_wake("sid-plain")["status"] == "woken"
    assert rig["typed"][0][0] == "%2"


def test_non_persona_pane_not_hosting_it_is_refused(rig, tmp_path, monkeypatch):
    import os
    me = os.getpid()
    _claude_rec(tmp_path, "sid-plain", "deskbot:@2.%2", me)
    rig["panes"] = "%2\t7777\n"  # %2 on this server is someone else's shell
    monkeypatch.setattr(fleet, "_proc_table", lambda: {me: (5000, "", "claude"), 5000: (1, "", "zsh")})
    inbox(rig, sid="sid-plain")
    r = fleet._auto_wake("sid-plain")
    assert r["status"] == "queued_cannot_wake" and "could not be confirmed" in r["why"]
    assert rig["typed"] == []


def test_non_persona_outside_tmux_says_why(rig, tmp_path):
    import os
    _claude_rec(tmp_path, "sid-app", "", os.getpid())
    inbox(rig, sid="sid-app")
    r = fleet._auto_wake("sid-app")
    assert r["status"] == "queued_cannot_wake" and "desktop app or a plain terminal" in r["why"]
    assert "cannot be woken automatically" in fleet._wake_status_text(r)


def test_non_persona_not_running_here_says_why(rig):
    inbox(rig, sid="sid-gone")
    r = fleet._auto_wake("sid-gone")
    assert r["status"] == "queued_cannot_wake" and "not running on this Mac" in r["why"]


# ------------------------------------------------------------------ storms and loops

def test_a_burst_coalesces_into_one_wake(rig):
    inbox(rig)
    assert fleet._auto_wake("sid-v")["status"] == "woken"
    inbox(rig)
    inbox(rig)
    r2 = fleet._auto_wake("sid-v")  # seconds later: rides on the first wake
    assert r2["status"] == "queued_busy" and len(rig["typed"]) == 1
    assert state(rig)["pending_stop"] is True


def test_per_hour_limit(rig):
    (rig["d"] / "policy.json").write_text(json.dumps({"auto_wake_per_hour": 2}))
    now = time.time()
    fleet._autowake_edit(lambda d: d.__setitem__("sid-v", {"wakes": [now - 900, now - 600]}))
    inbox(rig)
    r = fleet._auto_wake("sid-v")
    assert r["status"] == "queued_rate_limited" and "limit 2" in r["why"] and rig["typed"] == []


def test_two_agents_replying_to_each_other_stop_until_a_person_writes(rig):
    (rig["d"] / "policy.json").write_text(json.dumps({"auto_wake_chain_max": 2}))
    for _ in range(2):
        inbox(rig)
        assert fleet._auto_wake("sid-v")["status"] == "woken"
        fleet._autowake_edit(lambda d: d["sid-v"].__setitem__("wakes", [time.time() - 60]))
        fleet._autowake_on_hook("UserPromptSubmit", "sid-v", "[fleet] You have 1 unread")
    inbox(rig)
    r = fleet._auto_wake("sid-v")
    assert r["status"] == "queued_rate_limited" and "loop guard" in r["why"]
    fleet._autowake_on_hook("UserPromptSubmit", "sid-v", "hey, Casey here")  # a person
    assert state(rig)["chain"] == 0
    assert fleet._auto_wake("sid-v")["status"] == "woken"


# ------------------------------------------------------------------ opt-out

def test_policy_turns_it_off_for_one_session(rig):
    (rig["d"] / "policy.json").write_text(json.dumps({"auto_wake_off": ["sketch2cnc"]}))
    inbox(rig)
    assert fleet._auto_wake("sid-v")["status"] == "not_requested" and rig["typed"] == []


def test_policy_turns_it_off_for_the_mac(rig):
    (rig["d"] / "policy.json").write_text(json.dumps({"auto_wake": False}))
    inbox(rig)
    assert fleet._auto_wake("sid-v")["status"] == "not_requested"


def test_message_wake_defaults(rig, monkeypatch):
    calls = []
    monkeypatch.setattr(fleet, "_auto_wake", lambda sid, reason="message": calls.append(sid)
                        or {"status": "woken"})
    session = {"trust": "remote", "session_id": "sid-zest", "machine": "bluemac"}
    assert fleet._message_wake("sid-v", session)["status"] == "woken"
    assert fleet._message_wake("sid-v", session, False)["status"] == "not_requested"
    assert fleet._message_wake("sid-v", {"trust": "unverified", "claimed": "cron"})["status"] == "not_requested"
    assert fleet._message_wake("sid-v", "dashboard")["status"] == "not_requested"
    assert fleet._message_wake("sid-v", {"trust": "verified", "session_id": "sid-v"})["why"] \
        == "it is the sender's own session"
    assert calls == ["sid-v"]


# ------------------------------------------------------------------ the message paths

def test_fleet_msg_on_the_recipient_mac_wakes_and_reports(rig, monkeypatch, capsys):
    """What bluemac's message_session runs on redmac over ssh."""
    monkeypatch.setattr(fleet, "_arriving_sender", lambda label, carried="": {
        "trust": "remote", "session_id": "sid-zest", "name": "ZestFX", "machine": "bluemac"})
    fleet.cmd_msg(["sketch2cnc", "send me the data", "ZestFX", "--priority", "2",
                   "--from-json", "{}", "--wake"])
    out = json.loads(capsys.readouterr().out)
    assert out["wake"] == {"status": "woken"} and out["delivered"] == "now (recipient woken)"
    assert rig["typed"] and json.loads((rig["d"] / "inbox" / "sid-v.jsonl").read_text())["text"] \
        == "send me the data"
    row = json.loads((rig["d"] / "messages.jsonl").read_text().splitlines()[-1])
    assert row["wake"] == "woken"


def test_fleet_msg_no_wake_flag(rig, monkeypatch, capsys):
    monkeypatch.setattr(fleet, "_arriving_sender", lambda label, carried="": {
        "trust": "remote", "session_id": "sid-zest", "machine": "bluemac"})
    fleet.cmd_msg(["sketch2cnc", "fyi", "ZestFX", "--no-wake"])
    out = json.loads(capsys.readouterr().out)
    assert out["wake"]["status"] == "not_requested" and rig["typed"] == []
    assert out["delivered"] == "on next turn"


def test_fleet_msg_from_a_plain_label_keeps_old_behaviour(rig, monkeypatch, capsys):
    monkeypatch.setattr(fleet, "_arriving_sender", lambda label, carried="": {
        "trust": "unverified", "claimed": "cron", "machine": "redmac"})
    fleet.cmd_msg(["sketch2cnc", "nightly report ready"])
    out = json.loads(capsys.readouterr().out)
    assert out["wake"]["status"] == "not_requested" and rig["typed"] == []


@pytest.fixture()
def mcp(rig, monkeypatch):
    fastmcp = pytest.importorskip("mcp.server.fastmcp")
    monkeypatch.setattr(fleet, "OPERATOR", rig["d"] / "operator.json")
    monkeypatch.setattr(fleet, "_hosts", lambda: {"bluemac": {"ssh": "bluemac@bluemac"}})
    sessions = {"sid-v": {"state": "idle"}, "sid-me": {"state": "working"}}
    monkeypatch.setattr(fleet, "_load_sessions", lambda: sessions)
    monkeypatch.setattr(fleet, "_resolve", lambda ref: {"sketch2cnc": "sid-v"}.get(ref, ref))
    monkeypatch.setattr(fleet, "_session_of_process", lambda *a, **k: {
        "session_id": "sid-me", "pid": 1, "via": "claude", "title": ""})
    rig["remote"] = []

    def fake_remote(entry, args, timeout=30):
        rig["remote"].append(list(args))
        return dict({"delivered": "on next turn", "to": args[1]}, **rig.get("remote_reply", {}))
    monkeypatch.setattr(fleet, "_remote", fake_remote)
    monkeypatch.setattr(fastmcp.FastMCP, "run", lambda self, *a, **k: None)
    monkeypatch.delenv("FLEET_MCP_ONLY", raising=False)
    return {t.name: t.fn for t in fleet.build_mcp()._tool_manager.list_tools()}


def test_message_session_local_wakes_by_default(rig, mcp):
    out = json.loads(mcp["message_session"](session_id="sketch2cnc", message="data please"))
    assert out["wake"] == {"status": "woken"} and "woken" in out["delivery"]
    assert rig["typed"][0][0] == "%8"


def test_message_session_wake_false_only_queues(rig, mcp):
    out = json.loads(mcp["message_session"](session_id="sketch2cnc", message="fyi", wake=False))
    assert out["wake"]["status"] == "not_requested" and rig["typed"] == []
    assert out["delivered"] == "on next turn"


def test_message_session_busy_reports_queued_busy(rig, mcp):
    rig["screen"] = "busy"
    out = json.loads(mcp["message_session"](session_id="sketch2cnc", message="data please"))
    assert out["wake"]["status"] == "queued_busy" and "queued (busy)" in out["delivery"]


def test_cross_host_wake_is_decided_on_the_recipient_mac(rig, mcp):
    rig["remote_reply"] = {"wake": {"status": "woken"}, "delivered": "now (recipient woken)"}
    out = json.loads(mcp["message_session"](session_id="sid-x", message="hi", machine="bluemac"))
    args = rig["remote"][-1]
    assert args[0] == "msg" and "--wake" in args and "--no-wake" not in args
    assert out["wake"] == {"status": "woken"} and rig["typed"] == []  # nothing typed here
    mcp["message_session"](session_id="sid-x", message="hi", machine="bluemac", wake=False)
    assert "--no-wake" in rig["remote"][-1]


def test_cross_host_to_an_older_fleet_says_it_cannot_wake(rig, mcp):
    out = json.loads(mcp["message_session"](session_id="sid-x", message="hi", machine="bluemac"))
    assert out["wake"]["status"] == "queued_cannot_wake" and "older fleet" in out["wake"]["why"]


def test_wake_session_to_a_non_persona_nudges_its_pane(rig, monkeypatch):
    """wake_session used to leave a non-persona in the inbox; a session sender now nudges."""
    monkeypatch.setattr(fleet, "_inbox_and_notify", lambda sid, m, s, why, *a: (
        inbox(rig, sid=sid), {"mode": "inbox", "why": why})[1])
    monkeypatch.setattr(fleet, "_wake_target", lambda sid: {"pane": "%2", "status": "idle"})
    out = fleet._wake("sid-plain", "hello", {"trust": "verified", "session_id": "sid-me"})
    assert out["mode"] == "inbox" and out["wake"]["status"] == "woken"
    out2 = fleet._wake("sid-plain2", "hello", "dashboard")  # the owner's own surface: as before
    assert "wake" not in out2
