"""A session is never named after the fleet's own nudge (OperatorLab, 2026-12-09, 3:05 AM).

After a Claude account change the session was copied to a new id and Claude Code titled the copy
from its first prompt, the fleet's wake nudge, plus "(Branch)", with nameSource "user". The phone
then showed "[fleet] You have 1 unread fleet inbox message; ... (Branch)" as the session's name,
on the Needs you card too. Now the persona or launch name shows instead."""
from app.relay import launch_name, meaningful_name
from app.remote import parse_probe
from app.sessions import display_names, merge_roster

NUDGE = "[fleet] You have 1 unread fleet inbox message; they arrive with this prompt. Please read and act on (Branch)"


def one(name, source="user", persona="OperatorLab", cwd="/h/code/AgentOperator", windows=None, pane=None):
    a = {"sessionId": "d", "pid": 5, "cwd": cwd, "name": name, "nameSource": source}
    pl = [{"session_id": "d", "name": persona, "pane": pane, "cwd": cwd}] if persona else []
    r = display_names([a], {"d": pane} if pane else {}, windows or {}, pl)["d"]
    return r["name"], r["source"], r["aliases"]


def test_a_nudge_is_never_a_name():
    assert not meaningful_name(NUDGE) and not meaningful_name("[live handoff] Casey is on the line")
    assert meaningful_name("OperatorLab") and meaningful_name("[WIP] Big refactor")
    name, source, aliases = one(NUDGE)
    assert (name, source) == ("OperatorLab", "persona") and NUDGE not in aliases
    # Not a persona: the folder, never the nudge.
    assert one(NUDGE, persona=None)[:2] == ("AgentOperator", "default")


def test_a_copied_personas_branch_title_gives_way_to_the_persona():
    assert one("Fix the login (Branch)")[:2] == ("OperatorLab", "persona")
    # Not a persona: a branch title may be his own words, kept.
    assert one("Fix the login (Branch)", persona=None)[:2] == ("Fix the login (Branch)", "claude")
    # A name he set himself still wins.
    assert one("Dev Two")[:2] == ("Dev Two", "claude")


def test_the_launch_name_stands_in_for_a_missing_title():
    assert launch_name("0", "SproutBot", "growth") == "SproutBot"      # set on purpose wins
    assert launch_name("1", "2.1.337", "so-OperatorLab") == "OperatorLab"
    assert launch_name("1", "zsh", "okr") is None
    assert one(NUDGE, persona=None, pane="%3", windows={"%3": "OperatorLab"})[:2] == ("OperatorLab", "default")


def test_closed_sessions_and_topics_never_show_the_nudge():
    infos = [{"session_id": "c", "custom_title": NUDGE, "first_prompt": NUDGE, "cwd": "/h/code/AgentOperator"}]
    rows = merge_roster([], infos, {}, voices=lambda sid, cwd: {"voice": None, "speed": 1.0}, own_pids=set())
    r = next(r for r in rows if r["session_id"] == "c")
    assert r["name"] == "AgentOperator" and r["summary"] is None


def test_remote_probe_reads_the_launch_name():
    out = "\n".join(["@@PANES", "123\t%4\t1\t2.1.337\tso-2DBot", "124\t%5\t0\tSproutBot\tgrowth", "125\t%6\t1\tzsh"])
    parsed = parse_probe("graymac", out)
    assert parsed["windows"] == {"%4": "2DBot", "%5": "SproutBot"}
