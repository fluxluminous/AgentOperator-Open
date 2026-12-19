"""A clear waits for background jobs, goes ahead past servers, and the fresh session is told
what still runs (Casey, 2026-12-07 about 6:25 PM to

The 2DBot case: its approved clear waited forever on `npm run alley`, a dev server it had
started the day before, which a native /clear leaves running anyway.

Everything runs in temp folders with fake panes and a fake process table; no real session,
pane, process or agent is touched.

Run: nice -n 19 voice/bridge/.venv/bin/python -m pytest fleet/tests/test_clear_past_servers.py -q
"""
import json
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import bgwork  # noqa: E402
import clearstart  # noqa: E402
import selfclear  # noqa: E402
from test_clear_start import (NEW, OP, SID, fl, inbox, self_clear, session_start,  # noqa: E402,F401
                              write_handoff)

H = 3600
NOW = 1_800_000_000.0


def item(command, kind="command", ports=None, age=600, tid="t1"):
    return {"id": tid, "kind": kind, "command": command, "ports": ports, "started": NOW - age}


# ---------------------------------------------------------------- classification table

@pytest.mark.parametrize("it,cls,needle", [
    # 2DBot, Dec 7: `npm run alley` (node tools/alley/start.mjs) listening, 21 hours old
    (item("npm run alley", ports=[5199], age=21 * H), "server", "port 5199"),
    # the same with its processes unreadable: its age alone shows it
    (item("npm run alley", ports=None, age=21 * H), "server", "21 hours"),
    # the same only ten minutes old and not seen listening: unsure, so a job
    (item("npm run alley", ports=None, age=600), "job", "treated as a job"),
    (item("python3 -m http.server 8000", ports=[8000]), "server", "port 8000"),
    (item("python3 -m http.server 8000", ports=None), "server", "http.server"),
    (item("npx tsc --watch"), "server", "watcher"),
    (item("npm run build -- --watch"), "server", "watcher"),
    (item("tail -f /tmp/x.log"), "server", "watcher"),
    (item("npm run dev", ports=None), "server", "looks like a server"),
    (item("cd fleet && pytest -q tests/test_x.py"), "job", "pytest"),
    (item("pytest -q", ports=[5555]), "job", "pytest"),  # a test's own server: still a job
    (item("git push origin main"), "job", "git push"),
    (item("sleep 7200", age=8 * H), "job", "sleep"),  # an unknown long sleep never becomes a server
    (item("node tools/x.mjs", age=600), "job", "treated as a job"),
    (item("", kind="agent", age=30 * H), "job", "sub-agent"),
    (item("", kind="monitor", age=30 * H), "job", "monitor"),
    ("its history could not be read", "job", "cannot tell"),
])
def test_classification_table(it, cls, needle):
    out = bgwork.classify(it, NOW)
    assert out["class"] == cls and needle in out["why"], out


def test_server_age_is_a_setting():
    it = item("node tools/x.mjs", age=3 * H)
    assert bgwork.classify(it, NOW)["class"] == "job"
    _, after = bgwork.settings({"clear": {"server_after_hours": 2}})
    assert bgwork.classify(it, NOW, after)["class"] == "server"
    assert bgwork.settings({"clear": {"job_wait_minutes": "x"}}) == (bgwork.JOB_WAIT_S, bgwork.SERVER_AFTER_S)
    assert bgwork.settings({"clear": {"job_wait_minutes": 90}})[0] == 90 * 60


# ---------------------------------------------------------------- the process side

OUT = "/private/tmp/claude-501/-Users-x-2DBot/1b1dad0f/tasks/bynp1d0jd.output"
WRAP = ("/bin/zsh -c source /Users/x/.claude/shell-snapshots/snapshot-zsh-1.sh 2>/dev/null || true "
        "&& eval 'npm run alley' < /dev/null && pwd -P >| /tmp/claude-x-cwd")


def fake_run(argv):
    if argv[0] == "ps":
        return ("  100     1 1-02:00:00 claude\n"
                f"  200   100 21:00:00 {WRAP}\n"
                "  201   200 20:59:59 node tools/alley/start.mjs\n"
                "  300   100 1-02:00:00 node mcp-server.js\n"
                "  999     1 00:10 unrelated\n")
    if "-d" in argv and "1" in argv:
        return f"p200\nf1\nn{OUT}\np201\nf1\nn{OUT}\np300\nf1\npipe\n"
    if "-iTCP" in argv:
        return "p201\nf23\nn*:5199\n"
    if "cwd" in argv:
        return "p200\nfcwd\nn/Users/x/2DBot\np201\nfcwd\nn/Users/x/2DBot/tools/alley\n"
    return ""


def test_observe_links_a_task_to_its_processes_port_and_folder():
    seen = bgwork.observe(100, run=fake_run)
    assert seen["ok"] and list(seen["shells"]) == ["bynp1d0jd"]
    s = seen["shells"]["bynp1d0jd"]
    assert s["pid"] == 200 and s["pids"] == [200, 201] and s["ports"] == [5199]
    assert s["command"] == "npm run alley" and s["output"] == OUT and s["age_s"] == 21 * H
    assert s["cwd"] == "/Users/x/2DBot/tools/alley"  # the listening process's folder
    assert bgwork.observe(4242, run=fake_run) == {"ok": False, "shells": {}}  # process gone


def test_merge_classifies_the_transcript_entry_with_its_live_port():
    held = [{"id": "bynp1d0jd", "kind": "command", "name": "Start the alley renderer server",
             "command": "npm run alley", "started": NOW - 21 * H, "output": OUT},
            {"id": "bq1", "kind": "command", "name": "Run tests", "command": "pytest -q",
             "started": NOW - 60, "output": ""}]
    items = bgwork.merge(held, bgwork.observe(100, run=fake_run)["shells"], NOW)
    assert [(x["id"], x["class"]) for x in items] == [("bynp1d0jd", "server"), ("bq1", "job")]
    assert items[0]["ports"] == [5199] and items[0]["pid"] == 200 and items[1]["ports"] is None
    jobs, servers = bgwork.split(items + ["unknown thing"])
    assert [bgwork.label(x) for x in jobs] == ["Run tests, task id bq1", "unknown thing"]


def test_observe_says_when_the_process_tree_was_read_completely():
    assert bgwork.observe(100, run=fake_run)["complete"] is True
    no_lsof = lambda argv: fake_run(argv) if argv[0] == "ps" else ""
    assert bgwork.observe(100, run=no_lsof)["complete"] is False  # lsof unreadable: unknown
    lone = lambda argv: "  100     1 1-02:00:00 claude\n" if argv[0] == "ps" else ""
    assert bgwork.observe(100, run=lone) == {"ok": True, "complete": True, "shells": {}}


def test_a_finished_command_with_no_live_process_holds_nothing():
    """PromoBot, Dec 9: a download killed at 4:59 AM had no process left, but the transcript
    never said it ended, so its approved clear waited for it from 6:07 AM. With the process tree
    read completely, a background command that has no live process has ended."""
    held = [{"id": "bynp1d0jd", "kind": "command", "name": "alley", "command": "npm run alley",
             "started": NOW - 21 * H, "output": OUT},
            {"id": "b53boqug5", "kind": "command", "name": "Fetch full metadata",
             "command": "yt-dlp -j -a ids.txt > meta.jsonl", "started": NOW - 3600, "output": ""},
            {"id": "a1", "kind": "agent", "name": "Research", "started": NOW - 60}]
    seen = bgwork.observe(100, run=fake_run)["shells"]
    kept = [x["id"] for x in bgwork.merge(held, seen, NOW, finished_unseen=True)]
    assert kept == ["bynp1d0jd", "a1"]  # an agent has no process of its own to look for
    assert [x["id"] for x in bgwork.merge(held, seen, NOW)] == ["bynp1d0jd", "b53boqug5", "a1"]


def test_held_tasks_drop_a_command_whose_process_is_gone(monkeypatch):
    import fleet as fleet_mod, holds
    job = {"id": "b53boqug5", "kind": "command", "name": "Fetch full metadata",
           "command": "yt-dlp -j -a ids.txt", "started": NOW - 3600, "output": ""}
    monkeypatch.setattr(fleet_mod, "_claude_record", lambda sid: {"pid": 100, "startedAt": 0})
    monkeypatch.setattr(holds, "check", lambda sid, now, since: {"tasks": [], "background": [dict(job)],
                                                                 "unreadable": []})
    monkeypatch.setattr(holds, "transcripts", lambda sid: ["x"])
    monkeypatch.setattr(bgwork, "observe", lambda pid, run=None: bgwork.__dict__["_obs"])
    bgwork._obs = {"ok": True, "complete": True, "shells": {}}
    assert fleet_mod._self_clear_held_tasks(SID, NOW)[1] == []
    bgwork._obs = {"ok": True, "complete": False, "shells": {}}  # lsof could not be read
    assert [x["id"] for x in fleet_mod._self_clear_held_tasks(SID, NOW)[1]] == ["b53boqug5"]
    bgwork._obs = {"ok": False, "shells": {}}  # the process is gone or ps unreadable
    assert [x["id"] for x in fleet_mod._self_clear_held_tasks(SID, NOW)[1]] == ["b53boqug5"]


# ---------------------------------------------------------------- the clear itself

ALLEY = {"id": "bynp1d0jd", "kind": "command", "name": "Start the alley renderer server",
         "command": "npm run alley", "class": "server", "why": "it listens on TCP port 5199",
         "ports": [5199], "pid": 200, "cwd": "/Users/x/2DBot", "output": OUT,
         "started": time.time() - 21 * H}
TESTS = {"id": "bq1", "kind": "command", "name": "Run tests", "command": "pytest -q",
         "class": "job", "why": "its command looks like a job (pytest)", "started": time.time() - 60}


def sc_log(fl):
    p = fl.SELF_CLEAR_LOG
    return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


def test_only_servers_running_the_clear_goes_ahead_and_leaves_them(fl):
    write_handoff(fl)
    fl._s["held"] = ([], [dict(ALLEY)])
    out = self_clear(fl)
    assert out["state"] == "cleared" and fl._s["typed"] == [("%5", "/clear", SID)]
    assert sc_log(fl)[-1]["left_running"][0]["id"] == "bynp1d0jd"
    # the request answer told the agent at once that the server is left running
    req = [r for r in sc_log(fl) if r["event"] == "requested"][0]
    assert req["running"][0]["class"] == "server"


def test_the_request_answer_and_the_card_say_what_is_running(fl, monkeypatch):
    write_handoff(fl)
    fl._s["held"] = ([], [dict(ALLEY), dict(TESTS)])
    r = fl._self_clear_request({"trust": "verified", "session_id": SID, "name": "Bot", "machine": "testmac"})
    assert r["ok"] and "waits for" in r["message"] and "pytest -q" in r["message"]
    assert "left running untouched" in r["message"] and "npm run alley" in r["message"]
    asked = {}
    monkeypatch.setattr(fl, "_ask_approval", lambda q, *a, **k: asked.update(q=q) or {"outcome": "deny"})
    fl._self_clear_ask("Bot")
    assert "It waits for background work to finish: pytest -q." in asked["q"]
    assert "Left running (servers): npm run alley." in asked["q"]


def test_a_job_holds_the_clear_until_it_ends_then_it_clears_by_itself(fl):
    write_handoff(fl)
    fl._s["held"] = ([], [dict(ALLEY), dict(TESTS)])
    out = self_clear(fl)
    assert out["state"] == "waiting" and fl._s["typed"] == []
    assert "waiting for background work" in out["why"] and "bq1" in out["why"]
    assert "bynp1d0jd" not in out["why"]  # the server never holds it
    req = fl._json_file(fl.SELF_CLEAR)["Bot"]
    assert req["last_why"] == out["why"] and req["jobs_seen"] is True
    wait = [r for r in sc_log(fl) if r["event"] == "waiting"]
    assert len(wait) == 1 and wait[0]["jobs"][0]["id"] == "bq1" and wait[0]["servers"][0]["id"] == "bynp1d0jd"
    fl._self_clear_try("Bot")  # same reason: not logged again
    assert len([r for r in sc_log(fl) if r["event"] == "waiting"]) == 1
    fl._s["held"] = ([], [dict(ALLEY)])  # the tests finished
    assert fl._self_clear_try("Bot")["state"] == "cleared"
    assert fl._s["typed"] == [("%5", "/clear", SID)]


def test_a_job_may_hold_up_to_the_job_wait(fl):
    write_handoff(fl)
    fl._s["held"] = ([], [dict(TESTS)])
    self_clear(fl)
    fl._self_clear_edit(lambda d: d["Bot"].update(approved=time.time() - 15 * 60))
    assert fl._self_clear_try("Bot")["state"] == "waiting"


def test_job_wait_reached_is_reported_and_nothing_is_typed(fl, monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")  # selfclear names the owner from settings
    write_handoff(fl)
    fl._s["held"] = ([], [dict(TESTS)])
    self_clear(fl)
    fl._self_clear_edit(lambda d: d["Bot"].update(approved=time.time() - 21 * 60))
    out = fl._self_clear_try("Bot")
    assert out["state"] == "timed_out" and fl._s["typed"] == []
    told = inbox(fl, SID)[-1]["text"]
    assert "waited 20 minutes" in told and "bq1" in told and "Nothing was cleared" in told
    end = [r for r in sc_log(fl) if r["event"] == "timed_out"][-1]
    assert end["jobs"][0]["id"] == "bq1" and end["waited_s"] >= 1200
    assert end["waiting_for"] == ["a test run Bot started: Run tests"]
    # Casey hears it once through the operator, in plain words: what it still waited for, by
    # its plain name, never a task id (Dec 9).
    text, pri, _k = fl._s["told"][-1]
    assert pri == 2 and "For Casey, once, as [news]" in text  # the owner from settings
    assert ("Bot was not cleared. After 21 minutes it was still waiting for a test run Bot "
            "started: Run tests.") in text and "bq1" not in text


def test_job_wait_is_a_setting(fl):
    write_handoff(fl)
    fl._s["cfg"] = {"clear": {"job_wait_minutes": 25}}
    fl._s["held"] = ([], [dict(TESTS)])
    self_clear(fl)
    fl._self_clear_edit(lambda d: d["Bot"].update(approved=time.time() - 26 * 60))
    assert fl._self_clear_try("Bot")["state"] == "timed_out"


# ---------------------------------------------------------------- the start message

def test_the_start_message_lists_what_still_runs(fl):
    write_handoff(fl)
    fl._s["held"] = ([], [dict(ALLEY)])
    assert self_clear(fl)["state"] == "cleared"
    out = session_start(fl)
    text = inbox(fl)[0]["text"]
    assert text.startswith(clearstart.TEXT) and "Still running from before the clear" in text
    for bit in ("`npm run alley`: a server", "port 5199", "pid 200", "/Users/x/2DBot", OUT,
                "task id bynp1d0jd", "21 hours ago"):
        assert bit in text, bit
    assert out["handled"] is True


def test_the_start_message_adds_live_shells_the_fleet_sees_under_the_process(fl, monkeypatch):
    """The app's Clear passes no list: the fleet looks at the process itself (fast, no
    transcript read), and a self clear's own list is joined with what else is alive."""
    fl._s["record"] = {"status": "idle", "startedAt": 0, "pid": 100}
    monkeypatch.setattr(bgwork, "_run", fake_run)
    write_handoff(fl)
    fl._clear_mark(SID, "app", "the app")
    session_start(fl)
    text = inbox(fl)[0]["text"]
    assert "`npm run alley`: a server (it listens on TCP port 5199)" in text and "pid 200" in text


def test_nothing_running_keeps_the_plain_start_message(fl):
    write_handoff(fl)
    assert self_clear(fl)["state"] == "cleared"
    session_start(fl)
    assert inbox(fl)[0]["text"] == clearstart.TEXT
    assert clearstart.running_note([], NOW) == "" and clearstart.running_note(["x"], NOW) == ""


def test_idle_why_counts_jobs_only():
    f = {"same_session": True, "handoff": "PENDING", "ended": True, "record": "shell",
         "background": [], "servers": [ALLEY], "inbox": 0, "pane_state": "ready"}
    assert selfclear.idle_why(f) == ""
    assert selfclear.wait_cap(False, 3600) == selfclear.IDLE_WAIT_S
    assert selfclear.wait_cap(True, 3600) == 3600
    assert selfclear.wait_cap(True, 60) == selfclear.IDLE_WAIT_S  # never shorter than idle


# ---------------------------------------------------------------- Dec 19: his approval carries

def test_an_approved_clear_that_timed_out_on_a_job_keeps_his_approval(fl, monkeypatch):
    """TheCurator, Dec 19, 2026: his approved clear waited 60 minutes on a dead task, timed out,
    and he was asked again for the same clear. Now the hold ends at the job wait and his
    approval covers the agent's next request_clear (no second card)."""
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    write_handoff(fl)
    fl._s["held"] = ([], [dict(TESTS)])
    self_clear(fl)
    fl._self_clear_edit(lambda d: d["Bot"].update(permission="approval",
                                                   approved=time.time() - 21 * 60))
    fl.SELF_CLEAR_ALLOW.write_text(json.dumps({"personas": {}}))  # no standing allowance now
    assert fl._self_clear_try("Bot")["state"] == "timed_out" and fl._s["typed"] == []
    told = inbox(fl, SID)[-1]["text"]
    assert "approval stands" in told and "no new card" in told and "Never ask him again" in told
    assert "Your approval stands" in fl._s["told"][-1][0]
    assert [r for r in sc_log(fl) if r["event"] == "approval_carried"]
    assert fl._json_file(fl.SELF_CLEAR_ONCE)["Bot"]["carried"]
    # the work ended; the agent asks again: approved at once, no card
    fl._s["held"] = ([], [])
    write_handoff(fl)
    r = fl._self_clear_request({"trust": "verified", "session_id": SID, "name": "Bot",
                                "machine": "testmac"})
    assert r["ok"] and r["state"] == "approved" and "carries over" in r["message"], r
    assert "Bot" not in fl._json_file(fl.SELF_CLEAR_ONCE)  # one use


def test_a_standing_clear_that_timed_out_carries_nothing(fl):
    write_handoff(fl)
    fl._s["held"] = ([], [dict(TESTS)])
    self_clear(fl)
    fl._self_clear_edit(lambda d: d["Bot"].update(approved=time.time() - 21 * 60))
    assert fl._self_clear_try("Bot")["state"] == "timed_out"
    assert "Bot" not in fl._json_file(fl.SELF_CLEAR_ONCE)


def test_a_long_hold_is_logged_again_every_few_minutes(fl):
    write_handoff(fl)
    fl._s["held"] = ([], [dict(TESTS)])
    self_clear(fl)
    fl._self_clear_try("Bot")
    assert len([r for r in sc_log(fl) if r["event"] == "waiting"]) == 1
    fl._self_clear_edit(lambda d: d["Bot"].update(last_logged=time.time() - 6 * 60))
    fl._self_clear_try("Bot")
    assert len([r for r in sc_log(fl) if r["event"] == "waiting"]) == 2
