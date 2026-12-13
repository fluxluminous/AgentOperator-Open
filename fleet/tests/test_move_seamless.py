"""A seamless move (Casey, 2026-12-06, after 2DBot moved to bluemac): [the owner's words, omitted]




The move end to end with the other Mac faked (FakeOps): the folder trust question on the new Mac
becomes a start_wait mark (the phone's prompt card) and the move waits for his press, with no
deadline and no rollback; a failed start rolls back and says so; `--undo` brings it back; a
restart that stops at a question marks it the same way; every step is logged without message text.
"""
import json
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet as F  # noqa: E402
import move as M  # noqa: E402

SID = "1b1dad0f-0000-cb37-b2da-50c5102efcaf"
TRUST = (Path(__file__).parent / "fixtures" / "panes" / "prompt_trust.txt").read_text()
EMPTY = "\n".join(["", "─" * 40, "❯ ", "─" * 40, "  ⏵⏵ bypass permissions on"])


class FakeOps:
    """The other Mac. Answers each remote program by which one it is; records what was done."""

    def __init__(self, restart=None, screen=TRUST, live=False, wait_info=None):
        self.restart = restart or {"state": "unconfirmed", "pane": "%15", "why": "not reported in yet"}
        self.screen, self.live = screen, live
        self.wait_info = wait_info or {"pane": "%15", "tmux": "/opt/homebrew/bin/tmux"}
        self.calls, self.keys, self.registered, self.marked, self.undone = [], [], [], [], []
        self.fleet_path = "~/code/AgentOperator/fleet/fleet.py"

    def __call__(self, host, ssh, fleet_path=None, log=None):
        return self

    def home(self):
        return "/Users/alex"

    def ssh(self, cmd, timeout=120, stdin=None):
        self.calls.append(("ssh", cmd))
        return subprocess.CompletedProcess([], 0, "", "")

    def rsync(self, src, dst, dry_checksum=False, skip=()):
        self.calls.append(("rsync", src, dst, dry_checksum))
        return subprocess.CompletedProcess([], 0, "", "")

    def remote_count(self, path, skip=()):
        return 10 ** 6

    def secureshare_names(self):
        return set()

    def py(self, code, arg, timeout=60):
        if code is M._PROBE:
            return {"home": "/Users/alex", "cwd": arg["cwd"], "folder_exists": False, "folder_ours": False,
                    "conversation_exists": False, "name_taken": False, "tmux": "/opt/homebrew/bin/tmux",
                    "tmux_up": True, "claude": True, "free_kb": 10 ** 9, "path_missing": [], "mcp_missing": [],
                    "trusted": False}
        if code is M._REGISTER:
            (self.undone if arg.get("undo") else self.registered).append(arg)
            return {"undone": True} if arg.get("undo") else {"registered": arg["entry"].get("name")}
        if code is M._VERIFY:
            return {"rc": self.live, "pids": [23604] if self.live else []}
        if code is M._ACCOUNT:
            return {"org": "529f75be-0000", "logged_in": True}
        if code is M._MARK_WAIT:
            self.marked.append(arg)
            return {"marked": True}
        if code is M._START_WAIT_INFO:
            return self.wait_info
        return {"error": "unknown program"}

    def fleet(self, args, timeout=200):
        self.calls.append(("fleet", *args))
        if args[0] == "restart":
            return dict(self.restart)
        if args[0] == "dump":
            return {"personas": [{"name": "2DBot", "live": self.live}]}
        return {}

    def tmux(self, tm, *args):
        self.keys.append(args)
        if args[0] == "capture-pane":
            return self.screen
        return ""


@pytest.fixture
def rig(monkeypatch, tmp_path):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")  # the owner's name comes from settings
    folder = tmp_path / "code" / "2DBot"
    folder.mkdir(parents=True)
    (folder / "notes.md").write_text("plate")
    fleet_dir = tmp_path / "fleet"
    fleet_dir.mkdir()
    monkeypatch.setattr(F, "PERSONAS", fleet_dir / "personas.json")
    monkeypatch.setattr(F, "MOVED", fleet_dir / "moved.json")
    monkeypatch.setattr(F, "MOVES_DIR", fleet_dir / "moves")
    monkeypatch.setattr(F, "MOVE_LOG", fleet_dir / "moves.jsonl")
    monkeypatch.setattr(F, "INBOX_DIR", fleet_dir / "inbox")
    monkeypatch.setattr(F, "_note_launch_records", lambda reg: None)
    monkeypatch.setattr(F, "_this_machine", lambda: "redmac")
    monkeypatch.setattr(F, "_hosts", lambda: {"bluemac": {"ssh": "bluemac@bluemac"}})
    monkeypatch.setattr(F, "_operator_sid", lambda: "")
    monkeypatch.setattr(F.time, "sleep", lambda s: None)
    entry = {"name": "2DBot", "pane": "%6", "cwd": str(folder), "permission_mode": "bypassPermissions"}
    F.PERSONAS.write_text(json.dumps({SID: entry}))
    alerts, restarts = [], []
    monkeypatch.setattr(F, "_alert_owner", lambda text, *a, **k: alerts.append(("alert", text, k.get("source"))) or {"alerted": True})
    monkeypatch.setattr(F, "_owner_prompt_alert", lambda sid, text: alerts.append(("prompt", text, sid)) or {"alerted": True})
    monkeypatch.setattr(F, "_restart_session", lambda ref, *a, **k: restarts.append(ref) or {"state": "started"})

    def source(ref, dst_home, to_path, stop_background, skip=()):
        return {"sid": SID, "name": "2DBot", "machine": "redmac", "home": str(tmp_path), "cwd": str(folder),
                "dst_cwd": "/Users/alex/code/2DBot", "project": "-x-2DBot", "dst_project": "-Users-alex-code-2DBot",
                "kind": "persona", "permission": "bypassPermissions", "has_conversation": True, "size_kb": 10,
                "files": 2, "state": {"running": False}, "held": "", "extra_claude": [], "no_remote": True,
                "_plan": {"running": False, "kind": "persona"}}
    monkeypatch.setattr(F, "_move_source", source)

    class R:
        pass
    r = R()
    r.folder, r.alerts, r.restarts, r.fleet_dir = folder, alerts, restarts, fleet_dir
    r.ops = None

    def use(ops):
        monkeypatch.setattr(M, "Ops", ops)
        r.ops = ops
    r.use = use
    return r


def _log(rig):
    return [json.loads(x) for x in (rig.fleet_dir / "moves.jsonl").read_text().splitlines()]


def test_the_trust_question_becomes_his_card_and_the_move_waits_for_his_press(rig):
    rig.use(FakeOps())
    F.INBOX_DIR.mkdir(parents=True)
    (F.INBOX_DIR / f"{SID}.jsonl").write_text(json.dumps({"from": "ZestFX", "text": "secret words"}) + "\n")
    out = F._move_session("2DBot", "bluemac", skip=[".venv"] and [])
    assert out["state"] == "waiting_for_owner", out
    assert out["question"]["kind"] == "trust" and out["question"]["options"] == ["No, exit", "Yes, I trust this folder"]
    assert "--undo" in out["undo"]
    # Nothing was pressed in the pane: only reads (capture-pane), never send-keys.
    assert all(k[0] == "capture-pane" for k in rig.ops.keys), rig.ops.keys
    # The target's fleet did not mark it (an older one): the move marked it there and told him once.
    assert rig.ops.marked and rig.ops.marked[0]["pane"] == "%15"
    prompts = [a for a in rig.alerts if a[0] == "prompt"]
    assert len(prompts) == 1 and prompts[0][2] == SID and "trust this folder" in prompts[0][1]
    # Before anything stopped, one line of what stays behind or needs a look.
    heads = [a for a in rig.alerts if a[0] == "alert"]
    assert len(heads) == 1 and "no git remote" in heads[0][1] and "trust its folder" in heads[0][1]
    # The app's record: waiting, not rolled back; the entry here is gone (one row, on bluemac).
    rec = json.loads(F.MOVED.read_text())[SID]
    assert rec["phase"] == "waiting" and not rec.get("returned") and rec["to"] == "bluemac"
    assert SID not in json.loads(F.PERSONAS.read_text())
    # Its waiting message went with it, carried in the registration.
    assert "secret words" in rig.ops.registered[0]["inbox"]
    assert not (F.INBOX_DIR / f"{SID}.jsonl").exists()
    events = [e["event"] for e in _log(rig)]
    assert events == ["move-start", "move-held-message", "move-prompt-card", "move-done"]
    assert "secret words" not in (rig.fleet_dir / "moves.jsonl").read_text()  # never message text
    assert rig.restarts == []  # never started again here behind his back


def test_a_target_that_marks_it_itself_is_not_marked_or_alerted_twice(rig):
    q = {"what": "asks if you trust this folder", "kind": "trust", "options": ["No, exit", "Yes, I trust this folder"]}
    rig.use(FakeOps(restart={"state": "unconfirmed", "pane": "%15", "start_wait": {"pane": "%15"}, "question": q}))
    out = F._move_session("2DBot", "bluemac")
    assert out["state"] == "waiting_for_owner"
    assert rig.ops.marked == [] and [a for a in rig.alerts if a[0] == "prompt"] == []


def test_a_clean_start_is_done(rig):
    rig.use(FakeOps(restart={"state": "started", "pane": "%15", "session_id": SID}, screen=EMPTY, live=True))
    out = F._move_session("2DBot", "bluemac")
    assert out["state"] == "moved" and out["verify"]["missing"] == [] and out["verify"]["different"] == []
    assert json.loads(F.MOVED.read_text())[SID]["phase"] == "done"
    assert (rig.folder / "MOVED_TO_bluemac.md").exists()


def test_a_failed_start_rolls_back_and_the_row_says_why(rig):
    rig.use(FakeOps(restart={"state": "refused", "why": "no tmux there"}))
    out = F._move_session("2DBot", "bluemac")
    assert out["state"] == "failed" and "did not start" in out["why"]
    rec = json.loads(F.MOVED.read_text())[SID]
    assert rec["returned"] and rec["phase"] == "failed" and "no tmux there" in rec["failed"]
    assert SID in json.loads(F.PERSONAS.read_text())  # its entry is back here
    assert rig.restarts == [SID] and rig.ops.undone
    assert [e["event"] for e in _log(rig)][-1] == "move-failed"


def test_undo_brings_back_one_that_never_came_up_there(rig):
    rig.use(FakeOps())
    F._move_session("2DBot", "bluemac")
    rig.restarts.clear()
    out = F._move_undo("2DBot")
    assert out["state"] == "undone" and out["started"] == "started"
    assert ("kill-pane", "-t", "%15") in rig.ops.keys  # only the question's pane, nothing loaded there
    assert SID in json.loads(F.PERSONAS.read_text()) and rig.restarts == [SID]
    rec = json.loads(F.MOVED.read_text())[SID]
    assert rec["returned"] and rec["phase"] == "undone"
    assert not (rig.folder / "MOVED_TO_bluemac.md").exists()
    assert list((rig.folder / ".agent" / "moves").glob("*MOVED_TO_bluemac.md"))
    assert [e["event"] for e in _log(rig)][-1] == "move-undone"


def test_undo_refuses_when_it_runs_there(rig):
    rig.use(FakeOps())
    F._move_session("2DBot", "bluemac")
    rig.ops.live = True
    out = F._move_undo("2DBot")
    assert out["state"] == "refused" and "runs on bluemac" in out["why"]
    assert not any(k[0] == "kill-pane" for k in rig.ops.keys)


def test_messages_wait_here_while_it_is_stopped_and_not_there_yet(rig, monkeypatch):
    monkeypatch.setattr(F, "_local_session", lambda ref: "")  # the move took it out of the registry here
    F._move_record(SID, name="2DBot", to="bluemac", phase="moving")
    assert F._move_holding(SID)["to"] == "bluemac"
    assert F._moved_machine("2DBot") == ""  # not there yet: never sent to bluemac's inbox early
    F._move_record(SID, phase="starting")
    assert F._move_holding(SID) == {} and F._moved_machine("2DBot") == "bluemac"


def test_a_restart_stopped_at_a_question_is_marked_for_the_card(monkeypatch, tmp_path):
    rs = F._restart_mod()
    monkeypatch.setattr(rs, "restart", lambda *a, **k: {"state": "unconfirmed", "pane": "%3", "why": "x"})
    monkeypatch.setattr(rs, "sync_fleet_records", lambda *a, **k: {})
    monkeypatch.setattr(F, "PERSONAS", tmp_path / "personas.json")
    F.PERSONAS.write_text(json.dumps({SID: {"name": "2DBot", "pane": "%1", "cwd": "/x"}}))
    for k, v in {"_refresh_launcher_records": lambda: None, "_restart_io": lambda: None,
                 "_pane_screen": lambda pane: TRUST, "_tmux_server_panes": lambda: ({"%3": "123"}, "123"),
                 "_log_message": lambda row: None, "_note_launch_records": lambda reg: None,
                 "_this_machine": lambda: "redmac", "_resolve": lambda ref: SID,
                 "_follow": lambda sid: [sid]}.items():
        monkeypatch.setattr(F, k, v)
    told = []
    monkeypatch.setattr(F, "_owner_prompt_alert", lambda sid, text: told.append((sid, text)) or {"alerted": True})
    out = F._restart_session(SID)
    assert out["state"] == "unconfirmed" and out["status"] == F._start_wait_status() and out["told_owner"]
    e = json.loads(F.PERSONAS.read_text())[SID]
    assert e["pane"] == "%3" and e["start_wait"]["pane"] == "%3" and e["pane_seen"] == "%3@123"
    assert told == [(SID, "2DBot is stopped at a prompt (asks if you trust this folder). Tap to answer.")]
    F._restart_moved(SID, SID, "%3")  # it reported in once he answered: the mark goes
    assert "start_wait" not in json.loads(F.PERSONAS.read_text())[SID]


def test_an_empty_prompt_is_no_question():
    assert F.start_question(EMPTY) is None
    assert F.start_question("") is None


def test_heads_up_names_accepted_blockers_and_what_he_will_see():
    plan = M.build_plan(
        {"sid": SID, "name": "2DBot", "machine": "redmac", "cwd": "/a", "dst_cwd": "/b", "project": "-a",
         "dst_project": "-b", "has_conversation": True, "chrome": True, "no_remote": True, "state": {}},
        {"host": "bluemac", "trusted": False}, accept=["chrome"])
    assert plan["can"]
    assert M.heads_up(plan) == ["chrome", "trust", "no_remote"]
    t = M.heads_up_text("2DBot", "bluemac", M.heads_up(plan))
    assert t.startswith("Moving 2DBot to bluemac. Heads up: Claude in Chrome stays here;") and "—" not in t


def test_verify_report_splits_missing_from_different():
    lines = [">f+++++++++ projects/plate.step", ">fcs....... notes.md", "cd+++++++++ new/"]
    assert M.verify_report(lines) == {"missing": ["projects/plate.step", "new/"], "different": ["notes.md"]}


def test_no_git_remote(tmp_path):
    assert M.no_git_remote(str(tmp_path)) is False  # not a repository
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)
    assert M.no_git_remote(str(tmp_path)) is True
    subprocess.run(["git", "-C", str(tmp_path), "remote", "add", "origin", "git@example.com:x/y.git"], check=True)
    assert M.no_git_remote(str(tmp_path)) is False
