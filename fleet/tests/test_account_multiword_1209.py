"""A Remote Control name with a space ("The Surveyor", F-129) or punctuation ("TideOS (Blue Mac)",
"1999_CORE") in fleet.py account: read whole from the pane, compared whole, and typed whole as
/remote-control <name> (refused Dec 9 while unverified; Dec 12 the operator saw `/remote-control
The Surveyor` answer "is active" under the title "The Surveyor", so it is typed and checked like a
one-word name: "is active" shows and the pane reads back the whole name).

The rc_named_*.txt fixtures are built by hand in the shape of live panes (fixtures/panes/
prompt_bash_side_panel.txt for the side panel, menu_continue_session_nudge.txt for the echoed
command); no live pane was captured or typed into. Fake tmux only (test_account.py)."""
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
sys.path.insert(0, str(HERE))
import account as A  # noqa: E402
import accountpane as ap  # noqa: E402
from test_account import FakeIO, Pane  # noqa: E402

FIX = HERE / "fixtures" / "panes"


@pytest.mark.parametrize("fixture,name", [
    ("rc_named_two_words.txt", "The Surveyor"),
    ("rc_named_two_words_side_panel.txt", "The Surveyor"),
    ("rc_named_parens.txt", "TideOS (Blue Mac)"),
    ("rc_named_one_word.txt", "1999_CORE"),
])
def test_fixture_reads_the_whole_name(fixture, name):
    text = (FIX / fixture).read_text()
    assert ap.last_rc_command(text) == name
    assert ap.rc_state(text) == "active"


def test_reader_edges():
    assert ap.last_rc_command("❯ /remote-control") == ""
    assert ap.last_rc_command("❯ /remote-control" + " " * 30 + "│panel") == ""
    assert ap.last_rc_command("❯ /remote-control Beta │panel") == "Beta"
    assert ap.last_rc_command("❯ /remote-control The Surveyor\r\n") == "The Surveyor"
    assert ap.last_rc_command("❯ /remote-control-foo") is None
    assert ap.last_rc_command("no command here") is None
    # the last one wins, across lines
    assert ap.last_rc_command("❯ /remote-control OperatorLab\n❯ /remote-control The Surveyor") == "The Surveyor"
    # ANSI colour around the echo is ignored
    assert ap.last_rc_command("\x1b[38;5;153m❯\x1b[39m /remote-control The Surveyor\x1b[0m") == "The Surveyor"


def _pane(name_typed, rc="active", launch="OperatorLab", sid="s1", tmux="so-OperatorLab"):
    hist = ["╭ Claude Code"]
    if name_typed is not None:
        hist += [f"❯ /remote-control {name_typed}".rstrip(), "  ⎿  /remote-control is active · x"]
    if rc == "disconnected":
        hist += ["  ⎿  Remote Control disconnected."]
    return Pane(sid, tmux, launch, rc=rc, history=hist)


@pytest.mark.parametrize("launch,names,typed", [
    ("OperatorLab", {"OperatorLab": "The Surveyor"}, "The Surveyor"),
    ("TideOS", {"TideOS": "TideOS (Blue Mac)"}, "TideOS (Blue Mac)"),
    ("1999_CORE", {}, "1999_CORE"),
])
def test_status_reads_each_as_its_full_name(launch, names, typed):
    io = FakeIO([_pane(typed, launch=launch, tmux=f"so-{launch}")])
    r = A.sessions(io, names)[0]
    assert r["name"] == typed
    assert r["last_rc"] == f"/remote-control {typed}"
    assert r["needs"] == "ok"  # was "named_differently" for the first two (read "The", "TideOS")


def test_status_sees_a_real_difference():
    io = FakeIO([_pane("OperatorLab")])
    r = A.sessions(io, {"OperatorLab": "The Surveyor"})[0]
    assert r["needs"] == "named_differently" and r["last_rc"] == "/remote-control OperatorLab"


def test_launch_name_takes_a_quoted_two_word_flag():
    assert A.launch_name("claude --resume x --remote-control 'The Surveyor'") == "The Surveyor"
    assert A.launch_name("claude --remote-control 'TideOS (Blue Mac)' --x") == "TideOS (Blue Mac)"


def test_typable():
    assert A.typable("1999_CORE") == "" and A.typable("OperatorLab") == ""
    assert A.typable("The Surveyor") == "" and A.typable("TideOS (Blue Mac)") == ""
    assert A.typable("") and A.typable("   ")
    assert "line break" in A.typable("Two\nLines") and "line break" in A.typable("Tab\tName")


@pytest.mark.parametrize("force", [False, True])
def test_reconnect_types_a_two_word_name_whole_and_checks_it(force):
    off = _pane(None, rc="disconnected")
    gen = _pane("", sid="s2", tmux="so-Other", launch="Other")  # bare: generated title, needs a rename
    io = FakeIO([off, gen])
    res = A.reconnect(io, {"OperatorLab": "The Surveyor", "Other": "Other Name"}, force=force)
    assert not res["skipped"] and not res["failed"] and res["handoff"] is None
    assert sorted(d["name"] for d in res["done"]) == ["Other Name", "The Surveyor"]
    assert [t for t in off.typed if t[0] == "text"] == [("text", "/remote-control The Surveyor")]
    assert ("text", "/remote-control Other Name") in gen.typed
    assert off.rc == "active" and gen.rc == "active"
    assert {r["tmux"]: r["needs"] for r in A.sessions(io, {"OperatorLab": "The Surveyor",
                                                            "Other": "Other Name"})} == \
        {"so-OperatorLab": "ok", "so-Other": "ok"}


def test_reconnect_fails_when_the_pane_reads_back_a_different_name():
    p = _pane(None, rc="disconnected")
    io = FakeIO([p])
    orig = A.ap.last_rc_command
    try:  # a Claude Code that kept only the first word
        A.ap.last_rc_command = lambda text: (orig(text) or "").split(" ")[0] or orig(text)
        res = A.reconnect(io, {"OperatorLab": "The Surveyor"})
    finally:
        A.ap.last_rc_command = orig
    assert not res["done"] and res["failed"][0]["name"] == "The Surveyor"
    assert "instead of The Surveyor" in res["failed"][0]["why"]


def test_own_pane_with_two_word_name_gets_a_handoff_with_the_whole_name():
    me = _pane(None, rc="disconnected")
    helper = Pane("s2", "operator", "operator", history=["❯ /remote-control operator", "  ⎿  /remote-control is active · x"])
    io = FakeIO([me, helper])
    res = A.reconnect(io, {"OperatorLab": "The Surveyor"}, self_pane="%0")
    assert res["handoff"] and res["handoff"]["name"] == "The Surveyor"
    assert '"/remote-control The Surveyor"' in res["handoff"]["text"]
    assert not res["skipped"] and helper.typed == [] and me.typed == []


def test_reconnect_pane_refuses_an_untypable_name_before_typing():
    p = _pane("", rc="active")
    io = FakeIO([p])
    row = dict(A.sessions(io)[0], name="Two\nLines")
    res = A.reconnect_pane(io, row)
    assert res["outcome"] == "failed" and "line break" in res["why"] and p.typed == []
    assert p.rc == "active"  # never disconnected


def test_one_word_and_underscore_names_still_reconnect():
    p = _pane(None, rc="disconnected", launch="1999_CORE", tmux="so-1999_CORE")
    io = FakeIO([p])
    res = A.reconnect(io, {})
    assert res["done"] == [{"tmux": "so-1999_CORE", "name": "1999_CORE"}]
    assert [t for t in p.typed if t[0] == "text"] == [("text", "/remote-control 1999_CORE")]


def test_switch_preflight_no_longer_warns_about_a_two_word_name():
    io = FakeIO([_pane("The Surveyor"), _pane("Beta", sid="s2", tmux="so-Beta", launch="Beta")])
    pre = A.preflight(A.status(io, {"OperatorLab": "The Surveyor"}))
    assert not any("will not be reconnected" in w for w in pre["warnings"])
