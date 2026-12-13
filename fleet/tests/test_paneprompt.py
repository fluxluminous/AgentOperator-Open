"""paneprompt: what a Claude Code pane is asking, parsed from pane fixtures in the shape of real
captures (Claude Code 2.1.322: its chrome, ANSI codes, widths and wrapping kept; every word of
session content rewritten as synthetic text)."""
import re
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
    assert labels(v)[1].endswith("/00000000-0000-0000-0000-000000000000/playground/qa/demo from this project")
    assert "touch notes.md" in v["context"]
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
    assert v["question"] == "Do you want to create haiku.txt?"
    assert labels(v) == ["Yes", "Yes, and switch to accept edits (auto-approve file edits and common file "
                         "commands) for this session (shift+tab)", "No"]
    assert v["options"][1]["caution"] and not v["options"][2]["caution"]


def test_plan_approval_ignores_the_numbered_plan():
    v = view("prompt_plan")
    assert v["question"].endswith("Would you like to proceed?")
    assert labels(v) == ["Yes, and use auto mode", "Yes, manually approve edits", "Tell Claude what to change"]
    assert v["options"][2]["detail"] == "shift+tab to approve with this feedback"
    assert any("Add the word" in c for c in v["context"])  # the plan is context, not options


def test_multi_choice_question_with_descriptions_and_a_rule_inside():
    v = view("prompt_question")
    assert v["question"] == "Which fruit do you want?"
    assert labels(v) == ["Apple", "Pear", "Plum", "Type something.", "Chat about this"]
    assert v["options"][1]["detail"] == "Pear"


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
    assert t["typed"].startswith("could you sort the spice jars") and t["typed"].endswith("saturday morning thanks")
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


# ---- 2026-11-12 captures (Claude Code 2.1.322, a throwaway session, paths scrubbed)
def test_question_free_text_option_and_cancel():
    v = view("prompt_question_live")
    assert labels(v) == ["Cat", "Dog", "Fish", "Type something.", "Chat about this"]
    assert [o["free_text"] for o in v["options"]] == [False, False, False, True, False]
    assert v["cancel"] and not v["gate"] and not v["scrolled"]
    # its digit highlights the field; typed text replaces the label in place
    t = view("prompt_question_typing")
    assert t["fingerprint"] == v["fingerprint"] and pp.selected_index(t) == 3
    typed = view("prompt_question_typed")
    assert labels(typed)[3] == "Rabbit" and pp.selected_index(typed) == 3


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


# ---- 2026-11-29: side panels, plain words, a card he can understand ([the owner's words, omitted]
# ). Fixtures shaped on his CoinProjects phone
# screenshot and the live 2.1.332 pane with the /diff panel open (prompt_bash_side_panel), plus
# 2.1.322-shaped dialogs (edit, three options, a wrapped long command, a narrow split).
def test_side_panel_text_never_leaks_into_the_prompt():
    v = view("prompt_bash_side_panel")
    assert (v["kind"], v["numbered"], v["gate"], v["unclear"]) == ("choice", True, True, False)
    assert v["question"] == "Do you want to proceed?"  # not "Do you want to proceed? │ 5"
    assert labels(v) == ["Yes", "No"]  # not "Yes │ 6 > Build stale? ..."
    blob = "\n".join([v["question"], *v["context"], *labels(v)])
    for junk in ("│", "Build stale", "NOTES.md", "[ ask ]", "-compiler it can find on the path", "─" * 20):
        assert junk not in blob, junk
    for junk in ("Build stale", "NOTES.md", "[ ask ]", "-compiler it can find on the path", "/diff to close"):
        assert not any(junk in x for x in v["lines"]), junk  # the plain lines lose the panel too
    a = v["about"]
    assert a["kind"] == "command"
    assert a["what"] == "wants to run a command to query a database (q ...)"
    assert a["say"] == "wants to query a database"
    assert (a["risk"], a["hint"]) == ("read", "Looks read-only: the query only reads (SELECT).")
    assert a["target"] == "Count visits for the seasonal soup recipes"
    # the command, re-joined across its wraps and without the quote bar
    assert a["command"].startswith("q '{\"query\":\"SELECT r.title, count(v.id) AS visits, min(v.seen_at) AS first_seen,")
    assert "LEFT JOIN visits v ON v.recipe_id=r.id" in a["command"]
    assert a["command"].endswith("GROUP BY r.title ORDER BY visits DESC, r.title\"}'") and "\n" not in a["command"]


def test_side_panel_answer_keys_map_to_the_prompt_options():
    v = view("prompt_bash_side_panel")
    assert [(o["n"], o["index"]) for o in v["options"]] == [(1, 0), (2, 1)]
    assert pp.first_key(v, pp.option_for(v, 1)) == "1" and pp.first_key(v, pp.option_for(v, 2)) == "2"
    assert pp.option_for(v, 2)["label"] == "No" and pp.option_for(v, 3) is None


def test_a_panel_beside_the_prompt_does_not_change_the_fingerprint():
    # The same prompt with different text in the panel (he scrolled the file): same prompt.
    a = (FIX / "prompt_bash_side_panel.txt").read_text()
    b = a.replace("Build stale?", "Build fresh?").replace("NOTES.md", "README.md")
    assert pp.read(a)["fingerprint"] == pp.read(b)["fingerprint"]


def test_file_edit_prompt_in_plain_words():
    v = view("prompt_edit")
    assert v["question"] == "Do you want to make this edit to cart.py?" and v["gate"]
    assert labels(v) == ["Yes", "Yes, allow all edits during this session (shift+tab)",
                         "No, and tell Claude what to do differently (esc)"]
    assert (v["about"]["kind"], v["about"]["what"]) == ("edit", "wants to edit cart.py")
    assert any("return sum(r.cost for r in rows)" in c for c in v["context"])
    assert view("prompt_write")["about"]["what"] == "wants to create haiku.txt"


def test_plain_bash_prompt_with_three_options():
    v = view("prompt_bash_three")
    assert labels(v) == ["Yes", "Yes, and don't ask again for git push commands in /Users/demo/code/atlas",
                         "No, and tell Claude what to do differently (esc)"]
    assert [o["n"] for o in v["options"]] == [1, 2, 3] and [o["caution"] for o in v["options"]] == [False, True, False]
    a = v["about"]
    assert a["what"] == "wants to run a command to push code to a remote (git push ...)"
    assert a["risk"] == "change" and a["hint"] == "Heads up: it looks like this may push code (git push)."
    assert (a["command"], a["target"]) == ("git push upstream release", "Push release to upstream")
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
    assert labels(v) == ["Yes", "Yes, and don't ask again for npm test commands in /Users/demo/code/atlas",
                         "No, and tell Claude what to do differently (esc)"]
    assert not v["unclear"] and v["about"]["what"] == "wants to run tests (npm test ...)"
    assert not any("text for row" in x for x in v["lines"])  # the panel is gone
    assert any("Attic" in x and "12" in x for x in v["lines"])  # a table in the conversation is kept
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
    # Only the answers whose keys are certain (2026-12-04): option 1 "Yes" and the one "No";
    # "Yes, and don't ask again" is left to the terminal, never guessed at.
    assert labels(v) == ["Yes", "No"] and v["more_at_mac"] == 1
    assert [o["n"] for o in v["options"]] == [1, 3]
    assert [pp.first_key(v, pp.option_for(v, n)) for n in (1, 3)] == ["1", "3"]
    assert pp.option_for(v, 2) is None
    assert v["question"] == "" and v["context"] == []
    assert v["about"]["what"] == "is asking permission to run a command" and not v["about"]["command"]


def test_no_panel_is_found_in_the_older_captures():
    for f in FIX.glob("*.txt"):
        raw = f.read_text().splitlines()
        plain = [pp.clean(x) for x in raw]
        found = pp.cut_panel(plain, raw)[1]
        assert (found is not None) == ("side_panel" in f.name or "split" in f.name), f.name


# ---- 2026-12-04: the DeskBot card ("Permissions prompts still read very, very confusing"). The
# /diff panel is now drawn on a background colour from cell 109 with no "│" divider, so its
# text ran into the dialog's rows: buttons "Yes s shared shed plans ..." and "No - no strong
# opinion ...", the body full of rules and file lines. prompt_bash_side_panel_bg is
# shaped on the live 2.1.3xx DeskBot pane (same columns and codes; the file text replaced).
def test_the_screenshot_garbage_is_reproduced_without_the_fix():
    # What the card got before: no "│" panel is found from the plain text of this pane.
    raw = (FIX / "prompt_bash_side_panel_bg.txt").read_text().splitlines()
    plain = [pp.clean(x) for x in raw]
    assert pp.cut_panel(plain)[1] is None and pp.cut_panel(plain, raw)[1] == 109
    assert "shared shed plans" in next(x for x in plain if "❯ 1. Yes" in x)


def test_a_panel_on_a_background_colour_is_cut_off():
    v = view("prompt_bash_side_panel_bg")
    assert (v["kind"], v["gate"], v["unclear"]) == ("choice", True, False)
    assert labels(v) == ["Yes", "No"] and [o["detail"] for o in v["options"]] == ["", ""]
    assert v["question"] == "Do you want to proceed?"
    a = v["about"]
    assert a["what"] == "wants to run a command to delete files (rm ...)"
    assert a["target"] == "Download the catalog pages again"
    assert a["command"].startswith("cd /private/tmp/") and a["command"].endswith("sleep 1; done")
    assert "Heads up" in a["hint"] and "delete files" in a["hint"]
    blob = "\n".join([v["question"], *v["context"], *labels(v), a["command"], a["target"], *v["lines"]])
    for junk in ("shared shed plans", "no strong opinion", "sample-room.md", "Spring Plan",
                 "2 files changed", " 13"):
        assert junk not in blob, junk
    assert [pp.first_key(v, pp.option_for(v, n)) for n in (1, 2)] == ["1", "2"]


def test_a_panel_the_parser_cannot_find_gives_a_plain_card_not_garbage():
    # The same pane with its colours gone (nothing marks the panel): the wide gap between the
    # dialog and the panel's text gives it away; the card says only what kind of permission
    # it is, nothing read from the pane, and keeps only Yes (1) and No (2).
    import re
    v = pp.read(re.sub(r"\x1b\[[0-9;]*m", "", (FIX / "prompt_bash_side_panel_bg.txt").read_text()))
    assert (v["kind"], v["gate"], v["unclear"]) == ("choice", True, True)
    assert labels(v) == ["Yes", "No"] and [o["n"] for o in v["options"]] == [1, 2] and v["more_at_mac"] == 0
    assert v["about"] == {"kind": "command", "what": "is asking permission to run a command",
                          "say": "is asking permission to run a command", "hint": "", "risk": "",
                          "command": "", "target": ""}
    assert v["question"] == "" and v["context"] == []


def test_an_unclear_prompt_with_uncertain_keys_offers_no_answer():
    # Not a known permission dialog (no header), options read through junk: no buttons at all.
    screen = "\n".join(["─" * 60, " Something odd", "",
                        " Do you want to proceed?          12 + text from a panel",
                        " ❯ 1. Yes, and remember          + more panel text",
                        "   2. Maybe                       + and more", "", " Esc to cancel"])
    v = pp.read(screen)
    assert v["unclear"] and v["gate"] and v["options"] == [] and v["more_at_mac"] == 2
    assert v["about"]["what"] == "is asking for permission"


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
        "ssh redmac uptime": ("log in to another machine", "change"),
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


# ---- the self-blocking countdown (2026-12-04, Sketch2CNC: "The terminal changed" on every tap)
# Claude Code 2.1.33x draws, in an unattended session's permission dialog, "⚠ Claude Code will
# automatically block this request in 1:22, to avoid holding up an unattended session" and counts
# it down every second. Fixtures built from that wording (no capture survived): the sentence
# wrapped at 80 columns, and on one row in a wide pane, both where the binary draws it (right
# above the question and options, after the command's block, with a blank row under it).
CD_CMD = "rm -f out/map_a4.pdf out/map_a4.png && make print-map HOST=greenmac"


def countdown(left="1:22", name="prompt_bash_countdown", command=None):
    s = (FIX / f"{name}.txt").read_text()
    s = s.replace("in 1:22,", f"in {left},").replace("in 0:45,", f"in {left},")
    return s.replace(CD_CMD, command) if command else s


def test_the_countdown_is_not_part_of_the_prompt():
    for name in ("prompt_bash_countdown", "prompt_bash_countdown_below"):
        a, b, c = (pp.read(countdown(t, name)) for t in ("1:22", "1:21", "0:03"))
        assert a["kind"] == "choice" and a["fingerprint"] == b["fingerprint"] == c["fingerprint"], name
        assert (a["countdown"], b["countdown"]) == ({"seconds": 82, "exact": True, "text": "1:22"},
                                                    {"seconds": 81, "exact": True, "text": "1:21"})
        assert a["about"]["command"] == CD_CMD and a["about"]["target"] == "Rebuild the printable map as PDF and PNG on greenmac"
        assert a["about"]["what"] == "wants to run a command to delete files (rm ...)"
        assert not any("automatically" in x or "unattended" in x for x in a["context"] + a["lines"]), name
        assert a["question"] == "Do you want to proceed?" and labels(a) == ["Yes", "No, and tell Claude what to do differently (esc)"]
        # reduced motion says "about 2 minutes": the same prompt too
        d = pp.read(countdown("about 2 minutes", name))
        assert d["fingerprint"] == a["fingerprint"] and d["countdown"] == {"seconds": 120, "exact": False, "text": "about 2 minutes"}


def test_the_same_prompt_without_a_countdown_has_the_same_identity():
    s = countdown("1:22", "prompt_bash_countdown_below").splitlines()
    gone = "\n".join(x for x in s if "automatically" not in x)
    v = pp.read(gone)
    assert v["countdown"] is None and v["fingerprint"] == pp.read(countdown("0:10", "prompt_bash_countdown_below"))["fingerprint"]


def test_a_different_command_under_a_countdown_is_a_different_prompt():
    a = pp.read(countdown("1:22"))
    for cmd in ("rm -rf out && make print-map HOST=greenmac", CD_CMD.replace("greenmac", "bluemac")):
        b = pp.read(countdown("1:22", command=cmd))
        assert b["about"]["command"] == cmd and b["fingerprint"] != a["fingerprint"], cmd
    # other options, or the same options in another order, are another prompt too
    s = countdown("1:21")
    swapped = s.replace("1. \x1b[38;5;153mYes", "1. \x1b[38;5;153mNo").replace("2. \x1b[39mNo, and", "2. \x1b[39mYes, and")
    assert swapped != s and pp.read(swapped)["fingerprint"] != a["fingerprint"]


def test_a_command_that_looks_like_the_countdown_is_never_cut():
    # The sentence in the command itself (drawn without the warning colour), or followed by more
    # shell: it stays in the command and in the fingerprint, so nothing can hide behind it.
    sentence = "⚠ Claude Code will automatically block this request in 0:45, to avoid holding up an unattended session"
    for cmd in (sentence, sentence + "; rm -rf ~", "echo automatically block this request in 0:45"):
        v = pp.read(countdown("0:45", "prompt_bash_countdown_below", command=cmd))
        assert cmd in v["about"]["command"] and v["countdown"] == {"seconds": 45, "exact": True, "text": "0:45"}, cmd
        assert v["fingerprint"] != pp.read(countdown("0:45", "prompt_bash_countdown_below"))["fingerprint"], cmd
    # more on the next row of its block (drawn plain, or even in the warning colour): not cut either
    for more in ("\x1b[39m rm important\n", " rm -rf important\x1b[39m\n"):
        s = countdown("0:45", "prompt_bash_countdown_below").replace("unattended session\x1b[39m\n", "unattended session\n" + more)
        v = pp.read(s)
        assert v["countdown"] is None and any("rm important" in x or "rm -rf important" in x for x in v["context"]), more


SENTENCE = "⚠ Claude Code will automatically block this request in 0:45, to avoid holding up an unattended session"
WARN = "\x1b[38;5;220m"


def test_commands_that_end_like_the_countdown_never_share_an_identity():
    # Review 2026-12-04: two different commands with the same countdown-shaped text in them.
    base = pp.read(countdown("0:45", "prompt_bash_countdown_below"))
    seen = {}
    for cmd in ('echo "automatically block this request in 1:22"; rm -rf x',
                'echo "automatically block this request in 1:22"; ls',
                'echo "Claude Code will automatically block this request in 1:22, to avoid holding up an unattended session"',
                'echo "Claude Code will automatically block this request in 1:22, to avoid holding up an unattended session"; rm -rf x'):
        for name in ("prompt_bash_countdown", "prompt_bash_countdown_below"):
            v = pp.read(countdown("0:45", name, command=cmd))
            assert v["about"]["command"] == cmd and v["countdown"]["seconds"] == 45, (cmd, name)
            assert v["fingerprint"] != base["fingerprint"], (cmd, name)
            assert v["fingerprint"] not in [f for (c, nm), f in seen.items() if nm == name], (cmd, name)
            seen[(cmd, name)] = v["fingerprint"]


def test_a_command_row_drawn_in_the_warning_colour_is_never_cut():
    # A command whose last row is exactly the sentence and even drawn in the warning colour: it
    # sits inside the command's dashed block, not above the options, so it stays in the command.
    s = countdown("0:45", "prompt_bash_countdown_below")
    two = s.replace(f"\x1b[39m {CD_CMD}\n", f"\x1b[39m {CD_CMD}\n {WARN}{SENTENCE}\x1b[39m\n")
    assert two != s
    v, base = pp.read(two), pp.read(s)
    assert SENTENCE in v["about"]["command"] and v["fingerprint"] != base["fingerprint"]
    assert v["countdown"]["seconds"] == 45  # the real one, below the block, is still taken apart


def _undelimited(rows):
    """A Bash dialog without dashed rules (an older layout): the command right above the question."""
    head = ["\x1b[38;5;153m" + "─" * 80, "\x1b[39m \x1b[1mBash command\x1b[0m"]
    tail = ["", "\x1b[39m Do you want to proceed?", " \x1b[38;5;153m❯\x1b[39m 1. Yes", "   2. No", "", " Esc to cancel"]
    return "\n".join(head + rows + tail)


def test_a_quote_barred_or_plain_command_row_is_never_cut():
    for bar in ("▎ ", "│ "):
        a = _undelimited([f" {bar}rm -rf build", f" {bar}{WARN}{SENTENCE}\x1b[39m"])
        b = _undelimited([f" {bar}rm -rf build"])
        va, vb = pp.read(a), pp.read(b)
        assert va["countdown"] is None and va["fingerprint"] != vb["fingerprint"], bar
    # drawn without a colour, as Claude Code draws a command: never cut either
    a, b = _undelimited([" rm -rf build", f"\x1b[39m {SENTENCE}"]), _undelimited([" rm -rf build"])
    assert pp.read(a)["countdown"] is None and pp.read(a)["fingerprint"] != pp.read(b)["fingerprint"]
    # a capture without colours: nothing is ever cut
    v = pp.read("\n".join(pp.clean(x) for x in countdown("0:45", "prompt_bash_countdown_below").splitlines()))
    assert v["countdown"] is None and any("automatically" in x for x in v["context"])


def test_only_the_exact_sentence_right_above_the_options_is_cut():
    s = countdown("0:45", "prompt_bash_countdown_below")
    base = pp.read(s)
    # more words after it (even plain ones), or other wording: not the countdown
    for tail in (", to avoid holding up an unattended session; rm -rf x", ", to avoid holding up an unattended session now",
                 ", to avoid holding up an unattended session/x"):
        v = pp.read(s.replace(", to avoid holding up an unattended session", tail))
        assert v["countdown"] is None and v["fingerprint"] != base["fingerprint"], tail
    # somewhere else in the dialog (here: under the description, above the command): not cut
    lines = s.split("\n")
    at = next(i for i, x in enumerate(lines) if "automatically" in x)
    row = lines.pop(at)
    lines.insert(next(i for i, x in enumerate(lines) if "Rebuild the printable" in x) + 1, row)
    moved = pp.read("\n".join(lines))
    assert moved["countdown"] is None
    # a second countdown-shaped block: only the one right above the options is cut, the other
    # stays in the prompt (so it is another prompt than the one with a single countdown)
    twice = s.replace(f" {WARN}{SENTENCE}", f" {WARN}{SENTENCE}\x1b[39m\n\n {WARN}{SENTENCE}")
    assert twice != s
    v = pp.read(twice)
    assert any("automatically" in x for x in v["context"]) and v["fingerprint"] != base["fingerprint"]


# ---- 2026-12-07: Claude Code selection menus on the phone. The account screen Casey met on
# 1999 Core (Blue Mac) went to "needs you at the Mac" because one option said "login"
# ([the owner's words, omitted]). Fixtures: the screen as the pane
# showed it, in a 72-column pane, and its "Copy this session" confirmation.
import menuscreens  # noqa: E402

ACCOUNT_LABELS = ["Exit Claude Code", "Change login", "Copy to fleet@example.com and continue",
                  "Continue, and don't ask again for owner@example.com → fleet@example.com"]


def test_the_account_screen_is_a_menu_with_its_own_title_and_options():
    v = view("menu_account")
    assert (v["state"], v["kind"], v["numbered"], v["secret"], v["unsure"]) == ("none", "choice", False, False, "")
    assert labels(v) == ACCOUNT_LABELS  # the wrapped last option is one option, not two
    assert v["title"] == "This session belongs to another account"
    assert v["body"] == ["Started as    owner@example.com\nLogged in as  fleet@example.com"]
    assert v["footer"] == "Enter to confirm · Esc to exit"
    assert v["screen_id"] == "account_mismatch" and v["owner_only"]
    # One plain sentence from the screen's own values, never its raw lines (Dec 9, 4:43 AM).
    assert v["help"]["text"] == "It was started as owner@example.com; this Mac is now signed in as fleet@example.com."
    assert v["help"]["title"] == "this agent was started under a different Claude account"
    assert pp.selected_index(v) == 0 and v["about"] is None  # never called a permission request


def test_a_sign_in_option_stays_at_the_mac_and_the_rest_are_answerable():
    v = view("menu_account")
    assert [o["at_mac"] for o in v["options"]] == [False, True, False, False]
    assert [o["caution"] for o in v["options"]] == [True, False, False, True]


def test_escape_that_exits_is_never_offered_as_cancel():
    assert not view("menu_account")["cancel"]  # "Esc to exit" beside "Exit Claude Code"
    assert view("menu_copy_confirm")["cancel"] and view("prompt_trust")["cancel"]


def test_the_copy_confirmation_is_the_next_card():
    v = view("menu_copy_confirm")
    assert labels(v) == ["Continue", "Go Back"] and pp.selected_index(v) == 1
    assert v["title"] == "Copy this session to fleet@example.com?"
    assert v["body"] == ["Continuing this conversation in a new account shares its history, including the "
                         "files that Claude read, with that account."]
    assert (v["screen_id"], v["owner_only"], v["unsure"], v["secret"]) == ("copy_session", True, "", False)
    keys = [pp.first_key(v, pp.option_for(v, c)) for c in (1, 2)]
    assert keys == ["Up", "Enter"]


def test_the_continue_as_screen_is_known_with_plain_option_lines():
    """The account menu's second screen, seen live 2026-12-09 (review fix 6)."""
    v = view("menu_continue_session")
    assert labels(v) == ["Continue", "Go Back"] and pp.selected_index(v) == 1
    assert v["title"] == "Continue this session as casey@example.com?"
    assert (v["screen_id"], v["owner_only"], v["unsure"], v["secret"], v["about"]) == ("continue_session", True, "", False, None)
    assert v["help"] == {"text": "", "options": ["Keeps this agent as it is, under the account you are signed in to now.",
                                                 "Returns to the previous choices."], "usual": [True, False], "title": "",
                         "say": "asks whether to keep going under the account this Mac is signed in to"}
    assert v["cancel"] and v["footer"] == "Enter to confirm · Esc to cancel"  # Esc goes back here, never exits
    assert view("menu_copy_confirm")["screen_id"] == "copy_session"  # the copy screen is still its own


def test_a_half_drawn_menu_is_never_guessed_at():
    v = view("menu_account_partial")
    assert v["kind"] == "choice" and v["unsure"] == "partial"


def test_a_row_that_may_be_a_wrapped_label_or_an_option_is_unsure():
    # No full-width rule on screen, so the pane's width is not known: the long rows may have
    # wrapped or not, and nothing says which. The signed-in address here is longer than the one
    # the session started under, so the "Copy to" row is as wide as the widest row on screen.
    longer = "another.long.address@example.com"
    s = (FIX / "menu_account.txt").read_text().replace("─" * 72, "").replace("fleet@example.com", longer).replace(
        "This session belongs to another account", "Some screen the app does not know")
    v = pp.read(s)
    assert v["unsure"] == "wrap"
    # With the pane's real width (the bridge asks tmux), the same screen reads cleanly.
    w = pp.read(s, pane_width=72)
    assert w["unsure"] == "" and labels(w) == [x.replace("fleet@example.com", longer) for x in ACCOUNT_LABELS]
    # A known screen's own option names settle it, at any width (Dec 9: every option keeps its line).
    k = pp.read((FIX / "menu_account.txt").read_text().replace("─" * 72, ""))
    assert k["unsure"] == "" and labels(k) == ACCOUNT_LABELS and all(k["help"]["options"])


def test_wrapping_decisions():
    assert pp._wrapped("    Short", "Next", 80) == "no"
    assert pp._wrapped("    " + "x" * 70 + " →", "fleet@example.com", 80) == "yes"
    assert pp._wrapped("    " + "x" * 70 + " and", "Next", 80) == "yes"
    assert pp._wrapped("    " + "x" * 70, "continued here", 80) == "yes"
    assert pp._wrapped("    " + "x" * 70, "Next", 80) == "unsure"


def test_known_menus_keep_reading_as_before():
    t, th = view("prompt_trust"), view("prompt_theme")
    assert (t["unsure"], t["screen_id"], t["about"]["kind"]) == ("", "trust_folder", "trust")
    assert (th["unsure"], th["screen_id"], th["title"]) == ("", "theme", "Let's get started.")
    assert not any(o["at_mac"] for v in (t, th) for o in v["options"])
    m = view("prompt_login_method")
    assert m["secret"] and m["screen_id"] == "login_method"  # the sign-in menu itself stays at the Mac


def test_a_screen_that_is_no_menu_has_no_options():
    for n in ("idle_empty", "busy", "idle_after_reply"):
        v = view(n)
        assert not v["options"] and v["screen_id"] is None and not v["owner_only"], n


def test_screen_help_comes_only_from_approved_words():
    table = {"account_mismatch": {"text": "Plain words.", "options": [
        (re.compile(r"^Exit Claude Code$"), "Closes it."), (re.compile(r"^Copy to .+ and continue$"), "Copies it.")]}}
    h = menuscreens.help_for("account_mismatch", ACCOUNT_LABELS, table)
    assert h == {"text": "Plain words.", "options": ["Closes it.", "", "Copies it.", ""], "usual": [False] * 4,
                 "title": "", "say": ""}
    assert menuscreens.help_for("copy_session", ["Continue"], table) is None
    assert menuscreens.recognise("Something else", [], ["Yes"]) is None
    assert menuscreens.recognise("Anything", [], ["Disconnect this session", "Continue"]) == "remote_control"
    # Recognised screens with no words show what they showed before (dev_channels has words since
    # 2026-12-09, pending his yes).
    for sid in ("model_picker", "theme"):
        assert menuscreens.help_for(sid, ["Yes"]) is None, sid
    assert menuscreens.help_for(None, ["Yes"]) is None


# Casey approved the words block by block on 2026-12-07 (about 7:05 to 7:20 PM), [the owner's words, omitted] for each,
# with one change (switch_model). The exact text, per screen and per option.
APPROVED = {
    "account_mismatch": ("This conversation was started under a different Claude account than the one this Mac is "
                         "signed in to now. Pick how to go on.", {
        # 2026-12-09: rewritten from Casey's own description after he pressed Copy by mistake; shortened
        # 4:50 AM the same night from the coordinator's brief after [the owner's words, omitted] (the
        # mark "Usually this one" follows the last line). Pending his yes.
        "Exit Claude Code": "Stops this agent.",
        "Change login": "Signs this Mac in to a different account.",
        "Copy to fleet@example.com and continue": "Makes a new copy of this agent. It loses its name and voice. Avoid.",
        "Continue, and don't ask again for owner@example.com → fleet@example.com": "Keeps this agent as it is."}),
    "copy_session": ("Copying lets the new account see this whole conversation, including the files Claude read. "
                     "Continue to copy, or Go Back to choose again.", {
        "Continue": "Makes the copy. It loses this agent's name and voice.",
        "Go Back": "Returns to the previous choice. Nothing is copied."}),
    "trust_folder": ("Claude is opening a folder for the first time and asks whether you trust it. Trusting lets it "
                     "read, edit and run files there.", {
        "Yes, I trust this folder": "Lets it work in this folder.",
        "Yes, proceed": "Lets it work in this folder.",
        "No, exit": "Closes the session without touching anything."}),
    "remote_control": ("This controls whether you can reach this session from the Claude app on your phone or the web.", {
        "Disconnect this session": "Stops reaching it from the Claude app. The session keeps running on the Mac.",
        "Show QR code": "Shows a code on the Mac's screen to connect a phone. Only useful at the Mac.",
        "Continue": "Leaves it as it is."}),
    "usage_limit": ("This account has used up its allowance for now. Claude will not answer until the limit resets, "
                    "unless you choose another way.", {
        "Stop and wait for limit to reset": "Pauses until the limit resets, at no extra cost.",
        "Switch to extra usage": "Uses paid usage or changes your plan. This can cost money.",
        "Upgrade your plan": "Uses paid usage or changes your plan. This can cost money.",
        "Something new": ""}),
    "update": ("A newer version of Claude Code is ready.", {
        "Update now": "Updates Claude Code. The session may restart.",
        "Later": "Keeps the current version for now.",
        "Skip this version": "Keeps the current version for now."}),
    "login_method": ("This session wants to sign in. Pick how; the next screen gives a sign-in link.", {
        "Claude account with subscription": "Signs in with your Claude plan."}),
    "switch_model": ("Changing the model uses more of your allowance, because it rereads the conversation.", {
        "Yes, switch to Opus 5.5": "", "No, go back": ""}),
}


def test_each_approved_screen_and_option_has_his_exact_words():
    for sid, (text, opts) in APPROVED.items():
        h = menuscreens.help_for(sid, list(opts))
        assert {"text": h["text"], "options": h["options"]} == {"text": text, "options": list(opts.values())}, sid
        assert sum(h["usual"]) <= 1, sid
    for h in menuscreens.HELP.values():
        for line in [h["text"], *(say for _, say in h.get("options") or ())]:
            assert "\u2014" not in line and "\u2019" not in line and "\u201c" not in line, line


def test_the_option_that_is_usually_right_is_marked_once():
    """Casey, 2026-12-09, after pressing Copy several times on the account menu: [the owner's words, omitted]
    ."""
    usual = lambda name: [o["label"] for o, u in zip(view(name)["options"], view(name)["help"]["usual"]) if u]  # noqa: E731
    assert usual("menu_account")[0].startswith("Continue, and don")
    assert usual("menu_copy_confirm") == ["Go Back"]
    assert usual("prompt_trust")[0].startswith("Yes")
    assert usual("prompt_login_method")[0].startswith("Claude account with subscription")
    assert usual("prompt_dev_channels") == ["I am using this for local development"]
    copy = view("menu_account")["help"]["options"][2]
    assert "Avoid" in copy and "name and voice" in copy
    # Two matches, or none on screen: no mark at all.
    assert menuscreens.help_for("account_mismatch", ["Exit Claude Code"])["usual"] == [False]


def test_changing_the_model_says_only_that_it_uses_more_allowance():
    # Casey, 2026-12-07: [the owner's words, omitted]
    # 
    text = menuscreens.help_for("switch_model", [])["text"]
    assert text == "Changing the model uses more of your allowance, because it rereads the conversation."
    assert "slower" not in text
    v = view("prompt_switch_model")
    assert v["screen_id"] == "switch_model" and v["help"]["text"] == text


def test_the_real_screens_carry_their_approved_words():
    acct, copy, trust = view("menu_account"), view("menu_copy_confirm"), view("prompt_trust")
    assert acct["help"]["options"] == list(APPROVED["account_mismatch"][1].values())
    assert copy["help"] == {"text": APPROVED["copy_session"][0], "options": list(APPROVED["copy_session"][1].values()),
                            "usual": [False, True], "title": "", "say": "asks whether to copy itself to the new account"}
    assert trust["help"]["text"] == APPROVED["trust_folder"][0]
    assert trust["help"]["options"] == ["Closes the session without touching anything.", "Lets it work in this folder."]
    login = view("prompt_login_method")
    assert login["help"]["text"] == APPROVED["login_method"][0] and login["secret"]


def test_what_a_sign_in_a_secret_or_an_unsure_menu_needs_in_plain_words():
    # 2026-12-07 these said [the owner's words, omitted]; since 2026-12-09 each is answered from the phone.
    say = menuscreens.mac_say
    assert say("secret", "Change login") == "This signs in to an account."
    assert say("secret", "Select login method:") == "This signs in to an account."
    assert say("secret", "Enter your password").startswith("This asks for a password or code.")
    for why in ("unsure_partial", "unsure_wrap", "unsure_off_screen", "unclear"):
        assert say(why) == "The app could not read this menu for sure. Use the keys below to answer it.", why
    assert say("") == "" and say(None) == ""
    for line in menuscreens.MAC_SAY.values():
        assert "—" not in line
    acct = view("menu_account")
    assert [o["mac_say"] for o in acct["options"]] == ["", "This signs in to an account.", "", ""]
    assert acct["mac_say"] == ""  # the menu itself is answerable
    assert view("prompt_login_method")["mac_say"] == "This signs in to an account."