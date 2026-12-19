"""One reader of Claude Code's input box (panesend.read_box, L-300): a suggested next prompt
(dim ghost text, the cursor in reverse video on its first letter) is an EMPTY box for every
path (wake, nudge, unsent pass, terminal_prompt); real typed text, a real leftover nudge and a
menu still read as what they are. Samples are tmux `capture-pane -p -e` rows (2026-12-17)."""
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402
import paneprompt as pp  # noqa: E402
import panesend as ps  # noqa: E402
from test_unsent_text import SID, Pane, rig  # noqa: E402,F401

TOP = "\x1b[38;5;244m" + "─" * 60 + " DELTA_CORE ─\x1b[39m"
BOTTOM = "\x1b[38;5;244m" + "─" * 72 + "\x1b[39m"
ABOVE = "\x1b[38;5;248m✻\x1b[39m \x1b[38;5;248mWorked for 2m 50s · done 11:47 AM\x1b[39m"
STATUS = "  \x1b[2m\x1b[38;5;248mDELTA_CORE  main  Fable 5.2  ctx: 49%\x1b[0m"


def screen(row: str) -> str:
    return "\n".join([ABOVE, "", TOP, row, BOTTOM, STATUS])


# bluemac DELTA_CORE %892, 6:00 PM: cursor (reverse) on "L", the rest dim. Nobody typed it.
BLUEMAC = screen("\x1b[39m❯\xa0\x1b[7mL\x1b[0;2met's do the bench test tomorrow.\x1b[0m")
# goldmac Sketch2CNC %20, 4:55 PM: the whole suggestion dim, cursor not drawn.
VECTOR = screen("❯\xa0\x1b[2mHand the diffuser cap to Nora\x1b[0m")
VECTOR_OLD = screen("❯\xa0\x1b[2mHand it to Nora.\x1b[0m")
TYPED = screen("❯\xa0check the build please\x1b[7m \x1b[0m")
TYPED_CURSOR_HOME = screen("❯\xa0\x1b[7mc\x1b[0mheck the build please")
LEFTOVER = screen("❯\xa0[fleet] You have 1 unread fleet inbox message; they arrive with this "
                  "prompt. Please read and act on them.")
EMPTY = screen("❯\xa0\x1b[7m \x1b[0m")
MENU = "\n".join([BOTTOM, " Do you want to proceed?", " ❯ 1. Yes", "   2. No", "", " Esc to cancel"])


def test_bluemac_suggestion_with_cursor_is_an_empty_box():
    b = ps.read_box(BLUEMAC)
    assert b == {"state": "empty", "text": "", "suggestion": "Let's do the bench test tomorrow."}
    assert ps.prompt_state(BLUEMAC) == "empty" and ps.box_text(BLUEMAC) == ""


def test_sketch2cnc_suggestions_are_an_empty_box():
    for s, words in ((VECTOR, "Hand the diffuser cap to Nora"), (VECTOR_OLD, "Hand it to Nora.")):
        assert ps.read_box(s) == {"state": "empty", "text": "", "suggestion": words}


def test_real_typed_text_is_text():
    for s in (TYPED, TYPED_CURSOR_HOME):
        assert ps.prompt_state(s) == "typed" and ps.box_text(s) == "check the build please"
        assert ps.suggestion(s) == ""


def test_a_real_leftover_nudge_is_text():
    assert ps.prompt_state(LEFTOVER) == "typed"
    assert ps.box_text(LEFTOVER).startswith("[fleet] You have 1 unread")


def test_empty_box_and_menu():
    assert ps.read_box(EMPTY) == {"state": "empty", "text": "", "suggestion": ""}
    assert ps.prompt_state(MENU) == "none"


def test_without_colours_text_is_still_read_as_typed():
    # A colourless capture cannot tell; the readers all capture with -e for that reason.
    assert ps.prompt_state(ps.ANSI.sub("", BLUEMAC)) == "typed"


def test_terminal_prompt_says_suggestion_shown_box_empty():
    v = pp.read(BLUEMAC)
    assert v["state"] == "empty" and v["typed"] == ""
    assert v["suggestion"] == "Let's do the bench test tomorrow."
    assert pp.read(TYPED)["state"] == "typed"
    import apptools
    src = Path(apptools.__file__).read_text()
    assert '"suggestion shown, box empty"' in src


class Ghost(Pane):
    """An empty box drawn with Claude Code's suggestion (cursor on its first letter, rest dim);
    typed or pasted text replaces it, as in Claude Code."""

    def __init__(self, jsonl, ghost="Let's do the bench test tomorrow.", **kw):
        super().__init__(jsonl, **kw)
        self.ghost = ghost

    def screen(self):
        self.reads += 1
        box = self.box or f"\x1b[7m{self.ghost[0]}\x1b[0;2m{self.ghost[1:]}\x1b[0m"
        return "\n".join(["⏺ earlier reply", "", "", fleet_rule(), "❯\xa0" + box,
                          fleet_rule(), "  status"])


def fleet_rule():
    from test_wake_pane import RULE
    return RULE


def test_every_fleet_path_wakes_a_pane_showing_a_suggestion(rig, monkeypatch):
    _make, jsonl, alerts, _nudges, tmp = rig
    p = Ghost(jsonl)
    monkeypatch.setattr(subprocess, "run", p.run)
    assert fleet._pane_ready("%892") == (True, "")
    assert fleet._pane_wake_state("%892")[0] == "ready"
    assert fleet._unsent_pass(0) == []
    r = fleet._type_into_pane("%892", "[fleet] You have 1 unread fleet inbox message", SID)
    assert r.get("state") == "delivered"
    assert "1 unread fleet inbox" in jsonl.read_text()
    assert "bench test" not in jsonl.read_text()  # the suggestion is never sent
    assert not (tmp / "set-aside.jsonl").exists() and not alerts
