"""Open loops (fleet standard): the OPEN_LOOPS.md parser, the CLAUDE.md block, the roll-up
filters, loop_note's one safe write, and deferrals (Deferred until / Due, loop_defer).

Everything runs in temp folders; no real agent folder or session is touched.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_loops.py -q
"""
import difflib
import json
import os
import sys
import threading
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402
import handoff  # noqa: E402
import humanfiles  # noqa: E402
import loops  # noqa: E402
import replykinds  # noqa: E402
import screencontrol  # noqa: E402
import speakfirst  # noqa: E402
import systemasks  # noqa: E402
import otheragents  # noqa: E402
import projects  # noqa: E402
import fieldnotes  # noqa: E402

# The block as fixed 2026-11-28 with the amendment's first two bullets and the defer bullet,
# plus (2026-12-02) check your own records before asking the owner, and (2026-12-02)
# call blocked_on_owner when the work is fully stopped, and (2026-12-02) a question for the
# owner goes through ask_owner, and (2026-12-06) the optional Question: and Kind: lines
# (Lightning round loops), and (2026-12-06) an unanswered question stays open and is asked
# again, and (2026-12-06, F-051) held loops, loop_confirm and "No longer relevant", and
# (2026-12-09) reread the loop and answer as the one who asked, and (2026-12-09, 1:53 PM, an
# agent's "Who do you mean") the same for any item the app showed him (to-do, ask), and
# (2026-12-09, L-240) the live Lightning round's prepare message, and (2026-12-10) its opening is
# something he can settle where he is now, and (2026-12-10, about 12:30 PM) age never hides a loop and
# an honest "nothing" at the round, and (2026-12-10, about 4:30 PM) the optional Tracks line, and (2026-12-15)
# the prepare reply is [quiet] and Opening ready. and nothing else. Never reword it.
ANNOUNCED = """## Open loops (fleet standard)
- Keep every open item in `OPEN_LOOPS.md` in this folder, in the fleet format: one `### L-<number> <title>` entry per loop with the lines `Waits on:` (Casey, an agent's fleet name, self, or `external: <name>` for an outside party), optional `Blocked by:` (what the one you wait on is waiting for, same form, with a short reason), `Since:`, `Closes when:`, `Status:` (open, or closed <date> by <name>) and dated `Notes:`, plus an optional `Tracks: <agent> L-<n>` on a loop that only follows another agent's loop on the same subject (see Working with other agents), and an optional `List item: <slug>` on a loop about one of Casey's to-do list items (his to-do agent writes the same slug on its own to-do loop; then only your loop reaches him). When he answers a loop that carries `List item:` or that another agent's loop `Tracks:`, the fleet sends each tracking agent his exact words by fleet message: take them as his answer. Open loops go under `## Open`, closed ones under `## Closed`.
- Add a loop the moment something is left waiting: on Casey, on another agent, on an outside party, or on your own unfinished work. Close it yourself when it is done. Only you close your loops; others may add a dated note, never edit or close.
- Before you set a loop to wait on Casey or ask Casey a question, check your own records first (memory, notes, handoffs, loops, chat history, logs) and what other agents' loops already say; if they settle it, answer it yourself and close the loop. Look up old facts Casey is unlikely to remember instead of asking, and say in every question you send that you checked your records.
- A question for Casey goes through `ask_owner` with what you checked, never only in a reply or a message to the operator; when it is refused, the refusal carries Casey's earlier answer, so use it. You ask Casey yourself, in your own words: the operator never carries your question or need to him, and when it learns you need him it asks you to put it to him. Tell the operator only when something is stuck (a dialog waiting on a Mac, a tool or session that will not work, an ask long unanswered).
- When you asked Casey a question and his reply did not answer it (he skipped it, answered only part, or talked about something else), it is still open: keep it as a loop that waits on Casey, with its `Question:` line. Never drop it and never assume an answer.
- Ask it again at the next natural moment, one question at a time, and say it is a re-ask. Before you re-ask, check your records and the ask ledger (`ask_owner` shows what he already answered) in case he answered elsewhere.
- The fleet turns an ask left unanswered for two hours into an `Unanswered:` loop in your `OPEN_LOOPS.md`. Keep that loop, never delete it, and close it when he answers.
- When your work is fully stopped until Casey does something nobody else can do, call `blocked_on_owner` at once instead of only writing it in a reply or a loop; never use it for a question you can work around.
- A loop is not a to-do unless Casey says so. Numbers are never reused. Move loops closed more than 14 days ago to `OPEN_LOOPS_ARCHIVE.md`.
- Your goal is zero open loops. To see what other agents are waiting on, use the fleet loops tools, not their transcripts.
- To put a loop aside, add `Deferred until: YYYY-MM-DD (by <who>, <date>; reason)` after `Closes when:`; it must carry a real date, and you remove the line when the loop is taken up again. Add `Due: YYYY-MM-DD` only for a real deadline.
- Each open loop that waits on Casey carries a `Question:` line: one sentence he can answer cold by voice, with no other context (Lightning round reads it to him). If you cannot phrase such a question, the loop probably does not wait on Casey: fix `Waits on:` or close it. A message from Casey that starts `[loop L-<n>]` is his answer to that loop. When such a message arrives (or one whose app note names one of your loops), reread that loop before you reply and answer as the one who asked, since the app read him your stored `Question:` line in your name; never reply that you did not ask it, and if his words end in a question mark, answer his question and keep the loop open. The same for any item the app showed him in your name: a message that starts `[todo <id>] said:`, or whose app note names your ask or a line about you, is about that item; look it up by its id and answer about it, never ask him which one he means. One of Casey's own to-dos gets `Kind: to-do` (or a title starting `To-do:`); it goes to its own round, not Lightning round, unless a to-do also has `Shape: quick` (2 minutes or less: one answer or a short talk settles it): then it counts in Lightning round like any loop on Casey, at most 5 of yours a pass, and once he has answered it there it comes back only when its `Deferred until:` or `Due:` date arrives, or after 14 days. Optional: `Estimate: <minutes>`, your guess of Casey's own time to answer or do it (his open loops list sorts by it); never ask him for one. Optional: `Kind: answer` (one reply settles it) or `Kind: conversation` (a back-and-forth with Casey); the app measures his real time on each loop, so read your own history with `loop_times` before you write an `Estimate:`.
- A loop that waits on Casey stays in his count and his round however old it is: age never hides it, and nothing is closed for its age. When it has no dated note, `Confirmed:` line or `Since:` within the last 3 days, the fleet asks you, not him, at most once a day, to recheck it: recheck your records, then call `loop_confirm` if it still waits on Casey (it writes `- Confirmed: YYYY-MM-DD (by <your name>; checked: <what you checked>)` just before `Status:`; the same line written by hand counts too), close it if it is done, delegated or answered, or give it a `Deferred until:` date if he put it off. A loop with a parking note but no `Deferred until:` date, or an older loop of yours on the same subject as a newer one, is held out of his round until you fix it: give it a date, or merge or close one of the two (a wrong same-subject pairing: confirm it, and it is not held for that again within the 3 days). A message from Casey `[loop L-<n>] No longer relevant` means close that loop or correct who it waits on, then recheck every other loop of yours that waits on him.
- A `Blocked by:` line keeps a loop out of Casey's round and count only while the block is real. Never write `Blocked by: Casey`: a loop blocked by him waits on him, and it counts; a blocker only Casey can report on (has the delivery come?) is no block either. When a blocked loop has no dated note or `Confirmed:` line within the last 3 days, the fleet asks you once a day to check the blocker: call `loop_confirm` with what you checked if it still stands, or remove the line; unchecked, the loop comes back to him 12 hours after the first ask. When its `Deferred until:` date passes it comes back too, unless you confirmed the block since. A loop (`Blocked by: L-<n>`) or a fleet gate (`Blocked by: gate: <name>`) it names is lifted by the fleet once that loop closes or the gate opens, and you are told.
- A fleet message that starts `[lightning round: prepare]` means Casey has just started Lightning round: follow it at once. Every loop it names counts on his number until you settle it. Recheck them, close what is settled, then call `round_ready` with one short opening in your own words for the most important thing you need from him that he can settle where he is now (the message says where; never something that needs him elsewhere), leading with a loop marked old. `round_ready(nothing=true)` is only for when none of your loops still counts (each closed, put off with `loop_defer` to a real date and a reason, someday only if he said so, or waiting on someone else); the fleet refuses it otherwise. Then your whole reply is `[quiet]` alone on its line and `Opening ready.` under it and nothing else (never the opening again, nothing after it), and stop. Anything you still have to say to him goes into your next opening or a normal reply on his next turn; if a message of his own reaches you during that turn, answer it instead as an ordinary reply with its kind marker. His answer comes as an ordinary message whose app note quotes your opening: talk with him live.
- A fleet message that starts `[poke: what do you need]` means Casey pressed Poke agents: follow it at once. Recheck your open loops and unfinished work; if anything needs him right now, ask it yourself through `ask_owner` (or `blocked_on_owner` if your work is fully stopped) as one short question he can answer cold by voice; never restate an ask that is already open. If nothing needs him, your whole reply is `[quiet]` alone on its line and `Nothing needed.` under it, and stop.
"""

STANDARD = """# Open loops: OperatorLab
Reviewed: 2026-11-28 6:00 PM

## Open

### L-12 Short title of the loop
- Waits on: Casey
- Since: 2026-11-25
- Closes when: he picks one of the three options
- Status: open
- Notes:
  - 2026-11-26 operator: Casey said he will decide after the trip

### L-13 Board order
- Waits on: external: CUTSHOP
- Blocked by: external: Miles (reply on wiring day)
- Since: 2026-11-27
- Closes when: boards ship
- Status: open
- Notes:

### L-14 Tests pass
- Waits on: self
- Since: 2026-11-28
- Closes when: green
- Status: open

### L-15 Wait on a peer
- Waits on: DemoBot
- Blocked by: Casey (his approval of the copy)
- Since: 2026-11-28
- Closes when: DemoBot ships
- Status: open
- Notes:

## Closed

### L-9 Another title
- Waits on: self
- Since: 2026-11-20
- Closes when: tests pass and it is deployed
- Status: closed 2026-11-28 by OperatorLab
- Notes:
"""

LEGACY = """# Open loops (OperatorLab)

Goal: close every loop.

## Waiting on Casey

| Loop | Since | Closes when |
|---|---|---|
| Spintoys MacBook Air | Nov 25 | He picks one |
"""


def by_id(p):
    return {lp["id"]: lp for lp in p["loops"]}


# ------------------------------------------------------------------ parser

def test_standard_file_parses_every_field():
    p = loops.parse(STANDARD, owner="Casey", me="OperatorLab", agents=["DemoBot"])
    assert p["agent"] == "OperatorLab" and p["reviewed"] == "2026-11-28 6:00 PM"
    assert not p["unformatted"] and p["ids"] == ["L-12", "L-13", "L-14", "L-15", "L-9"]
    L = by_id(p)
    a = L["L-12"]
    assert a["title"] == "Short title of the loop" and a["section"] == "Open"
    assert a["waits_on"]["kind"] == "owner" and a["waits_on"]["name"] == "Casey"
    assert a["since"] == a["since_date"] == "2026-11-25"
    assert a["closes_when"] == "he picks one of the three options"
    assert a["status"] == "open" and a["blocked_by"] is None
    assert a["notes"] == ["2026-11-26 operator: Casey said he will decide after the trip"]
    assert L["L-14"]["waits_on"]["kind"] == "self" and L["L-14"]["notes"] == []
    c = L["L-9"]
    assert (c["status"], c["closed_on"], c["closed_by"], c["section"]) == \
        ("closed", "2026-11-28", "OperatorLab", "Closed")


def test_amendment_forms_external_and_blocked_by():
    L = by_id(loops.parse(STANDARD, owner="Casey", me="OperatorLab", agents=["DemoBot"]))
    w = L["L-13"]["waits_on"]
    assert (w["kind"], w["name"]) == ("external", "CUTSHOP")
    b = L["L-13"]["blocked_by"]
    assert (b["kind"], b["name"], b["reason"]) == ("external", "Miles", "reply on wiring day")
    assert b["raw"] == "external: Miles (reply on wiring day)"
    assert L["L-15"]["waits_on"] == {"kind": "agent", "name": "DemoBot", "raw": "DemoBot",
                                     "reason": ""}
    b = L["L-15"]["blocked_by"]
    assert (b["kind"], b["name"], b["reason"]) == ("owner", "Casey", "his approval of the copy")


@pytest.mark.parametrize("value,kind,name", [
    ("Casey", "owner", "Casey"), ("owner", "owner", "Casey"), ("the owner", "owner", "Casey"),
    ("self", "self", "Me"), ("Me", "self", "Me"), ("external: CUTSHOP", "external", "CUTSHOP"),
    ("External CUTSHOP", "external", "CUTSHOP"), ("operator", "agent", "operator"),
    ("", "", ""),
])
def test_waits_on_values(value, kind, name):
    t = f"## Open\n### L-1 x\n- Waits on: {value}\n"
    w = loops.parse(t, owner="Casey", me="Me")["loops"][0]["waits_on"]
    assert (w["kind"], w["name"]) == (kind, name)


def test_owner_name_comes_from_the_caller_not_the_code():
    t = "## Open\n### L-1 x\n- Waits on: Casey\n### L-2 y\n- Waits on: Alex\n"
    L = by_id(loops.parse(t, owner="Alex"))
    assert L["L-1"]["waits_on"]["kind"] == "agent" and L["L-2"]["waits_on"]["kind"] == "owner"
    assert by_id(loops.parse(t))["L-1"]["waits_on"]["kind"] == "agent"  # no owner set


def test_blocked_by_free_text_is_kept_raw_without_a_kind():
    t = "## Open\n### L-1 x\n- Waits on: self\n- Blocked by: the parts arriving from overseas\n"
    b = loops.parse(t)["loops"][0]["blocked_by"]
    assert b["raw"] == "the parts arriving from overseas" and b["kind"] == ""
    t2 = "## Open\n### L-1 x\n- Waits on: self\n- Blocked by: none\n"
    assert loops.parse(t2)["loops"][0]["blocked_by"] is None


def test_tolerant_of_case_spacing_bold_and_missing_optional_lines():
    t = """#   OPEN LOOPS:  Bot
## open
###L-3: Spaced   title
* **waits ON**:   Casey
-   SINCE :  2026-11-01
### l-4 - no fields at all
## CLOSED
### L-5 closed by section only
- Waits on: self
"""
    p = loops.parse(t, owner="Casey")
    L = by_id(p)
    assert p["agent"] == "Bot" and p["ids"] == ["L-3", "L-4", "L-5"]
    assert L["L-3"]["title"] == "Spaced title" and L["L-3"]["waits_on"]["kind"] == "owner"
    assert L["L-3"]["since_date"] == "2026-11-01" and L["L-3"]["status"] == "open"
    assert L["L-4"]["waits_on"]["kind"] == "" and L["L-4"]["status"] == "open"
    assert L["L-5"]["status"] == "closed" and L["L-5"]["section"] == "Closed"


def test_note_that_looks_like_a_field_stays_a_note():
    t = "## Open\n### L-1 x\n- Status: open\n- Notes:\n  - Status: still a note\n"
    lp = loops.parse(t)["loops"][0]
    assert lp["status"] == "open" and lp["notes"] == ["Status: still a note"]


def test_legacy_free_form_file_is_unformatted_never_an_error():
    p = loops.parse(LEGACY)
    assert p["unformatted"] is True and p["loops"] == []
    for junk in (None, "", "\x00\x01", "### not a loop\n", 123):
        assert loops.parse(junk)["loops"] == []


def test_empty_standard_file_is_formatted_with_zero_loops():
    p = loops.parse("# Open loops: Bot\nReviewed: 2026-11-28\n\n## Open\n\n## Closed\n")
    assert p["unformatted"] is False and p["loops"] == []


# ------------------------------------------------------------------ filters

@pytest.mark.parametrize("waits_on,blocked,ids", [
    ("", "", ["L-12", "L-13", "L-14", "L-15"]),
    ("owner", "", ["L-12"]), ("Casey", "", ["L-12"]), ("owner", "no", ["L-12"]),
    ("owner", "yes", []), ("self", "", ["L-14"]), ("external", "", ["L-13"]),
    ("external:cutshop", "", ["L-13"]), ("external: Other", "", []),
    ("DemoBot", "", ["L-15"]), ("", "yes", ["L-13", "L-15"]), ("", "no", ["L-12", "L-14"]),
])
def test_rollup_filters(waits_on, blocked, ids):
    p = loops.parse(STANDARD, owner="Casey", me="OperatorLab", agents=["DemoBot"])
    got = [lp["id"] for lp in p["loops"] if lp["status"] == "open"
           and loops.matches(lp, waits_on, blocked)]
    assert got == ids


# ------------------------------------------------------------------ the block

def test_block_is_the_announced_text_for_the_owner_owner():
    assert loops.block("Casey") == ANNOUNCED


def test_block_names_the_configured_owner_or_the_owner():
    assert "Casey" not in loops.block("Alex") and "on Alex," in loops.block("Alex")
    assert "(the owner, an agent's" in loops.block("")
    assert "wait on the owner or ask the owner a question" in loops.block("")


def test_block_says_check_your_records_before_asking():
    b = loops.block("Casey")
    assert b.count("\n- ") == 16 and "\u2014" not in b  # 16 since Poke agents (Dec 17); 15 since the Blocked by line (Dec 10; 14 from the live round, Dec 9)
    assert "check your own records first" in b and "you checked your records" in b


def test_block_says_an_unanswered_question_is_asked_again(tmp_path):
    """
    The rule is in the block, and the block before it
    updates in place (its old bullets are all still the standard's)."""
    b = loops.block("Casey")
    assert "his reply did not answer it" in b and "say it is a re-ask" in b
    assert "never assume an answer" in b and "`Unanswered:` loop" in b
    assert "never delete it, and close it when he answers" in b
    old = BLOCK_2026_12_06
    assert old.count("\n- ") == 9 and "re-ask" not in old
    (tmp_path / "CLAUDE.md").write_text("# Mine\n\n" + old + "\n## After\nkeep\n")
    r = handoff.ensure_block_detail(str(tmp_path), b, True)
    assert r["status"] == "updated"
    assert (tmp_path / "CLAUDE.md").read_text() == "# Mine\n\n" + b + "\n## After\nkeep\n"


def test_block_says_questions_go_through_ask_owner():
    b = loops.block("Alex")
    assert "A question for Alex goes through `ask_owner` with what you checked" in b
    assert "the refusal carries Alex's earlier answer, so use it" in b


def test_block_says_mark_a_hard_block():
    b = loops.block("Alex")
    assert "until Alex does something nobody else can do, call `blocked_on_owner`" in b
    assert "never use it for a question you can work around" in b


def test_ensure_block_is_idempotent_and_keeps_existing_text(tmp_path):
    (tmp_path / "CLAUDE.md").write_text("# Bot\nmine")
    assert handoff.ensure_block(tmp_path, loops.block("Casey")) == "added"
    assert handoff.ensure_block(tmp_path, loops.block("Casey")) == "present"
    assert handoff.ensure_rule(tmp_path) == "added"
    assert handoff.ensure_rule(tmp_path) == "present"
    text = (tmp_path / "CLAUDE.md").read_text()
    assert text.startswith("# Bot\nmine\n\n## Open loops (fleet standard)\n")
    assert text.count(loops.RULE_HEADING) == 1 and text.count(handoff.RULE_HEADING) == 1


def test_ensure_standard_rules_creates_both_once(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    assert fleet._ensure_standard_rules(str(tmp_path)) == {"handoff": "created",
                                                           "open_loops": "added",
                                                           "human_files": "added",
                                                           "screen_control": "added",
                                                           "reply_kinds": "added",
                                                           "speak_first": "added",
                                                           "system_asks": "added",
                                                           "other_agents": "added", "projects": "added", "field_notes": "added"}
    assert fleet._ensure_standard_rules(str(tmp_path)) == {"handoff": "present",
                                                           "open_loops": "present",
                                                           "human_files": "present",
                                                           "screen_control": "present",
                                                           "reply_kinds": "present",
                                                           "speak_first": "present",
                                                           "system_asks": "present",
                                                           "other_agents": "present", "projects": "present", "field_notes": "present"}
    text = (tmp_path / "CLAUDE.md").read_text()
    assert text == (handoff.RULE_BLOCK + "\n" + ANNOUNCED + "\n" + humanfiles.block("Casey")
                    + "\n" + screencontrol.block("Casey") + "\n" + replykinds.block("Casey")
                    + "\n" + speakfirst.block("Casey") + "\n" + systemasks.block("Casey")
                    + "\n" + otheragents.block("Casey") + "\n" + projects.block("Casey")
                    + "\n" + fieldnotes.block("Casey"))
    bad = fleet._ensure_standard_rules(str(tmp_path / "gone"))
    assert bad["handoff"].startswith("not added") and bad["open_loops"].startswith("not added")
    assert bad["human_files"].startswith("not added")
    assert bad["screen_control"].startswith("not added")
    assert bad["reply_kinds"].startswith("not added")
    assert bad["speak_first"].startswith("not added")
    assert bad["system_asks"].startswith("not added")
    assert bad["other_agents"].startswith("not added")
    assert bad["projects"].startswith("not added")
    assert bad["field_notes"].startswith("not added")


def test_cli_standard_rules(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    fleet.cmd_standard_rules([str(tmp_path)])
    out = json.loads(capsys.readouterr().out)
    assert out["result"] == {"handoff": "created", "open_loops": "added", "human_files": "added",
                             "screen_control": "added", "reply_kinds": "added",
                             "speak_first": "added", "system_asks": "added",
                             "other_agents": "added", "projects": "added", "field_notes": "added"}


def test_owner_name_setting_order(monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", "  Alex  Q ")
    assert fleet._owner_name() == "Alex Q"
    monkeypatch.delenv("FLEET_OWNER_NAME")
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {"owner_name": "Sam"})
    assert fleet._owner_name() == "Sam"


# ------------------------------------------------------------------ add_note (pure)

def only_inserted(before: str, after: str) -> list:
    """The lines after has that before has not; fails if any line of before changed."""
    added = []
    for op in difflib.ndiff(before.splitlines(), after.splitlines()):
        assert not op.startswith("- "), f"a line changed or went: {op!r}"
        if op.startswith("+ "):
            added.append(op[2:])
    return added


def test_add_note_inserts_one_line_under_that_loop_only():
    line = loops.note_line("2026-11-28", "DemoBot", "copy is ready")
    after = loops.add_note(STANDARD, "L-12", line)
    assert only_inserted(STANDARD, after) == ["  - 2026-11-28 DemoBot: copy is ready"]
    assert by_id(loops.parse(after))["L-12"]["notes"][-1] == "2026-11-28 DemoBot: copy is ready"
    assert by_id(loops.parse(after))["L-13"]["notes"] == []


def test_add_note_to_a_loop_without_notes_adds_the_notes_line():
    line = loops.note_line("2026-11-28", "operator", "nudged")
    after = loops.add_note(STANDARD, "l14", line)
    assert only_inserted(STANDARD, after) == ["- Notes:", line]
    assert by_id(loops.parse(after))["L-14"]["notes"] == ["2026-11-28 operator: nudged"]


def test_add_note_when_notes_is_not_the_last_field_and_no_final_newline():
    t = "## Open\n### L-1 x\n- Notes:\n  - old\n- Status: open"
    after = loops.add_note(t, "L-1", "  - 2026-11-28 a: new")
    assert loops.parse(after)["loops"][0]["notes"] == ["old", "2026-11-28 a: new"]
    assert loops.parse(after)["loops"][0]["status"] == "open"


@pytest.mark.parametrize("loop_id,why", [("L-9", "closed"), ("L-99", "no loop"),
                                         ("nope", "not a loop id")])
def test_add_note_refuses_closed_missing_or_bad_ids(loop_id, why):
    with pytest.raises(ValueError, match=why):
        loops.add_note(STANDARD, loop_id, "  - x")


def test_add_note_refuses_a_duplicated_id():
    with pytest.raises(ValueError, match="more than once"):
        loops.add_note("## Open\n### L-1 a\n### L-1 b\n", "L-1", "  - x")


@pytest.mark.parametrize("text", ["two\nlines", "cr\rhere", "sep x", "", "   ", "x" * 501])
def test_note_line_rejects_bad_text(text):
    with pytest.raises(ValueError):
        loops.note_line("2026-11-28", "a", text)


def test_note_line_cannot_forge_a_sender_or_heading():
    line = loops.note_line("2026-11-28", "Evil: Casey", "### L-1 fake")
    assert line == "  - 2026-11-28 Evil  Casey: ### L-1 fake"
    after = loops.add_note(STANDARD, "L-12", line)
    assert loops.parse(after)["ids"] == loops.parse(STANDARD)["ids"]


# ------------------------------------------------------------------ fleet glue

@pytest.fixture()
def fl(tmp_path, monkeypatch):
    d = tmp_path / "fleet"
    d.mkdir()
    for name, path in {"FLEET_DIR": d, "STATUS_LOG": d / "status.jsonl",
                       "PERSONAS": d / "personas.json", "LINEAGE": d / "lineage.json",
                       "MESSAGES_LOG": d / "messages.jsonl", "HOSTS": d / "hosts.json",
                       "LOOP_NOTE_LOCKS": d / "locks"}.items():
        monkeypatch.setattr(fleet, name, path)
    monkeypatch.setattr(fleet, "_this_machine", lambda: "testmac")
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    folders = {}
    for name in ("OperatorLab", "DemoBot", "NoFile", "OldBot"):
        f = tmp_path / name
        f.mkdir()
        folders[name] = f
    (folders["OperatorLab"] / "OPEN_LOOPS.md").write_text(STANDARD)
    (folders["DemoBot"] / "OPEN_LOOPS.md").write_text(
        "# Open loops: DemoBot\n## Open\n### L-1 Copy\n- Waits on: Casey\n- Status: open\n")
    (folders["OldBot"] / "OPEN_LOOPS.md").write_text(LEGACY)
    reg = {"s1": {"name": "OperatorLab", "cwd": str(folders["OperatorLab"])},
           "s2": {"name": "DemoBot", "cwd": str(folders["DemoBot"])},
           "s3": {"name": "NoFile", "cwd": str(folders["NoFile"])},
           "s4": {"name": "OldBot", "cwd": str(folders["OldBot"])},
           "s5": {"name": "DemoBot-twin", "cwd": str(folders["DemoBot"])}}
    (d / "personas.json").write_text(json.dumps(reg))
    fleet._folders = folders
    return fleet


def test_rollup_local_counts_missing_and_unformatted(fl):
    r = fl._loops_rollup_local()
    assert r["missing"] == ["NoFile"] and r["unformatted"] == ["OldBot"]
    assert r["agents"] == {"DemoBot": {"open": 1, "matching": 1, "deferred": 0, "overdue": 0},
                           "OperatorLab": {"open": 4, "matching": 4, "deferred": 0,
                                           "overdue": 0}}
    refs = [lp["ref"] for lp in r["loops"]]
    assert refs.count("DemoBot/L-1") == 1  # a shared folder is read once
    assert all(lp["machine"] == "testmac" for lp in r["loops"])
    row = next(lp for lp in r["loops"] if lp["ref"] == "OperatorLab/L-13")  # a small row
    assert row == {"ref": "OperatorLab/L-13", "machine": "testmac", "title": "Board order",
                   "waits_on": "external: CUTSHOP", "since": "2026-11-27",
                   "closes_when": "boards ship",
                   "blocked_by": "external: Miles (reply on wiring day)",
                   "fresh": {"touched": "2026-11-27", "confirmed": "", "parked": False,
                             "parked_on": "", "covered_by": None}}
    owner_now = fl._loops_rollup_local("owner", "no")
    assert sorted(lp["ref"] for lp in owner_now["loops"]) == ["DemoBot/L-1",
                                                              "OperatorLab/L-12"]
    # DemoBot is a known agent here, so L-15's Blocked by: Casey reads as the owner
    assert [lp["ref"] for lp in fl._loops_rollup_local("DemoBot")["loops"]] == \
        ["OperatorLab/L-15"]


def test_rollup_merges_other_macs_and_lists_the_unreachable(fl, monkeypatch):
    (fl.HOSTS).write_text(json.dumps({"othermac": {"ssh": "o"}, "downmac": {"ssh": "d"}}))
    seen = []

    def fake_remote(entry, args, timeout=30, cached=True):
        seen.append(args)
        if entry["ssh"] == "d":
            return {"error": "could not reach d", "offline": True}
        return {"machine": "othermac", "agents": {"HouseKit": {"open": 2, "matching": 1}},
                "missing": ["X"], "unformatted": [], "loops": [
                    {"ref": "HouseKit/L-2", "agent": "HouseKit", "machine": "othermac"}]}
    monkeypatch.setattr(fl, "_remote", fake_remote)
    r = fl._loops_rollup("owner", "no", "all")
    assert "HouseKit/L-2" in [lp["ref"] for lp in r["loops"]]
    assert r["summary"]["HouseKit@othermac"] == {"open": 2, "matching": 1}
    assert "X@othermac" in r["missing"] and "NoFile@testmac" in r["missing"]
    assert list(r["unreachable"]) == ["downmac"] and r["owner"] == "Casey"
    assert r["total"] == len(r["loops"])
    a = seen[0]
    assert a[:4] == ["loops", "all", "--machine", "local"] and a[a.index("--owner") + 1] == "Casey"
    assert a[a.index("--waits-on") + 1] == "owner" and a[a.index("--blocked") + 1] == "no"
    assert fl._loops_rollup(machine="nowhere")["error"].startswith("unknown machine")


def _stale_part(machine, homes=None):
    """redmac's answer on Dec 15: the Dec 12 copy of OperatorLab's file, on older code."""
    p = {"machine": machine, "agents": {"OperatorLab": {"open": 2, "matching": 2}},
         "missing": [], "unformatted": [], "loops": [
             {"ref": "OperatorLab/L-200", "machine": machine, "since": "2026-12-11"},
             {"ref": "OperatorLab/L-257", "machine": machine, "since": "2026-12-12"}],
         "closed_recent": [{"ref": "OperatorLab/L-150", "agent": "OperatorLab", "machine": machine,
                            "closed_on": "2026-12-11"}],
         "graph": {"agents": {"operatorlab": machine}, "names": {"operatorlab": "OperatorLab"},
                   "open": {"operatorlab/L-200": [], "operatorlab/L-257": []}, "someday": [],
                   "alias": {}}}
    if homes is not None:
        p["homes"] = homes
    return p


def test_rollup_reads_a_moved_agent_only_at_its_home(fl, monkeypatch):
    """The loop trust audit (Dec 15): OperatorLab moved redmac -> goldmac, redmac kept a
    persona on its old folder, and its Dec 12 copy counted as a live agent in his round."""
    (fl.HOSTS).write_text(json.dumps({"redmac": {"ssh": "l"}}))
    reg = json.loads(fl.PERSONAS.read_text())
    reg["s1"]["moved_from"] = {"machine": "redmac", "cwd": "/old", "at": 1}
    fl.PERSONAS.write_text(json.dumps(reg))
    monkeypatch.setattr(fl, "_live_claude_sessions", lambda: {"s1": {}})
    monkeypatch.setattr(fl, "_remote", lambda e, a, t=30, cached=True: _stale_part("redmac"))
    logged = []
    monkeypatch.setattr(fl, "_loop_gate_log", logged.append)
    r = fl._loops_rollup("", "", "all", "all", cap=0, keep_graph=True)
    assert not [x for x in r["loops"] if x["machine"] == "redmac"]
    assert "OperatorLab@redmac" not in r["summary"] and "OperatorLab@testmac" in r["summary"]
    assert r["stale_copies"] == ["OperatorLab@redmac (home testmac: its session is live on "
                                 "testmac)"]
    assert "operatorlab/L-200" not in r["graph"]["open"]  # a closed loop is not reopened
    assert r["graph"]["agents"]["operatorlab"] == "testmac"
    o = fl._loops_rollup("owner", "", "all", "all", cap=0)
    assert not [x for x in o.get("closed_recent") or [] if x.get("machine") == "redmac"]
    # logged once, and again only when its home changes
    assert [x["event"] for x in logged] == ["loop-stale-copy"]
    assert logged[0]["copy_on"] == "redmac" and logged[0]["home"] == "testmac"
    # one Mac asked by name still answers for itself
    assert fl._loops_rollup(machine="redmac")["total"] == 2


def test_stale_copies_rule_is_general_and_fails_safe():
    here = {"machine": "goldmac", "agents": {"OperatorLab": {}, "DemoBot": {}}, "loops": []}
    # no live facts anywhere: the move record decides (goldmac says it came from redmac)
    moved = dict(here, homes={"OperatorLab": {"moved_from": "redmac"}})
    s = fleet._loops_stale_copies([moved, _stale_part("redmac")])
    assert [(x["agent"], x["machine"], x["home"]) for x in s] == \
        [("OperatorLab", "redmac", "goldmac")]
    # live wins over the move record: it went back and runs on redmac now
    back = _stale_part("redmac", homes={"OperatorLab": {"live": True}})
    s = fleet._loops_stale_copies([moved, back])
    assert [(x["machine"], x["home"]) for x in s] == [("goldmac", "redmac")]
    # undecided (no move record, nothing live, or both live): every copy is kept
    assert fleet._loops_stale_copies([here, _stale_part("redmac")]) == []
    both = [dict(here, homes={"OperatorLab": {"live": True}}),
            _stale_part("redmac", homes={"OperatorLab": {"live": True}})]
    assert fleet._loops_stale_copies(both) == []
    # a retired copy that only lists the agent as missing is dropped too
    gone = {"machine": "oldmac", "agents": {}, "missing": ["OperatorLab"], "loops": []}
    s = fleet._loops_stale_copies([dict(here, homes={"OperatorLab": {"live": True}}), gone])
    assert [(x["machine"], x["home"]) for x in s] == [("oldmac", "goldmac")]
    assert fleet._loops_drop_copy(gone, "OperatorLab")["missing"] == []


def test_rollup_caps_rows_oldest_first(fl, monkeypatch):
    monkeypatch.setattr(fl, "LOOPS_ROLLUP_MAX", 2)
    r = fl._loops_rollup(machine="local")
    assert r["total"] == 5 and r["more"] == 3 and len(r["loops"]) == 2 and r["hint"]
    assert [lp["since"] for lp in r["loops"]] == ["", "2026-11-25"]  # DemoBot/L-1 has none


def test_agent_loops_local(fl):
    r = fl._agent_loops_local("operatorlab")
    assert r["file"] == "ok" and r["open"] == 4 and len(r["loops"]) == 4
    assert r["loops"][0]["ref"] == "OperatorLab/L-12" and r["loops"][0]["notes"]
    assert len(fl._agent_loops_local("s1", include_closed=True)["loops"]) == 5
    assert fl._agent_loops_local("NoFile")["file"] == "missing"
    assert fl._agent_loops_local("OldBot")["file"] == "unformatted"
    assert "error" in fl._agent_loops_local("ghost")


VERIFIED = {"trust": "verified", "session_id": "s2", "name": "DemoBot", "machine": "testmac"}


def test_loop_note_adds_one_stamped_line_and_logs_it(fl):
    p = fl._folders["OperatorLab"] / "OPEN_LOOPS.md"
    r = fl._loop_note_local("OperatorLab", "L-12", "copy is ready", VERIFIED)
    assert r["ok"] and r["loop"] == "OperatorLab/L-12"
    added = only_inserted(STANDARD, p.read_text())
    assert len(added) == 1 and added[0].endswith(" DemoBot: copy is ready")
    assert added[0].startswith("  - 20")
    row = json.loads(fl.MESSAGES_LOG.read_text().splitlines()[-1])
    assert row["kind"] == "loop-note" and row["outcome"] == "added" and row["sender"] == "DemoBot"
    assert "copy is ready" not in json.dumps(row)  # the text stays in the file


def test_loop_note_unverified_sender_is_marked(fl):
    who = {"trust": "unverified", "claimed": "Casey", "machine": "testmac"}
    fl._loop_note_local("OperatorLab", "L-12", "hello", who)
    text = (fl._folders["OperatorLab"] / "OPEN_LOOPS.md").read_text()
    assert ": hello" in text and "Casey (unverified): hello" in text


@pytest.mark.parametrize("loop_id,text,why", [
    ("L-9", "x", "closed"), ("L-77", "x", "no loop"), ("L-12", "a\nb", "line breaks")])
def test_loop_note_refusals_leave_the_file_alone(fl, loop_id, text, why):
    p = fl._folders["OperatorLab"] / "OPEN_LOOPS.md"
    r = fl._loop_note_local("OperatorLab", loop_id, text, VERIFIED)
    assert not r["ok"] and why in r["error"] and p.read_text() == STANDARD
    assert not list(p.parent.glob(".OPEN_LOOPS.md.*"))  # no temp file left
    assert not fl._loop_note_local("NoFile", "L-1", "x", VERIFIED)["ok"]
    assert not fl._loop_note_local("ghost", "L-1", "x", VERIFIED)["ok"]


def test_loop_note_concurrent_writers_all_land(fl):
    p = fl._folders["OperatorLab"] / "OPEN_LOOPS.md"
    results = []

    def one(i):
        results.append(fl._loop_note_local("OperatorLab", "L-13", f"note {i}", VERIFIED))
    ts = [threading.Thread(target=one, args=(i,)) for i in range(12)]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    assert all(r["ok"] for r in results)
    notes = by_id(loops.parse(p.read_text()))["L-13"]["notes"]
    assert sorted(n.split(": ", 1)[1] for n in notes) == sorted(f"note {i}" for i in range(12))
    assert len(only_inserted(STANDARD, p.read_text())) == 12


def test_loop_note_retries_when_the_owner_edits_mid_write(fl, monkeypatch):
    p = fl._folders["OperatorLab"] / "OPEN_LOOPS.md"
    real_add = loops.add_note
    calls = []

    def racing_add(text, loop_id, line):
        calls.append(1)
        if len(calls) == 1:  # the owner saves an edit while the note is being prepared
            p.write_text(text.replace("Reviewed: 2026-11-28 6:00 PM", "Reviewed: later"))
        return real_add(text, loop_id, line)
    monkeypatch.setattr(loops, "add_note", racing_add)
    assert fl._loop_note_local("OperatorLab", "L-12", "after the edit", VERIFIED)["ok"]
    text = p.read_text()
    assert "Reviewed: later" in text and ": after the edit" in text and len(calls) == 2


def test_loop_note_keeps_a_symlinked_file_a_symlink(fl, tmp_path):
    real = tmp_path / "elsewhere.md"
    real.write_text(STANDARD)
    link = fl._folders["NoFile"] / "OPEN_LOOPS.md"
    link.symlink_to(real)
    assert fl._loop_note_local("NoFile", "L-12", "via link", VERIFIED)["ok"]
    assert link.is_symlink() and ": via link" in real.read_text()


def test_cli_loops_and_loop_note(fl, capsys, monkeypatch):
    monkeypatch.delenv("SSH_CONNECTION", raising=False)
    monkeypatch.setattr(fl, "_session_of_process", lambda: None)
    fl.cmd_loops(["all", "--machine", "local", "--waits-on", "owner", "--blocked", "no"])
    out = json.loads(capsys.readouterr().out)
    assert sorted(lp["ref"] for lp in out["loops"]) == ["DemoBot/L-1", "OperatorLab/L-12"]
    fl.cmd_loops(["DemoBot", "--owner", "Casey"])
    assert json.loads(capsys.readouterr().out)["open"] == 1
    fl.cmd_loop_note(["DemoBot", "L-1", "from the terminal", "Casey"])
    r = json.loads(capsys.readouterr().out)
    assert r["ok"] and "Casey (unverified): from the terminal" in r["note"]



# ------------------------------------------------------------------ defer and due

TODAY = "2026-11-28"

DEFER = """# Open loops: OperatorLab
## Open

### L-1 Future
- Waits on: Casey
- Since: 2026-11-20
- Closes when: he decides
- Deferred until: 2026-12-05 (by Casey, 2026-11-28; after the trip)
- Due: 2026-12-10
- Status: open

### L-2 Came back today
- Waits on: Casey
- Closes when: x
- deferred UNTIL :   2026-11-28   by OperatorLab, 2026-11-20; parts
- Status: open

### L-3 No date
- Waits on: Casey
- Deferred until: someday (by Casey, 2026-11-28)
- Due: 2026-11-27
- Status: open

### L-4 Overdue and bad date
- Waits on: self
- Deferred until: 2026-02-30
- Due: 2026-11-01
- Status: open
- Notes:
  - Deferred until: 2027-01-01 this is a note, not a field

## Closed

### L-5 Closed past due
- Waits on: self
- Due: 2026-11-01
- Status: closed 2026-11-02 by OperatorLab
"""


def test_deferred_and_due_fields():
    L = by_id(loops.parse(DEFER, owner="Casey", today=TODAY))
    a = L["L-1"]
    assert (a["deferred_until"], a["deferred_by"], a["deferred_on"], a["deferred_reason"]) == \
        ("2026-12-05", "Casey", "2026-11-28", "after the trip")
    assert a["deferred"] and not a["deferral_ended"] and not a["deferred_invalid"]
    assert a["due"] == "2026-12-10" and not a["overdue"]
    b = L["L-2"]  # no brackets, odd case and spacing; its day has come
    assert (b["deferred_until"], b["deferred_by"], b["deferred_on"], b["deferred_reason"]) == \
        ("2026-11-28", "OperatorLab", "2026-11-20", "parts")
    assert not b["deferred"] and b["deferral_ended"]
    c = L["L-3"]  # no real date: kept raw, not deferred, flagged
    assert c["deferred_invalid"] and not c["deferred"] and c["deferred_until"] == ""
    assert c["deferred_raw"] == "someday (by Casey, 2026-11-28)"
    assert c["due"] == "2026-11-27" and c["overdue"]
    d = L["L-4"]
    assert d["deferred_invalid"] and not d["deferred"] and d["overdue"]
    assert d["notes"] == ["Deferred until: 2027-01-01 this is a note, not a field"]
    assert not L["L-5"]["overdue"]  # closed loops are never overdue
    assert not by_id(loops.parse(STANDARD, today=TODAY))["L-12"]["deferred"]


def test_deferred_uses_the_given_local_day():
    assert by_id(loops.parse(DEFER, today="2026-12-05"))["L-1"]["deferral_ended"]
    assert by_id(loops.parse(DEFER, today="2026-12-04"))["L-1"]["deferred"]
    assert by_id(loops.parse(DEFER, today="2026-12-11"))["L-1"]["overdue"]


def test_two_question_lines_are_flagged_with_the_fix():
    # Dec 7: FitBot L-22 carried two different Question lines.
    text = ("## Open\n\n### L-22 Health events on the site\n- Waits on: Casey\n"
            "- Question: Put the health events on the site?\n- Closes when: he says\n"
            "- Question: Which events go on the health page?\n- Status: open\n- Notes:\n"
            "  - 2026-12-06 FitBot: Question: an old one, in a note\n\n"
            "### L-23 One\n- Waits on: Casey\n- Question: Yes?\n- Status: open\n")
    L = by_id(loops.parse(text, owner="Casey"))
    assert L["L-22"]["question_count"] == 2 and L["L-22"]["question"] == "Which events go on the health page?"
    assert L["L-22"]["problems"] == ["L-22 has 2 Question: lines; keep one, the one sentence he can "
                                     "answer cold, and delete the others."]
    assert L["L-23"]["question_count"] == 1 and L["L-23"]["problems"] == []
    v = loops.confirm_value("FitBot", "2026-12-07", "my notes")
    with pytest.raises(ValueError, match="2 Question: lines; keep one"):
        loops.set_confirmed(text, "L-22", v)
    assert "- Confirmed: 2026-12-07" in loops.set_confirmed(text, "L-23", v)


def test_a_deferral_comes_due_at_4_am_not_midnight(monkeypatch):
    # Dec 7: sketch2cnc L-47 came due at 12:00 AM and was read to him at 12:08 AM.
    import time as _t
    at = lambda *hm: _t.mktime((2026, 12, 5) + hm + (0, 0, -1))  # noqa: E731
    assert loops.loop_day(at(0, 8, 0)).isoformat() == "2026-12-04"
    assert loops.loop_day(at(3, 59, 59)).isoformat() == "2026-12-04"
    assert loops.loop_day(at(4, 0, 0)).isoformat() == "2026-12-05"
    clock = {"t": at(0, 8, 0)}
    monkeypatch.setattr(loops.time, "time", lambda: clock["t"])
    assert by_id(loops.parse(DEFER))["L-1"]["deferred"]  # 12:08 AM: still put off
    assert loops.deferral_value("2026-12-04", "Casey", "2026-12-04")  # still "today"
    clock["t"] = at(4, 0, 1)
    assert by_id(loops.parse(DEFER))["L-1"]["deferral_ended"]  # the morning: back
    with pytest.raises(ValueError):
        loops.deferral_value("2026-12-04", "Casey", "2026-12-04")


@pytest.mark.parametrize("deferred,ids", [
    ("no", ["L-2", "L-3", "L-4"]), ("", ["L-1", "L-2", "L-3", "L-4"]),
    ("all", ["L-1", "L-2", "L-3", "L-4"]), ("yes", ["L-1"])])
def test_deferred_filter(deferred, ids):
    p = loops.parse(DEFER, owner="Casey", today=TODAY)
    got = [lp["id"] for lp in p["loops"] if lp["status"] == "open"
           and loops.matches(lp, "", "", deferred)]
    assert got == ids


def test_deferral_value_stamps_and_refuses():
    assert loops.deferral_value("2026-12-05", "OperatorLab", TODAY, "after the trip",
                                today=TODAY) == "2026-12-05 (by OperatorLab, 2026-11-28; after the trip)"
    assert loops.deferral_value("2026-11-28", "DemoBot (unverified)", TODAY, "", today=TODAY) \
        == "2026-11-28 (by DemoBot unverified, 2026-11-28)"
    for until, by, reason, why in [("2026-11-27", "a", "", "past"), ("12/05/2026", "a", "", "YYYY"),
                                   ("2026-02-30", "a", "", "real date"), ("", "a", "", "YYYY"),
                                   ("2026-12-05\n", "a", "", "line"), ("2026-12-05", "a", "x\ny", "line"),
                                   ("2026-12-05", "a\rb", "", "line"),
                                   ("2026-12-05", "a", "x" * 201, "200")]:
        with pytest.raises(ValueError, match=why):
            loops.deferral_value(until, by, TODAY, reason, today=TODAY)


def changed_lines(before: str, after: str) -> tuple:
    """(removed, added) lines between two texts."""
    rem, add = [], []
    for op in difflib.ndiff(before.splitlines(keepends=True), after.splitlines(keepends=True)):
        if op.startswith("- "):
            rem.append(op[2:])
        elif op.startswith("+ "):
            add.append(op[2:])
    return rem, add


def test_set_deferral_adds_after_closes_when_replaces_and_removes_byte_for_byte():
    v = "2026-12-05 (by OperatorLab, 2026-11-28; after the trip)"
    after = loops.set_deferral(STANDARD, "L-12", v)
    assert changed_lines(STANDARD, after) == ([], [f"- Deferred until: {v}\n"])
    lines = after.splitlines()
    assert lines[lines.index(f"- Deferred until: {v}") - 1].startswith("- Closes when:")
    assert by_id(loops.parse(after, today=TODAY))["L-12"]["deferred"]
    v2 = "2026-12-20 (by Casey, 2026-11-28)"
    again = loops.set_deferral(after, "L-12", v2)
    assert changed_lines(after, again) == ([f"- Deferred until: {v}\n"],
                                           [f"- Deferred until: {v2}\n"])
    gone = loops.set_deferral(again, "L-12", "")
    assert gone.encode() == STANDARD.encode()
    assert loops.set_deferral(STANDARD, "L-12", None) == STANDARD  # nothing to remove


def test_set_deferral_keeps_bytes_around_crlf_and_no_final_newline():
    t = "## Open\r\n### L-1 x\r\n* Waits on: self\r\n* Closes when: y\r\n* Status: open\r\n"
    after = loops.set_deferral(t, "L-1", "2026-12-05 (by a, 2026-11-28)")
    assert after == t.replace("* Closes when: y\r\n",
                              "* Closes when: y\r\n* Deferred until: 2026-12-05 (by a, 2026-11-28)\r\n")
    assert loops.set_deferral(after, "L-1", "") == t
    t2 = "## Open\n### L-1 x\n- Waits on: self"
    a2 = loops.set_deferral(t2, "L-1", "2026-12-05 (by a, 2026-11-28)")
    assert a2 == t2 + "\n- Deferred until: 2026-12-05 (by a, 2026-11-28)\n"
    t3 = "## Open\n### L-1 bare\n"
    assert loops.set_deferral(t3, "L-1", "2026-12-05 (by a, 2026-11-28)") == \
        t3 + "- Deferred until: 2026-12-05 (by a, 2026-11-28)\n"


def test_set_deferral_ignores_a_note_that_looks_like_a_deferral():
    t = DEFER
    after = loops.set_deferral(t, "L-4", "")  # its field line goes, the note stays
    rem, add = changed_lines(t, after)
    assert rem == ["- Deferred until: 2026-02-30\n"] and add == []
    assert "  - Deferred until: 2027-01-01 this is a note, not a field" in after


@pytest.mark.parametrize("loop_id,why", [("L-9", "closed"), ("L-99", "no loop"),
                                         ("x", "not a loop id")])
def test_set_deferral_refuses(loop_id, why):
    with pytest.raises(ValueError, match=why):
        loops.set_deferral(STANDARD, loop_id, "2026-12-05 (by a, 2026-11-28)")


def test_set_deferral_refuses_two_deferred_lines_and_line_breaks():
    t = "## Open\n### L-1 x\n- Deferred until: 2026-12-01\n- Deferred until: 2026-12-02\n"
    with pytest.raises(ValueError, match="more than one"):
        loops.set_deferral(t, "L-1", "")
    with pytest.raises(ValueError, match="line breaks"):
        loops.set_deferral(STANDARD, "L-12", "2026-12-05\n### L-99 forged")


def test_loop_defer_local_sets_stamps_logs_and_undoes_byte_for_byte(fl, monkeypatch):
    p = fl._folders["OperatorLab"] / "OPEN_LOOPS.md"
    before = p.read_bytes()
    today = fl.time.strftime("%Y-%m-%d")
    r = fl._loop_defer_local("OperatorLab", "L-13", "2099-01-02", "waiting on parts", VERIFIED)
    assert r["ok"] and r["changed"] and r["loop"] == "OperatorLab/L-13"
    want = f"- Deferred until: 2099-01-02 (by DemoBot, {today}; waiting on parts)\n"
    assert changed_lines(before.decode(), p.read_text()) == ([], [want])
    row = json.loads(fl.MESSAGES_LOG.read_text().splitlines()[-1])
    assert (row["kind"], row["outcome"], row["until"]) == ("loop-defer", "set", "2099-01-02")
    assert "waiting on parts" not in json.dumps(row)
    lp = by_id(loops.parse(p.read_text()))["L-13"]
    assert lp["deferred"] and lp["deferred_by"] == "DemoBot"
    r = fl._loop_defer_local("OperatorLab", "L-13", "", "", VERIFIED)
    assert r["ok"] and r["note"] == "removed" and p.read_bytes() == before
    r = fl._loop_defer_local("OperatorLab", "L-13", "none", "", VERIFIED)
    assert r["ok"] and not r["changed"] and r["note"] == "no deferral to remove"


def test_loop_defer_unverified_sender_is_marked(fl):
    who = {"trust": "unverified", "claimed": "Casey", "machine": "testmac"}
    assert fl._loop_defer_local("OperatorLab", "L-12", "2099-01-02", "", who)["ok"]
    assert "(by Casey unverified, " in (fl._folders["OperatorLab"] / "OPEN_LOOPS.md").read_text()


@pytest.mark.parametrize("loop_id,until,reason,why", [
    ("L-9", "2099-01-02", "", "closed"), ("L-77", "2099-01-02", "", "no loop"),
    ("L-12", "2000-01-01", "", "has started"), ("L-12", "next friday", "", "could mean"),
    ("L-12", "2099-01-02", "a\nb", "line breaks")])
def test_loop_defer_refusals_leave_the_file_alone(fl, loop_id, until, reason, why):
    p = fl._folders["OperatorLab"] / "OPEN_LOOPS.md"
    r = fl._loop_defer_local("OperatorLab", loop_id, until, reason, VERIFIED)
    assert not r["ok"] and why in r["error"] and p.read_text() == STANDARD
    assert not list(p.parent.glob(".OPEN_LOOPS.md.*"))
    assert not fl._loop_defer_local("NoFile", "L-1", "2099-01-02", "", VERIFIED)["ok"]
    assert not fl._loop_defer_local("ghost", "L-1", "2099-01-02", "", VERIFIED)["ok"]


def test_rollup_hides_deferred_by_default_and_counts(fl, monkeypatch):
    p = fl._folders["OperatorLab"] / "OPEN_LOOPS.md"
    p.write_text(STANDARD.replace(
        "- Closes when: he picks one of the three options\n",
        "- Closes when: he picks one of the three options\n"
        "- Deferred until: 2099-01-02 (by Casey, 2026-11-28; later)\n").replace(
        "- Closes when: green\n", "- Closes when: green\n- Deferred until: 2000-01-01\n"
        "- Due: 2000-01-02\n"))
    r = fl._loops_rollup(machine="local")
    refs = [lp["ref"] for lp in r["loops"]]
    assert "OperatorLab/L-12" not in refs and "OperatorLab/L-14" in refs
    assert r["filters"]["deferred"] == "no" and r["deferred"] == 1 and r["overdue"] == 1
    assert r["summary"]["OperatorLab@testmac"] == {"open": 4, "matching": 3, "deferred": 1,
                                                   "overdue": 1}
    back = next(lp for lp in r["loops"] if lp["ref"] == "OperatorLab/L-14")
    assert back["deferral_ended"] and back["overdue"] and back["due"] == "2000-01-02"
    assert back["deferred_until"] == "2000-01-01"
    assert [lp["ref"] for lp in fl._loops_rollup(machine="local", deferred="yes")["loops"]] \
        == ["OperatorLab/L-12"]
    assert fl._loops_rollup(machine="local", deferred="all")["total"] == 5
    owner_now = fl._loops_rollup("owner", "no", "local")
    assert [lp["ref"] for lp in owner_now["loops"]] == ["DemoBot/L-1"]
    assert "error" in fl._loops_rollup(machine="local", deferred="maybe")
    seen = []
    (fl.HOSTS).write_text(json.dumps({"othermac": {"ssh": "o"}}))
    monkeypatch.setattr(fl, "_remote", lambda e, a, t=30, cached=True: seen.append(a) or
                        {"machine": "othermac", "agents": {"X": {"open": 1, "matching": 0,
                                                                 "deferred": 1, "overdue": 0}},
                         "loops": []})
    r = fl._loops_rollup("owner", "no", "all", "all")
    assert seen[0][seen[0].index("--deferred") + 1] == "all" and r["deferred"] == 2


def test_agent_loops_shows_deferral_fields(fl):
    fl._loop_defer_local("OperatorLab", "L-12", "2099-01-02", "later", VERIFIED)
    lp = fl._agent_loops_local("OperatorLab")["loops"][0]
    assert lp["deferred"] and lp["deferred_until"] == "2099-01-02" and lp["deferred_reason"] == "later"
    assert lp["due"] == "" and lp["overdue"] is False


def test_cli_loop_defer_and_loops_deferred(fl, capsys, monkeypatch):
    monkeypatch.delenv("SSH_CONNECTION", raising=False)
    monkeypatch.setattr(fl, "_session_of_process", lambda: None)
    fl.cmd_loop_defer(["DemoBot", "L-1", "2099-01-02", "--reason", "after launch", "Casey"])
    r = json.loads(capsys.readouterr().out)
    assert r["ok"] and "(by Casey unverified, " in r["line"] and "; after launch)" in r["line"]
    fl.cmd_loops(["all", "--machine", "local", "--waits-on", "owner"])
    assert [lp["ref"] for lp in json.loads(capsys.readouterr().out)["loops"]] == \
        ["OperatorLab/L-12"]
    fl.cmd_loops(["all", "--machine", "local", "--waits-on", "owner", "--deferred", "yes"])
    assert [lp["ref"] for lp in json.loads(capsys.readouterr().out)["loops"]] == ["DemoBot/L-1"]
    fl.cmd_loop_defer(["DemoBot", "L-1", "none"])
    assert json.loads(capsys.readouterr().out)["note"] == "removed"


# ------------------------------------------------------------------ the inserter updates

ASK_BULLET = ANNOUNCED.split("\n- A question for Casey goes through")[1].split("\n- ")[0]
QUESTION_BULLET = ANNOUNCED.split("\n- Each open loop that waits on Casey")[1].split("\n- ")[0].rstrip("\n")  # the last bullet
# The two bullets as they read before Dec 10, about 12:30 PM (age hid a stale loop; "nothing" was free).
FRESH_2026_12_10 = '- A loop that waits on Casey reaches him only while it is fresh: a dated note, a `Confirmed:` line or its `Since:` within the last 3 days, no parking note without a `Deferred until:` date, and no newer loop of yours on the same subject. Otherwise it is held and the fleet asks you, not him, at most once a day: recheck your records, then call `loop_confirm` if it still waits on Casey (it writes `- Confirmed: YYYY-MM-DD (by <your name>; checked: <what you checked>)` just before `Status:`; the same line written by hand counts too), close it if it is done, delegated or answered, give it a `Deferred until:` date if he parked it, or merge or close one of two loops on the same subject (a wrong same-subject pairing: confirm it, and it is not held for that again within the 3 days). A message from Casey `[loop L-<n>] No longer relevant` means close that loop or correct who it waits on, then recheck every other loop of yours that waits on him.'
PREPARE_2026_12_10 = '- A fleet message that starts `[lightning round: prepare]` means Casey has just started Lightning round: follow it at once. Recheck the loops it names, close what is settled, then call `round_ready` with one short opening in your own words for the most important thing you need from him that he can settle where he is now (the message says where; never something that needs him elsewhere) (or `round_ready(nothing=true)`), reply with `[quiet]` alone on its line and `Opening ready.` under it (never the opening again), and stop. His answer comes as an ordinary message whose app note quotes your opening: talk with him live.'
# Before Dec 10, about 2 PM: a Blocked by line hid a loop for good, never rechecked.
BLOCKED_BULLET_2026_12_10 = "- A `Blocked by:` line keeps"
# Before Dec 15, 2026, about 1 PM: the prepare reply was not yet "nothing else" (fb-20261215-102911-67b6).
POKE_LINE = "- A fleet message that starts `[poke: what do you need]`" + ANNOUNCED.split("`[poke: what do you need]`")[1].split("\n")[0] + "\n"
ANNOUNCED_2026_12_16 = ANNOUNCED.replace(POKE_LINE, "")  # before Poke agents (Dec 17)
ANNOUNCED_2026_12_15 = ANNOUNCED_2026_12_16.replace('Then your whole reply is `[quiet]` alone on its line and `Opening ready.` under it and nothing else (never the opening again, nothing after it), and stop. Anything you still have to say to him goes into your next opening or a normal reply on his next turn; if a message of his own reaches you during that turn, answer it instead as an ordinary reply with its kind marker. His answer', 'Reply with `[quiet]` alone on its line and `Opening ready.` under it (never the opening again), and stop. His answer')
ANNOUNCED_2026_12_10_NOON = "".join(ln for ln in ANNOUNCED_2026_12_15.splitlines(keepends=True)
                                    if not ln.startswith(BLOCKED_BULLET_2026_12_10))
BLOCK_2026_12_10 = ANNOUNCED_2026_12_10_NOON.replace('- A loop that waits on Casey stays in his count and his round however old it is: age never hides it, and nothing is closed for its age. When it has no dated note, `Confirmed:` line or `Since:` within the last 3 days, the fleet asks you, not him, at most once a day, to recheck it: recheck your records, then call `loop_confirm` if it still waits on Casey (it writes `- Confirmed: YYYY-MM-DD (by <your name>; checked: <what you checked>)` just before `Status:`; the same line written by hand counts too), close it if it is done, delegated or answered, or give it a `Deferred until:` date if he put it off. A loop with a parking note but no `Deferred until:` date, or an older loop of yours on the same subject as a newer one, is held out of his round until you fix it: give it a date, or merge or close one of the two (a wrong same-subject pairing: confirm it, and it is not held for that again within the 3 days). A message from Casey `[loop L-<n>] No longer relevant` means close that loop or correct who it waits on, then recheck every other loop of yours that waits on him.', FRESH_2026_12_10).replace(
    '- A fleet message that starts `[lightning round: prepare]` means Casey has just started Lightning round: follow it at once. Every loop it names counts on his number until you settle it. Recheck them, close what is settled, then call `round_ready` with one short opening in your own words for the most important thing you need from him that he can settle where he is now (the message says where; never something that needs him elsewhere), leading with a loop marked old. `round_ready(nothing=true)` is only for when none of your loops still counts (each closed, put off with `loop_defer` to a real date and a reason, someday only if he said so, or waiting on someone else); the fleet refuses it otherwise. Reply with `[quiet]` alone on its line and `Opening ready.` under it (never the opening again), and stop. His answer comes as an ordinary message whose app note quotes your opening: talk with him live.', PREPARE_2026_12_10)
BLOCK_2026_12_09 = "".join(ln for ln in BLOCK_2026_12_10.splitlines(keepends=True)  # before the live round (L-240)
                           if "[lightning round: prepare]" not in ln)
BLOCK_2026_12_06_LATE = "".join(ln for ln in BLOCK_2026_12_09.splitlines(keepends=True)  # before F-051
                                if "reaches him only while it is fresh" not in ln)
BLOCK_2026_12_06 = "".join(ln for ln in BLOCK_2026_12_06_LATE.splitlines(keepends=True)  # before re-asks
                           if "did not answer it" not in ln and "say it is a re-ask" not in ln
                           and "`Unanswered:` loop" not in ln)
BLOCK_2026_12_05 = BLOCK_2026_12_06.replace("\n- Each open loop that waits on Casey" + QUESTION_BULLET, "")
BLOCK_2026_12_02_HARD = BLOCK_2026_12_05.replace("\n- A question for Casey goes through" + ASK_BULLET, "")
HARD_BULLET = BLOCK_2026_12_02_HARD.split("\n- When your work is fully stopped")[1].split("\n- ")[0]
BLOCK_2026_12_02 = BLOCK_2026_12_02_HARD.replace("\n- When your work is fully stopped" + HARD_BULLET,
                                                 "")
CHECK_BULLET = BLOCK_2026_12_02.split("\n- Before you set a loop")[1].split("\n- ")[0]
BLOCK_2026_12_01 = BLOCK_2026_12_02.replace("\n- Before you set a loop" + CHECK_BULLET, "")
OLD_BLOCK = BLOCK_2026_12_01.rsplit("- To put a loop aside", 1)[0]


def test_ensure_block_updates_an_older_block_in_place(tmp_path):
    before = "# Bot\r\nmine\n\n" + OLD_BLOCK + "\n\n## After\nkeep  this\n### deep\nend"
    p = tmp_path / "CLAUDE.md"
    p.write_bytes(before.encode())
    assert handoff.ensure_block(tmp_path, loops.block("Casey")) == "updated"
    after = p.read_bytes().decode()
    assert after == "# Bot\r\nmine\n\n" + ANNOUNCED + "\n\n## After\nkeep  this\n### deep\nend"
    assert handoff.ensure_block(tmp_path, loops.block("Casey")) == "present"
    assert p.read_bytes().decode() == after
    assert handoff.ensure_rule(tmp_path) == "added"  # the other block is untouched by this
    assert p.read_bytes().decode().startswith(after)


def test_prepare_bullet_of_dec_15_updates_in_place(tmp_path):
    # Dec 15, 2026: after round_ready the whole reply is [quiet] and Opening ready. and nothing else;
    # anything more waits for his next turn (The Courier's added question was kept silent at 10:28 AM).
    assert ANNOUNCED_2026_12_15 != ANNOUNCED
    assert "and nothing else" in ANNOUNCED and "on his next turn" in ANNOUNCED
    assert "and nothing else" not in ANNOUNCED_2026_12_15
    p = tmp_path / "CLAUDE.md"
    p.write_text("# Bot\n\n" + ANNOUNCED_2026_12_15 + "\n\n## After\nkeep\n")
    assert handoff.ensure_block(tmp_path, loops.block("Casey")) == "updated"
    assert p.read_text() == "# Bot\n\n" + ANNOUNCED + "\n\n## After\nkeep\n"
    # The repository's own root CLAUDE.md carries the same line: test_loops_repo_claude.py (private
    # only, since the root CLAUDE.md never ships).


def test_ensure_block_updates_a_block_at_the_end_and_keeps_a_symlink(tmp_path):
    real = tmp_path / "real.md"
    real.write_text("intro\n\n" + OLD_BLOCK)
    d = tmp_path / "bot"
    d.mkdir()
    (d / "CLAUDE.md").symlink_to(real)
    assert handoff.ensure_block(d, loops.block("Casey")) == "updated"
    assert (d / "CLAUDE.md").is_symlink() and real.read_text() == "intro\n\n" + ANNOUNCED
    assert handoff.ensure_block(d, loops.block("Casey")) == "present"
    assert not list(tmp_path.glob(".real.md.*"))


def test_update_block_pure():
    t = "a\n## Open loops (fleet standard)\n- Keep every open item old\n\n# Top\nz\n"
    assert handoff.update_block(t, "## Open loops (fleet standard)\n- Keep every open item new\n- More\n") \
        == "a\n## Open loops (fleet standard)\n- Keep every open item new\n- More\n\n# Top\nz\n"
    assert handoff.update_block("nothing here\n", "## X\n- y\n") is None
    with pytest.raises(handoff.Unbounded):  # not one of the standard's bullets
        handoff.update_block("## X\n- something else entirely here\n", "## X\n- y z\n")


def test_standard_rules_updates_the_loops_block_only_with_an_owner_name(tmp_path, monkeypatch):
    p = tmp_path / "CLAUDE.md"
    p.write_text("# Bot\n\n" + OLD_BLOCK)
    monkeypatch.delenv("FLEET_OWNER_NAME", raising=False)
    monkeypatch.setattr(fleet, "_owner_name", lambda: "")
    assert fleet._ensure_standard_rules(str(tmp_path))["open_loops"] == "present"
    assert "on Casey," in p.read_text()  # never rewritten to "the owner"
    monkeypatch.setattr(fleet, "_owner_name", lambda: "Casey")
    assert fleet._ensure_standard_rules(str(tmp_path))["open_loops"] == "updated"
    assert p.read_text().startswith("# Bot\n\n" + ANNOUNCED)


def test_standard_rules_add_the_question_bullet_to_the_2026_12_05_block(tmp_path, monkeypatch):
    b = loops.block("Casey")
    assert "carries a `Question:` line: one sentence he can answer cold by voice" in b
    assert "does not wait on Casey: fix `Waits on:` or close it" in b
    assert "starts `[loop L-<n>]` is his answer to that loop" in b
    assert "Question:" not in BLOCK_2026_12_05 and BLOCK_2026_12_05.count("\n- ") == 8
    (tmp_path / "CLAUDE.md").write_text("# Mine\n\n" + BLOCK_2026_12_05 + "\n## After\nkept\n")
    monkeypatch.setattr(fleet, "_owner_name", lambda: "Casey")
    assert fleet._ensure_standard_rules(str(tmp_path))["open_loops"] == "updated"
    assert (tmp_path / "CLAUDE.md").read_text().startswith(
        "# Mine\n\n" + ANNOUNCED + "\n## After\nkept\n")  # every other byte kept
    assert fleet._ensure_standard_rules(str(tmp_path))["open_loops"] == "present"


ASKER_SENTENCE = ("When such a message arrives (or one whose app note names one of your loops), "
                  "reread that loop before you reply and answer as the one who asked, since the app "
                  "read him your stored `Question:` line in your name; never reply that you did not "
                  "ask it, and if his words end in a question mark, answer his question and keep the "
                  "loop open. ")
BLOCK_2026_12_08 = ANNOUNCED_2026_12_16.replace(ASKER_SENTENCE, "")


def test_standard_rules_add_the_asker_sentence_to_the_2026_12_08_block(tmp_path, monkeypatch):
    # Casey, Dec 9, about 1:15 PM (CoinBot L-14 answered ): the
    # agent treats the stored Question as its own words, rereads the loop and answers as the asker.
    b = loops.block("Casey")
    assert ASKER_SENTENCE in b and ASKER_SENTENCE not in BLOCK_2026_12_08
    assert BLOCK_2026_12_08 != ANNOUNCED and BLOCK_2026_12_08.count("\n- ") == ANNOUNCED.count("\n- ") - 1
    (tmp_path / "CLAUDE.md").write_text("# Mine\n\n" + BLOCK_2026_12_08 + "\n## After\nkept\n")
    monkeypatch.setattr(fleet, "_owner_name", lambda: "Casey")
    assert fleet._ensure_standard_rules(str(tmp_path))["open_loops"] == "updated"
    assert (tmp_path / "CLAUDE.md").read_text().startswith(
        "# Mine\n\n" + ANNOUNCED + "\n## After\nkept\n")  # every other byte kept
    assert fleet._ensure_standard_rules(str(tmp_path))["open_loops"] == "present"


def test_question_and_kind_lines_parse():
    text = STANDARD.replace("- Closes when: he picks one of the three options\n",
                            "- Closes when: he picks one of the three options\n"
                            "- Question: Which of the three, A, B or C?\n- Kind: To do\n")
    lp = by_id(loops.parse(text, owner="Casey"))["L-12"]
    assert lp["question"] == "Which of the three, A, B or C?" and lp["kind"] == "to-do"
    assert by_id(loops.parse(STANDARD, owner="Casey"))["L-13"]["question"] == ""
    assert loops._kind("errand") == "errand"  # no list kind: its own first word


def test_priority_line_parses_and_reaches_the_rollup_row():
    # Dec 6, 9:47 AM: loops with no due date are ordered by their own priority where they have one.
    text = STANDARD.replace("- Closes when: he picks one of the three options\n",
                            "- Closes when: he picks one of the three options\n- Priority: P2\n")
    lp = by_id(loops.parse(text, owner="Casey"))["L-12"]
    assert lp["priority"] == "P2"
    assert by_id(loops.parse(STANDARD, owner="Casey"))["L-13"]["priority"] == ""
    assert fleet._loops_brief(lp, "DeskBot")["priority"] == "P2"
    assert "priority" not in fleet._loops_brief(by_id(loops.parse(STANDARD, owner="Casey"))["L-13"], "X")


QUICK_TODO_NEW = (", unless a to-do also has `Shape: quick` (2 minutes or less: one answer or a short talk "
                  "settles it): then it counts in Lightning round like any loop on Casey, at most 5 of yours a "
                  "pass, and once he has answered it there it comes back only when its `Deferred until:` or "
                  "`Due:` date arrives, or after 14 days.")
BLOCK_2026_12_11 = ANNOUNCED_2026_12_16.replace(QUICK_TODO_NEW, ".")  # before quick to-dos joined the round (L-252)


def test_standard_rules_add_the_quick_todo_clause_to_the_2026_12_11_block(tmp_path, monkeypatch):
    assert QUICK_TODO_NEW in loops.block("Casey") and QUICK_TODO_NEW not in BLOCK_2026_12_11
    (tmp_path / "CLAUDE.md").write_text("# Mine\n\n" + BLOCK_2026_12_11 + "\n## After\nkept\n")
    monkeypatch.setattr(fleet, "_owner_name", lambda: "Casey")
    assert fleet._ensure_standard_rules(str(tmp_path))["open_loops"] == "updated"
    assert (tmp_path / "CLAUDE.md").read_text().startswith(
        "# Mine\n\n" + ANNOUNCED + "\n## After\nkept\n")  # every other byte kept
    assert fleet._ensure_standard_rules(str(tmp_path))["open_loops"] == "present"


LIST_ITEM_NEW = (", and an optional `List item: <slug>` on a loop about one of Casey's to-do list items (his "
                 "to-do agent writes the same slug on its own to-do loop; then only your loop reaches him). When "
                 "he answers a loop that carries `List item:` or that another agent's loop `Tracks:`, the fleet "
                 "sends each tracking agent his exact words by fleet message: take them as his answer.")


def test_standard_rules_add_the_list_item_line_to_the_2026_12_11_block(tmp_path, monkeypatch):
    # Dec 12, 2026: the cross-agent guard (List item) and the tracker notice, documented in the block.
    old = BLOCK_2026_12_11.replace(LIST_ITEM_NEW, ".")
    assert LIST_ITEM_NEW in loops.block("Casey") and LIST_ITEM_NEW not in old
    (tmp_path / "CLAUDE.md").write_text("# Mine\n\n" + old + "\n## After\nkept\n")
    monkeypatch.setattr(fleet, "_owner_name", lambda: "Casey")
    assert fleet._ensure_standard_rules(str(tmp_path))["open_loops"] == "updated"
    assert (tmp_path / "CLAUDE.md").read_text().startswith("# Mine\n\n" + ANNOUNCED + "\n## After\nkept\n")


def test_standard_rules_add_the_ask_owner_bullet_to_the_hard_block_block(tmp_path, monkeypatch):
    assert "ask_owner" not in BLOCK_2026_12_02_HARD and BLOCK_2026_12_02_HARD.count("\n- ") == 7
    (tmp_path / "CLAUDE.md").write_text("# Mine\n\n" + BLOCK_2026_12_02_HARD + "\n## After\nkept\n")
    monkeypatch.setattr(fleet, "_owner_name", lambda: "Casey")
    assert fleet._ensure_standard_rules(str(tmp_path))["open_loops"] == "updated"
    assert (tmp_path / "CLAUDE.md").read_text().startswith(
        "# Mine\n\n" + ANNOUNCED + "\n## After\nkept\n")  # every other byte kept
    assert fleet._ensure_standard_rules(str(tmp_path))["open_loops"] == "present"


def test_standard_rules_add_the_hard_block_bullet_to_the_2026_12_02_block(tmp_path, monkeypatch):
    assert "blocked_on_owner" not in BLOCK_2026_12_02 and BLOCK_2026_12_02.count("\n- ") == 6
    (tmp_path / "CLAUDE.md").write_text("# Mine\n\n" + BLOCK_2026_12_02 + "\n## After\nkept\n")
    monkeypatch.setattr(fleet, "_owner_name", lambda: "Casey")
    assert fleet._ensure_standard_rules(str(tmp_path))["open_loops"] == "updated"
    assert (tmp_path / "CLAUDE.md").read_text().startswith(
        "# Mine\n\n" + ANNOUNCED + "\n## After\nkept\n")  # every other byte kept
    assert fleet._ensure_standard_rules(str(tmp_path))["open_loops"] == "present"


def test_standard_rules_add_the_poke_line_to_the_2026_12_16_block(tmp_path, monkeypatch):
    """Poke agents (Casey, Dec 17, 2026): the block before it updates in place."""
    import fleet
    assert "[poke: what do you need]" not in ANNOUNCED_2026_12_16
    (tmp_path / "CLAUDE.md").write_text("# Mine\n\n" + ANNOUNCED_2026_12_16 + "\n## After\nkept\n")
    monkeypatch.setattr(fleet, "_owner_name", lambda: "Casey")
    assert fleet._ensure_standard_rules(str(tmp_path))["open_loops"] == "updated"
    assert (tmp_path / "CLAUDE.md").read_text().startswith("# Mine\n\n" + ANNOUNCED + "\n## After\nkept\n")


def test_standard_rules_add_the_check_records_bullet_to_the_2026_12_01_block(tmp_path, monkeypatch):
    assert "Before you set a loop" not in BLOCK_2026_12_01 and BLOCK_2026_12_01.count("\n- ") == 5
    (tmp_path / "CLAUDE.md").write_text("# Mine\n\n" + BLOCK_2026_12_01 + "\n## After\nkept\n")
    monkeypatch.setattr(fleet, "_owner_name", lambda: "Casey")
    assert fleet._ensure_standard_rules(str(tmp_path))["open_loops"] == "updated"
    assert (tmp_path / "CLAUDE.md").read_text().startswith(
        "# Mine\n\n" + ANNOUNCED + "\n## After\nkept\n")  # every other byte kept
    assert fleet._ensure_standard_rules(str(tmp_path))["open_loops"] == "present"


# ---------------------------------------------------------------- add_loop (A19, 2026-12-06)
# The fleet writes a needs-him loop for an ask he never answered into the agent's own file.

FILE_WITH_LOOPS = """# Open loops: sketch2cnc
Reviewed: 2026-12-05

## Open

### L-7 Pick the stencil
- Waits on: Casey
- Since: 2026-12-01
- Closes when: he picks one
- Status: open

## Closed

### L-9 Old thing
- Status: closed 2026-12-02 by sketch2cnc
"""


def test_next_loop_id_is_past_every_number_ever_used():
    assert loops.next_loop_id(FILE_WITH_LOOPS) == "L-10"
    assert loops.next_loop_id(FILE_WITH_LOOPS, ["### L-31 archived"]) == "L-32"
    assert loops.next_loop_id("") == "L-1"


def test_add_loop_appends_to_the_open_section_and_parses_back():
    out = loops.add_loop(FILE_WITH_LOOPS, "L-10", [
        ("Waits on", "Casey"), ("Since", "2026-12-06"), ("Closes when", "he answers it (A-41)"),
        ("Question", "Ship the 40 boards now?"), ("Status", "open"),
        ("Notes", ["2026-12-06 fleet: added by the fleet"])], "Unanswered: Ship the 40 boards now?")
    assert out.startswith(FILE_WITH_LOOPS.split("## Closed")[0].rstrip("\n"))  # nothing before changed
    assert out.endswith("## Closed\n\n### L-9 Old thing\n- Status: closed 2026-12-02 by sketch2cnc\n")
    p = loops.parse(out, owner="Casey")
    new = next(lp for lp in p["loops"] if lp["id"] == "L-10")
    assert new["section"] == "Open" and new["status"] == "open" and new["question"] == "Ship the 40 boards now?"
    assert new["waits_on"]["kind"] == "owner" and new["notes"] == ["2026-12-06 fleet: added by the fleet"]
    assert [lp["id"] for lp in p["loops"]] == ["L-7", "L-10", "L-9"]


def test_add_loop_refuses_a_file_without_an_open_section_or_a_taken_id():
    with pytest.raises(ValueError):
        loops.add_loop("# Open loops: x\nfree text\n", "L-1", [], "t")
    with pytest.raises(ValueError):
        loops.add_loop(FILE_WITH_LOOPS, "L-7", [], "t")
