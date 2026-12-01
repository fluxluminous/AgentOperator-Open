"""Bringing an existing Claude Code session into the fleet (adopt), and the fork guards
around it (wake, revive).

Rules under test: a session that any process runs (the Claude desktop app, a terminal,
another program) is never taken over, and neither is one whose liveness cannot be checked;
a closed one resumes by id in a fleet pane with Remote Control on, under its own Claude
name, in its own permission mode, its folder pre-trusted, registered as an adopted persona;
a failed start closes its pane and returns the screen. The list of existing sessions is read
only. A headless wake or a revive never starts a second process on a live conversation.

Everything runs in a temp HOME with fake transcripts, a fake tmux and a fake process list.
No real session is listed, started, resumed or typed into.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_adopt.py -q
"""
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402
from test_launch_auth import World  # noqa: E402

SID_A = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa"
SID_B = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb"
SID_C = "cccccccc-3333-4333-8333-cccccccccccc"
SID_D = "dddddddd-4444-4444-8444-dddddddddddd"
REAL_OWNERS = fleet._session_owners


@pytest.fixture()
def fl(tmp_path, monkeypatch):
    home = tmp_path / "home"
    (home / ".claude" / "projects").mkdir(parents=True)
    (home / ".claude" / "sessions").mkdir(parents=True)
    monkeypatch.setenv("HOME", str(home))
    d = tmp_path / "fleet"
    d.mkdir()
    for name, path in {"FLEET_DIR": d, "STATUS_LOG": d / "status.jsonl",
                       "INBOX_DIR": d / "inbox", "PERSONAS": d / "personas.json",
                       "POLICY": d / "policy.json", "LINEAGE": d / "lineage.json",
                       "OPERATOR": d / "operator.json", "AUTH_TOKEN": d / "no.token",
                       "AUTH_PROBE_CACHE": d / "auth-probe.json",
                       "FLEET_CONFIG": d / "config.json", "WAKE_LOG_DIR": d / "wake-logs",
                       "NAG_MUTES": d / "nag-mutes.json"}.items():
        monkeypatch.setattr(fleet, name, path)
    monkeypatch.setattr(fleet, "_find_bin", lambda name: f"/opt/bin/{name}")
    monkeypatch.setattr(fleet.time, "sleep", lambda s: None)
    monkeypatch.setattr(fleet, "_wait_session_start", lambda *a, **k: SID_A)
    monkeypatch.setattr(fleet, "_this_machine", lambda: "testmac")
    monkeypatch.setattr(fleet, "TEMP_ROOTS", ("/nowhere/",))  # pytest's folders are temp ones
    monkeypatch.delenv("CLAUDE_CODE_OAUTH_TOKEN", raising=False)
    w = World()
    monkeypatch.setattr(subprocess, "run", w.run)
    fleet._w = w
    fleet._home = home
    fleet._owners = {}
    monkeypatch.setattr(fleet, "_session_owners", lambda: fleet._owners)
    return fleet


def transcript(fl, sid, cwd, *records, entry="cli", age=0.0, folder="-proj"):
    """A transcript in the temp HOME: one user turn plus the given records."""
    p = fl._home / ".claude" / "projects" / folder / f"{sid}.jsonl"
    p.parent.mkdir(parents=True, exist_ok=True)
    rows = [{"type": "user", "sessionId": sid, "cwd": str(cwd), "entrypoint": entry,
             "message": {"role": "user", "content": "hello"}}] + list(records)
    p.write_text("".join(json.dumps(r) + "\n" for r in rows))
    t = time.time() - age
    os.utime(p, (t, t))
    return p


def title(name):
    return {"type": "custom-title", "customTitle": name}


def launches(fl):
    return [c["argv"] for c in fl._w.calls if "new-session" in c["argv"]]


# ------------------------------------------------------------ fix 1: the liveness guard

@pytest.mark.parametrize("where,words", [("desktop", "Claude desktop app"),
                                         ("terminal", "open in a terminal"),
                                         ("program", "Another program")])
def test_adopt_refuses_a_session_that_is_open_anywhere(fl, tmp_path, where, words):
    transcript(fl, SID_A, tmp_path, title("Spring Issue"))
    fl._owners = {SID_A: [{"pid": 4242, "where": where}]}
    out = fl._adopt(SID_A)
    assert out.get("open") == where and words in out["error"]
    assert launches(fl) == [] and not fl.PERSONAS.exists()
    assert "tmux" not in out["error"]


def test_adopt_refuses_when_it_cannot_check(fl, tmp_path):
    """The old guard trusted the last hook event; a desktop quit or a crash may never send
    SessionEnd. Now: no process list, no adopt."""
    transcript(fl, SID_A, tmp_path, title("Spring Issue"))
    fl._owners = None
    out = fl._adopt(SID_A)
    assert "Could not check" in out["error"] and launches(fl) == []


def test_adopt_ignores_a_stale_session_end_and_trusts_the_process_list(fl, tmp_path, monkeypatch):
    transcript(fl, SID_A, tmp_path, title("Spring Issue"))
    monkeypatch.setattr(fl, "_load_sessions", lambda: {SID_A: {"last_event": "Stop"}})
    out = fl._adopt(SID_A)
    assert out.get("adopted") and len(launches(fl)) == 1


def test_adopt_refuses_a_session_already_in_the_fleet(fl, tmp_path):
    transcript(fl, SID_A, tmp_path, title("Spring Issue"))
    fl.PERSONAS.write_text(json.dumps({SID_A: {"name": "SpringIssue", "pane": "%1"}}))
    out = fl._adopt(SID_A)
    assert "already in Agent Operator as SpringIssue" in out["error"] and launches(fl) == []


# ------------------------------------------------- fix 2: name, Remote Control, record

def test_adopt_resumes_by_id_with_remote_control_and_keeps_the_claude_name(fl, tmp_path):
    transcript(fl, SID_A, tmp_path, title("Spring Issue"), entry="claude-desktop")
    out = fl._adopt(SID_A[:8])  # the prefix the dashboard shows
    (argv,) = launches(fl)
    line = argv[-1]
    assert argv[argv.index("-s") + 1] == "so-Spring-Issue" and argv[argv.index("-c") + 1] == str(tmp_path)
    assert f"--resume {SID_A}" in line
    assert "rc-on.json" in line and "remoteControlAtStartup" in (fl.FLEET_DIR / "rc-on.json").read_text()
    assert "--name" not in line  # a chosen name survives a resume by itself
    assert "--dangerously-skip-permissions" not in line and "--permission-mode" not in line
    assert out["adopted"] == "Spring-Issue" and out["claude_name"] == "Spring Issue"
    assert out["was"] == SID_A and out["session_id"] == SID_A
    entry = json.loads(fl.PERSONAS.read_text())[SID_A]
    assert entry["adopted"] is True and entry["origin_session_id"] == SID_A
    assert entry["claude_name"] == "Spring Issue" and entry["cwd"] == str(tmp_path)


def test_adopt_gives_a_generated_title_as_the_claude_name(fl, tmp_path):
    transcript(fl, SID_A, tmp_path, {"type": "ai-title", "aiTitle": "Fix the login page"})
    out = fl._adopt(SID_A)
    assert " --name 'Fix the login page'" in launches(fl)[0][-1]
    assert out["adopted"] == "Fix-the-login-page" and out["claude_name"] == "Fix the login page"


def test_adopt_name_is_optional_unique_and_can_be_given(fl, tmp_path, monkeypatch):
    transcript(fl, SID_A, tmp_path, title("Spring Issue"))
    fl.PERSONAS.write_text(json.dumps({SID_D: {"name": "spring-issue", "pane": "%1"}}))
    assert fl._adopt(SID_A)["adopted"] == "Spring-Issue-2"
    transcript(fl, SID_B, tmp_path, title("Other"))
    monkeypatch.setattr(fl, "_wait_session_start", lambda *a, **k: SID_B)
    assert fl._adopt(SID_B, "Shelves")["adopted"] == "Shelves"
    transcript(fl, SID_C, tmp_path, title("Third"))
    assert "already exists" in fl._adopt(SID_C, "shelves")["error"]
    assert "name must be" in fl._adopt(SID_C, "has space")["error"]


def test_adopt_pre_trusts_the_folder(fl, tmp_path):
    transcript(fl, SID_A, tmp_path, title("Spring Issue"))
    fl._adopt(SID_A)
    proj = json.loads(fl.CLAUDE_JSON.read_text())["projects"][str(tmp_path)]
    assert proj["hasTrustDialogAccepted"] and proj["hasCompletedProjectOnboarding"]


def test_adopt_adds_the_handoff_rule_to_its_own_folder_once(fl, tmp_path):
    transcript(fl, SID_A, tmp_path, title("Spring Issue"))
    (tmp_path / "CLAUDE.md").write_text("# Spring Issue\n")
    fl._adopt(SID_A)
    text = (tmp_path / "CLAUDE.md").read_text()
    assert text.startswith("# Spring Issue\n") and text.count("## Session handoff (fleet standard)") == 1
    assert text.count("## Open loops (fleet standard)") == 1


def test_adopt_refuses_when_the_folder_is_gone(fl, tmp_path):
    transcript(fl, SID_A, tmp_path / "gone", title("Spring Issue"))
    assert "no longer on this Mac" in fl._adopt(SID_A)["error"] and launches(fl) == []


# ----------------------------------------------- fix 3: its own permission mode, failures

def test_adopt_keeps_bypass_and_a_revive_keeps_it_too(fl, tmp_path, monkeypatch):
    transcript(fl, SID_A, tmp_path, title("Bot"),
               {"type": "permission-mode", "permissionMode": "default"},
               {"type": "permission-mode", "permissionMode": "bypassPermissions"})
    out = fl._adopt(SID_A)
    assert "--dangerously-skip-permissions" in launches(fl)[0][-1]
    assert out["permission_mode"] == "bypassPermissions"
    assert json.loads(fl.PERSONAS.read_text())[SID_A]["permission_mode"] == "bypassPermissions"
    fl._w.calls.clear()
    monkeypatch.setattr(fl, "_pane_alive", lambda pane: False)
    monkeypatch.setattr(fl, "_conversation_live", lambda sid: [])
    fl.cmd_revive([])
    assert "--dangerously-skip-permissions" in launches(fl)[0][-1]


@pytest.mark.parametrize("recorded,flag", [("plan", " --permission-mode plan"),
                                           ("default", " --permission-mode manual"),
                                           ("auto", " --permission-mode auto")])
def test_adopt_keeps_the_mode_it_had_and_a_revive_keeps_it_too(fl, tmp_path, monkeypatch, recorded, flag):
    """Rule: an added session keeps its own permission mode. Passed explicitly,
    under the name this Mac's Claude uses for it ("default" is "manual" now)."""
    monkeypatch.setattr(fl, "_permission_modes", lambda binary="": ["manual", "acceptEdits", "plan", "auto",
                                                                    "dontAsk", "bypassPermissions"])
    transcript(fl, SID_A, tmp_path, title("Planner"),
               {"type": "permission-mode", "permissionMode": recorded})
    out = fl._adopt(SID_A)
    line = launches(fl)[0][-1]
    assert flag in line and "--dangerously-skip-permissions" not in line
    assert out["permission_mode"] == recorded
    fl._w.calls.clear()
    monkeypatch.setattr(fl, "_pane_alive", lambda pane: False)
    monkeypatch.setattr(fl, "_conversation_live", lambda sid: [])
    fl.cmd_revive([])
    assert flag in launches(fl)[0][-1]


def test_adopt_with_no_recorded_mode_passes_none(fl, tmp_path):
    transcript(fl, SID_A, tmp_path, title("Quiet"))
    out = fl._adopt(SID_A)
    line = launches(fl)[0][-1]
    assert "--permission-mode" not in line and "--dangerously-skip-permissions" not in line
    assert out["permission_mode"] == "default"


def test_a_failed_start_closes_the_pane_and_shows_the_screen(fl, tmp_path, monkeypatch):
    transcript(fl, SID_A, tmp_path, title("Spring Issue"))
    monkeypatch.setattr(fl, "_wait_session_start", lambda *a, **k: "")
    out = fl._adopt(SID_A)
    assert out["error"].startswith("It did not start") and "screen" in out
    assert any("kill-session" in c["argv"] for c in fl._w.calls)
    assert not fl.PERSONAS.exists()
    assert "tmux" not in out["error"] and "attach" not in out["error"]


def test_cmd_adopt_prints_one_json_line(fl, tmp_path, capsys):
    transcript(fl, SID_A, tmp_path, title("Spring Issue"))
    fl.cmd_adopt([SID_A])
    assert json.loads(capsys.readouterr().out)["adopted"] == "Spring-Issue"


# ------------------------------------------------------------ the list (read only)

def test_adoptable_lists_closed_and_open_sessions_newest_first(fl, tmp_path, capsys):
    transcript(fl, SID_A, tmp_path, title("Older"), age=3600)
    transcript(fl, SID_B, tmp_path, title("Desk"), entry="claude-desktop", age=60)
    transcript(fl, SID_C, tmp_path / "gone", title("Moved"), age=120)
    transcript(fl, SID_D, tmp_path, {"type": "ai-title", "aiTitle": "Generated"}, age=7200)
    fl._owners = {SID_B: [{"pid": 7, "where": "desktop"}]}
    before = sorted(str(p) for p in fl._home.rglob("*"))
    fl.cmd_adoptable([])
    out = json.loads(capsys.readouterr().out)
    assert out["machine"] == "testmac" and out["checked"] is True
    rows = out["sessions"]
    assert [r["name"] for r in rows] == ["Desk", "Moved", "Older", "Generated"]
    desk, moved, older, gen = rows
    assert desk["open"] is True and desk["where"] == "desktop" and not desk["addable"]
    assert "Claude desktop app" in desk["reason"] and desk["started_in"] == "desktop"
    assert moved["addable"] is False and "no longer on this Mac" in moved["reason"]
    assert older["addable"] is True and older["open"] is False and older["reason"] == ""
    assert older["name_source"] == "claude" and gen["name_source"] == "ai"
    assert older["last_active"] < desk["last_active"]
    assert launches(fl) == [] and not fl.PERSONAS.exists()   # nothing started
    assert sorted(str(p) for p in fl._home.rglob("*")) == before  # nothing written


def test_adoptable_leaves_out_personas_headless_temp_and_old_sessions(fl, tmp_path, monkeypatch):
    transcript(fl, SID_A, tmp_path, title("Persona"))
    transcript(fl, SID_B, tmp_path, title("Headless"), entry="sdk-cli")
    transcript(fl, SID_C, tmp_path, title("Ancient"), age=40 * 86400)
    transcript(fl, SID_D, tmp_path, title("Keep"))
    fl.PERSONAS.write_text(json.dumps({SID_A: {"name": "Persona", "pane": "%1"}}))
    assert [r["name"] for r in fl._adoptable()["sessions"]] == ["Keep"]
    monkeypatch.setattr(fl, "TEMP_ROOTS", (str(tmp_path / "scratch") + "/",))
    transcript(fl, SID_D, tmp_path / "scratch" / "x", title("Keep"))
    assert fl._adoptable()["sessions"] == []  # an agent's scratchpad is not one to keep


def test_adoptable_unchecked_offers_nothing(fl, tmp_path):
    transcript(fl, SID_A, tmp_path, title("Older"))
    fl._owners = None
    out = fl._adoptable()
    assert out["checked"] is False
    (row,) = out["sessions"]
    assert row["addable"] is False and row["open"] is None and "Could not check" in row["reason"]


def test_transcript_meta_finds_an_early_name_in_a_long_transcript(fl, tmp_path, monkeypatch):
    p = transcript(fl, SID_A, tmp_path, title("Early name"),
                   *[{"type": "assistant", "cwd": str(tmp_path), "message": {"content": "x" * 200}}] * 50)
    monkeypatch.setattr(fl, "ADOPT_TAIL", 2000)
    meta = fl._transcript_meta(p)
    assert meta["title"] == "Early name" and meta["cwd"] == str(tmp_path)


# ------------------------------------------------------------ where a process runs

def test_session_owners_says_where_each_process_runs(fl, tmp_path, monkeypatch):
    home = tmp_path / "h2"
    (home / ".claude" / "sessions").mkdir(parents=True)
    monkeypatch.setenv("HOME", str(home))
    for pid, sid, ep, tmux in ((11, SID_A, "claude-desktop", None), (12, SID_B, "cli", "%3"),
                               (13, SID_C, "sdk-py", None)):
        (home / ".claude" / "sessions" / f"{pid}.json").write_text(json.dumps(
            {"pid": pid, "sessionId": sid, "entrypoint": ep, "tmux": tmux}))
    desk = "/Users/x/Library/Application Support/Claude/claude-code/2.1/h/claude.app/Contents/MacOS/claude"

    class IO:
        def agents(self):
            return [{"pid": 12, "sessionId": SID_B}]

        def procs(self):
            return [(11, 1, f"{desk} --resume={SID_A}"), (12, 1, "claude --resume x"),
                    (13, 1, "claude -p"), (14, 1, f"claude --resume {SID_D}"),
                    (15, 1, f"vim {SID_C}.md")]

    monkeypatch.setattr(fleet, "_restart_io", lambda: IO())
    out = REAL_OWNERS()
    assert out[SID_A] == [{"pid": 11, "where": "desktop"}]
    assert out[SID_B] == [{"pid": 12, "where": "terminal"}]
    assert out[SID_C] == [{"pid": 13, "where": "program"}]   # not the editor (pid 15)
    assert out[SID_D] == [{"pid": 14, "where": "terminal"}]

    class Blind(IO):
        def agents(self):
            return None

    monkeypatch.setattr(fleet, "_restart_io", lambda: Blind())
    assert REAL_OWNERS() is None


# ------------------------------------------------ fix 4: wake and revive never fork

@pytest.fixture()
def popen(monkeypatch):
    started = []
    monkeypatch.setattr(subprocess, "Popen", lambda argv, **kw: started.append(argv))
    return started


@pytest.mark.parametrize("live", [[4242], None])
def test_wake_never_starts_a_headless_resume_beside_a_live_process(fl, monkeypatch, popen, live):
    fl.PERSONAS.write_text(json.dumps({SID_A: {"name": "SpringIssue", "pane": "%9"}}))
    monkeypatch.setattr(fl, "_pane_alive", lambda pane: False)
    monkeypatch.setattr(fl, "_conversation_live", lambda sid: live)
    out = fl._wake(SID_A, "hello", "operator")
    assert out["mode"] == "inbox" and popen == []
    assert ("open in another process" if live else "could not check") in out["why"]


def test_wake_still_resumes_a_closed_persona(fl, monkeypatch, popen):
    fl.PERSONAS.write_text(json.dumps({SID_A: {"name": "SpringIssue", "pane": "%9", "cwd": "/tmp"}}))
    monkeypatch.setattr(fl, "_pane_alive", lambda pane: False)
    monkeypatch.setattr(fl, "_conversation_live", lambda sid: [])
    out = fl._wake(SID_A, "hello", "operator")
    assert out["mode"] == "resume" and popen and popen[0][1:3] == ["--resume", SID_A]


def test_revive_starts_nothing_when_it_cannot_check(fl, monkeypatch, capsys):
    fl.PERSONAS.write_text(json.dumps({SID_A: {"name": "SpringIssue", "pane": "%9", "cwd": "/tmp"}}))
    monkeypatch.setattr(fl, "_pane_alive", lambda pane: False)
    monkeypatch.setattr(fl, "_conversation_live", lambda sid: None)
    fl.cmd_revive([])
    (row,) = json.loads(capsys.readouterr().out)
    assert "could not check" in row["status"] and launches(fl) == []
