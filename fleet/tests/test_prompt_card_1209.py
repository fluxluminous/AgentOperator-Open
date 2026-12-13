"""The prompt card's words after Casey used it live (Dec 9, 2026, 4:29 to 4:45 AM).

4:43 AM, Otters (bluemac) at the account menu: the card said "is asking for permission", showed
"Please read and act on them." (the fleet's wake nudge above the dialog) as its first line, and only
"Change login" had a line ([the owner's words, omitted]). Cause: the region above the options ran
past Claude Code's dialog edge (a row of "▔") into the nudge, so the first line read as the title
was the nudge's, and the screen, matched on its title, was not recognised. 4:45 AM, HouseKit (graymac)
at "Teach auto mode about your environment?": a notice above the dialog was the title and the
switches were drawn as answers. Fixtures are shaped on those live panes with synthetic content (menu_continue_session_nudge,
menu_auto_mode_teach; menu_account_nudge is the account menu under the same nudge and notice,
drawn 72 columns wide so its last option wraps).
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import paneprompt as pp  # noqa: E402
import menuscreens  # noqa: E402

FIX = Path(__file__).parent / "fixtures" / "panes"
NOISE = ("Please read and act on them", "[fleet]", "Remote Control disconnected", "/remote-control")


def view(name, width=80):
    return pp.read((FIX / f"{name}.txt").read_text(), pane_width=width)


def words(v):
    return " ".join([v["title"], v["question"], *v["body"], *v["context"]])


def test_the_account_menu_under_a_nudge_and_a_notice_is_known():
    v = view("menu_account_nudge", width=72)
    assert v["title"] == "This session belongs to another account"
    assert not any(n in words(v) for n in NOISE), words(v)
    assert v["screen_id"] == "account_mismatch" and v["owner_only"]
    assert v["about"] is None and not v["gate"]  # never "asking for permission"
    h = v["help"]
    assert h["title"] == "this agent was started under a different Claude account"
    assert h["text"] == "It was started as owner@example.com; this Mac is now signed in as fleet@example.com."
    assert h["options"] == ["Stops this agent.", "Signs this Mac in to a different account.",
                            "Makes a new copy of this agent. It loses its name and voice. Avoid.", "Keeps this agent as it is."]
    assert h["usual"] == [False, False, False, True]
    assert v["screen_say"] == "was started under a different Claude account"


def test_the_second_screen_under_the_nudge_is_known_too():
    v = view("menu_continue_session_nudge")
    assert v["title"] == "Continue this session as fleet@example.com?"
    assert not any(n in words(v) for n in NOISE)
    assert (v["screen_id"], v["about"], v["gate"]) == ("continue_session", None, False)
    assert v["help"]["usual"] == [True, False] and all(v["help"]["options"])
    # DiceBot's spoken line said "it is asking for permission" (4:45 AM): now what the screen is.
    assert v["screen_say"] == "asks whether to keep going under the account this Mac is signed in to"


def _account_menu(a, b, width, rule="▔"):
    """The account menu as Claude Code draws it in a pane `width` wide (options wrap at the edge)."""
    def wrap(text):
        rows, cur = [], ""
        for w in text.split(" "):
            if cur and len("    " + cur + " " + w) > width:
                rows.append(cur)
                cur = w
            else:
                cur = f"{cur} {w}".strip()
        return rows + [cur]
    lines = ["", "❯ [fleet] You have 1 unread fleet inbox message; they arrive with this prompt.",
             "  Please read and act on them.", rule * width, " This session belongs to another account", "",
             f" Started as    {a}", f" Logged in as  {b}", ""]
    for k, opt in enumerate(["Exit Claude Code", "Change login", f"Copy to {b} and continue",
                             f"Continue, and don't ask again for {a} → {b}"]):
        for j, row in enumerate(wrap(opt)):
            lines.append(("  ❯ " if k == 0 and j == 0 else "    ") + row)
    return "\n".join(lines + ["", " Enter to confirm · Esc to exit", ""])


def test_every_option_has_its_line_for_any_accounts_and_any_wrap():
    pairs = [("a@x.co", "b@y.co"), ("owner@example.com", "fleet@example.com"),
             ("someone.with.a.long.name@example.com", "another.long.address@example.com")]
    for a, b in pairs:
        for width in (40, 52, 60, 80, 120):
            for known_width in (width, 0):  # the bridge knows the pane's width; without it too
                v = pp.read(_account_menu(a, b, width), pane_width=known_width)
                key = (a, width, known_width)
                assert v["screen_id"] == "account_mismatch", key
                assert v["unsure"] == "", key
                assert [o["label"] for o in v["options"]] == ["Exit Claude Code", "Change login", f"Copy to {b} and continue",
                                                              f"Continue, and don't ask again for {a} → {b}"], key
                assert all(v["help"]["options"]) and v["help"]["usual"] == [False, False, False, True], key
                assert v["help"]["text"] == f"It was started as {a}; this Mac is now signed in as {b}.", key


def test_an_option_the_table_does_not_know_is_never_joined_onto_another():
    opts = [{"n": None, "label": "Stop and wait for limit to reset", "selected": True, "line": 1, "end": 1},
            {"n": None, "label": "Upgrade your plan", "selected": False, "line": 2, "end": 2},
            {"n": None, "label": "Something new", "selected": False, "line": 3, "end": 3}]
    assert pp._join_known("usage_limit", opts) is None
    wrapped = [{"n": None, "label": "Exit Claude Code", "selected": True, "line": 1, "end": 1},
               {"n": None, "label": "Continue, and don't ask again for", "selected": False, "line": 2, "end": 2},
               {"n": None, "label": "a@x.co → b@y.co", "selected": False, "line": 3, "end": 3}]
    assert [o["label"] for o in pp._join_known("account_mismatch", wrapped)] == [
        "Exit Claude Code", "Continue, and don't ask again for a@x.co → b@y.co"]


def test_teach_auto_mode_has_switches_and_two_answers():
    v = view("menu_auto_mode_teach")
    assert v["title"] == "Teach auto mode about your environment?"
    assert v["body"][0].startswith("Claude Code reads this project")
    assert not any(n in words(v) for n in NOISE)
    toggles = [(o["toggle"]["name"], o["toggle"]["value"]) for o in v["options"] if o["toggle"]]
    assert toggles == [("How you use Claude here", "Mixed"), ("Also scan shell history", "on"), ("Also scan your other repos", "off")]
    answers = [o["label"] for o in v["options"] if not o["toggle"]]
    assert answers == ["Continue"] and v["cancel"]  # Continue and Cancel (Esc) are the two answers
    assert v["screen_id"] == "auto_mode_teach" and v["owner_only"] and v["about"] is None
    assert v["help"]["text"] == ("Claude offers to study this project and your recent sessions to make its automatic mode "
                                 "smarter. Optional. Cancel skips it.")
    # Continue is reached with the arrows from the switch the cursor is on: two Downs, then Enter.
    cont = pp.option_for(v, 4)
    assert cont["label"] == "Continue" and pp.first_key(v, cont) == "Down"
    assert not any(o["caution"] for o in v["options"])


# 4:29 AM, Sketch2CNC (goldmac): a Claude notice and the nudge were the card's title, and Claude's dim
# suggested prompt was offered as an option. A notice or a dim suggestion never makes a card.
IDLE_NOTICE = ("\x1b[38;5;246m:: Compacted while idle, before the prompt cache expired · turn off with \"idleCompaction\": false in "
               "settings.json\x1b[39m\n\n"
               "\x1b[38;5;244m─ [fleet] You have 1 unread fleet inbox message; they arrive with this prompt.… ─\x1b[39m\n"
               "❯ \x1b[2mOpen CutShop on goldmac and I'll sign in again.\x1b[0m\n"
               "\x1b[38;5;244m" + "─" * 80 + "\x1b[39m\n"
               "  \x1b[2msketch2cnc  Opus 5.5  ctx: 20%\x1b[0m\n")


def test_a_notice_and_a_dim_suggestion_never_make_a_card():
    v = pp.read(IDLE_NOTICE, pane_width=80)
    assert v["state"] == "empty" and not v["options"] and v["kind"] != "choice"


def test_notices_and_nudges_are_dropped_from_a_dialogs_region():
    region = ["∷ Remote Control disconnected — signed-in claude.ai account or", "  organization changed", "",
              "❯ [fleet] You have 1 unread fleet inbox message; they arrive with this prompt.",
              "  Please read and act on them.", ":: Compacted while idle", " Real title", "", " Body line"]
    out = pp._drop_noise(region)
    assert [x for x in out if x.strip()] == [" Real title", " Body line"]


def test_every_known_screen_with_words_says_what_it_is_in_speech():
    for sid in ("account_mismatch", "continue_session", "copy_session", "auto_mode_teach"):
        say = menuscreens.help_for(sid, [])["say"]
        assert say and "permission" not in say and "—" not in say, sid
