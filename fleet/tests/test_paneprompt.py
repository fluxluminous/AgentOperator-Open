"""paneprompt: what a Claude Code pane is asking, parsed from captures (Claude Code
2.1.322, a throwaway session in a temp folder; ANSI kept, paths scrubbed, words invented)."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import paneprompt as pp  # noqa: E402

FIX = Path(__file__).parent / "fixtures" / "panes"


def view(name):
    return pp.read((FIX / f"{name}.txt").read_text())


def labels(v):
    return [o["label"] for o in v["options"]]


def test_bash_permission_prompt():
    v = view("prompt_bash")
    assert (v["state"], v["kind"], v["numbered"], v["secret"]) == ("none", "choice", True, False)
    assert v["question"] == "Do you want to proceed?"
    assert [o["n"] for o in v["options"]] == [1, 2, 3, 4]
    assert labels(v)[0] == "Yes" and labels(v)[3] == "No"
    # a label cut at the pane's edge is joined back without a gap
    assert labels(v)[1].endswith("/00000000-0000-0000-0000-000000000000/scratchpad/pp/proj from this project")
    assert "touch made2.txt" in v["context"]
    assert [o["selected"] for o in v["options"]] == [True, False, False, False]
    assert [o["caution"] for o in v["options"]] == [False, True, True, False]


def test_moving_the_highlight_keeps_the_fingerprint():
    a, b = view("prompt_bash"), view("prompt_bash_down")
    assert a["fingerprint"] == b["fingerprint"]
    assert pp.selected_index(a) == 0 and pp.selected_index(b) == 1
    assert view("prompt_trust")["fingerprint"] == view("prompt_trust_down")["fingerprint"]


def test_different_prompts_have_different_fingerprints():
    names = ["prompt_bash", "prompt_write", "prompt_question", "prompt_plan", "prompt_trust", "prompt_theme",
             "prompt_login_method", "prompt_login_paste", "typed_other_long", "idle_empty"]
    fps = [view(n)["fingerprint"] for n in names]
    assert all(fps) and len(set(fps)) == len(fps)


def test_file_write_prompt_ignores_the_numbered_file_lines():
    v = view("prompt_write")
    assert v["question"] == "Do you want to create poem.txt?"
    assert labels(v) == ["Yes", "Yes, and switch to accept edits (auto-approve file edits and common file "
                         "commands) for this session (shift+tab)", "No"]
    assert v["options"][1]["caution"] and not v["options"][2]["caution"]


def test_plan_approval_ignores_the_numbered_plan():
    v = view("prompt_plan")
    assert v["question"].endswith("Would you like to proceed?")
    assert labels(v) == ["Yes, and use auto mode", "Yes, manually approve edits", "Tell Claude what to change"]
    assert v["options"][2]["detail"] == "shift+tab to approve with this feedback"
    assert any("Append the word" in c for c in v["context"])  # the plan is context, not options


def test_multi_choice_question_with_descriptions_and_a_rule_inside():
    v = view("prompt_question")
    assert v["question"] == "Which color do you prefer?"
    assert labels(v) == ["Red", "Green", "Blue", "Type something.", "Chat about this"]
    assert v["options"][1]["detail"] == "Green"


def test_folder_trust_prompt_has_unnumbered_options():
    v = view("prompt_trust")
    assert v["kind"] == "choice" and not v["numbered"]
    assert labels(v) == ["No, exit", "Yes, I trust this folder"]
    assert v["question"].startswith("Quick safety check: Is this a project you created or one you trust?")
    assert v["options"][0]["selected"] and v["options"][0]["caution"]
    assert pp.selected_index(view("prompt_trust_down")) == 1


def test_theme_picker_with_a_check_mark():
    v = view("prompt_theme")
    assert labels(v)[:3] == ["Auto (match terminal)", "Dark mode", "Light mode"] and len(v["options"]) == 7
    assert pp.selected_index(v) == 1


def test_login_prompts_need_the_mac():
    m = view("prompt_login_method")
    assert m["kind"] == "choice" and m["secret"]
    p = view("prompt_login_paste")
    assert (p["state"], p["kind"], p["options"], p["secret"]) == ("none", "text", [], True)
    assert p["lines"][-1].strip() == "Paste code here if prompted >"


def test_no_ansi_or_control_characters_come_out():
    for f in FIX.glob("*.txt"):
        v = pp.read(f.read_text())
        blob = "\n".join([v["question"], v["typed"], *v["context"], *v["lines"], *(o["label"] + o["detail"] for o in v["options"])])
        assert "\x1b" not in blob and "\x07" not in blob, f.name
        assert all(len(ln) <= pp.MAX_LINE for ln in v["lines"])


def test_typed_text_and_the_empty_box():
    t = view("typed_other_long")
    assert (t["state"], t["kind"]) == ("typed", "box") and not t["options"]
    assert t["typed"].startswith("please remember to check the overdue list") and t["typed"].endswith("friday afternoon thanks")
    assert t["fingerprint"] == pp.fingerprint("typed", t["typed"])
    e = view("idle_empty")
    assert (e["state"], e["kind"], e["typed"], e["options"]) == ("empty", "box", "", [])
    assert view("busy")["busy"] and not e["busy"]


def test_an_echoed_prompt_is_never_an_option():
    # No menu on screen: the "❯ words" rows of the conversation (drawn on a background) are
    # not options, so a text prompt falls back to plain lines.
    lines = ["\x1b[38;5;246m\x1b[48;5;237m❯ \x1b[38;5;231mdo the thing\x1b[39m", "", "⏺ ok", "",
             " Press Enter to continue"]
    v = pp.read("\n".join(lines))
    assert (v["state"], v["kind"], v["options"]) == ("none", "text", [])
    assert v["lines"][-1] == " Press Enter to continue"


def test_unknown_when_nothing_was_captured():
    assert pp.read("")["state"] == "unknown" and pp.read("   \n")["fingerprint"] == ""


def test_keys_for_a_choice():
    v = view("prompt_bash")
    assert pp.first_key(v, pp.option_for(v, 4)) == "4"
    assert pp.option_for(v, 9) is None and pp.option_for(v, "x") is None
    t = view("prompt_trust")
    yes = pp.option_for(t, 2)
    assert yes["label"] == "Yes, I trust this folder" and pp.first_key(t, yes) == "Down"
    assert pp.first_key(view("prompt_trust_down"), yes) == "Enter"
    assert pp.first_key(view("prompt_trust_down"), pp.option_for(t, 1)) == "Up"


# ---- captures (Claude Code 2.1.322, a throwaway session, paths scrubbed)
def test_question_free_text_option_and_cancel():
    v = view("prompt_question_live")
    assert labels(v) == ["Red", "Green", "Blue", "Type something.", "Chat about this"]
    assert [o["free_text"] for o in v["options"]] == [False, False, False, True, False]
    assert v["cancel"] and not v["gate"] and not v["scrolled"]
    # its digit highlights the field; typed text replaces the label in place
    t = view("prompt_question_typing")
    assert t["fingerprint"] == v["fingerprint"] and pp.selected_index(t) == 3
    typed = view("prompt_question_typed")
    assert labels(typed)[3] == "Purple" and pp.selected_index(typed) == 3


def test_model_picker_in_a_short_pane_lists_what_is_on_screen_and_says_more_is_hidden():
    v = view("prompt_model_short_pane")
    assert [o["n"] for o in v["options"]] == [3, 4, 5]  # the "↑ 3." row lines up with the rest
    assert v["hidden"] == 1 and v["scrolled"] and v["cancel"]
    assert labels(v)[2].startswith("Haiku 5.5 ✔")


def test_switch_model_question():
    v = view("prompt_switch_model")
    assert v["question"].startswith("Switch model?")
    assert labels(v) == ["Yes, switch to Opus 5.5", "No, go back"] and not v["gate"]


def test_gates_are_marked_for_humans_only():
    for n in ("prompt_bash", "prompt_write", "prompt_trust"):
        assert view(n)["gate"], n
    for n in ("prompt_question", "prompt_theme", "prompt_switch_model", "prompt_model_short_pane"):
        assert not view(n)["gate"], n
    assert view("prompt_bash")["cancel"] and view("prompt_trust")["cancel"]


# ---- side panels, plain words: the card must say plainly what the prompt is asking.
# Fixtures shaped on a phone screenshot and the live 2.1.332 pane with the /diff panel open (prompt_bash_side_panel), plus
# 2.1.322-shaped dialogs (edit, three options, a wrapped long command, a narrow split).
def test_side_panel_text_never_leaks_into_the_prompt():
    v = view("prompt_bash_side_panel")
    assert (v["kind"], v["numbered"], v["gate"], v["unclear"]) == ("choice", True, True, False)
    assert v["question"] == "Do you want to proceed?"  # not "Do you want to proceed? │ 5"
    assert labels(v) == ["Yes", "No"]  # not "Yes │ 6 > Index stale? ..."
    blob = "\n".join([v["question"], *v["context"], *labels(v)])
    for junk in ("│", "Index stale", "AGENTS.md", "[ ask ]", "-selects an available runner", "─" * 20):
        assert junk not in blob, junk
    for junk in ("Index stale", "AGENTS.md", "[ ask ]", "-selects an available runner", "/diff to close"):
        assert not any(junk in x for x in v["lines"]), junk  # the plain lines lose the panel too
    a = v["about"]
    assert a["kind"] == "command"
    assert a["what"] == "wants to run a command to query a database (q ...)"
    assert a["say"] == "wants to query a database"
    assert (a["risk"], a["hint"]) == ("read", "Looks read-only: the query only reads (SELECT).")
    assert a["target"] == "Find functions that call resolve_shelf_label"
    # the command, re-joined across its wraps and without the quote bar
    assert a["command"].startswith("q '{\"query\":\"SELECT p.proname, regexp_matches(pg_get_functiondef(p.oid), $$")
    assert "JOIN pg_namespace n ON n.oid=p.pronamespace" in a["command"]
    assert a["command"].endswith("$$branch_summary$$, $$returns_log$$)\"}'") and "\n" not in a["command"]


def test_side_panel_answer_keys_map_to_the_prompt_options():
    v = view("prompt_bash_side_panel")
    assert [(o["n"], o["index"]) for o in v["options"]] == [(1, 0), (2, 1)]
    assert pp.first_key(v, pp.option_for(v, 1)) == "1" and pp.first_key(v, pp.option_for(v, 2)) == "2"
    assert pp.option_for(v, 2)["label"] == "No" and pp.option_for(v, 3) is None


def test_a_panel_beside_the_prompt_does_not_change_the_fingerprint():
    # The same prompt with different text in the panel (the file was scrolled): same prompt.
    a = (FIX / "prompt_bash_side_panel.txt").read_text()
    b = a.replace("Index stale?", "Index fresh?").replace("AGENTS.md", "README.md")
    assert pp.read(a)["fingerprint"] == pp.read(b)["fingerprint"]


def test_file_edit_prompt_in_plain_words():
    v = view("prompt_edit")
    assert v["question"] == "Do you want to make this edit to app.py?" and v["gate"]
    assert labels(v) == ["Yes", "Yes, allow all edits during this session (shift+tab)",
                         "No, and tell Claude what to do differently (esc)"]
    assert (v["about"]["kind"], v["about"]["what"]) == ("edit", "wants to edit app.py")
    assert any("return sum(i.count for i in items)" in c for c in v["context"])
    assert view("prompt_write")["about"]["what"] == "wants to create poem.txt"


def test_plain_bash_prompt_with_three_options():
    v = view("prompt_bash_three")
    assert labels(v) == ["Yes", "Yes, and don't ask again for git push commands in /Users/sample/code/proj",
                         "No, and tell Claude what to do differently (esc)"]
    assert [o["n"] for o in v["options"]] == [1, 2, 3] and [o["caution"] for o in v["options"]] == [False, True, False]
    a = v["about"]
    assert a["what"] == "wants to run a command to push code to a remote (git push ...)"
    assert a["risk"] == "change" and a["hint"] == "Heads up: it looks like this may push code (git push)."
    assert (a["command"], a["target"]) == ("git push origin main", "Push main to origin")
    assert [pp.first_key(v, pp.option_for(v, n)) for n in (1, 2, 3)] == ["1", "2", "3"]


def test_a_long_command_is_joined_back_across_its_wraps():
    v = view("prompt_bash_wrapped")
    a = v["about"]
    assert a["command"] == (FIX / "prompt_bash_wrapped.cmd").read_text()  # a word cut at the edge joins without a gap
    assert a["what"] == "wants to run a command to delete files (rm ...)"
    assert a["risk"] == "change" and "delete files" in a["hint"] and "send data out" in a["hint"]
    assert labels(v) == ["Yes", "No, and tell Claude what to do differently (esc)"]


def test_split_layout_with_a_table_above_and_a_wrapped_label():
    v = view("prompt_bash_split")
    assert labels(v) == ["Yes", "Yes, and don't ask again for npm test commands in /Users/sample/code/proj",
                         "No, and tell Claude what to do differently (esc)"]
    assert not v["unclear"] and v["about"]["what"] == "wants to run tests (npm test ...)"
    assert not any("of the file" in x for x in v["lines"])  # the panel is gone
    assert any("Proofing" in x and "12" in x for x in v["lines"])  # a table in the conversation is kept
    assert [pp.first_key(v, pp.option_for(v, n)) for n in (1, 2, 3)] == ["1", "2", "3"]


def test_not_confident_shows_plain_yes_no_by_number():
    # Text from beside the dialog on too few rows to find the divider: the labels still hold
    # box characters, so they are not trusted.
    screen = "\n".join(["─" * 60, " Bash command", "", "   something", "",
                        " Do you want to proceed?            │ 5",
                        " ❯ 1. Yes                           │ 6 > hint text",
                        "   2. Yes, and don't ask again      │ 7 more",
                        "   3. No", "", " Esc to cancel"])
    v = pp.read(screen)
    assert v["unclear"] and v["gate"]
    assert labels(v) == ["Yes (option 1)", "Yes (option 2)", "No"]
    assert [o["n"] for o in v["options"]] == [1, 2, 3]
    assert [pp.first_key(v, pp.option_for(v, n)) for n in (1, 2, 3)] == ["1", "2", "3"]
    assert v["question"] == ""


def test_no_panel_is_found_in_the_older_captures():
    for f in FIX.glob("*.txt"):
        plain = [pp.clean(x) for x in f.read_text().splitlines()]
        found = pp.cut_panel(plain)[1]
        assert (found is not None) == ("side_panel" in f.name or "split" in f.name), f.name


def test_commands_in_plain_words():
    cases = {
        "ls -la src | grep foo": ("list files", "read"),
        "git status": ("check git status", "read"),
        "git push --force origin main": ("push code to a remote", "change"),
        "echo hi > out.txt": ("print text", "change"),
        "psql -c \"DELETE FROM users WHERE id=1\"": ("query a database", "change"),
        "sqlite3 db.sqlite \"UPDATE t SET a=1\"": ("query a database", "change"),
        "find . -name '*.pyc' -delete": ("find files", "change"),
        "sudo rm -rf /tmp/x": ("delete files", "change"),
        "grep -c x f 2>/dev/null": ("search text", "read"),
        "curl -s https://example.com/api": ("make a web request", ""),
        "curl -X POST https://example.com/api -d x=1": ("make a web request", "change"),
        "ssh studiomac uptime": ("log in to another machine", "change"),
        "git commit -m \"rm the old DELETE FROM path\"": ("make a git commit", ""),
        "q '{\"query\":\"SELECT a FROM b WHERE c > 5\"}'": ("query a database", "read"),
        "NODE_ENV=prod nice -n 19 node build.js": ("run a Node script", ""),
        "cd /x && npm install": ("install packages", ""),
        "mkdir -p out && ls out": ("make a folder", ""),
    }
    for cmd, (phrase, risk) in cases.items():
        info = pp.describe_command(cmd)
        assert (info["phrase"], pp._hint(info)[0]) == (phrase, risk), cmd


def test_other_prompts_in_plain_words():
    assert view("prompt_trust")["about"]["what"] == "asks if you trust this folder"
    assert view("prompt_plan")["about"]["what"] == "wants you to approve its plan"
    assert view("prompt_question")["about"] is None  # a question is shown as it is
    fetch = pp.describe([" Fetch", "   https://www.example.com/docs/page", "   Claude wants to fetch content from example.com"],
                        "Do you want to allow Claude to fetch this content?", 100, True)
    assert fetch["what"] == "wants to fetch example.com"
    tool = pp.describe([" Tool use", "   fleet - list_sessions(machine: \"\") (MCP)"], "Do you want to proceed?", 100, True)
    assert tool["what"] == "wants to use the tool list_sessions (fleet)" and tool["say"] == "wants to use the tool list sessions"
