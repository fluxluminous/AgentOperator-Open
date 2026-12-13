"""The sub-agent context rule (fleet/subagentctx.py): a PostToolUse hook that tells a sub-agent
once, past 150K tokens, to write a handoff and finish, once more firmly past 190K, and leaves
its parent session one note for its next tool call. Fail open and silent on anything odd."""

import io
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import subagentctx as sc  # noqa: E402

SCRIPT = Path(__file__).resolve().parents[1] / "subagentctx.py"


@pytest.fixture()
def env(tmp_path, monkeypatch):
    monkeypatch.setattr(sc, "STATE_DIR", tmp_path / "state")
    monkeypatch.setattr(sc, "CONFIG", tmp_path / "config.json")
    # Off by default since 2026-12-06; these tests measure the rule itself, so switch it on.
    (tmp_path / "config.json").write_text(json.dumps({"subagent_context": {"enabled": True}}))
    for e in ("FLEET_SUBAGENT_CONTEXT", "FLEET_SUBAGENT_CONTEXT_TOKENS",
              "FLEET_SUBAGENT_CONTEXT_FIRM_TOKENS", "FLEET_NO_LOG"):
        monkeypatch.delenv(e, raising=False)
    parent = tmp_path / "proj" / "SID.jsonl"
    parent.parent.mkdir(parents=True)
    parent.write_text("")
    sub = tmp_path / "proj" / "SID" / "subagents"
    sub.mkdir(parents=True)
    return {"tmp": tmp_path, "parent": parent, "sub": sub}


def asst(tokens, mid="m1", model="claude-x"):
    return {"type": "assistant", "isSidechain": True, "agentId": "abc",
            "message": {"id": mid, "model": model, "usage": {
                "input_tokens": 10, "cache_read_input_tokens": tokens - 110,
                "cache_creation_input_tokens": 100, "output_tokens": 50}}}


def write_sub(env, tokens, aid="abc", extra=()):
    p = env["sub"] / f"agent-{aid}.jsonl"
    with p.open("a") as f:
        f.write(json.dumps({"type": "user", "message": {"content": "x" * 300}}) + "\n")
        if tokens is not None:
            f.write(json.dumps(asst(tokens, mid=f"m{tokens}")) + "\n")
        for row in extra:
            f.write(json.dumps(row) + "\n")
    return p


def ev(env, aid="abc", sid="SID", **kw):
    e = {"hook_event_name": "PostToolUse", "session_id": sid, "tool_name": "Bash",
         "transcript_path": str(env["parent"]), "cwd": "/x"}
    if aid:
        e.update(agent_id=aid, agent_type="general-purpose")
    e.update(kw)
    return e


def note(out):
    return out["hookSpecificOutput"]["additionalContext"] if out else None


# ---------------------------------------------------------------- measuring

def test_tokens_from_newest_assistant_line(env):
    p = write_sub(env, 90_000)
    write_sub(env, 120_000)
    assert sc.context_tokens(str(p)) == 120_000


def test_synthetic_and_partial_lines_skipped(env):
    p = write_sub(env, 100_000, extra=[asst(999_999, mid="s", model="<synthetic>")])
    with p.open("a") as f:
        f.write('{"type": "assistant", "usage": {broken')
    assert sc.context_tokens(str(p)) == 100_000


def test_transcript_path_derived_from_parent_and_agent_prefix(env):
    want = str(env["sub"] / "agent-abc.jsonl")
    assert sc.agent_transcript(ev(env)) == want
    assert sc.agent_transcript(ev(env, aid="agent-abc")) == want
    assert sc.agent_transcript(ev(env, agent_transcript_path="/y/z.jsonl")) == "/y/z.jsonl"


# ---------------------------------------------------------------- marks

def test_under_mark_is_silent(env):
    write_sub(env, 149_999)
    assert sc.handle(ev(env)) is None
    assert not (env["tmp"] / "state").exists()  # nothing written below the mark


def test_at_mark_notes_once_and_parent_once(env):
    write_sub(env, 150_000)
    text = note(sc.handle(ev(env)))
    assert "150 thousand tokens" in text and ".agent/handoffs/" in text
    assert "do not resume this one" in text
    write_sub(env, 160_000)
    assert sc.handle(ev(env)) is None  # once only
    # the parent's next tool call carries one line about it, once
    p = note(sc.handle(ev(env, aid=None, tool_name="Agent")))
    assert "abc" in p and "fresh agent" in p and "do not resume" in p
    assert sc.handle(ev(env, aid=None)) is None


def test_parent_note_names_the_description(env):
    write_sub(env, 155_000)
    (env["sub"] / "agent-abc.meta.json").write_text(json.dumps({"description": "Port the hooks"}))
    sc.handle(ev(env))
    assert '"Port the hooks" (abc)' in note(sc.handle(ev(env, aid=None)))


def test_parent_note_only_to_its_own_session(env):
    write_sub(env, 155_000)
    sc.handle(ev(env))
    assert sc.handle(ev(env, aid=None, sid="OTHER")) is None
    assert sc.handle(ev(env, aid=None)) is not None


def test_firm_note_at_higher_mark_once(env):
    write_sub(env, 150_000)
    assert "fleet mark is 150K" in note(sc.handle(ev(env)))
    write_sub(env, 191_000)
    firm = note(sc.handle(ev(env)))
    assert "firm mark of 190K" in firm and "Stop now" in firm
    write_sub(env, 200_000)
    assert sc.handle(ev(env)) is None


def test_jump_past_firm_mark_gives_firm_note_and_parent_note(env):
    write_sub(env, 230_000)
    assert "Stop now" in note(sc.handle(ev(env)))
    assert sc.handle(ev(env)) is None
    assert sc.handle(ev(env, aid=None)) is not None


def test_each_subagent_counts_on_its_own(env):
    write_sub(env, 155_000, aid="one")
    write_sub(env, 155_000, aid="two")
    assert sc.handle(ev(env, aid="one")) is not None
    assert sc.handle(ev(env, aid="two")) is not None
    both = note(sc.handle(ev(env, aid=None)))
    assert "(one)" in both and "(two)" in both


def test_main_session_without_pending_is_silent(env):
    assert sc.handle(ev(env, aid=None)) is None


# ---------------------------------------------------------------- config

def test_switched_off_by_env(env, monkeypatch):
    write_sub(env, 300_000)
    monkeypatch.setenv("FLEET_SUBAGENT_CONTEXT", "off")
    assert sc.handle(ev(env)) is None


def test_switched_off_by_config(env):
    write_sub(env, 300_000)
    sc.CONFIG.write_text(json.dumps({"subagent_context": {"enabled": False}}))
    assert sc.handle(ev(env)) is None


def test_marks_from_config(env):
    sc.CONFIG.write_text(json.dumps({"subagent_context": {"enabled": True, "tokens": 50_000,
                                                          "firm_tokens": 80_000}}))
    write_sub(env, 60_000)
    assert "fleet mark is 50K" in note(sc.handle(ev(env)))


def test_firm_never_below_first_mark(env):
    sc.CONFIG.write_text(json.dumps({"subagent_context": {"tokens": 150_000, "firm_tokens": 10}}))
    assert sc.config()["firm"] == 150_000


def test_bad_config_falls_back(env):
    sc.CONFIG.write_text("{not json")
    assert sc.config() == {"enabled": False, "tokens": 150_000, "firm": 190_000}


def test_off_by_default_without_config(env):
    """Casey, 2026-12-05: [the owner's words, omitted]. No config, no note."""
    sc.CONFIG.unlink()
    write_sub(env, 300_000)
    assert sc.config()["enabled"] is False
    assert sc.handle(ev(env)) is None
    sc.CONFIG.write_text(json.dumps({"subagent_context": {"tokens": 100_000}}))
    assert sc.handle(ev(env)) is None  # marks alone do not switch it on


def test_one_session_can_switch_it_back_on(env):
    sc.CONFIG.write_text(json.dumps({"subagent_context": {"sessions": {"SID": {"enabled": True}}}}))
    write_sub(env, 300_000)
    assert sc.handle(ev(env)) is not None
    assert sc.config(ev(env, sid="OTHER"))["enabled"] is False


# ---------------------------------------------------------------- per-session config

def sessions_cfg(sessions, **glob):
    sc.CONFIG.write_text(json.dumps({"subagent_context": dict({"enabled": True}, **glob,
                                                              sessions=sessions)}))


def test_session_entry_raises_mark_for_that_session_only(env):
    sessions_cfg({"SID": {"tokens": 300_000, "firm_tokens": 350_000}})
    write_sub(env, 200_000)
    assert sc.handle(ev(env)) is None  # under this session's own mark
    assert not (env["tmp"] / "state").exists()  # so no parent note either
    write_sub(env, 310_000)
    assert "fleet mark is 300K" in note(sc.handle(ev(env)))
    assert sc.handle(ev(env, aid=None)) is not None  # parent note follows the same mark


def test_other_session_keeps_global_mark(env):
    sessions_cfg({"SID": {"tokens": 300_000}}, tokens=100_000)
    assert sc.config(ev(env, sid="OTHER"))["tokens"] == 100_000
    write_sub(env, 120_000)
    assert "fleet mark is 100K" in note(sc.handle(ev(env, sid="OTHER")))


def test_session_matched_by_id_prefix(env):
    sessions_cfg({"5d2497c1": {"tokens": 300_000, "firm_tokens": 350_000}, "5d24": {"tokens": 1}})
    cfg = sc.config(ev(env, sid="5d2497c1-aaaa-bbbb-cccc-0123456789ab"))
    assert (cfg["tokens"], cfg["firm"]) == (300_000, 350_000)
    assert sc.config(ev(env, sid="5d240000-x"))["tokens"] == 150_000  # short keys never prefix-match


def test_session_id_from_transcript_when_absent(env):
    sessions_cfg({"SID": {"tokens": 300_000}})
    e = ev(env, sid="")
    assert sc.session_id(e) == "SID" and sc.config(e)["tokens"] == 300_000
    e = ev(env, sid="", transcript_path=str(env["sub"] / "agent-abc.jsonl"))
    assert sc.session_id(e) == "SID" and sc.config(e)["tokens"] == 300_000


def test_session_switched_off(env):
    sessions_cfg({"SID": {"enabled": False}})
    write_sub(env, 300_000)
    assert sc.handle(ev(env)) is None
    assert sc.config(ev(env, sid="OTHER"))["enabled"] is True


def test_env_still_wins_over_session(env, monkeypatch):
    sessions_cfg({"SID": {"tokens": 300_000, "enabled": True}}, enabled=True)
    monkeypatch.setenv("FLEET_SUBAGENT_CONTEXT_TOKENS", "120000")
    assert sc.config(ev(env))["tokens"] == 120_000
    monkeypatch.setenv("FLEET_SUBAGENT_CONTEXT", "off")
    assert sc.config(ev(env))["enabled"] is False


def test_bad_session_entry_falls_through(env):
    sessions_cfg({"SID": {"tokens": "lots", "firm_tokens": -5, "enabled": "no"}},
                 tokens=100_000, firm_tokens=120_000)
    assert sc.config(ev(env)) == {"enabled": True, "tokens": 100_000, "firm": 120_000}
    sessions_cfg({"SID": "not a dict"}, tokens=100_000)
    assert sc.config(ev(env))["tokens"] == 100_000
    sc.CONFIG.write_text(json.dumps({"subagent_context": {"sessions": ["x"], "tokens": 90_000}}))
    assert sc.config(ev(env))["tokens"] == 90_000


# ---------------------------------------------------------------- fail open

def test_unreadable_or_missing_transcript_is_silent(env):
    assert sc.handle(ev(env, aid="nobody")) is None
    p = write_sub(env, 300_000)
    os.chmod(p, 0)
    try:
        assert sc.handle(ev(env)) is None
    finally:
        os.chmod(p, 0o600)


def test_other_events_ignored(env):
    write_sub(env, 300_000)
    assert sc.handle(ev(env, hook_event_name="PreToolUse")) is None
    assert sc.handle("garbage") is None


def test_main_swallows_everything(env, monkeypatch, capsys):
    monkeypatch.setattr(sys, "stdin", io.StringIO("not json"))
    sc.main()
    monkeypatch.setattr(sc, "handle", lambda e: 1 / 0)
    monkeypatch.setattr(sys, "stdin", io.StringIO("{}"))
    sc.main()
    assert capsys.readouterr().out == ""


def test_state_dir_unwritable_is_silent(env, monkeypatch, capsys):
    write_sub(env, 300_000)
    (env["tmp"] / "state").write_text("a file, not a dir")
    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps(ev(env))))
    sc.main()
    assert capsys.readouterr().out == ""


def test_script_runs_isolated_and_exits_zero(env):
    """As installed: python3 -I -S, stdlib only. Garbage in, nothing out, exit 0."""
    for payload in ("", "not json", json.dumps({"hook_event_name": "PostToolUse"})):
        r = subprocess.run([sys.executable, "-I", "-S", str(SCRIPT)], input=payload,
                           capture_output=True, text=True, timeout=20)
        assert r.returncode == 0 and r.stdout == "" and r.stderr == ""
