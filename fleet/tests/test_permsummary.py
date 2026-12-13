"""The permission card's summary (fleet/permsummary.py): the agent's own description from its
tool call (transcript tail or hook payload), Claude Code's reason line, and never a guess."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import paneprompt as pp  # noqa: E402
import permsummary as psm  # noqa: E402

FIX = Path(__file__).parent / "fixtures" / "panes"
HINT = lambda cmd: pp._hint(pp.describe_command(cmd))  # noqa: E731

# The 2026-12-07 screenshot's command (shaped on it): a python heredoc, an rm on a variable, a grep loop.
SHOT_CMD = "\n".join([
    "cd ~/code/atlas && python3 - <<'EOF'",
    "import re",
    'p="a1/demo_panel/settings.h"',
    'rows=open(p).read().split("\\n")',
    "for i,l in enumerate(rows):",
    '   m=re.match(r"\\s*#define\\s+([A-Z_0-9]+)", l)',
    "   if m:",
    "    key=m.group(1)",
    '    if (key.startswith("LED_") or key in("OLD_SENSOR","TEST_RIG_V1")):',
    '     rows[i]="//"+l',
    'open(p,"w").write("\\n".join(rows))',
    "EOF",
    "rm -rf $BUILD/obj",
    'for d in a1 b2; do echo == $d; grep -nE "^\\s*#define\\s+(LED_[A-Z0-9_]+|DEMO_PANEL_2)\\b" '
    "$d/demo_panel/settings.h | head -20 | cut -c1-80; done",
])


def view(name):
    return pp.read((FIX / f"{name}.txt").read_text())


def rec(*blocks, kind="assistant", **extra):
    return json.dumps({"type": kind, "message": {"content": list(blocks)}, **extra})


def use(i, name, **inp):
    return {"type": "tool_use", "id": i, "name": name, "input": inp}


def result(i):
    return {"type": "tool_result", "tool_use_id": i, "content": "ok"}


def tail(*lines):
    return ("\n".join(lines) + "\n").encode()


# ---- where the tool call comes from

def test_the_pending_call_is_the_one_with_no_result_yet():
    data = tail('{"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "cut', # a line cut by the tail
                rec(use("a", "Bash", command="ls", description="List files")),
                rec(result("a"), kind="user"),
                rec({"type": "text", "text": "Now the edit."}, use("b", "Edit", file_path="/x/config.h")))
    assert psm.pending_calls(data) == [{"id": "b", "name": "Edit", "input": {"file_path": "/x/config.h"}}]


def test_a_subagents_calls_are_left_out():
    data = tail(rec(use("s", "Bash", command="rm -rf x"), isSidechain=True))
    assert psm.pending_calls(data) == []


def test_a_hook_payload_gives_the_same_call():
    p = {"hook_event_name": "PermissionRequest", "tool_name": "Bash", "tool_use_id": "t9",
         "tool_input": {"command": "git status", "description": "Show working tree status"}}
    assert psm.from_hook(p) == {"id": "t9", "name": "Bash",
                                "input": {"command": "git status", "description": "Show working tree status"}}
    assert psm.from_hook({"hook_event_name": "Stop"}) is None and psm.from_hook("x") is None


# ---- the screenshot: header and description off the top of the pane

def test_the_screenshot_card_gets_the_agents_words_and_the_reason():
    v = view("prompt_bash_cut_rm_warning")
    assert v["gate"] and v["about"]["what"] == "is asking for permission" and v["about"]["kind"] == ""
    calls = psm.pending_calls(tail(rec(use("t1", "Bash", command=SHOT_CMD,
                                               description="Comment out the unused LED defines in settings.h"))))
    s = psm.summary(v, calls, HINT)
    assert s["said"] == "Comment out the unused LED defines in settings.h" and s["source"] == "transcript"
    assert s["warning"] == "Dangerous rm operation on possibly-empty variable"
    assert s["risk"] == "change" and "delete files" in s["hint"] and not s["none"]


def test_the_screenshot_card_without_a_description_says_so():
    v = view("prompt_bash_cut_rm_warning")
    calls = psm.pending_calls(tail(rec(use("t1", "Bash", command=SHOT_CMD))))
    s = psm.summary(v, calls, HINT)
    assert s["said"] == "" and s["none"] and s["warning"] == "Dangerous rm operation on possibly-empty variable"


def test_the_screenshot_card_with_no_transcript_invents_nothing():
    s = psm.summary(view("prompt_bash_cut_rm_warning"), None, HINT)
    assert s == {"said": "", "source": "", "tool": "", "warning": "", "risk": "", "hint": "", "none": True}


def test_a_call_that_does_not_match_the_pane_is_never_used():
    v = view("prompt_bash_cut_rm_warning")
    other = psm.pending_calls(tail(rec(use("t1", "Bash", command="git push --force", description="Push it"))))
    assert psm.summary(v, other, HINT)["said"] == ""
    # two calls that both match: which one asks cannot be told, so neither
    two = psm.pending_calls(tail(rec(use("a", "Bash", command=SHOT_CMD, description="One"),
                                     use("b", "Bash", command=SHOT_CMD + "\necho 2", description="Two"))))
    assert psm.summary(v, two, HINT)["said"] == ""
    # a short row alone ("EOF") proves nothing
    short = psm.pending_calls(tail(rec(use("c", "Bash", command="cat <<EOF\nhi\nEOF", description="Print hi"))))
    assert psm.summary(v, short, HINT)["said"] == ""


# ---- whole dialogs

def test_a_whole_bash_dialog_uses_the_transcript_and_agrees_with_the_pane():
    v = view("prompt_bash_countdown_below")
    cmd = "rm -f out/map_a4.pdf out/map_a4.png && make print-map HOST=greenmac"
    calls = psm.pending_calls(tail(rec(use("t", "Bash", command=cmd,
                                           description="Rebuild the printable map as PDF and PNG on greenmac"))))
    s = psm.summary(v, calls, HINT)
    assert s["said"] == "Rebuild the printable map as PDF and PNG on greenmac" and s["source"] == "transcript"
    assert s["warning"] == ""  # the countdown is the card's own line, not a reason
    assert s["hint"] == ""     # the pane named it: the card's own hint stands
    # no transcript: the description the pane shows
    p = psm.summary(v, None, HINT)
    assert p["said"] == "Rebuild the printable map as PDF and PNG on greenmac" and p["source"] == "pane"


def test_a_bash_call_without_a_description():
    v = view("prompt_bash_countdown_below")
    v["about"] = dict(v["about"], target="")
    calls = psm.pending_calls(tail(rec(use("t", "Bash", command=v["about"]["command"]))))
    s = psm.summary(v, calls, HINT)
    assert s["said"] == "" and s["none"]


def test_an_edit_names_no_description_and_never_says_none():
    v = view("prompt_edit")
    assert v["about"]["kind"] == "edit"
    path = "/Users/sample/code/proj/" + v["about"]["target"]
    s = psm.summary(v, psm.pending_calls(tail(rec(use("e", "Edit", file_path=path)))), HINT)
    assert s["tool"] == "Edit" and s["said"] == "" and not s["none"] and s["warning"] == ""
    # an Edit of another file is not this prompt
    assert psm.summary(v, psm.pending_calls(tail(rec(use("e", "Edit", file_path="/x/other.py")))), HINT)["tool"] == ""


def test_an_mcp_tool_matches_by_its_name():
    v = {"kind": "choice", "gate": True, "fingerprint": "f", "question": "Do you want to proceed?", "context": [],
         "about": {"kind": "tool", "what": "wants to use the tool send_email (gmail)", "target": "gmail - send_email(to: x)"}}
    ok = psm.pending_calls(tail(rec(use("m", "mcp__gmail__send_email", to="x"))))
    s = psm.summary(v, ok, HINT)
    assert s["tool"] == "mcp__gmail__send_email" and s["said"] == "" and not s["none"]
    other = psm.pending_calls(tail(rec(use("m", "mcp__gmail__delete_email", id="1"))))
    assert psm.summary(v, other, HINT)["tool"] == ""


def test_an_agent_call_carries_its_description():
    v = {"kind": "choice", "gate": True, "fingerprint": "f", "question": "Do you want to proceed?",
         "context": ["Run the review agent with these files"], "about": {"kind": "", "what": "is asking for permission"}}
    # The pane cannot name it: only a Bash call is matched by its rows, so nothing.
    calls = psm.pending_calls(tail(rec(use("a", "Agent", description="Review the diff", prompt="..."))))
    assert psm.summary(v, calls, HINT)["said"] == ""


# ---- what is never summarized, and clipping

def test_not_a_permission_prompt_has_no_summary():
    assert psm.summary(view("prompt_theme"), [], HINT) is None
    assert psm.summary(view("prompt_trust"), [], HINT) is None
    assert psm.summary(view("prompt_plan"), [], HINT) is None
    v = view("prompt_bash_cut_rm_warning")
    assert psm.summary(dict(v, unclear=True), [], HINT) is None  # never from a misread pane
    assert psm.summary(dict(v, secret=True), [], HINT) is None


def test_a_long_description_is_clipped_at_a_word():
    v = view("prompt_bash_cut_rm_warning")
    long = "Comment out every board define " * 20
    s = psm.summary(v, psm.pending_calls(tail(rec(use("t", "Bash", command=SHOT_CMD, description=long)))), HINT)
    assert len(s["said"]) <= psm.SAID_CHARS and s["said"].endswith("...") and "  " not in s["said"]
    assert not s["said"][:-3].endswith(" ")
    assert psm.clip("short", 10) == "short"


# ---- 2026-12-07, 9:28 PM: DemoBot's card said only [the owner's words, omitted] The command was
# a sub-agent's (a background helper), so its tool call was in
# <session>/subagents/agent-<id>.jsonl, never in the session's own transcript. The pane fixture
# is shaped on the screenshot (the end of a long JavaScript heredoc, then Claude Code's reason
# paragraph over three rows); the transcript fixture holds that sub-agent's real pending call.

SUB = (Path(__file__).parent / "fixtures" / "transcripts" / "subagent_heredoc_pending_2026-12-07.jsonl").read_bytes()
SHELL_REASON = ("Claude Code can't be sure it read this command the way the shell will, so it can't rule out a "
                "dangerous removal. Read the command, and don't go ahead if you can't tell what it does.")


def sub_calls():
    return psm.pending_calls(SUB, sidechains=True)


def test_the_demobot_card_is_reproduced_from_the_main_transcript_alone():
    v = view("prompt_bash_subagent_heredoc_shell_reason")
    assert v["gate"] and v["about"]["kind"] == "" and v["about"]["what"] == "is asking for permission"
    # A sub-agent's records are all isSidechain: the main thread's reading skips every one.
    assert psm.pending_calls(SUB) == []
    s = psm.summary(v, [], HINT)
    assert s == {"said": "", "source": "", "tool": "", "warning": "", "risk": "", "hint": "", "none": True}


def test_the_demobot_card_finds_the_sub_agents_own_words():
    v = view("prompt_bash_subagent_heredoc_shell_reason")
    calls = sub_calls()
    assert [c["id"] for c in calls] == ["toolu_01NGANnBYdPfgiJg39PP9bSn"]  # the earlier call had its result
    s = psm.summary(v, calls, HINT)
    assert s["said"] == "Run headless iPad long-press test" and s["source"] == "transcript" and not s["none"]
    assert s["warning"] == SHELL_REASON  # the whole paragraph, verbatim, its three rows joined
    assert s["hint"] == "Heads up: it looks like this may overwrite files and overwrite a file (cp, > redirect)."
    assert s["risk"] == "change"


def test_two_matching_calls_across_main_and_sub_agent_give_nothing():
    v = view("prompt_bash_subagent_heredoc_shell_reason")
    cmd = sub_calls()[0]["input"]["command"]
    main = psm.pending_calls(tail(rec(use("m1", "Bash", command=cmd, description="Same command, main thread"))))
    s = psm.summary(v, main + sub_calls(), HINT)
    assert s["said"] == "" and s["none"] and s["warning"] == "" and s["hint"] == ""
    # a sub-agent call that does not match the pane is never used
    other = psm.pending_calls(tail(rec(use("o", "Bash", command="npm test", description="Run tests"),
                                       isSidechain=True)), sidechains=True)
    assert psm.summary(v, other, HINT)["said"] == ""


def test_the_reason_is_lifted_in_full_however_it_wraps():
    text = (FIX / "prompt_bash_subagent_heredoc_shell_reason.txt").read_text()
    narrow = text.replace(
        "  Claude Code can't be sure it read this command the way the shell will, so it\n"
        "  can't rule out a dangerous removal. Read the command, and don't go ahead if\n"
        "  you can't tell what it does.\n",
        "".join("  " + r + "\n" for r in __import__("textwrap").wrap(SHELL_REASON, 30)))
    assert narrow != text
    v = pp.read(narrow)
    s = psm.summary(v, sub_calls(), HINT)
    assert s["warning"] == SHELL_REASON  # seven rows, once clipped at three


def test_a_short_reason_row_that_occurs_in_the_command_does_not_cut_the_reason():
    text = (FIX / "prompt_bash_subagent_heredoc_shell_reason.txt").read_text()
    rows = ("  Claude Code can't be sure it read this command the way the shell will, so it\n"
            "  can't rule out a dangerous removal. Read the command, and don't go ahead if\n"
            "  you can't tell what it does.\n")
    v = pp.read(text.replace(rows, rows.replace("what it does.", "what\n  it does.")))
    call = dict(sub_calls()[0])
    # "it does." also occurs in the command: once that ended the command there and lost the reason
    call["input"] = dict(call["input"], command=call["input"]["command"] + "\n# it does.")
    assert psm.summary(v, [call], HINT)["warning"] == SHELL_REASON
