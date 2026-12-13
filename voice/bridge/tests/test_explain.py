"""The permission prompt explainer (app/explain.py, fleet/explain.py): started by a paired
device's look at a clean permission prompt, once per prompt, rate limited, never waited for,
never for an agent, a secret or a prompt that could not be read, and off with its setting.
No real fleet.py or claude: every test installs its own runner."""

import asyncio
import json
import time

import pytest

from app import explain as xm
from app import paneprompts as ppm

from test_paneprompts import PANE, SID, Pane, rig  # noqa: F401  (fixture)
from test_sessions import client  # noqa: F401  (fixture)

GOOD = {"ok": True, "what": "It wants to delete the store files it downloaded and fetch them again.",
        "why": "You asked it to audit the store, and it is refreshing its copy of the pages.",
        "risk": "It only deletes files in its own scratch folder, then downloads them from the shop's site again."}


class Target:
    def __init__(self, sid="s1"):
        self.sid, self.name, self.machine = sid, "DeskBot", "redmac"


def view(fp="fp1", **kw):
    v = {"kind": "choice", "gate": True, "unclear": False, "secret": False, "fingerprint": fp,
         "question": "Do you want to proceed?", "options": [{"label": "Yes"}, {"label": "No"}],
         "about": {"kind": "command", "what": "wants to run a command to delete files (rm ...)",
                   "command": "rm -f *", "target": "Refetch store data", "hint": "Heads up"}}
    v.update(kw)
    return v


class M:
    remote_index = {}
    _cwd_by_sid = {}
    relay_file_finder = None


def run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


def test_only_a_clean_permission_prompt_of_a_known_kind():
    assert xm.wanted(view())
    for bad in (dict(unclear=True), dict(secret=True), dict(gate=False), dict(kind="text"), dict(options=[]),
                dict(fingerprint=""), dict(about={"kind": "plan", "what": "wants you to approve its plan"}),
                dict(about={"kind": "trust", "what": "asks if you trust this folder"}), dict(about=None)):
        assert not xm.wanted(view(**bad)), bad


def test_one_run_per_prompt_and_the_answer_is_cleaned():
    calls = []

    async def runner(req):
        calls.append(req)
        return {**GOOD, "risk": GOOD["risk"] + " **Be careful.** <b>x</b> `rm -f *`"}

    async def go():
        e = xm.Explainer(runner=runner)
        seen = []
        first = e.start(M(), Target(), view(), notify=seen.append)
        assert first == {"state": "pending"}
        assert e.start(M(), Target(), view(), notify=seen.append) == {"state": "pending"}  # not twice
        await asyncio.gather(*e.tasks)
        out = e.start(M(), Target(), view(), notify=seen.append)
        return out, seen

    out, seen = run(go())
    assert len(calls) == 1 and seen == ["s1"]
    assert out["state"] == "ready" and out["what"] == GOOD["what"]
    assert "**" not in out["risk"] and "<b>" not in out["risk"] and "`" not in out["risk"]
    assert out["say"] == "wants to delete the store files it downloaded and fetch them again"
    assert len(" ".join([out["what"], out["why"], out["risk"]]).split()) <= 60 + 1
    req = calls[0]
    assert req["name"] == "DeskBot" and req["about"]["command"] == "rm -f *"
    assert req["options"] == ["Yes", "No"]


def test_a_prompt_left_waiting_for_hours_is_still_explained_once():
    calls, clock = [], [1000.0]

    async def runner(req):
        calls.append(req)
        return GOOD

    async def go():
        e = xm.Explainer(runner=runner, now=lambda: clock[0])
        e.start(M(), Target(), view())
        await asyncio.gather(*e.tasks)
        clock[0] += 5 * 3600  # he looks again five hours later, the same prompt still waiting
        out = e.start(M(), Target(), view())
        await asyncio.gather(*e.tasks)
        return out

    assert run(go())["state"] == "ready" and len(calls) == 1


def test_a_failed_or_slow_helper_is_failed_and_never_retried(monkeypatch):
    monkeypatch.setattr(xm, "RUN_TIMEOUT", 0.05)
    monkeypatch.setattr(xm, "RUN_SLACK", 0.0)
    calls = []

    async def slow(req):
        calls.append(1)
        await asyncio.sleep(1)
        return GOOD

    async def broken(req):
        calls.append(1)
        raise RuntimeError("boom")

    async def go(runner):
        e = xm.Explainer(runner=runner)
        e.start(M(), Target(), view())
        await asyncio.gather(*e.tasks)
        again = e.start(M(), Target(), view())
        await asyncio.gather(*e.tasks)
        return again

    assert run(go(slow)) == {"state": "failed"}
    assert run(go(broken)) == {"state": "failed"}
    assert len(calls) == 2  # one per Explainer, none again


def test_rate_limited_then_started_when_there_is_room():
    calls = []

    async def runner(req):
        calls.append(req)
        return GOOD

    clock = [1000.0]

    async def go():
        e = xm.Explainer(runner=runner, now=lambda: clock[0], rate_max=2)
        states = [e.start(M(), Target(), view(fp=f"fp{i}")) for i in range(3)]
        await asyncio.gather(*e.tasks)
        clock[0] += 61
        later = e.start(M(), Target(), view(fp="fp2"))
        await asyncio.gather(*e.tasks)
        return states, later, e.start(M(), Target(), view(fp="fp2"))

    states, later, done = run(go())
    assert [s["state"] for s in states] == ["pending", "pending", "skipped"]
    assert later == {"state": "pending"} and done["state"] == "ready" and len(calls) == 3


def test_transcript_context_for_the_why(tmp_path):
    lines = [
        {"type": "user", "cwd": "/Users/x/code/shop", "message": {"role": "user", "content": "Audit the store pages please"}},
        {"type": "assistant", "message": {"content": [{"type": "text", "text": "Starting the audit."},
                                                       {"type": "tool_use", "name": "Bash", "input": {
                                                           "command": "rm -f *", "description": "Refetch store data"}}]}},
        {"type": "user", "message": {"content": "<task-notification>done</task-notification>"}},
        {"type": "assistant", "isSidechain": True, "message": {"content": [{"type": "text", "text": "subagent"}]}},
    ]
    p = tmp_path / "s1.jsonl"
    p.write_text("partial line\n" + "\n".join(json.dumps(x) for x in lines) + "\n")

    class Local(M):
        _cwd_by_sid = {"s1": "/Users/x/code/shop"}

        @staticmethod
        def relay_file_finder(sid, cwd):
            return p

    ctx = xm.ex.context_from_jsonl(run(xm.transcript_tail(Local(), "s1")))
    assert ctx["asked"] == "Audit the store pages please"
    assert ctx["steps"] == ["said: Starting the audit.", "Bash: Refetch store data"]
    assert ctx["cwd"] == "/Users/x/code/shop"


# -- the route ------------------------------------------------------------------------
def test_the_screen_answers_at_once_and_the_explanation_fills_in(rig):  # noqa: F811
    c, m, pane, auth, _ = rig
    pane.name = "prompt_bash_side_panel_bg"
    calls = []

    async def runner(req):
        calls.append(req)
        return GOOD
    c.app.state.explainer = xm.Explainer(runner=runner)
    v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()
    assert v["can_answer"] and [o["label"] for o in v["options"]] == ["Yes", "No"]
    assert v["explain"]["state"] in ("pending", "ready")
    deadline = time.time() + 5
    while v["explain"]["state"] != "ready" and time.time() < deadline:
        time.sleep(0.05)
        v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()
    assert v["explain"]["state"] == "ready" and v["explain"]["what"] == GOOD["what"]
    assert len(calls) == 1 and calls[0]["about"]["target"] == "Download the catalog pages again"
    assert v["about"]["command"].startswith("cd ")  # the real command is never hidden


def test_an_agent_read_never_starts_it(rig, tmp_path, monkeypatch):  # noqa: F811
    c, m, pane, auth, _ = rig
    calls = []

    async def runner(req):
        calls.append(req)
        return GOOD
    c.app.state.explainer = xm.Explainer(runner=runner)
    monkeypatch.setattr(ppm, "AGENT_KEY", tmp_path / "k")
    key = ppm.agent_key()
    v = c.get(f"/api/sessions/{SID}/screen?by=agent:helper", headers={"Authorization": f"Agent {key}"}).json()
    assert "explain" not in v and not calls


def test_off_with_its_setting(rig):  # noqa: F811
    c, m, pane, auth, _ = rig
    calls = []

    async def runner(req):
        calls.append(req)
        return GOOD
    c.app.state.explainer = xm.Explainer(runner=runner)
    (m.config_dir / "settings.json").write_text(json.dumps({"global": {"explainPrompts": {"value": False}}}))
    v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()
    assert v["explain"] is None and not calls and v["can_answer"]


# -- a prompt whose header a long command pushed off the pane (Casey, 2026-12-10, AntiChat: [the owner's words, omitted]
# ) ---------------
from pathlib import Path  # noqa: E402

from app import permsummary as sm  # noqa: E402

SUB_FIX = Path(__file__).resolve().parents[3] / "fleet" / "tests" / "fixtures" / "transcripts" / "subagent_heredoc_pending_2026-12-07.jsonl"
SHELL_REASON = ("Claude Code can't be sure it read this command the way the shell will, so it can't rule out a "
                "dangerous removal. Read the command, and don't go ahead if you can't tell what it does.")
WARNED = {"ok": True, "what": "It wants to update a test script and run it. It changes one file in its own folder.",
          "why": "It is in the middle of building the long-press test you asked for. It started a helper for it.",
          "risk": "Claude Code could not fully check this command, so it cannot rule out that it deletes something. "
                  "It stays in its own folder."}


def test_a_cut_off_prompt_is_wanted_but_never_trust_plan_or_channels():
    cut = {"kind": "", "what": "is asking for permission", "say": "is asking for permission"}
    assert xm.wanted(view(about=cut))
    for k in ("trust", "plan", "dev_channels"):
        assert not xm.wanted(view(about={**cut, "kind": k}))
    assert not xm.wanted(view(about={**cut, "what": ""}))


def test_the_matching_call_fills_in_what_the_pane_cut_off():
    cut = {"kind": "", "what": "is asking for permission", "command": "", "target": "", "hint": ""}
    call = {"id": "t1", "name": "Bash", "sub": True,
            "input": {"command": "python3 - <<'EOF'\nprint(1)\nEOF\ngrep -n x a.ts", "description": "Page script"}}
    req = xm.request("AntiChat", "goldmac", view(about=cut, context=["EOF", "grep -n x a.ts"]), {}, "/w",
                     {"call": call, "warning": SHELL_REASON})
    assert req["about"]["kind"] == "command" and req["about"]["command"].startswith("python3 - <<'EOF'")
    assert req["about"]["target"] == "Page script" and req["about"]["what"] == "is asking for permission"
    assert req["warning"] == SHELL_REASON and req["helper"] is True
    # No call found: the pane's own lines are the details, nothing invented.
    bare = xm.request("AntiChat", "goldmac", view(about=cut, context=["EOF", "grep -n x a.ts"]), {}, "/w", {})
    assert bare["about"]["kind"] == "" and bare["about"]["command"] == "EOF\ngrep -n x a.ts"
    assert bare["warning"] == "" and bare["helper"] is False
    # A header the pane did show keeps the pane's words.
    shown = xm.request("B", "m", view(), {}, "", {"call": call, "warning": ""})
    assert shown["about"]["command"] == "rm -f *" and shown["about"]["target"] == "Refetch store data"


def _ready(c, auth, v):
    deadline = time.time() + 5
    while v["explain"]["state"] != "ready" and time.time() < deadline:
        time.sleep(0.05)
        v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()
    return v


def test_the_screenshot_shape_is_explained_with_the_sub_agents_call_and_the_warning(rig):  # noqa: F811
    c, m, pane, auth, _ = rig
    pane.name = "prompt_bash_subagent_heredoc_shell_reason"
    main = (json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": "Started a helper."}]}}) + "\n").encode()

    async def tail(m_, sid):
        return main

    async def subtail(m_, sid):
        return SUB_FIX.read_bytes()
    c.app.state.summarizer = sm.Summarizer(tail=tail, subtail=subtail)
    calls = []

    async def runner(req):
        calls.append(req)
        return WARNED
    c.app.state.explainer = xm.Explainer(runner=runner)
    v = c.get(f"/api/sessions/{SID}/screen", headers=auth).json()
    assert v["about"]["kind"] == "" and v["explain"]["state"] in ("pending", "ready")  # started, never waited for
    assert [o["label"] for o in v["options"]] == ["Yes", "No"]
    v = _ready(c, auth, v)
    assert v["explain"]["state"] == "ready" and len(calls) == 1
    req = calls[0]
    assert req["about"]["kind"] == "command" and req["about"]["target"] == "Run headless iPad long-press test"
    cmd = req["about"]["command"]  # a long one: its start and its end, the cut marked
    assert cmd.startswith("mkdir -p ") and "middle of the command left out" in cmd and len(cmd) <= 3000
    assert req["warning"] == SHELL_REASON and req["helper"] is True
    # Spoken: what, why and (Claude Code warned) the first risk sentence.
    assert v["explain"]["speak"] == ("It wants to update a test script and run it. It is in the middle of building the "
                                     "long-press test you asked for. Claude Code could not fully check this command, so "
                                     "it cannot rule out that it deletes something.")
    assert v["summary"]["said"] == "Run headless iPad long-press test"  # the summary is unchanged


def test_without_a_transcript_the_cut_off_prompt_is_explained_from_the_pane(rig):  # noqa: F811
    c, m, pane, auth, _ = rig
    pane.name = "prompt_bash_subagent_heredoc_shell_reason"

    async def empty(m_, sid):
        return b""
    c.app.state.summarizer = sm.Summarizer(tail=empty, subtail=empty)
    calls = []

    async def runner(req):
        calls.append(req)
        return GOOD
    c.app.state.explainer = xm.Explainer(runner=runner)
    v = _ready(c, auth, c.get(f"/api/sessions/{SID}/screen", headers=auth).json())
    assert len(calls) == 1 and calls[0]["about"]["kind"] == ""
    assert "cp ../ipad-layout-1207/revoke.js" in calls[0]["about"]["command"]  # the pane's own lines
    assert calls[0]["helper"] is False
    assert v["explain"]["speak"].startswith("It wants to delete the store files")


def test_found_for_shares_the_summarys_one_read():
    reads = []

    async def tail(m_, sid):
        reads.append(sid)
        return b""

    class St:
        pass
    st = St()
    st.summarizer = sm.Summarizer(tail=tail, subtail=tail)

    async def go():
        v = view()
        a = await sm.found_for(st, M(), Target(), v)
        b = await sm.found_for(st, M(), Target(), v)
        return a, b
    a, b = run(go())
    assert a == {"call": None, "warning": ""} and b == a and len(reads) == 2  # main + sub, once
