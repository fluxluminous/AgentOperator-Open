"""A hook killed mid-delivery loses no fleet message (2026-11-25).

Under load the UserPromptSubmit hook hit its timeout after it had renamed the inbox to
<sid>.jsonl.claim.<pid> and before it printed: the session got the "you have N unread"
nudge with nothing attached, and the claim file sat orphaned. Now orphaned claims are
picked up on the next prompt, claims are removed only after the print, and delivery runs
before the hook's slower work. Everything here is temp folders and fake sessions."""
import io
import json
import os
import subprocess
import sys
import time

import pytest

import fleet


@pytest.fixture()
def box(tmp_path, monkeypatch):
    d = tmp_path / "fleet"
    (d / "inbox").mkdir(parents=True)
    for name, path in {"FLEET_DIR": d, "INBOX_DIR": d / "inbox", "STATUS_LOG": d / "status.jsonl",
                       "POLICY": d / "policy.json", "AUTOWAKE_STATE": d / "autowake.json"}.items():
        monkeypatch.setattr(fleet, name, path)
    monkeypatch.setattr(fleet, "_predecessors", lambda sid, succ=None: [])
    return d / "inbox"


def _row(text, ts, **more):
    return json.dumps(dict({"from": "TideOS", "text": text, "ts": ts}, **more)) + "\n"


def _dead_pid() -> int:
    p = subprocess.Popen([sys.executable, "-c", "pass"])
    p.wait()
    return p.pid


def _context(capsys) -> str:
    out = capsys.readouterr().out.strip()
    if not out:
        return ""
    assert len(out.splitlines()) == 1  # the hook prints one JSON object, never two
    return json.loads(out)["hookSpecificOutput"]["additionalContext"]


def test_orphan_claim_is_delivered_on_the_next_prompt(box, capsys):
    (box / f"sid-a.jsonl.claim.{_dead_pid()}").write_text(_row("lost one", 100))
    (box / "sid-a.jsonl").write_text(_row("new one", 200))
    assert fleet._deliver_inbox("sid-a") == 2
    ctx = _context(capsys)
    assert "lost one" in ctx and "new one" in ctx
    assert list(box.iterdir()) == []  # claims removed after the print


def test_orphan_claim_alone_is_delivered(box, capsys):
    (box / f"sid-a.jsonl.claim.{_dead_pid()}").write_text(_row("lost one", 100))
    fleet._deliver_inbox("sid-a")
    assert "lost one" in _context(capsys)
    assert list(box.iterdir()) == []


def test_live_claim_by_a_running_hook_is_left_alone(box, capsys):
    live = box / f"sid-a.jsonl.claim.{os.getppid()}"  # a running process, claimed just now
    live.write_text(_row("theirs", 100))
    (box / "sid-a.jsonl").write_text(_row("mine", 200))
    fleet._deliver_inbox("sid-a")
    ctx = _context(capsys)
    assert "mine" in ctx and "theirs" not in ctx
    assert live.read_text() == _row("theirs", 100)


def test_old_claim_is_recovered_even_if_its_pid_number_is_in_use(box, capsys):
    stale = box / f"sid-a.jsonl.claim.{os.getppid()}"
    stale.write_text(_row("stuck", 100))
    old = time.time() - fleet.CLAIM_STALE_S - 5
    os.utime(stale, (old, old))
    fleet._deliver_inbox("sid-a")
    assert "stuck" in _context(capsys)
    assert not stale.exists()


def test_hook_killed_after_rename_loses_nothing(box, capsys, monkeypatch):
    (box / "sid-a.jsonl").write_text(_row("first", 100) + _row("second", 200))
    real = fleet._sender_text

    def killed(*a, **k):
        raise KeyboardInterrupt  # stands in for the timeout's kill, after the rename
    monkeypatch.setattr(fleet, "_sender_text", killed)
    with pytest.raises(KeyboardInterrupt):
        fleet._deliver_inbox("sid-a")
    assert capsys.readouterr().out == ""
    claims = list(box.glob("sid-a.jsonl.claim.*"))
    assert len(claims) == 1 and "second" in claims[0].read_text()
    # the dead hook's pid is gone by the next prompt
    claims[0].rename(box / f"sid-a.jsonl.claim.{_dead_pid()}")
    monkeypatch.setattr(fleet, "_sender_text", real)
    fleet._deliver_inbox("sid-a")
    ctx = _context(capsys)
    assert ctx.index("first") < ctx.index("second")
    assert list(box.iterdir()) == []


def test_order_is_kept_across_claims_and_inbox(box, capsys):
    older = box / f"sid-a.jsonl.claim.{_dead_pid()}"
    older.write_text(_row("m1", 100) + _row("m3", 300))
    newer = box / f"sid-a.jsonl.claim.{_dead_pid()}"
    newer.write_text(_row("m4", 400))
    (box / "sid-a.jsonl").write_text(_row("m2", 200) + _row("m5", 500))
    fleet._deliver_inbox("sid-a")
    ctx = _context(capsys)
    pos = [ctx.index(f": m{i}") for i in range(1, 6)]
    assert pos == sorted(pos)


def test_orphan_with_our_own_reused_pid_is_not_overwritten(box, capsys):
    (box / f"sid-a.jsonl.claim.{os.getpid()}").write_text(_row("old owner", 100))
    (box / "sid-a.jsonl").write_text(_row("new", 200))
    fleet._deliver_inbox("sid-a")
    ctx = _context(capsys)
    assert "old owner" in ctx and "new" in ctx
    assert list(box.iterdir()) == []


def test_exact_repeat_is_delivered_once(box, capsys):
    (box / f"sid-a.jsonl.claim.{_dead_pid()}").write_text(_row("once", 100))
    (box / "sid-a.jsonl").write_text(_row("once", 100))
    fleet._deliver_inbox("sid-a")
    assert _context(capsys).count("once") == 1


def test_predecessor_claim_and_half_done_move_are_recovered(box, capsys, monkeypatch):
    monkeypatch.setattr(fleet, "_predecessors", lambda sid, succ=None: ["sid-old"])
    (box / f"sid-old.jsonl.claim.{_dead_pid()}").write_text(_row("from old claim", 100))
    (box / f"sid-old.jsonl.move.{_dead_pid()}").write_text(_row("from old move", 150))
    (box / f"sid-new.jsonl.move.{_dead_pid()}").write_text(_row("not mine", 160))
    fleet._deliver_inbox("sid-new")
    ctx = _context(capsys)
    assert "from old claim" in ctx and "from old move" in ctx and "not mine" not in ctx


def test_other_sessions_claims_are_not_touched(box, capsys):
    other = box / f"sid-b.jsonl.claim.{_dead_pid()}"
    other.write_text(_row("for b", 100))
    (box / "sid-a.jsonl").write_text(_row("for a", 200))
    fleet._deliver_inbox("sid-a")
    assert "for b" not in _context(capsys)
    assert other.exists()


def test_prompt_hook_delivers_first_and_still_sees_the_inbox_for_origin(box, capsys, monkeypatch):
    """cmd_log reads the inbox for the turn's origin, then delivers, then logs: one JSON
    object on stdout, the reply origin still set, the inbox cleared."""
    (box / "sid-a.jsonl").write_text(_row("asked by a person", time.time(), driven="human"))  # fresh (REPLY_HOP_S)
    ev = {"hook_event_name": "UserPromptSubmit", "session_id": "sid-a",
          "prompt": "[fleet] you have 1 unread fleet inbox message", "cwd": "/x",
          "transcript_path": ""}
    monkeypatch.setattr("sys.stdin", io.StringIO(json.dumps(ev)))
    monkeypatch.delenv("FLEET_NO_LOG", raising=False)
    fleet.cmd_log()
    assert "asked by a person" in _context(capsys)
    rec = json.loads(fleet.STATUS_LOG.read_text().splitlines()[-1])
    assert rec["event"] == "UserPromptSubmit" and rec["origin"] == "reply"
    assert list(box.iterdir()) == []
