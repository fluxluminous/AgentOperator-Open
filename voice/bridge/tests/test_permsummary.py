"""The permission card's summary (app/permsummary.py, fleet/permsummary.py): read once per prompt
from the end of the transcript, ready at once when the read is fast, "pending" then filled in
when it is slow, never for an agent, and off with its setting. No real transcript: every test
installs its own tail reader."""

import asyncio
import json
import time

from app import paneprompts as ppm
from app import permsummary as sm

from test_paneprompts import PANE, SID, Pane, rig  # noqa: F401  (fixture)
from test_sessions import client  # noqa: F401  (fixture)

DESC = "Comment out the other board defines in config.h"
SHOT_TAIL = "\n".join([
    'for d in zero fc; do echo == $d; grep -nE "^\\s*#define\\s+(BOARD_[A-Z0-9_]+|MINI_MOSAIC_2)\\b" '
    "$d/RETRO_CORE/config.h | head -20 | cut -c1-80; done",
])
SHOT_CMD = "\n".join([
    "python3 - <<'EOF'",
    "for i,l in enumerate(lines):",
    '   m=re.match(r"\\s*#define\\s+(\\w+)", l)',
    "   if m:",
    "    name=m.group(1)",
    '    if (name.startswith("BOARD_") or name in("ZILLIJ","REVEL_2024_PROTO")):',
    '     lines[i]="//"+l',
    'open(p,"w").write("\\n".join(lines))',
    "EOF",
    "rm -rf $BUILD/obj",
    SHOT_TAIL,
])


def transcript(description=DESC, cmd=SHOT_CMD):
    inp = {"command": cmd, **({"description": description} if description else {})}
    rec = {"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "t1", "name": "Bash", "input": inp}]}}
    return (json.dumps(rec) + "\n").encode()


def tail_of(data, delay=0.0, calls=None):
    async def tail(m, sid):
        if calls is not None:
            calls.append(sid)
        if delay:
            await asyncio.sleep(delay)
        return data
    return tail


def get(c, auth):
    return c.get(f"/api/sessions/{SID}/screen", headers=auth).json()


def test_the_screenshot_card_gets_the_summary_at_once(rig):  # noqa: F811
    c, m, pane, auth, _ = rig
    pane.name = "prompt_bash_cut_rm_warning"
    calls = []
    c.app.state.summarizer = sm.Summarizer(tail=tail_of(transcript(), calls=calls))
    v = get(c, auth)
    assert v["about"]["what"] == "is asking for permission" and v["can_answer"]
    s = v["summary"]
    assert s["state"] == "ready" and s["said"] == DESC and s["source"] == "transcript"
    assert s["warning"] == "Dangerous rm operation on possibly-empty variable"
    assert s["risk"] == "change" and "delete files" in s["hint"]
    # the details are untouched: the pane's rows, warning included
    assert "Dangerous rm operation on possibly-empty variable" in v["context"]
    assert [o["label"] for o in v["options"]] == ["Yes", "No"]
    get(c, auth)
    assert calls == [SID]  # one transcript read per prompt


def test_no_description_says_so_and_invents_nothing(rig):  # noqa: F811
    c, m, pane, auth, _ = rig
    pane.name = "prompt_bash_cut_rm_warning"
    c.app.state.summarizer = sm.Summarizer(tail=tail_of(transcript(description="")))
    s = get(c, auth)["summary"]
    assert s["said"] == "" and s["none"] and s["warning"]
    c.app.state.summarizer = sm.Summarizer(tail=tail_of(b""))  # no transcript at all
    s = get(c, auth)["summary"]
    assert s["said"] == "" and s["none"] and s["warning"] == "" and s["hint"] == ""


def test_a_slow_read_is_pending_then_filled_in(rig, monkeypatch):  # noqa: F811
    c, m, pane, auth, _ = rig
    pane.name = "prompt_bash_cut_rm_warning"
    monkeypatch.setattr(sm, "INLINE_WAIT", 0.05)
    told = []
    monkeypatch.setattr(ppm, "_notify", lambda m_, sid, what: told.append((sid, what)))
    c.app.state.summarizer = sm.Summarizer(tail=tail_of(transcript(), delay=0.4))
    v = get(c, auth)
    assert v["summary"] == {"state": "pending"} and v["can_answer"]
    deadline = time.time() + 5
    while v["summary"]["state"] != "ready" and time.time() < deadline:
        time.sleep(0.1)
        v = get(c, auth)
    assert v["summary"]["said"] == DESC


def test_never_for_an_agent_and_off_with_its_setting(rig, tmp_path, monkeypatch):  # noqa: F811
    c, m, pane, auth, _ = rig
    pane.name = "prompt_bash_cut_rm_warning"
    calls = []
    c.app.state.summarizer = sm.Summarizer(tail=tail_of(transcript(), calls=calls))
    monkeypatch.setattr(ppm, "AGENT_KEY", tmp_path / "k")
    key = ppm.agent_key()
    v = c.get(f"/api/sessions/{SID}/screen?by=agent:helper", headers={"Authorization": f"Agent {key}"}).json()
    assert "summary" not in v and not calls
    (m.config_dir / "settings.json").write_text(json.dumps({"global": {"permissionSummary": {"value": False}}}))
    v = get(c, auth)
    assert v["summary"] is None and not calls and v["can_answer"]


def test_not_a_permission_prompt_has_none(rig):  # noqa: F811
    c, m, pane, auth, _ = rig
    calls = []
    c.app.state.summarizer = sm.Summarizer(tail=tail_of(transcript(), calls=calls))
    for name in ("prompt_theme", "prompt_trust", "idle_empty"):
        pane.name = name
        assert get(c, auth).get("summary") is None, name
    assert not calls


def test_a_whole_dialog_keeps_its_own_words(rig):  # noqa: F811
    c, m, pane, auth, _ = rig
    pane.name = "prompt_bash_countdown_below"
    c.app.state.summarizer = sm.Summarizer(tail=tail_of(b""))
    v = get(c, auth)
    s = v["summary"]
    assert s["said"] == v["about"]["target"] and s["source"] == "pane" and s["hint"] == "" and s["warning"] == ""


# ---- 2026-12-07, 9:28 PM: an agent's card said only [the owner's words, omitted] The command was
# a background sub-agent's; its tool call is only in <session>/subagents/agent-<id>.jsonl.

from pathlib import Path  # noqa: E402

SUB_FIX = Path(__file__).resolve().parents[3] / "fleet" / "tests" / "fixtures" / "transcripts" / "subagent_heredoc_pending_2026-12-07.jsonl"
SHELL_REASON = ("Claude Code can't be sure it read this command the way the shell will, so it can't rule out a "
                "dangerous removal. Read the command, and don't go ahead if you can't tell what it does.")


def test_a_sub_agents_command_gets_its_own_words_the_whole_reason_and_the_hint(rig):  # noqa: F811
    c, m, pane, auth, _ = rig
    pane.name = "prompt_bash_subagent_heredoc_shell_reason"
    main = (json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": "Started a helper."}]}}) + "\n").encode()
    reads = []
    c.app.state.summarizer = sm.Summarizer(tail=tail_of(main), subtail=tail_of(SUB_FIX.read_bytes(), calls=reads))
    v = get(c, auth)
    s = v["summary"]
    assert s["state"] == "ready" and s["said"] == "Run headless iPad long-press test" and s["source"] == "transcript"
    assert s["warning"] == SHELL_REASON
    assert s["hint"] == "Heads up: it looks like this may overwrite files and overwrite a file (cp, > redirect)."
    assert [o["label"] for o in v["options"]] == ["Yes", "No"]  # buttons unchanged
    assert any("cp ../ipad-layout-1207/revoke.js" in x for x in v["context"])  # the raw command stays in the details
    get(c, auth)
    assert reads == [SID]  # one sub-agent read per prompt


def test_without_the_sub_agent_read_the_card_is_the_screenshots(rig):  # noqa: F811
    c, m, pane, auth, _ = rig
    pane.name = "prompt_bash_subagent_heredoc_shell_reason"
    c.app.state.summarizer = sm.Summarizer(tail=tail_of(b'{"type": "user"}\n'), subtail=tail_of(b""))
    s = get(c, auth)["summary"]
    assert s["said"] == "" and s["none"] and s["warning"] == "" and s["hint"] == ""


def test_the_same_command_pending_in_main_and_a_sub_agent_gives_nothing(rig):  # noqa: F811
    c, m, pane, auth, _ = rig
    pane.name = "prompt_bash_subagent_heredoc_shell_reason"
    cmd = json.loads(SUB_FIX.read_text().splitlines()[-1])["message"]["content"][0]["input"]["command"]
    main = transcript(description="The main thread's copy", cmd=cmd)
    c.app.state.summarizer = sm.Summarizer(tail=tail_of(main), subtail=tail_of(SUB_FIX.read_bytes()))
    s = get(c, auth)["summary"]
    assert s["said"] == "" and s["none"]


def test_sub_agent_transcripts_are_read_newest_first_from_beside_the_session(tmp_path, monkeypatch):
    sid = "4c85bc2e-0000-0000-0000-000000000000"
    main = tmp_path / f"{sid}.jsonl"
    main.write_text("")
    sub = tmp_path / sid / "subagents"
    sub.mkdir(parents=True)
    monkeypatch.setattr(sm, "SUBAGENTS", 2)
    for i, name in enumerate(["agent-old", "agent-mid", "agent-new"]):
        p = sub / f"{name}.jsonl"
        p.write_text(f'{{"n": "{name}"}}\n')
        import os
        os.utime(p, (1000 + i, 1000 + i))
    (sub / "agent-new.meta.json").write_text("{}")

    class M:
        relay_file_finder = staticmethod(lambda s, cwd: main if s == sid else None)
        _cwd_by_sid = {}
    data = asyncio.run(sm.subagent_tails(M(), sid))
    assert b"agent-new" in data and b"agent-mid" in data and b"agent-old" not in data
    assert asyncio.run(sm.subagent_tails(M(), "other")) == b""


def test_the_remote_read_is_one_quoted_ssh_line():
    script = sm._remote_script("/Users/x/.claude/projects/-Users-x-code-A B/sid/subagents")
    assert script.startswith("cd '/Users/x/.claude/projects/-Users-x-code-A B/sid/subagents'")
    assert f"head -n {sm.SUBAGENTS}" in script and f"tail -c {sm.SUB_TAIL}" in script
