"""restart.py: graceful exit, busy handling, the relaunch command, the no-duplicate guard,
launch records. A fake tmux, ps and session list; no real pane or process is touched."""
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import restart as rs  # noqa: E402

RULE = "─" * 40
SID = "11111111-2222-3333-4444-555555555555"
LINE = f"claude --resume {SID} --settings /x/rc-on.json"


class World(rs.IO):
    """One pane (%1, tmux session so-Demo) running claude pid 200 under shell pid 100."""

    def __init__(self, running=True, busy=False, box="", menu=False, shell_pane=False, exits=True,
                 other_pid=None, agents_ok=True, new_sid=None, streaming=False, bg_busy=False):
        self.t = 0.0
        self.calls = []
        self.busy, self.box, self.menu, self.exits = busy, box, menu, exits
        self.streaming = streaming            # a reply is streaming: the CLI says busy, no spinner is drawn
        self.words = 0                        # what has streamed so far (grows on every look)
        self.shell_pane = shell_pane          # the pane keeps a shell when the CLI exits
        self.panes_ = {"%1": {"pid": 100, "session": "so-Demo", "command": "claude" if running else "zsh"}}
        self.ps_ = {100: (1, "-zsh")}
        self.agents_ = []
        if running:
            self.ps_[200] = (100, "claude --resume " + SID)
            # bg_busy: idle at its prompt, but background work keeps the session list at "busy"
            self.agents_.append({"pid": 200, "sessionId": SID,
                                 "status": "busy" if busy or streaming or bg_busy else "idle"})
        if other_pid:  # the same conversation, resumed by hand in another terminal
            self.ps_[other_pid] = (1, f"/Users/x/.local/bin/claude --resume {SID} --dangerously-skip-permissions")
        self.agents_ok = agents_ok
        self.new_sid = new_sid or SID
        self.buffers = {}
        self.next_pid = 300
        self.started_ = {}  # pid: wall-clock start (holds.py counts background work from it)

    # -- IO ----------------------------------------------------------------
    no_turn_yet = False

    def has_conversation(self, sid):
        return not self.no_turn_yet

    def started(self, pid):
        return self.started_.get(pid)

    def sleep(self, s):
        self.t += s

    def now(self):
        return self.t

    def procs(self):
        if getattr(self, "ps_fails", False):
            return []  # what IO.procs gives when ps times out or fails
        # a real process list always has launchd; an empty one means ps failed
        return [(1, 0, "/sbin/launchd")] + [(p, pp, c) for p, (pp, c) in self.ps_.items()]

    def agents(self):
        return list(self.agents_) if self.agents_ok else None

    def _screen(self):
        if self.menu:
            return "\n".join([RULE, " Do you want to proceed?", " ❯ 1. Yes", "   2. No"])
        spin = ["✻ Pondering… (3s)"] if self.busy else []
        if self.streaming:
            self.words += 1
        said = ["⏺ " + " ".join(["word"] * self.words)] if self.words else []
        return "\n".join(["⏺ earlier", "", *said, *spin, RULE, "❯ " + self.box, RULE, "  status"])

    def _start(self, pane, line):
        pid = self.next_pid
        self.next_pid += 1
        argv = line.split()
        while argv and "=" in argv[0] and not argv[0].startswith("-"):
            argv.pop(0)  # the shell takes VAR=value prefixes; ps shows the command
        if argv[:1] == ["nice"] and argv[1:2] == ["-n"]:
            argv = argv[3:]  # nice execs its program: ps shows the program, not nice
        self.ps_[pid] = (self.panes_[pane]["pid"], " ".join(argv))
        self.panes_[pane]["command"] = "claude"
        self.agents_.append({"pid": pid, "sessionId": self.new_sid, "status": "idle"})

    def tmux(self, *a):
        self.calls.append(a)
        if a[0] == "list-panes" and "-a" in a:
            return 0, "".join(f"{k}\t{v['pid']}\t{v['session']}\t{v['command']}\n" for k, v in self.panes_.items())
        if a[0] == "list-panes":
            name = a[a.index("-t") + 1].lstrip("=")
            return 0, "".join(k + "\n" for k, v in self.panes_.items() if v["session"] == name)
        if a[0] == "capture-pane":
            return 0, self._screen()
        if a[0] == "has-session":
            name = a[-1].lstrip("=")
            return (0 if any(v["session"] == name for v in self.panes_.values()) else 1), ""
        if a[0] == "set-buffer":
            self.buffers[a[2]] = a[-1]
            return 0, ""
        if a[0] == "paste-buffer":
            self.box += self.buffers.pop(a[a.index("-b") + 1])
            return 0, ""
        if a[0] == "send-keys":
            pane, key = a[a.index("-t") + 1], a[-1]
            if key == "Escape":
                self.busy = self.streaming = False
                for a_ in self.agents_:
                    a_["status"] = "idle"
            elif key == "Enter":
                text, self.box = self.box, ""
                if self.panes_[pane]["command"] == "claude":
                    if text == "/exit" and self.exits:
                        self.ps_.pop(200, None)
                        self.agents_ = [x for x in self.agents_ if x["pid"] != 200]
                        if self.shell_pane:
                            self.panes_[pane]["command"] = "zsh"
                        else:
                            self.ps_.pop(100, None)
                            del self.panes_[pane]
                else:
                    self._start(pane, text)
            return 0, ""
        if a[0] == "new-session":
            name, pane = a[a.index("-s") + 1], f"%{len(self.calls)}"
            self.ps_[900] = (1, "-zsh")
            self.panes_[pane] = {"pid": 900, "session": name, "command": "zsh"}
            if not a[-1].startswith("/") and a[-1] != a[a.index("-c") + 1]:
                self._start(pane, a[-1])  # a command was given: it runs in the new pane
            return 0, ""
        return 0, ""

    def typed(self):
        return [a[-1] for a in self.calls if a[0] == "set-buffer"]

    def keys(self):
        return [a[-1] for a in self.calls if a[0] == "send-keys"]

    def new_sessions(self):
        return [a for a in self.calls if a[0] == "new-session"]


PERSONAS = {SID: {"name": "Demo", "pane": "%1", "cwd": "/tmp/demo"}}


def run(w, personas=None, records=None, mode="now", moved=None, tmp=None):
    return rs.restart(SID, PERSONAS if personas is None else personas, records or {}, w,
                      lambda sid, e: LINE, mode=mode, on_moved=moved, lock_dir=tmp)


def test_persona_restart_exits_then_resumes_the_same_conversation(tmp_path):
    w = World()
    moved = []
    out = run(w, moved=lambda *a: moved.append(a), tmp=tmp_path)
    assert out["state"] == "restarted" and out["session_id"] == SID and out["pids"] == [300]
    assert w.typed() == ["/exit"] and w.keys() == ["Enter"]
    ns = w.new_sessions()
    assert len(ns) == 1 and ns[0][-1] == LINE and ns[0][ns[0].index("-s") + 1] == "so-Demo"
    assert ns[0][ns[0].index("-c") + 1] == "/tmp/demo"
    assert moved == [(SID, SID, out["pane"])]
    assert "line" not in out  # the launch line is never part of the answer


def test_busy_session_is_left_alone_unless_interrupt_was_chosen(tmp_path):
    w = World(busy=True)
    out = run(w, tmp=tmp_path)
    assert out["state"] == "busy" and w.typed() == [] and w.keys() == [] and not w.new_sessions()
    w = World(busy=True)
    out = run(w, mode="interrupt", tmp=tmp_path)
    assert out["state"] == "restarted" and w.keys() == ["Escape", "Enter"] and w.typed() == ["/exit"]


def test_a_streaming_reply_counts_as_busy_though_the_pane_shows_no_spinner(tmp_path):
    w = World(streaming=True)
    assert "Pondering" not in w._screen()
    out = run(w, tmp=tmp_path)
    assert out["state"] == "busy" and w.typed() == [] and w.keys() == [] and not w.new_sessions()
    w = World(streaming=True)
    assert run(w, mode="interrupt", tmp=tmp_path)["state"] == "restarted" and w.keys() == ["Escape", "Enter"]


def stop_bg(w, tmp, mode="now", **kw):
    return rs.restart(SID, PERSONAS, {}, w, lambda sid, e: LINE, mode=mode, lock_dir=tmp,
                      stop_background=True, **kw)


def test_background_work_keeps_the_list_busy_and_only_stop_background_restarts_it(tmp_path):
    # Today's failure: an empty quiet prompt, but background work keeps the session list "busy".
    # Since 2026-12-06 a quiet prompt with no live sub-agent is not mid-turn (a stale "busy",
    # L-126); background work the CLI still holds is caught by its exit dialog (Escape, held).
    w = World(bg_busy=True)
    assert run(w, tmp=tmp_path)["state"] == "restarted" and w.typed() == ["/exit"]
    w = World(bg_busy=True)
    out = stop_bg(w, tmp_path)
    assert out["state"] == "restarted" and w.typed() == ["/exit"] and w.keys() == ["Enter"]
    assert "stopped_background" not in out  # no dialog came up, so nothing was stopped by us
    assert sum(1 for a in w.calls if a[0] == "capture-pane") >= 2  # read twice, QUIET_GAP apart
    assert w.t >= rs.QUIET_GAP
    w = World(bg_busy=True)
    out = stop_bg(w, tmp_path, mode="interrupt")
    assert out["state"] == "restarted" and w.keys() == ["Enter"]  # quiet: no Escape is needed


def test_stop_background_never_cuts_a_streaming_reply(tmp_path):
    w = World(streaming=True)  # no spinner, no footer hint, the list says busy, the text grows
    out = stop_bg(w, tmp_path)
    assert out["state"] == "busy" and w.typed() == [] and w.keys() == [] and not w.new_sessions()
    w = World(bg_busy=True)
    real = w._screen
    w._screen = lambda: real().replace("  status", "  ⏵⏵ bypass permissions on · esc to interrupt")
    assert stop_bg(w, tmp_path)["state"] == "busy" and w.typed() == []  # the footer says a turn runs
    w = World(busy=True, bg_busy=True)
    assert stop_bg(w, tmp_path)["state"] == "busy" and w.typed() == []  # the spinner, as always


@pytest.mark.parametrize("kw,why", [({"box": "half a thought"}, "unsent text"), ({"menu": True}, "menu")])
def test_stop_background_still_refuses_text_or_a_menu(tmp_path, kw, why):
    w = World(bg_busy=True, **kw)
    out = stop_bg(w, tmp_path, mode="interrupt")
    assert out["state"] == "not_ready" and why in out["why"]
    assert w.typed() == [] and w.keys() == [] and not w.new_sessions()


def test_no_exit_when_busy_cannot_be_checked_or_the_pane_holds_another_conversation(tmp_path):
    w = World()
    real = w.agents
    looks = []

    def agents():
        looks.append(1)
        return None
    w.agents = agents
    out = run(w, tmp=tmp_path)
    assert out["state"] == "not_ready" and "could not check" in out["why"] and w.typed() == []
    w = World()
    w.agents_[0]["sessionId"] = "99999999-2222-3333-4444-555555555555"  # /clear gave the pane a new conversation
    out = run(w, tmp=tmp_path)
    # the pane is not taken for its own (pane_is_its_own), and nothing is started next to it
    assert out["state"] == "refused" and out["pane"] is None and "still running" in out["why"]
    assert w.typed() == [] and w.keys() == [] and not w.new_sessions()
    assert real is not None and looks


@pytest.mark.parametrize("kw,why", [({"box": "half a thought"}, "unsent text"), ({"menu": True}, "menu")])
def test_never_exits_over_text_or_a_menu(tmp_path, kw, why):
    w = World(**kw)
    out = run(w, mode="interrupt", tmp=tmp_path)
    assert out["state"] == "not_ready" and why in out["why"]
    assert w.typed() == [] and w.keys() == [] and not w.new_sessions()


def test_a_cli_that_does_not_exit_is_not_killed_and_nothing_is_started(tmp_path):
    w = World(exits=False)
    out = run(w, tmp=tmp_path)
    assert out["state"] == "exit_failed" and not w.new_sessions()
    assert not any(a[0] in ("kill-session", "kill-pane", "kill-server") for a in w.calls)
    assert 200 in w.ps_


def test_no_second_process_on_a_conversation_running_elsewhere(tmp_path):
    # The HouseKit case: its pane is gone, but the conversation was resumed by hand elsewhere.
    w = World(running=False, other_pid=91139)
    del w.panes_["%1"]
    out = run(w, tmp=tmp_path)
    assert out["state"] == "refused" and out["pids"] == [91139] and "second one was not started" in out["why"]
    assert not w.new_sessions() and w.typed() == []


def test_open_elsewhere_is_refused_before_its_pane_is_stopped(tmp_path):
    """L-126 (graymac, 2026-12-04): it stopped the pane, then refused because a 23-day-old
    Terminal copy ran the same conversation, and left the session down."""
    w = World(other_pid=91139)  # running in its pane AND resumed by hand elsewhere
    out = run(w, tmp=tmp_path)
    assert out["state"] == "refused" and out["pids"] == [91139]
    assert "terminal was not stopped" in out["why"]
    assert w.typed() == [] and w.keys() == [] and 200 in w.ps_ and not w.new_sessions()


def test_live_subagents_refuse_with_the_reason_and_stale_ones_do_not(tmp_path):
    import os
    import time as _t
    proj = tmp_path / "projects"
    sub = proj / "-x" / SID / "subagents"
    sub.mkdir(parents=True)
    f = sub / "agent-abc.jsonl"
    f.write_text("{}\n")
    now = _t.time()
    os.utime(f, (now - 30, now - 30))
    w = World(bg_busy=True)
    out = rs.restart(SID, PERSONAS, {}, w, lambda s, e: LINE, lock_dir=tmp_path, projects=proj,
                     wall=lambda: now)
    assert out["state"] == "held" and out["held"] == {"subagents": 1}
    assert "1 sub-agent is still working (the newest wrote 30 s ago)" in out["why"]
    assert "Nothing was stopped" in out["why"] and w.typed() == [] and w.keys() == []
    os.utime(f, (now - 600, now - 600))  # finished ten minutes ago: a stale "busy"
    w = World(bg_busy=True)
    out = rs.restart(SID, PERSONAS, {}, w, lambda s, e: LINE, lock_dir=tmp_path, projects=proj,
                     wall=lambda: now)
    assert out["state"] == "restarted" and w.typed() == ["/exit"]


def test_guard_also_trusts_the_clis_own_session_list(tmp_path):
    w = World(running=False)
    del w.panes_["%1"]
    w.ps_[777] = (1, "claude -c")  # started with -c: the id is not in its command line
    w.agents_.append({"pid": 777, "sessionId": SID, "status": "idle"})
    assert rs.conversation_pids(SID, w) == [777]
    assert run(w, tmp=tmp_path)["state"] == "refused" and not w.new_sessions()


def test_nothing_starts_when_the_session_list_cannot_be_read(tmp_path):
    w = World(running=False, agents_ok=False)
    del w.panes_["%1"]
    out = run(w, tmp=tmp_path)
    assert out["state"] == "refused" and "could not check" in out["why"] and not w.new_sessions()


def test_tmux_and_fleet_commands_that_mention_the_id_are_not_sessions():
    w = World(running=False)
    w.ps_[5] = (1, f"tmux new-session -d -s so-Demo -c /tmp/demo claude --resume {SID}")
    w.ps_[6] = (1, f"python3 /x/fleet/fleet.py restart {SID}")
    w.ps_[7] = (1, f"ssh host zsh -lc 'python3 fleet.py restart {SID}'")
    assert rs.conversation_pids(SID, w) == []


def test_start_again_for_a_stopped_persona(tmp_path):
    w = World(running=False)
    del w.panes_["%1"]
    out = run(w, tmp=tmp_path)
    assert out["state"] == "started" and out["pids"] == [300] and w.typed() == []
    assert len(w.new_sessions()) == 1


def test_recorded_session_is_restarted_in_its_own_shell_with_resume(tmp_path):
    personas = {SID: {"name": "DemoBot", "pane": "%1", "cwd": "/tmp/demo", "external": True}}
    records = {"so-Demo": {"name": "DemoBot", "tmux": "so-Demo", "cwd": "/tmp/demo",
                           "command": "PATH=$HOME/bin:$PATH FOO=$HOME/x claude --channels a b --remote-control DemoBot --dangerously-skip-permissions -c"}}
    w = World(shell_pane=True)
    out = run(w, personas=personas, records=records, tmp=tmp_path)
    assert out["state"] == "restarted" and out["kind"] == "recorded"
    assert w.typed() == ["/exit", "PATH=$HOME/bin:$PATH FOO=$HOME/x nice -n 5 claude --channels a b --remote-control DemoBot "
                         f"--dangerously-skip-permissions --resume {SID}"]
    assert not w.new_sessions()  # typed into the shell it already has


def test_session_fleet_did_not_start_and_has_no_record_is_left_alone(tmp_path):
    personas = {SID: {"name": "Mystery", "pane": "%1", "cwd": "/tmp/demo", "external": True}}
    w = World()
    out = run(w, personas=personas, tmp=tmp_path)
    assert out["state"] == "unsupported" and out["why"] == rs.NOT_OURS and w.calls and not w.typed() and not w.keys()
    out = rs.restart(SID, {}, {}, World(), lambda s, e: LINE, lock_dir=tmp_path)  # not registered at all
    assert out["state"] == "unsupported"


def test_a_record_for_another_folder_does_not_match(tmp_path):
    personas = {SID: {"name": "DemoBot", "pane": "%1", "cwd": "/tmp/demo", "external": True}}
    records = {"so-Demo": {"name": "DemoBot", "tmux": "so-Demo", "cwd": "/tmp/elsewhere", "command": "claude -c"}}
    assert run(World(), personas=personas, records=records, tmp=tmp_path)["state"] == "unsupported"


def test_shell_pane_running_something_else_is_not_typed_into(tmp_path):
    w = World(running=False)
    w.panes_["%1"]["command"] = "vim"
    out = run(w, tmp=tmp_path)
    assert out["state"] == "refused" and "not a shell" in out["why"] and w.typed() == []


def test_resume_line():
    assert rs.resume_line("claude --remote-control X --dangerously-skip-permissions -c", SID) == \
        f"claude --remote-control X --dangerously-skip-permissions --resume {SID}"
    assert rs.resume_line("claude --continue --x", SID) == f"claude --resume {SID} --x"
    assert rs.resume_line("claude --resume 376c3ad2-0000-ce15-9749-17879dbff78d --x", SID) == f"claude --resume {SID} --x"
    assert rs.resume_line("claude --channels plugin:discord@claude-plugins-official", SID).endswith(f" --resume {SID}")
    with pytest.raises(ValueError):
        rs.resume_line("claude -c", "x; rm -rf ~")


def test_launch_yaml_is_read_and_recorded_in_fleet_state(tmp_path):
    y = tmp_path / "launch.yaml"
    y.write_text("""# comment
sessions:
  - tabName: DemoBot
    tmuxName: demo
    cwd: ~/code/DemoBot
    env:
      STATE_DIR: ~/.x
    # a note
    command: PATH=$HOME/bin:$PATH claude --remote-control DemoBot --dangerously-skip-permissions -c

  - tabName: Shell Only
    tmuxName: shell
    cwd: ~
  # - tabName: Off
  #   tmuxName: off
  #   command: claude
""")
    before = y.read_text()
    recs = rs.import_records(y, tmp_path / "state" / "launch-records.json", now=1.0)
    assert list(recs) == ["demo"] and recs["demo"]["name"] == "DemoBot" and recs["demo"]["cwd"] == "~/code/DemoBot"
    assert recs["demo"]["command"].endswith("--dangerously-skip-permissions -c")
    assert y.read_text() == before
    saved = json.loads((tmp_path / "state" / "launch-records.json").read_text())
    assert saved == recs and oct((tmp_path / "state" / "launch-records.json").stat().st_mode)[-3:] == "600"


def test_plan_says_what_would_happen_without_the_line():
    p = rs.plan(SID, PERSONAS, {}, World(), lambda s, e: LINE)
    assert p["can"] and p["kind"] == "persona" and p["running"] and p["line"] == LINE
    assert "line" not in rs.public(p)


def test_revive_does_not_start_a_second_process(monkeypatch, capsys):
    """fleet.py revive (launchd, every 5 min): a persona whose pane died but whose
    conversation runs elsewhere is left alone (the duplicate HouseKit of 2026-11-11)."""
    import subprocess

    import fleet
    monkeypatch.setattr(fleet, "_personas", lambda: {SID: {"name": "Demo", "pane": "%9", "cwd": "/tmp/demo"}})
    monkeypatch.setattr(fleet, "_pane_alive", lambda pane: False)
    monkeypatch.setattr(fleet, "_conversation_live", lambda sid: [91139])

    def no_run(*a, **kw):
        raise AssertionError(f"revive started something: {a}")
    monkeypatch.setattr(subprocess, "run", no_run)
    monkeypatch.setattr(fleet, "_edit_personas", no_run)
    fleet.cmd_revive([])
    out = json.loads(capsys.readouterr().out)
    assert out == [{"persona": "Demo", "status": "already running (process 91139), not started twice"}]


def test_fleet_restart_plan_and_unknown_session(monkeypatch, tmp_path):
    import fleet
    monkeypatch.setattr(fleet, "_personas", lambda: dict(PERSONAS))
    monkeypatch.setattr(fleet, "_successors", lambda: {})
    monkeypatch.setattr(fleet, "LAUNCH_RECORDS", tmp_path / "none.json")
    monkeypatch.setattr(fleet, "_restart_io", lambda: World())
    monkeypatch.setattr(fleet, "_find_bin", lambda n: "/bin/claude")
    seen = []

    def launch(name, binary, model="", resume="", entry=None, mode=""):
        seen.append((name, binary, resume, entry))
        return f"{binary} --resume {resume} --name {name} --settings /x/rc-on.json", {"auth": "login"}
    monkeypatch.setattr(fleet, "_claude_launch", launch)  # the one builder revive uses too
    p = fleet._restart_session("Demo", plan_only=True)
    assert p["can"] and p["kind"] == "persona" and p["running"] and "line" not in p
    assert fleet._persona_resume_line(SID, PERSONAS[SID]) == f"/bin/claude --resume {SID} --name Demo --settings /x/rc-on.json"
    assert seen[-1] == ("Demo", "/bin/claude", SID, PERSONAS[SID])
    assert fleet._restart_session("nobody", plan_only=True)["can"] is False


def test_a_recorded_session_that_fleet_never_registered_is_found_by_its_live_process(tmp_path):
    # ZestFX, DeskBot: in the launcher's file, not in fleet's persona registry.
    records = {"so-Demo": {"name": "DemoBot", "tmux": "so-Demo", "cwd": "/tmp/demo", "command": "claude --remote-control DemoBot -c"}}
    w = World(shell_pane=True)
    w.agents_[0].update(cwd="/tmp/demo", name="DemoBot")
    p = rs.plan(SID, {}, records, w)
    assert p["can"] and p["kind"] == "recorded" and p["pane"] == "%1" and p["running"] and p["name"] == "DemoBot"
    out = run(w, personas={}, records=records, tmp=tmp_path)
    assert out["state"] == "restarted" and w.typed() == ["/exit", f"nice -n 5 claude --remote-control DemoBot --resume {SID}"]
    assert rs.plan(SID, {}, {}, World())["can"] is False  # no record: still not ours


# -- launch records written on every Mac, and the same mode and name on restart ----------
SID2 = "99999999-8888-7777-6666-555555555555"


def builder(sid, e):
    """The launch builder's shape (fleet's _mode_flag): the mode from the entry, bypass as the
    skip flag, no flag when the entry names none."""
    mode = e.get("permission_mode") or ("bypassPermissions" if e.get("skip_permissions") else "")
    flag = (" --dangerously-skip-permissions" if mode == "bypassPermissions"
            else f" --permission-mode {mode}" if mode else "")
    return f"claude --resume {sid} --name {e.get('name')}{flag} --settings /x/rc-on.json"


def test_permission_mode_and_name_are_read_from_a_command_line():
    assert rs.permission_mode("claude --dangerously-skip-permissions -c") == "bypassPermissions"
    assert rs.permission_mode("claude --permission-mode bypassPermissions") == "bypassPermissions"
    assert rs.permission_mode("claude --permission-mode=plan --resume x") == "plan"
    assert rs.permission_mode("claude --resume x --settings y") == "none"  # the Mac's own defaultMode
    assert rs.same_mode("manual", "default") and not rs.same_mode("manual", "none")
    assert rs.name_flag("claude --name 'Gar den' --resume x") == "Gar den" and rs.name_flag("claude -c") == ""


def test_records_mirror_the_personas_fleet_launched_and_follow_a_new_id(tmp_path):
    path = tmp_path / "launch-records.json"
    path.write_text(json.dumps({"health": {"name": "FitBot", "tmux": "health", "cwd": "~", "command": "claude -c"}}))
    reg = {SID: {"name": "Garden", "pane": "%1", "cwd": "/tmp/g", "skip_permissions": True, "launch": {"auth": "login"}},
           "codex-x": {"name": "x", "harness": "codex"},
           SID2: {"name": "FitBot", "pane": "%4", "cwd": "~", "external": True}}
    recs = rs.sync_fleet_records(path, reg, "bluemac", now=5.0)
    assert recs["health"]["command"] == "claude -c"  # the launcher's imported line is kept as is
    assert recs["so-Garden"] == {"kind": "fleet", "session_id": SID, "name": "Garden", "tmux": "so-Garden",
                                 "cwd": "/tmp/g", "permission": "bypassPermissions", "machine": "bluemac", "recorded": 5.0}
    assert json.loads(path.read_text()) == recs and oct(path.stat().st_mode)[-3:] == "600"
    # revive gave it a new session id: the record moves with it and keeps its mode
    reg2 = {"aaaaaaaa-2222-3333-4444-555555555555": dict(reg[SID], pane="%7")}
    recs = rs.sync_fleet_records(path, reg2, "bluemac", now=9.0)
    assert recs["so-Garden"]["session_id"].startswith("aaaaaaaa") and recs["so-Garden"]["permission"] == "bypassPermissions"
    before = path.stat().st_mtime_ns
    rs.sync_fleet_records(path, reg2, "bluemac", now=12.0)
    assert path.stat().st_mtime_ns == before  # nothing changed: not written
    assert rs.sync_fleet_records(path, {}, "bluemac") == {"health": recs["health"]}  # released: record gone


def test_a_persona_registered_by_hand_is_recorded_in_the_mode_its_process_runs(tmp_path):
    w = World()
    w.ps_[200] = (100, f"claude --resume {SID} --dangerously-skip-permissions")
    recs = rs.sync_fleet_records(tmp_path / "r.json", PERSONAS, "graymac", now=1.0,
                                 look=lambda e: rs.look_at_pane(e, w))
    assert recs["so-Demo"]["permission"] == "bypassPermissions" and recs["so-Demo"]["tmux"] == "so-Demo"
    # later, with the process gone, the record still knows
    recs = rs.sync_fleet_records(tmp_path / "r.json", PERSONAS, "graymac", look=lambda e: {})
    assert recs["so-Demo"]["permission"] == "bypassPermissions"
    # one fleet started in a chosen mode is recorded in that mode, without looking
    recs = rs.sync_fleet_records(tmp_path / "r2.json", {SID: dict(PERSONAS[SID], permission_mode="plan")}, "graymac",
                                 look=lambda e: 1 / 0)
    assert recs["so-Demo"]["permission"] == "plan"


def test_restart_keeps_the_permission_mode_the_session_ran_in(tmp_path):
    # Registered without the skip flag, but its process runs with it: it comes back with it.
    w = World()
    w.ps_[200] = (100, f"claude --resume {SID} --dangerously-skip-permissions")
    p = rs.plan(SID, PERSONAS, {}, w, builder)
    assert p["can"] and p["permission"] == "bypassPermissions" and "--dangerously-skip-permissions" in p["line"]
    out = rs.restart(SID, PERSONAS, {}, w, builder, lock_dir=tmp_path)
    assert out["state"] == "restarted" and "--dangerously-skip-permissions" in w.new_sessions()[0][-1]
    # And the other way round: the entry says skip, the process runs with no flag: still none.
    w = World()
    p = rs.plan(SID, {SID: dict(PERSONAS[SID], skip_permissions=True)}, {}, w, builder)
    assert p["can"] and p["permission"] == "none" and "--dangerously" not in p["line"] and "--permission-mode" not in p["line"]
    # Any mode the launcher can start is kept: plan stays plan.
    w = World()
    w.ps_[200] = (100, f"claude --resume {SID} --permission-mode plan")
    p = rs.plan(SID, PERSONAS, {}, w, builder)
    assert p["can"] and p["permission"] == "plan" and "--permission-mode plan" in p["line"]


def test_a_stopped_persona_comes_back_in_its_recorded_mode(tmp_path):
    w = World(running=False)
    del w.panes_["%1"]
    records = {"so-Demo": {"kind": "fleet", "session_id": SID, "name": "Demo", "tmux": "so-Demo",
                           "permission": "bypassPermissions"}}
    out = rs.restart(SID, PERSONAS, records, w, builder, lock_dir=tmp_path)
    assert out["state"] == "started" and "--dangerously-skip-permissions" in w.new_sessions()[0][-1]


def test_a_mode_the_builder_cannot_give_or_a_changed_name_is_refused(tmp_path):
    w = World()
    w.ps_[200] = (100, f"claude --resume {SID} --permission-mode plan")
    out = rs.restart(SID, PERSONAS, {}, w, lambda s, e: f"claude --resume {s}", lock_dir=tmp_path)  # this CLI dropped it
    assert out["state"] == "unsupported" and "different permission mode" in out["why"] and not w.typed()
    w = World()
    w.ps_[200] = (100, f"claude --resume {SID} --dangerously-skip-permissions")
    out = rs.restart(SID, PERSONAS, {}, w, lambda s, e: f"claude --resume {s}", lock_dir=tmp_path)
    assert out["state"] == "unsupported" and "different permission mode" in out["why"] and not w.typed()
    out = rs.restart(SID, PERSONAS, {}, World(), lambda s, e: f"claude --resume {s} --name Other", lock_dir=tmp_path)
    assert out["state"] == "unsupported" and "different name" in out["why"]


def test_a_session_that_never_had_a_turn_is_not_exited(tmp_path):
    # Seen live: --resume of a conversation with no transcript exits at once, so the exit
    # would have left nothing running. Nothing is done and the plan says why.
    w = World()
    w.no_turn_yet = True
    out = rs.restart(SID, PERSONAS, {}, w, builder, lock_dir=tmp_path)
    assert out["state"] == "unsupported" and out["why"] == rs.NO_TURN_YET and not w.typed() and not w.keys()


def test_every_persona_write_leaves_a_launch_record_on_this_mac(monkeypatch, tmp_path):
    import fleet
    monkeypatch.setattr(fleet, "PERSONAS", tmp_path / "personas.json")
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "_restart_io", lambda: World())
    monkeypatch.setattr(fleet, "_this_machine", lambda: "graymac")
    entry = {"name": "Garden", "pane": "%1", "cwd": "/tmp/g", "skip_permissions": True, "launch": {"auth": "login"}}
    fleet._edit_personas(lambda r: r.__setitem__(SID, entry))  # what create and adopt do
    recs = json.loads(fleet.LAUNCH_RECORDS.read_text())
    assert recs["so-Garden"]["session_id"] == SID and recs["so-Garden"]["permission"] == "bypassPermissions"
    assert recs["so-Garden"]["machine"] == "graymac"
    fleet._restart_moved(SID, SID2, "%9")  # a restart that came back under a new id
    assert json.loads(fleet.LAUNCH_RECORDS.read_text())["so-Garden"]["session_id"] == SID2

    def broken(*a, **kw):
        raise OSError("disk full")
    monkeypatch.setattr(fleet._restart_mod(), "sync_fleet_records", broken)
    fleet._edit_personas(lambda r: r[SID2].__setitem__("voice", "af_x"))  # a record failure never breaks the write
    assert json.loads(fleet.PERSONAS.read_text())[SID2]["voice"] == "af_x"


def test_fleet_restart_reads_the_record_on_the_mac_it_runs_on(monkeypatch, tmp_path, capsys):
    import fleet
    monkeypatch.setattr(fleet, "_personas", lambda: {SID: {"name": "Demo", "pane": "%1", "cwd": "/tmp/demo"}})
    monkeypatch.setattr(fleet, "_successors", lambda: {})
    w = World(running=False)
    del w.panes_["%1"]
    monkeypatch.setattr(fleet, "_restart_io", lambda: w)
    fleet.LAUNCH_RECORDS.write_text(json.dumps({"so-Demo": {"kind": "fleet", "session_id": SID, "name": "Demo",
                                                            "tmux": "so-Demo", "permission": "bypassPermissions"}}))
    monkeypatch.setattr(fleet, "_find_bin", lambda n: "/bin/claude")
    monkeypatch.setattr(fleet, "_claude_launch", lambda name, binary, model="", resume="", entry=None, mode="":
                        (builder(resume, dict(entry or {}, name=name)), {}))
    fleet.cmd_launch_records(["list"])
    assert json.loads(capsys.readouterr().out)[0]["permission"] == "bypassPermissions"
    p = fleet._restart_session("Demo", plan_only=True)
    assert p["can"] and p["permission"] == "bypassPermissions" and "line" not in p


# --------------------------------------------------------------------------
# The live-session list never polls the claude CLI (it reads the login keychain).
# 2026-11-25: polling `claude agents --json` took down bluemac's securityd.
# --------------------------------------------------------------------------
def test_agents_come_from_session_files_not_the_cli(tmp_path):
    import os
    me = os.getpid()
    (tmp_path / f"{me}.json").write_text(json.dumps({"pid": me, "sessionId": "mine", "cwd": "/x", "startedAt": 1,
                                                     "kind": "interactive", "status": "shell"}))
    (tmp_path / "999999.json").write_text(json.dumps({"pid": 999999, "sessionId": "dead", "kind": "interactive"}))
    (tmp_path / "bad.json").write_text("{nope")
    io = rs.IO(claude_bin="/nonexistent/claude-must-not-run")
    io.sessions_dir = tmp_path
    io.cli_agents = lambda: pytest.fail("the CLI ran although the session files are there")
    agents = io.agents()
    assert [(a["sessionId"], a["status"]) for a in agents] == [("mine", "busy")]


def test_cli_fallback_at_most_once_a_minute(tmp_path):
    io = rs.IO(claude_bin="/nonexistent/claude-must-not-run")
    io.sessions_dir = tmp_path / "missing"
    runs = []
    io.cli_agents = lambda: runs.append(1) or [{"sessionId": "x"}]
    assert io.agents() == [{"sessionId": "x"}]
    for _ in range(30):
        assert io.agents() is None
    assert len(runs) == 1
    io._cli_next = 0.0
    io.agents()
    assert len(runs) == 2


def test_agents_from_records_rules():
    starts = {10: rs._utc_start("Tue Nov 17 23:30:39 2026"), 30: rs._utc_start("Wed Nov 18 01:00:00 2026"),
              40: 1.0, 50: 1.0}
    recs = [{"pid": 10, "sessionId": "a", "procStart": "Tue Nov 17 23:30:39 2026", "kind": "interactive",
             "status": "idle", "startedAt": 2},
            {"pid": 30, "sessionId": "reused", "procStart": "Tue Nov 17 23:30:39 2026", "kind": "interactive"},
            {"pid": 40, "sessionId": "parked", "kind": "bg", "parkedJobId": "j"},
            {"pid": 50, "sessionId": "bg", "kind": "bg", "status": "waiting", "startedAt": 1},
            {"pid": 99, "sessionId": "gone", "kind": "interactive"}]
    got = rs.agents_from_records(recs, starts)
    assert [(a["sessionId"], a["kind"], a.get("status")) for a in got] == [("bg", "background", "waiting"),
                                                                           ("a", "interactive", "idle")]
