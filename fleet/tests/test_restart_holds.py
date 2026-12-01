"""A restart never stops a session's scheduled tasks or background work (holds.py, and the
exit-question guard in restart.py). Fake transcripts in a temp folder and a fake pane; the
pane fixtures are captures of Claude Code 2.1.322's exit dialog in a throwaway session, plus
that dialog with an invented DesignBot line (MAPSCAN watch). No real session,
transcript or pane is touched."""
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import holds  # noqa: E402
import panesend as ps  # noqa: E402
import restart as rs  # noqa: E402
from test_restart import LINE, PERSONAS, SID, World  # noqa: E402

FIX = Path(__file__).parent / "fixtures" / "panes"
MAPSCAN = ("MAPSCAN watch (see memory mapscan-notes): 1) Check the MAPSCAN queue page for news since the last check "
           "2) Open https://mapscan.example/queue/ ...")
MAPSCAN_WHY = "Not restarted: it is running a scheduled task (MAPSCAN watch, every 2 hours) that a restart would stop."


def at(s):  # "2026-11-05 12:24" local wall clock -> epoch seconds
    return datetime.strptime(s, "%Y-%m-%d %H:%M").timestamp()


def iso(t):
    return datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


NOV5 = at("2026-11-05 12:24")       # the MAPSCAN watch was created by an earlier process
NOV7 = at("2026-11-07 23:26")       # the current process started (a -c resume)
NOW = at("2026-11-12 00:24")        # the restart


class T:
    """A fake transcript: rows written the way Claude Code 2.1.322 writes them."""

    def __init__(self):
        self.rows, self.n = [], 0

    def _use(self, name, inp, t, result, tur, err=False):
        self.n += 1
        uid = f"toolu_{self.n:04d}"
        self.rows.append({"type": "assistant", "timestamp": iso(t), "sessionId": SID,
                          "message": {"role": "assistant", "content": [
                              {"type": "tool_use", "id": uid, "name": name, "input": inp}]}})
        blk = {"tool_use_id": uid, "type": "tool_result", "content": result}
        if err:
            blk["is_error"] = True
        self.rows.append({"type": "user", "timestamp": iso(t + 0.1), "sessionId": SID,
                          "message": {"role": "user", "content": [blk]}, "toolUseResult": tur})
        # the CLI also logs request copies with no timestamp; they must not count twice or break anything
        self.rows.append({"type": "api-request-blob", "message": {"content": [
            {"type": "tool_use", "id": uid, "name": name, "input": inp}, blk]}})
        return uid

    def cron(self, jid, prompt, t, human="Every 2 hours at :17", cron="17 */2 * * *", recurring=True,
             durable=False, fire=None, err=False):
        if err:
            return self._use("CronCreate", {"cron": cron, "prompt": prompt}, t, "Invalid cron expression", None, err=True)
        if recurring:
            text = (f"Scheduled recurring job {jid} ({human}). Next run: Nov 5 2:17pm. "
                    + ("Session-only (not written to disk, dies when Claude exits). " if not durable else
                       "Saved to .claude/scheduled_tasks.json. ")
                    + "Auto-expires after 7 days. Use CronDelete to cancel sooner.")
        else:
            text = (f"Scheduled one-shot task {jid} ({cron}). Next run: Dec 31 11:55pm. Session-only "
                    "(not written to disk, dies when Claude exits). It will fire once then auto-delete.")
        tur = {"id": jid, "humanSchedule": human, "recurring": recurring, "durable": durable}
        if fire is not None:
            tur["nextFireAt"] = fire * 1000.0
        return self._use("CronCreate", {"cron": cron, "prompt": prompt, "recurring": recurring, "durable": durable},
                         t, text, tur)

    def delete(self, jid, t):
        return self._use("CronDelete", {"id": jid}, t, f"Cancelled job {jid}.", {"id": jid})

    def shell(self, tid, desc, t):
        return self._use("Bash", {"command": "npm run test:export", "description": desc, "run_in_background": True}, t,
                         f"Command running in background with ID: {tid}. Output is being written to: /tmp/x/{tid}.output.",
                         {"stdout": "", "stderr": "", "interrupted": False, "backgroundTaskId": tid})

    def agent(self, aid, desc, t):
        return self._use("Agent", {"description": desc, "prompt": "..."}, t,  # async without asking for it
                         [{"type": "text", "text": f"Async agent launched successfully.\nagentId: {aid}"}],
                         {"isAsync": True, "status": "async_launched", "agentId": aid, "description": desc})

    def monitor(self, tid, desc, t, timeout_ms=1800000):
        return self._use("Monitor", {"command": "tail -f x | grep y", "description": desc}, t,
                         f"Monitor started (task {tid}, expires in 30m unless the source ends first).",
                         {"taskId": tid, "timeoutMs": timeout_ms, "persistent": False})

    def stop(self, tid, t):
        return self._use("TaskStop", {"task_id": tid}, t,
                         json.dumps({"message": f"Successfully stopped task: {tid} (sleep 900)", "task_id": tid}),
                         {"message": f"Successfully stopped task: {tid}", "task_id": tid, "task_type": "local_bash"})

    def notified(self, tid, status, t):
        self.rows.append({"type": "user", "timestamp": iso(t), "sessionId": SID, "message": {
            "role": "user", "content": f"<task-notification>\n<task-id>{tid}</task-id>\n<tool-use-id>toolu_x</tool-use-id>\n"
                                       f"<output-file>/tmp/x/{tid}.output</output-file>\n<status>{status}</status>\n"
                                       f"<summary>Background command finished</summary>\n</task-notification>"}})

    def write(self, root, folder="-Users-x-code-Design-Bot", name=None):
        p = Path(root) / folder / (name or f"{SID}.jsonl")
        p.parent.mkdir(parents=True, exist_ok=True)
        with open(p, "a") as f:
            for r in self.rows:
                f.write(json.dumps(r) + "\n")
        return p


def check(root, now=NOW, since=NOV7):
    return holds.check(SID, now, since, root)


# -- the history check ---------------------------------------------------------------------
def test_a_task_an_earlier_process_scheduled_still_counts(tmp_path):
    t = T()
    t.cron("4f5fd0bb", MAPSCAN, NOV5)  # Nov 5, before the Nov 7 process; a resume carried it over
    t.write(tmp_path)
    h = check(tmp_path)
    assert [x["id"] for x in h["tasks"]] == ["4f5fd0bb"] and h["background"] == []
    assert h["why"] == MAPSCAN_WHY


def test_deleted_expired_durable_failed_and_fired_tasks_do_not_count(tmp_path):
    t = T()
    t.cron("aaaa0001", "Old watch: x", NOV5)
    t.delete("aaaa0001", NOV5 + 3600)
    t.cron("aaaa0002", "Stale watch: x", NOW - 8 * 86400)          # recurring, past its 7 days
    t.cron("aaaa0003", "Saved watch: x", NOV5, durable=True)       # on disk, survives a restart
    t.cron("aaaa0004", "Broken: x", NOV5, err=True)
    t.cron("aaaa0005", "Reminder: x", NOV5, recurring=False, cron="0 9 6 11 *", human="0 9 6 11 *",
           fire=at("2026-11-06 09:00"))                             # one-shot, its time has passed
    t.write(tmp_path)
    assert check(tmp_path)["why"] == ""


def test_a_one_shot_still_to_come_counts(tmp_path):
    t = T()
    t.cron("c2abbab4", "Year reminder: say bye", NOV7 + 60, recurring=False, cron="55 23 31 12 *",
           human="55 23 31 12 *", fire=at("2026-12-31 23:55"))
    t.write(tmp_path)
    assert check(tmp_path)["why"] == ("Not restarted: it is running a scheduled task (Year reminder, once, "
                                      "Dec 31 at 11:55 PM) that a restart would stop.")


def test_every_transcript_file_of_the_conversation_is_read(tmp_path):
    a = T()
    a.cron("4f5fd0bb", MAPSCAN, NOV5)
    a.write(tmp_path, folder="-Users-x-code-Design-Bot")
    b = T()
    b.cron("9b9b9b9b", "Shelf watch: check the overdue list", NOV7 + 60, human="Every day at 9:17 AM", cron="17 9 * * *")
    b.write(tmp_path, folder="-Users-x")  # resumed from another folder: same id, other project folder
    s = T()
    s.cron("5a5a5a5a", "Sub watch: x", NOV7 + 120)
    s.delete("5a5a5a5a", NOV7 + 180)
    s.write(tmp_path, folder=f"-Users-x/{SID}/subagents", name="agent-a1.jsonl")
    T().write(tmp_path, name="22222222-2222-3333-4444-555555555555.jsonl")  # another conversation
    h = check(tmp_path)
    assert [x["id"] for x in h["tasks"]] == ["4f5fd0bb", "9b9b9b9b"]
    assert h["why"] == ("Not restarted: it is running 2 scheduled tasks (MAPSCAN watch, every 2 hours; "
                        "Shelf watch, every day at 9:17 AM) that a restart would stop.")
    c = T()
    c.delete("4f5fd0bb", NOV7 + 600)  # deleted later, in the other file
    c.write(tmp_path, folder="-Users-x")
    assert [x["id"] for x in check(tmp_path)["tasks"]] == ["9b9b9b9b"]


def test_background_work_of_the_current_process_counts_until_it_ends(tmp_path):
    t = T()
    t.shell("b1ceh4lec", "Run the image export test suite", NOV5)       # earlier process: died with it
    t.shell("bi01eejtt", "Run the image export test suite", NOV7 + 60)  # this process, still running
    t.shell("bdone0001", "Build", NOV7 + 70)
    t.notified("bdone0001", "completed", NOV7 + 80)
    t.shell("bstop0001", "Nap", NOV7 + 90)
    t.stop("bstop0001", NOV7 + 95)
    t.monitor("bmon00001", "wait for deploy", NOV7 + 100)          # 30 minute monitor, long over
    t.write(tmp_path)
    h = check(tmp_path)
    assert [x["id"] for x in h["background"]] == ["bi01eejtt"]
    assert h["why"] == ("Not restarted: it is running a background command (Run the image export test suite) "
                        "that a restart would stop.")
    # Start time unknown: the whole history counts (refuse rather than guess).
    assert [x["id"] for x in check(tmp_path, since=None)["background"]] == ["b1ceh4lec", "bi01eejtt"]


def test_tasks_and_background_work_are_named_together(tmp_path):
    t = T()
    t.cron("4f5fd0bb", MAPSCAN, NOV5)
    t.agent("a99265772dd351c3f", "Check parser skips blank rows", NOW - 600)
    t.monitor("bmon00002", "replay finished", NOW - 60)
    t.write(tmp_path)
    assert check(tmp_path)["why"] == (
        "Not restarted: it is running a scheduled task (MAPSCAN watch, every 2 hours) and 2 background tasks "
        "(Check parser skips blank rows; replay finished) that a restart would stop.")


def test_names_and_schedules_in_plain_words():
    assert holds.name_of(MAPSCAN) == "MAPSCAN watch"
    assert holds.name_of("Scheduled shelf-label double-print check. Look at ...") == "Scheduled shelf-label double-print check"
    assert holds.schedule_of("Every 2 hours at :17") == "every 2 hours"
    assert holds.schedule_of("Every day at 9:17 AM") == "every day at 9:17 AM"
    assert holds.schedule_of("", "*/5 * * * *") == "*/5 * * * *"


def test_no_transcript_means_nothing_held(tmp_path):
    assert check(tmp_path)["why"] == "" and holds.transcripts("x; rm -rf ~", tmp_path) == []


# -- the restart refuses, typing nothing ------------------------------------------------
def go(w, root, **kw):
    return rs.restart(SID, PERSONAS, {}, w, lambda s, e: LINE, lock_dir=root / "locks", projects=root / "p",
                      wall=lambda: NOW, **kw)


def test_restart_refuses_a_session_holding_a_scheduled_task_and_types_nothing(tmp_path):
    t = T()
    t.cron("4f5fd0bb", MAPSCAN, NOV5)
    t.write(tmp_path / "p")
    w = World()
    w.started_ = {200: NOV7}
    out = go(w, tmp_path)
    assert out["state"] == "held" and out["why"] == MAPSCAN_WHY
    assert out["held"]["tasks"][0]["id"] == "4f5fd0bb" and "line" not in out
    assert w.typed() == [] and w.keys() == [] and not w.new_sessions() and 200 in w.ps_


def test_a_stopped_session_starts_whatever_its_history_says(tmp_path):
    t = T()
    t.cron("4f5fd0bb", MAPSCAN, NOV5)
    t.write(tmp_path / "p")
    w = World(running=False)
    del w.panes_["%1"]
    assert go(w, tmp_path)["state"] == "started"  # nothing is running, so nothing can be stopped


def test_skip_task_check_is_for_a_human_and_still_never_presses_enter_on_the_dialog(tmp_path):
    t = T()
    t.cron("4f5fd0bb", MAPSCAN, NOV5)
    t.write(tmp_path / "p")
    w = Dialog()
    out = go(w, tmp_path, check_held=False)
    assert out["state"] == "held" and out["why"] == rs.HELD_EXIT
    assert w.keys() == ["Enter", "Escape"] and w.typed() == ["/exit"]


# -- /exit lands on the "Background work is running" dialog -----------------------------
def fixture(name):
    return (FIX / f"{name}.txt").read_text()


class Dialog(World):
    """/exit is answered with the CLI's real exit dialog; Escape closes it (or, when
    `stuck`, does not). Enter on the dialog would stop the tasks and exit: recorded."""

    def __init__(self, shot="exit_background_mapscan", stuck=False, **kw):
        super().__init__(exits=False, **kw)
        self.shot, self.stuck, self.dialog, self.enter_on_dialog = shot, stuck, False, 0

    def _screen(self):
        return fixture(self.shot) if self.dialog else super()._screen()

    def tmux(self, *a):
        if a[0] == "send-keys":
            key = a[-1]
            self.calls.append(a)
            if self.dialog:
                if key == "Enter":
                    self.enter_on_dialog += 1
                elif key == "Escape" and not self.stuck:
                    self.dialog = False
                return 0, ""
            if key == "Enter" and self.box == "/exit":
                self.box, self.dialog = "", True
                return 0, ""
            self.calls.pop()
        return super().tmux(*a)


@pytest.mark.parametrize("shot", ["exit_background_mapscan", "exit_background_tasks", "exit_background_shell_and_tasks"])
def test_exit_dialog_is_cancelled_with_one_escape_and_left_as_it_was(tmp_path, shot):
    w = Dialog(shot)  # the history check found nothing (no transcript), the CLI still asks
    out = go(w, tmp_path)
    assert out["state"] == "held" and out["why"] == "Not restarted: it has background work running. Left as it was."
    assert w.keys() == ["Enter", "Escape"] and w.enter_on_dialog == 0
    assert not w.dialog and 200 in w.ps_ and not w.new_sessions()


def test_an_escape_that_does_not_close_it_is_reported_and_nothing_else_is_pressed(tmp_path):
    w = Dialog(stuck=True)
    out = go(w, tmp_path)
    assert out["state"] == "exit_failed" and "needs a look" in out["why"]
    assert w.keys() == ["Enter", "Escape"] and w.enter_on_dialog == 0 and not w.new_sessions()


def test_another_process_after_escape_is_not_called_left_as_it_was(tmp_path):
    w = Dialog()
    real = w.tmux

    def swap(*a):
        r = real(*a)
        if a[0] == "send-keys" and a[-1] == "Escape":
            w.ps_.pop(200)
            w.ps_[201] = (100, "claude --resume " + SID)
        return r
    w.tmux = swap
    out = go(w, tmp_path)
    assert out["state"] == "exit_failed" and "another process" in out["why"] and not w.new_sessions()


def test_exit_question_reads_real_panes():
    for name in ("exit_background_mapscan", "exit_background_tasks", "exit_background_shell_and_tasks"):
        s = fixture(name)
        assert ps.prompt_state(s) == "none" and rs.exit_question(s), name
        assert "Background work is running" in "\n".join(ps.plain_lines(s))
    for name in ("idle_after_exit_escape", "idle_empty", "busy"):
        assert not rs.exit_question(fixture(name)), name
    assert ps.prompt_state(fixture("idle_after_exit_escape")) == "empty"
    assert not rs.exit_question("")  # a pane mid-exit with nothing drawn is not a dialog


# -- the fleet.py ends ---------------------------------------------------------------------
def test_only_a_human_at_a_terminal_can_skip_the_check(monkeypatch, capsys):
    import fleet
    seen = []
    monkeypatch.setattr(fleet, "_restart_session", lambda *a: seen.append(a) or {"state": "held"})
    fleet.cmd_restart(["Demo"])
    fleet.cmd_restart(["Demo", "--skip-task-check", "--mode", "interrupt"])
    assert seen == [("Demo", "now", False, True), ("Demo", "interrupt", False, False)]
    import inspect
    src = inspect.getsource(fleet)
    assert src.count("check_held=False") == 0 and src.count("--skip-task-check") >= 2


def test_real_process_start_time_is_read():
    import os
    import time
    t = rs.IO().started(os.getpid())
    assert t is not None and time.time() - 86400 * 30 < t <= time.time() + 1
    assert rs.IO().started(999999) is None
