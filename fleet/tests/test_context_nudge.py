"""The context note: a session that is both large and busy gets one quiet note in its own
fleet inbox, read with its next turn. Nothing wakes it (fleet.py _context_check)."""

import json
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402

NOW = 1_800_000_000.0


@pytest.fixture()
def fl(tmp_path, monkeypatch):
    d = tmp_path / "fleet"
    d.mkdir()
    for name, path in {"FLEET_DIR": d, "STATUS_LOG": d / "status.jsonl",
                       "INBOX_DIR": d / "inbox", "PERSONAS": d / "personas.json",
                       "POLICY": d / "policy.json", "LINEAGE": d / "lineage.json",
                       "AUTOWAKE_STATE": d / "autowake.json",
                       "FLEET_CONFIG": tmp_path / "config.json"}.items():
        monkeypatch.setattr(fleet, name, path)
    monkeypatch.setattr(fleet, "_bridge_config_dir", lambda: tmp_path / "bridge")
    for env in ("FLEET_CONTEXT_NUDGE", "FLEET_CONTEXT_NUDGE_TOKENS", "FLEET_CONTEXT_NUDGE_CALLS"):
        monkeypatch.delenv(env, raising=False)

    def boom(*a, **k):
        raise AssertionError("the context note must never wake, type into or spawn anything")
    for fn in ("_message_wake", "_spawn_autowake", "_nudge", "_wake", "_wake_pane",
               "_inbox_and_notify", "_force_turn"):
        if hasattr(fleet, fn):
            monkeypatch.setattr(fleet, fn, boom)
    try:  # import before Popen is stubbed: mcp annotates with subprocess.Popen[bytes]
        import mcp.server.fastmcp  # noqa: F401
    except ImportError:
        pass
    monkeypatch.setattr(subprocess, "Popen", boom)
    monkeypatch.setattr(subprocess, "run", boom)
    return fleet


def iso(ts):
    return datetime.fromtimestamp(ts, timezone.utc).isoformat().replace("+00:00", "Z")


def asst(ts, tokens, mid, side=False, model="claude-x"):
    return {"type": "assistant", "isSidechain": side, "timestamp": iso(ts), "requestId": "r" + mid,
            "message": {"id": mid, "model": model, "usage": {
                "input_tokens": 10, "cache_read_input_tokens": tokens - 110,
                "cache_creation_input_tokens": 100, "output_tokens": 50}}}


def transcript(path, rows):
    with open(path, "a") as f:
        for r in rows:
            f.write(json.dumps(r) + "\n")
    return str(path)


def busy(path, start, n, tokens, step=60):
    """n main-chain API calls, a user line between each, ending at start + n*step."""
    rows = []
    for i in range(n):
        rows.append({"type": "user", "timestamp": iso(start + i * step), "message": {"content": "hi"}})
        rows.append(asst(start + i * step + 1, tokens, f"m{start}-{i}"))
    return transcript(path, rows)


def inbox(fl, sid="S"):
    p = fl.INBOX_DIR / f"{sid}.jsonl"
    return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


# ---------------------------------------------------------------- measuring

def test_context_from_tail_ignores_sidechain_and_dupes(fl, tmp_path):
    t = transcript(tmp_path / "t.jsonl", [
        asst(NOW - 300, 120_000, "a"),
        asst(NOW - 200, 300_000, "b"),
        asst(NOW - 200, 300_000, "b"),          # one response written as two lines
        asst(NOW - 100, 9_000, "s", side=True),  # a sub-agent: not this session's context
        asst(NOW - 50, 1_000, "e", model="<synthetic>"),
        {"type": "user", "timestamp": iso(NOW - 10), "message": {"content": "x"}},
    ])
    out = fl._context_tail(t, since=NOW - 250)
    assert out["tokens"] == 300_000
    assert out["calls"] == [NOW - 200]  # b once; a is older than since; s and e skipped


def test_context_tail_reads_only_the_tail(fl, tmp_path):
    p = tmp_path / "big.jsonl"
    transcript(p, [asst(NOW - 999, 777_777, "old")])
    with open(p, "a") as f:
        f.write(json.dumps({"type": "user", "pad": "x" * 600_000}) + "\n")
    transcript(p, [asst(NOW, 42_000, "new")])
    assert fl._context_tail(str(p), nbytes=1000)["tokens"] == 42_000
    assert fl._context_tail(str(p), nbytes=1000, since=0)["calls"] == [NOW]


def test_missing_transcript_is_quiet(fl, tmp_path):
    assert fl._context_tail(str(tmp_path / "nope.jsonl")) == {"tokens": None, "calls": []}
    assert fl._context_check("S", str(tmp_path / "nope.jsonl"), now=NOW).get("nudged") is None
    assert inbox(fl) == []


# ---------------------------------------------------------------- the rule

def test_large_and_busy_leaves_one_quiet_note(fl, tmp_path):
    t = busy(tmp_path / "t.jsonl", NOW - 3600, 45, 300_000)
    st = fl._context_check("S", t, now=NOW)
    assert st["nudged"] and st["calls_24h"] == 45 and st["tokens"] == 300_000
    rows = inbox(fl)
    assert len(rows) == 1 and rows[0]["quiet"] is True and rows[0]["priority"] == 0
    assert rows[0]["sender"]["trust"] == "service"
    assert "about 300 thousand tokens" in rows[0]["text"]
    # Housekeeping: invisible to wakes, nudges and stale-inbox raises
    assert fl._inbox_stats("S") == {}


def test_large_but_quiet_is_left_alone(fl, tmp_path):
    t = busy(tmp_path / "t.jsonl", NOW - 3600, 10, 400_000)
    assert not fl._context_check("S", t, now=NOW).get("nudged")
    assert inbox(fl) == []


def test_busy_but_small_is_left_alone(fl, tmp_path):
    t = busy(tmp_path / "t.jsonl", NOW - 3600, 80, 100_000)
    assert not fl._context_check("S", t, now=NOW).get("nudged")
    assert inbox(fl) == []


def test_calls_older_than_a_day_do_not_count(fl, tmp_path):
    t = busy(tmp_path / "t.jsonl", NOW - 30 * 3600, 50, 300_000)  # all yesterday
    transcript(t, [asst(NOW - 5, 300_000, "today")])
    st = fl._context_check("S", t, now=NOW)
    assert st["calls_24h"] == 1 and not st.get("nudged")


def test_activity_accumulates_across_checks(fl, tmp_path):
    t = str(tmp_path / "t.jsonl")
    for i in range(5):  # five turns of 9 calls, one Stop each
        busy(t, NOW - 5000 + i * 1000, 9, 300_000, step=10)
        st = fl._context_check("S", t, now=NOW - 5000 + i * 1000 + 200)
    assert st["calls_24h"] == 45 and st["nudged"]
    assert len(inbox(fl)) == 1


def test_thresholds_from_config_and_env(fl, tmp_path, monkeypatch):
    fl.FLEET_CONFIG.write_text(json.dumps({"context_nudge": {"tokens": 50_000, "calls_24h": 5}}))
    assert fl._context_cfg() == {"enabled": True, "tokens": 50_000, "calls": 5}
    monkeypatch.setenv("FLEET_CONTEXT_NUDGE_CALLS", "7")
    assert fl._context_cfg()["calls"] == 7
    t = busy(tmp_path / "t.jsonl", NOW - 3600, 8, 60_000)
    assert fl._context_check("S", t, now=NOW)["nudged"]
    monkeypatch.setenv("FLEET_CONTEXT_NUDGE", "off")
    assert fl._context_check("T", t, now=NOW) == {}


# ---------------------------------------------------------------- once per episode

def test_once_per_episode_then_rearmed_by_a_clear(fl, tmp_path):
    t = str(tmp_path / "t.jsonl")
    busy(t, NOW - 3 * 3600, 45, 300_000)
    assert fl._context_check("S", t, now=NOW - 2 * 3600)["nudged"]
    busy(t, NOW - 3600, 5, 320_000)
    assert not fl._context_check("S", t, now=NOW).get("nudged")  # same episode
    later = NOW + 25 * 3600
    busy(t, later - 3600, 45, 330_000)
    assert not fl._context_check("S", t, now=later).get("nudged")  # 24 h passed, still one episode
    busy(t, later + 100, 2, 60_000, step=5)  # compacted below half the threshold
    assert fl._context_check("S", t, now=later + 200)["armed"] is True
    busy(t, later + 300, 45, 260_000, step=5)  # grew back
    assert fl._context_check("S", t, now=later + 600)["nudged"]
    assert len(inbox(fl)) == 2


def test_never_twice_in_24_hours(fl, tmp_path):
    t = str(tmp_path / "t.jsonl")
    busy(t, NOW - 3600, 45, 300_000)
    assert fl._context_check("S", t, now=NOW)["nudged"]
    busy(t, NOW + 100, 2, 50_000, step=5)            # dropped (re-armed) ...
    fl._context_check("S", t, now=NOW + 200)
    busy(t, NOW + 300, 45, 300_000, step=5)          # ... and grew back within hours
    assert not fl._context_check("S", t, now=NOW + 600).get("nudged")
    busy(t, NOW + 25 * 3600, 45, 300_000, step=5)    # a day on, still armed
    assert fl._context_check("S", t, now=NOW + 25 * 3600 + 400)["nudged"]
    assert len(inbox(fl)) == 2


# ---------------------------------------------------------------- keep-long

def test_keep_long_by_persona_suppresses_and_follows_clear(fl, tmp_path):
    fl.PERSONAS.write_text(json.dumps({"S": {"name": "LongBot"}, "N": {"name": "Other"}}))
    out = fl._set_keep_long("longbot", True)
    assert out["ok"] and out["stored_by"] == "persona" and out["session_id"] == "S"
    t = busy(tmp_path / "t.jsonl", NOW - 3600, 45, 300_000)
    assert not fl._context_check("S", t, now=NOW).get("nudged")
    assert inbox(fl) == []
    # after /clear the registry points the name at a new id: still exempt
    fl.PERSONAS.write_text(json.dumps({"S2": {"name": "LongBot"}}))
    assert fl._keep_long("S2")
    assert fl._set_keep_long("LongBot", False)["keep_long"] is False
    assert not fl._keep_long("S2")
    assert fl._context_check("S2", t, now=NOW)["nudged"]


def test_keep_long_by_session_id_and_unknown(fl, tmp_path, monkeypatch):
    monkeypatch.setattr(fl, "_load_sessions", lambda: {"abc123": {"state": "idle"}})
    assert fl._set_keep_long("abc123", True)["stored_by"] == "session"
    assert fl._keep_long("abc123")
    assert fl._set_keep_long("nobody", True)["code"] == "unknown_session"
    assert json.loads(fl._keep_long_path().read_text()) == {"personas": [], "sessions": ["abc123"]}


def test_keep_long_cli(fl, tmp_path, capsys):
    fl.PERSONAS.write_text(json.dumps({"S": {"name": "LongBot"}}))
    fl.cmd_keep_long(["LongBot", "on"])
    assert json.loads(capsys.readouterr().out)["keep_long"] is True
    fl.cmd_keep_long(["LongBot"])
    assert json.loads(capsys.readouterr().out)["keep_long"] is True
    with pytest.raises(SystemExit):
        fl.cmd_keep_long(["LongBot", "maybe"])


def test_keep_long_mcp_tool_needs_sender(fl, tmp_path):
    pytest.importorskip("mcp.server.fastmcp")
    fl.PERSONAS.write_text(json.dumps({"S": {"name": "LongBot"}}))
    fn = {t.name: t.fn for t in fl.build_mcp()._tool_manager.list_tools()}["set_keep_long"]
    assert json.loads(fn(session="LongBot", sender=""))["code"] == "bad_args"
    out = json.loads(fn(session="LongBot", sender="S", on=True))
    assert out["ok"] and fl._keep_long("S")
    assert "set_keep_long" in (fl.FLEET_DIR / "app-actions.jsonl").read_text()


# ---------------------------------------------------------------- the hook

def _stop_hook(fl, monkeypatch, sid, tpath):
    monkeypatch.delenv("FLEET_NO_LOG", raising=False)
    monkeypatch.setattr(fl, "_stop_wait", lambda e: {})
    import io
    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps(
        {"hook_event_name": "Stop", "session_id": sid, "cwd": "/p", "transcript_path": tpath})))
    fl.cmd_log()


def test_stop_hook_leaves_the_note_and_wakes_nothing(fl, tmp_path, monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")  # the owner's name comes from settings
    t = busy(tmp_path / "t.jsonl", time.time() - 3600, 45, 300_000)
    # even with a wake pending for this session, the note itself never triggers one
    fl.AUTOWAKE_STATE.write_text(json.dumps({"S": {"pending_stop": True}}))
    _stop_hook(fl, monkeypatch, "S", t)
    rows = inbox(fl)
    assert len(rows) == 1 and rows[0]["quiet"]
    # the next turn's UserPromptSubmit delivers it, framed as fleet housekeeping
    import io
    out = io.StringIO()
    monkeypatch.setattr(sys, "stdout", out)
    assert fl._deliver_inbox("S") == 1
    ctx = json.loads(out.getvalue())["hookSpecificOutput"]["additionalContext"]
    assert 'fleet service "context"' in ctx and "not from Casey" in ctx
    assert "[fleet] Your context is about 300 thousand tokens" in ctx


def test_stop_hook_never_raises(fl, tmp_path, monkeypatch, capsys):
    def bad(*a, **k):
        raise RuntimeError("disk on fire")
    monkeypatch.setattr(fl, "_context_check", bad)
    _stop_hook(fl, monkeypatch, "S", str(tmp_path / "t.jsonl"))
    assert "fleet context" in capsys.readouterr().err


def test_listing_shows_keep_long(fl):
    rows = fl._compact_fleet([{"machine": "m", "personas": [], "sessions": [
        {"session_id": "S", "name": "a", "keep_long": True, "last_event_age_s": 0},
        {"session_id": "T", "name": "b", "last_event_age_s": 0}]}])[0]["sessions"]
    assert rows[0]["keep_long"] is True and "keep_long" not in rows[1]
