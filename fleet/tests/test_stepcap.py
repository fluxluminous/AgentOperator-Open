"""The sub-agent step cap (fleet/stepcap.py): a PreToolUse hook that counts each sub-agent's
tool calls and, past the limit, denies all but a handoff write. Main session untouched; fail
open on anything odd. Counts steps only, never context size."""

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import stepcap  # noqa: E402

SCRIPT = Path(__file__).resolve().parents[1] / "stepcap.py"
MSG = "Step budget reached (3). Write your handoff and report what is done and what is left."


@pytest.fixture()
def env(tmp_path, monkeypatch):
    monkeypatch.setattr(stepcap, "STATE_DIR", str(tmp_path / "state"))
    monkeypatch.setattr(stepcap, "LIMIT_FILE", str(tmp_path / "limit"))
    monkeypatch.setattr(stepcap, "LOG", str(tmp_path / "fleet" / "stepcap-log.jsonl"))
    (tmp_path / "fleet").mkdir()
    (tmp_path / "limit").write_text("3\n")
    return tmp_path


def ev(aid="a1", tool="Bash", sid="S", **inp):
    e = {"hook_event_name": "PreToolUse", "session_id": sid, "tool_name": tool,
         "tool_input": inp or {"command": "ls"}}
    if aid:
        e.update(agent_id=aid, agent_type="general-purpose")
    return e


def reason(out):
    return out and out["hookSpecificOutput"]["permissionDecisionReason"]


def test_main_session_never_counted(env):
    for _ in range(10):
        assert stepcap.decide(ev(aid=None)) is None
    assert not (env / "state").exists()


def test_counts_per_subagent_and_refuses_past_limit(env):
    for _ in range(3):
        assert stepcap.decide(ev("a1")) is None
    out = stepcap.decide(ev("a1"))
    assert out["hookSpecificOutput"]["permissionDecision"] == "deny"
    assert reason(out) == MSG
    assert stepcap.decide(ev("a2")) is None  # another helper has its own count
    assert reason(stepcap.decide(ev("a1", "Read", file_path="/x"))) == MSG


def test_handoff_write_allowed_past_limit(env):
    for _ in range(4):
        stepcap.decide(ev("a1"))
    hand = "/Users/x/code/R-wt-b/.agent/handoff/topic-2026-12-12.md"
    assert stepcap.decide(ev("a1", "Write", file_path=hand, content="x")) is None
    assert stepcap.decide(ev("a1", "Edit", file_path=hand)) is None
    assert reason(stepcap.decide(ev("a1", "Write", file_path="/r/src/app.py"))) == MSG
    assert reason(stepcap.decide(ev("a1", "Write", file_path="/r/.agent/handoff/../../x"))) == MSG
    assert reason(stepcap.decide(ev("a1", "Bash", command="cat > .agent/handoff/x"))) == MSG


def test_one_log_line_on_first_refusal(env):
    for _ in range(7):
        stepcap.decide(ev("a1"))
    rows = (env / "fleet" / "stepcap-log.jsonl").read_text().splitlines()
    assert len(rows) == 1
    row = json.loads(rows[0])
    assert row["agent_id"] == "a1" and row["steps"] == 4 and row["limit"] == 3


def test_limit_file_missing_or_bad_gives_default(env):
    (env / "limit").write_text("lots")
    assert stepcap.limit() == 120
    (env / "limit").unlink()
    assert stepcap.limit() == 120


def test_old_state_pruned_when_new_helper_starts(env):
    for _ in range(2):
        stepcap.decide(ev("old"))
    old = Path(stepcap.STATE_DIR) / "S-old"
    os.utime(old, (1, 1))
    stepcap.decide(ev("new"))
    assert not old.exists()


def run(stdin, env_extra=None):
    e = dict(os.environ, **(env_extra or {}))
    e["HOME"] = e.get("TMPDIR", "/nonexistent")  # keep the refusal log out of the real fleet folder
    return subprocess.run([sys.executable, "-I", "-S", str(SCRIPT)], input=stdin,
                          capture_output=True, text=True, env=e, timeout=10)


@pytest.mark.parametrize("stdin", ["", "not json", "[1, 2]", '{"agent_id": 5}'])
def test_fail_open_on_bad_input(stdin, tmp_path):
    r = run(stdin, {"TMPDIR": str(tmp_path)})
    assert r.returncode == 0 and r.stdout == ""


def test_fail_open_when_state_dir_unwritable(tmp_path):
    blocker = tmp_path / "file"
    blocker.write_text("")
    r = run(json.dumps(ev("a1")), {"TMPDIR": str(blocker)})
    assert r.returncode == 0 and r.stdout == ""


def test_script_counts_through_stdin(tmp_path):
    for _ in range(120):
        r = run(json.dumps(ev("z9")), {"TMPDIR": str(tmp_path)})
        assert r.stdout == ""
    r = run(json.dumps(ev("z9")), {"TMPDIR": str(tmp_path)})
    out = json.loads(r.stdout)
    assert out["hookSpecificOutput"]["permissionDecision"] == "deny"
    assert "(120)" in out["hookSpecificOutput"]["permissionDecisionReason"]
