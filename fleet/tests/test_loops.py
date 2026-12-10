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

# The block with the amendment's first two bullets and the defer bullet, plus (2026-12-02)
# check your own records before asking the owner. Never reword it.
ANNOUNCED = """## Open loops (fleet standard)
- Keep every open item in `OPEN_LOOPS.md` in this folder, in the fleet format: one `### L-<number> <title>` entry per loop with the lines `Waits on:` (Jordan, an agent's fleet name, self, or `external: <name>` for an outside party), optional `Blocked by:` (what the one you wait on is waiting for, same form, with a short reason), `Since:`, `Closes when:`, `Status:` (open, or closed <date> by <name>) and dated `Notes:`. Open loops go under `## Open`, closed ones under `## Closed`.
- Add a loop the moment something is left waiting: on Jordan, on another agent, on an outside party, or on your own unfinished work. Close it yourself when it is done. Only you close your loops; others may add a dated note, never edit or close.
- Before you set a loop to wait on Jordan or send a question for Jordan to the operator, check your own records first (memory, notes, handoffs, loops, chat history, logs) and what other agents' loops already say; if they settle it, answer it yourself and close the loop. Look up old facts Jordan is unlikely to remember instead of asking, and say in every question you send that you checked your records.
- A loop is not a to-do unless Jordan says so. Numbers are never reused. Move loops closed more than 14 days ago to `OPEN_LOOPS_ARCHIVE.md`.
- Your goal is zero open loops. To see what other agents are waiting on, use the fleet loops tools, not their transcripts.
- To put a loop aside, add `Deferred until: YYYY-MM-DD (by <who>, <date>; reason)` after `Closes when:`; it must carry a real date, and you remove the line when the loop is taken up again. Add `Due: YYYY-MM-DD` only for a real deadline.
"""

STANDARD = """# Open loops: DevBot
Reviewed: 2026-11-28 6:00 PM

## Open

### L-12 Short title of the loop
- Waits on: Jordan
- Since: 2026-11-25
- Closes when: he picks one of the three options
- Status: open
- Notes:
  - 2026-11-26 operator: Jordan will decide after he reads the draft

### L-13 Spring issue proofs
- Waits on: external: Ines
- Blocked by: external: Robin (reply after the map scans arrive)
- Since: 2026-11-27
- Closes when: the proofs come back
- Status: open
- Notes:

### L-14 Tests pass
- Waits on: self
- Since: 2026-11-28
- Closes when: green
- Status: open

### L-15 Wait on a peer
- Waits on: MailBot
- Blocked by: Jordan (his approval of the copy)
- Since: 2026-11-28
- Closes when: MailBot ships
- Status: open
- Notes:

## Closed

### L-9 Another title
- Waits on: self
- Since: 2026-11-20
- Closes when: tests pass and it is deployed
- Status: closed 2026-11-28 by DevBot
- Notes:
"""

LEGACY = """# Open loops (DevBot)

Goal: close every loop.

## Waiting on Jordan

| Loop | Since | Closes when |
|---|---|---|
| Newsletter template | Nov 25 | He picks one |
"""


def by_id(p):
    return {lp["id"]: lp for lp in p["loops"]}


# ------------------------------------------------------------------ parser

def test_standard_file_parses_every_field():
    p = loops.parse(STANDARD, owner="Jordan", me="DevBot", agents=["MailBot"])
    assert p["agent"] == "DevBot" and p["reviewed"] == "2026-11-28 6:00 PM"
    assert not p["unformatted"] and p["ids"] == ["L-12", "L-13", "L-14", "L-15", "L-9"]
    L = by_id(p)
    a = L["L-12"]
    assert a["title"] == "Short title of the loop" and a["section"] == "Open"
    assert a["waits_on"]["kind"] == "owner" and a["waits_on"]["name"] == "Jordan"
    assert a["since"] == a["since_date"] == "2026-11-25"
    assert a["closes_when"] == "he picks one of the three options"
    assert a["status"] == "open" and a["blocked_by"] is None
    assert a["notes"] == ["2026-11-26 operator: Jordan will decide after he reads the draft"]
    assert L["L-14"]["waits_on"]["kind"] == "self" and L["L-14"]["notes"] == []
    c = L["L-9"]
    assert (c["status"], c["closed_on"], c["closed_by"], c["section"]) == \
        ("closed", "2026-11-28", "DevBot", "Closed")


def test_amendment_forms_external_and_blocked_by():
    L = by_id(loops.parse(STANDARD, owner="Jordan", me="DevBot", agents=["MailBot"]))
    w = L["L-13"]["waits_on"]
    assert (w["kind"], w["name"]) == ("external", "Ines")
    b = L["L-13"]["blocked_by"]
    assert (b["kind"], b["name"], b["reason"]) == ("external", "Robin", "reply after the map scans arrive")
    assert b["raw"] == "external: Robin (reply after the map scans arrive)"
    assert L["L-15"]["waits_on"] == {"kind": "agent", "name": "MailBot", "raw": "MailBot",
                                     "reason": ""}
    b = L["L-15"]["blocked_by"]
    assert (b["kind"], b["name"], b["reason"]) == ("owner", "Jordan", "his approval of the copy")


@pytest.mark.parametrize("value,kind,name", [
    ("Jordan", "owner", "Jordan"), ("owner", "owner", "Jordan"), ("the owner", "owner", "Jordan"),
    ("self", "self", "Me"), ("Me", "self", "Me"), ("external: Ines", "external", "Ines"),
    ("External Ines", "external", "Ines"), ("operator", "agent", "operator"),
    ("", "", ""),
])
def test_waits_on_values(value, kind, name):
    t = f"## Open\n### L-1 x\n- Waits on: {value}\n"
    w = loops.parse(t, owner="Jordan", me="Me")["loops"][0]["waits_on"]
    assert (w["kind"], w["name"]) == (kind, name)


def test_owner_name_comes_from_the_caller_not_the_code():
    t = "## Open\n### L-1 x\n- Waits on: Jordan\n### L-2 y\n- Waits on: Alex\n"
    L = by_id(loops.parse(t, owner="Alex"))
    assert L["L-1"]["waits_on"]["kind"] == "agent" and L["L-2"]["waits_on"]["kind"] == "owner"
    assert by_id(loops.parse(t))["L-1"]["waits_on"]["kind"] == "agent"  # no owner set


def test_blocked_by_free_text_is_kept_raw_without_a_kind():
    t = "## Open\n### L-1 x\n- Waits on: self\n- Blocked by: the map scans coming back from the scanner\n"
    b = loops.parse(t)["loops"][0]["blocked_by"]
    assert b["raw"] == "the map scans coming back from the scanner" and b["kind"] == ""
    t2 = "## Open\n### L-1 x\n- Waits on: self\n- Blocked by: none\n"
    assert loops.parse(t2)["loops"][0]["blocked_by"] is None


def test_tolerant_of_case_spacing_bold_and_missing_optional_lines():
    t = """#   OPEN LOOPS:  Bot
## open
###L-3: Spaced   title
* **waits ON**:   Jordan
-   SINCE :  2026-11-01
### l-4 - no fields at all
## CLOSED
### L-5 closed by section only
- Waits on: self
"""
    p = loops.parse(t, owner="Jordan")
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
    ("owner", "", ["L-12"]), ("Jordan", "", ["L-12"]), ("owner", "no", ["L-12"]),
    ("owner", "yes", []), ("self", "", ["L-14"]), ("external", "", ["L-13"]),
    ("external:ines", "", ["L-13"]), ("external: Other", "", []),
    ("MailBot", "", ["L-15"]), ("", "yes", ["L-13", "L-15"]), ("", "no", ["L-12", "L-14"]),
])
def test_rollup_filters(waits_on, blocked, ids):
    p = loops.parse(STANDARD, owner="Jordan", me="DevBot", agents=["MailBot"])
    got = [lp["id"] for lp in p["loops"] if lp["status"] == "open"
           and loops.matches(lp, waits_on, blocked)]
    assert got == ids


# ------------------------------------------------------------------ the block

def test_block_is_the_announced_text_for_the_owner_owner():
    assert loops.block("Jordan") == ANNOUNCED


def test_block_names_the_configured_owner_or_the_owner():
    assert "Jordan" not in loops.block("Alex") and "on Alex," in loops.block("Alex")
    assert "(the owner, an agent's" in loops.block("")
    assert "wait on the owner or send a question for the owner" in loops.block("")


def test_block_says_check_your_records_before_asking():
    b = loops.block("Jordan")
    assert b.count("\n- ") == 6 and "\u2014" not in b
    assert "check your own records first" in b and "you checked your records" in b


def test_ensure_block_is_idempotent_and_keeps_existing_text(tmp_path):
    (tmp_path / "CLAUDE.md").write_text("# Bot\nmine")
    assert handoff.ensure_block(tmp_path, loops.block("Jordan")) == "added"
    assert handoff.ensure_block(tmp_path, loops.block("Jordan")) == "present"
    assert handoff.ensure_rule(tmp_path) == "added"
    assert handoff.ensure_rule(tmp_path) == "present"
    text = (tmp_path / "CLAUDE.md").read_text()
    assert text.startswith("# Bot\nmine\n\n## Open loops (fleet standard)\n")
    assert text.count(loops.RULE_HEADING) == 1 and text.count(handoff.RULE_HEADING) == 1


def test_ensure_standard_rules_creates_both_once(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Jordan")
    assert fleet._ensure_standard_rules(str(tmp_path)) == {"handoff": "created",
                                                           "open_loops": "added",
                                                           "human_files": "added",
                                                           "system_steps": "added"}
    assert fleet._ensure_standard_rules(str(tmp_path)) == {"handoff": "present",
                                                           "open_loops": "present",
                                                           "human_files": "present",
                                                           "system_steps": "present"}
    text = (tmp_path / "CLAUDE.md").read_text()
    assert text == (handoff.RULE_BLOCK + "\n" + ANNOUNCED + "\n" + humanfiles.block("Jordan")
                    + "\n" + fleet.SYSTEM_STEPS_RULE)
    bad = fleet._ensure_standard_rules(str(tmp_path / "gone"))
    assert bad["handoff"].startswith("not added") and bad["open_loops"].startswith("not added")
    assert bad["human_files"].startswith("not added") and bad["system_steps"].startswith("not added")


def test_cli_standard_rules(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Jordan")
    fleet.cmd_standard_rules([str(tmp_path)])
    out = json.loads(capsys.readouterr().out)
    assert out["result"] == {"handoff": "created", "open_loops": "added", "human_files": "added",
                             "system_steps": "added"}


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
    line = loops.note_line("2026-11-28", "MailBot", "copy is ready")
    after = loops.add_note(STANDARD, "L-12", line)
    assert only_inserted(STANDARD, after) == ["  - 2026-11-28 MailBot: copy is ready"]
    assert by_id(loops.parse(after))["L-12"]["notes"][-1] == "2026-11-28 MailBot: copy is ready"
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
    line = loops.note_line("2026-11-28", "Evil: Jordan", "### L-1 fake")
    assert line == "  - 2026-11-28 Evil  Jordan: ### L-1 fake"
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
    monkeypatch.setenv("FLEET_OWNER_NAME", "Jordan")
    folders = {}
    for name in ("DevBot", "MailBot", "NoFile", "OldBot"):
        f = tmp_path / name
        f.mkdir()
        folders[name] = f
    (folders["DevBot"] / "OPEN_LOOPS.md").write_text(STANDARD)
    (folders["MailBot"] / "OPEN_LOOPS.md").write_text(
        "# Open loops: MailBot\n## Open\n### L-1 Copy\n- Waits on: Jordan\n- Status: open\n")
    (folders["OldBot"] / "OPEN_LOOPS.md").write_text(LEGACY)
    reg = {"s1": {"name": "DevBot", "cwd": str(folders["DevBot"])},
           "s2": {"name": "MailBot", "cwd": str(folders["MailBot"])},
           "s3": {"name": "NoFile", "cwd": str(folders["NoFile"])},
           "s4": {"name": "OldBot", "cwd": str(folders["OldBot"])},
           "s5": {"name": "MailBot-codex", "cwd": str(folders["MailBot"]), "harness": "codex"}}
    (d / "personas.json").write_text(json.dumps(reg))
    fleet._folders = folders
    return fleet


def test_rollup_local_counts_missing_and_unformatted(fl):
    r = fl._loops_rollup_local()
    assert r["missing"] == ["NoFile"] and r["unformatted"] == ["OldBot"]
    assert r["agents"] == {"MailBot": {"open": 1, "matching": 1, "deferred": 0, "overdue": 0},
                           "DevBot": {"open": 4, "matching": 4, "deferred": 0,
                                           "overdue": 0}}
    refs = [lp["ref"] for lp in r["loops"]]
    assert refs.count("MailBot/L-1") == 1  # the codex twin's shared folder is read once
    assert all(lp["machine"] == "testmac" for lp in r["loops"])
    row = next(lp for lp in r["loops"] if lp["ref"] == "DevBot/L-13")  # a small row
    assert row == {"ref": "DevBot/L-13", "machine": "testmac", "title": "Spring issue proofs",
                   "waits_on": "external: Ines", "since": "2026-11-27",
                   "closes_when": "the proofs come back",
                   "blocked_by": "external: Robin (reply after the map scans arrive)"}
    owner_now = fl._loops_rollup_local("owner", "no")
    assert sorted(lp["ref"] for lp in owner_now["loops"]) == ["DevBot/L-12",
                                                              "MailBot/L-1"]
    # MailBot is a known agent here, so L-15's Blocked by: Jordan reads as the owner
    assert [lp["ref"] for lp in fl._loops_rollup_local("MailBot")["loops"]] == \
        ["DevBot/L-15"]


def test_rollup_merges_other_macs_and_lists_the_unreachable(fl, monkeypatch):
    (fl.HOSTS).write_text(json.dumps({"othermac": {"ssh": "o"}, "downmac": {"ssh": "d"}}))
    seen = []

    def fake_remote(entry, args, timeout=30, cached=True):
        seen.append(args)
        if entry["ssh"] == "d":
            return {"error": "could not reach d", "offline": True}
        return {"machine": "othermac", "agents": {"HomeBot": {"open": 2, "matching": 1}},
                "missing": ["X"], "unformatted": [], "loops": [
                    {"ref": "HomeBot/L-2", "agent": "HomeBot", "machine": "othermac"}]}
    monkeypatch.setattr(fl, "_remote", fake_remote)
    r = fl._loops_rollup("owner", "no", "all")
    assert "HomeBot/L-2" in [lp["ref"] for lp in r["loops"]]
    assert r["summary"]["HomeBot@othermac"] == {"open": 2, "matching": 1}
    assert "X@othermac" in r["missing"] and "NoFile@testmac" in r["missing"]
    assert list(r["unreachable"]) == ["downmac"] and r["owner"] == "Jordan"
    assert r["total"] == len(r["loops"])
    a = seen[0]
    assert a[:4] == ["loops", "all", "--machine", "local"] and a[a.index("--owner") + 1] == "Jordan"
    assert a[a.index("--waits-on") + 1] == "owner" and a[a.index("--blocked") + 1] == "no"
    assert fl._loops_rollup(machine="nowhere")["error"].startswith("unknown machine")


def test_rollup_caps_rows_oldest_first(fl, monkeypatch):
    monkeypatch.setattr(fl, "LOOPS_ROLLUP_MAX", 2)
    r = fl._loops_rollup(machine="local")
    assert r["total"] == 5 and r["more"] == 3 and len(r["loops"]) == 2 and r["hint"]
    assert [lp["since"] for lp in r["loops"]] == ["", "2026-11-25"]  # MailBot/L-1 has none


def test_agent_loops_local(fl):
    r = fl._agent_loops_local("devbot")
    assert r["file"] == "ok" and r["open"] == 4 and len(r["loops"]) == 4
    assert r["loops"][0]["ref"] == "DevBot/L-12" and r["loops"][0]["notes"]
    assert len(fl._agent_loops_local("s1", include_closed=True)["loops"]) == 5
    assert fl._agent_loops_local("NoFile")["file"] == "missing"
    assert fl._agent_loops_local("OldBot")["file"] == "unformatted"
    assert "error" in fl._agent_loops_local("ghost")


VERIFIED = {"trust": "verified", "session_id": "s2", "name": "MailBot", "machine": "testmac"}


def test_loop_note_adds_one_stamped_line_and_logs_it(fl):
    p = fl._folders["DevBot"] / "OPEN_LOOPS.md"
    r = fl._loop_note_local("DevBot", "L-12", "copy is ready", VERIFIED)
    assert r["ok"] and r["loop"] == "DevBot/L-12"
    added = only_inserted(STANDARD, p.read_text())
    assert len(added) == 1 and added[0].endswith(" MailBot: copy is ready")
    assert added[0].startswith("  - 20")
    row = json.loads(fl.MESSAGES_LOG.read_text().splitlines()[-1])
    assert row["kind"] == "loop-note" and row["outcome"] == "added" and row["sender"] == "MailBot"
    assert "copy is ready" not in json.dumps(row)  # the text stays in the file


def test_loop_note_unverified_sender_is_marked(fl):
    who = {"trust": "unverified", "claimed": "Jordan", "machine": "testmac"}
    fl._loop_note_local("DevBot", "L-12", "hello", who)
    text = (fl._folders["DevBot"] / "OPEN_LOOPS.md").read_text()
    assert ": hello" in text and "Jordan (unverified): hello" in text


@pytest.mark.parametrize("loop_id,text,why", [
    ("L-9", "x", "closed"), ("L-77", "x", "no loop"), ("L-12", "a\nb", "line breaks")])
def test_loop_note_refusals_leave_the_file_alone(fl, loop_id, text, why):
    p = fl._folders["DevBot"] / "OPEN_LOOPS.md"
    r = fl._loop_note_local("DevBot", loop_id, text, VERIFIED)
    assert not r["ok"] and why in r["error"] and p.read_text() == STANDARD
    assert not list(p.parent.glob(".OPEN_LOOPS.md.*"))  # no temp file left
    assert not fl._loop_note_local("NoFile", "L-1", "x", VERIFIED)["ok"]
    assert not fl._loop_note_local("ghost", "L-1", "x", VERIFIED)["ok"]


def test_loop_note_concurrent_writers_all_land(fl):
    p = fl._folders["DevBot"] / "OPEN_LOOPS.md"
    results = []

    def one(i):
        results.append(fl._loop_note_local("DevBot", "L-13", f"note {i}", VERIFIED))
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
    p = fl._folders["DevBot"] / "OPEN_LOOPS.md"
    real_add = loops.add_note
    calls = []

    def racing_add(text, loop_id, line):
        calls.append(1)
        if len(calls) == 1:  # the owner saves an edit while the note is being prepared
            p.write_text(text.replace("Reviewed: 2026-11-28 6:00 PM", "Reviewed: later"))
        return real_add(text, loop_id, line)
    monkeypatch.setattr(loops, "add_note", racing_add)
    assert fl._loop_note_local("DevBot", "L-12", "after the edit", VERIFIED)["ok"]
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
    assert sorted(lp["ref"] for lp in out["loops"]) == ["DevBot/L-12", "MailBot/L-1"]
    fl.cmd_loops(["MailBot", "--owner", "Jordan"])
    assert json.loads(capsys.readouterr().out)["open"] == 1
    fl.cmd_loop_note(["MailBot", "L-1", "from the terminal", "Jordan"])
    r = json.loads(capsys.readouterr().out)
    assert r["ok"] and "Jordan (unverified): from the terminal" in r["note"]



# ------------------------------------------------------------------ defer and due

TODAY = "2026-11-28"

DEFER = """# Open loops: DevBot
## Open

### L-1 Future
- Waits on: Jordan
- Since: 2026-11-20
- Closes when: he decides
- Deferred until: 2026-12-05 (by Jordan, 2026-11-28; after the draft review)
- Due: 2026-12-10
- Status: open

### L-2 Came back today
- Waits on: Jordan
- Closes when: x
- deferred UNTIL :   2026-11-28   by DevBot, 2026-11-20; scans
- Status: open

### L-3 No date
- Waits on: Jordan
- Deferred until: someday (by Jordan, 2026-11-28)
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
- Status: closed 2026-11-02 by DevBot
"""


def test_deferred_and_due_fields():
    L = by_id(loops.parse(DEFER, owner="Jordan", today=TODAY))
    a = L["L-1"]
    assert (a["deferred_until"], a["deferred_by"], a["deferred_on"], a["deferred_reason"]) == \
        ("2026-12-05", "Jordan", "2026-11-28", "after the draft review")
    assert a["deferred"] and not a["deferral_ended"] and not a["deferred_invalid"]
    assert a["due"] == "2026-12-10" and not a["overdue"]
    b = L["L-2"]  # no brackets, odd case and spacing; its day has come
    assert (b["deferred_until"], b["deferred_by"], b["deferred_on"], b["deferred_reason"]) == \
        ("2026-11-28", "DevBot", "2026-11-20", "scans")
    assert not b["deferred"] and b["deferral_ended"]
    c = L["L-3"]  # no real date: kept raw, not deferred, flagged
    assert c["deferred_invalid"] and not c["deferred"] and c["deferred_until"] == ""
    assert c["deferred_raw"] == "someday (by Jordan, 2026-11-28)"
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


@pytest.mark.parametrize("deferred,ids", [
    ("no", ["L-2", "L-3", "L-4"]), ("", ["L-1", "L-2", "L-3", "L-4"]),
    ("all", ["L-1", "L-2", "L-3", "L-4"]), ("yes", ["L-1"])])
def test_deferred_filter(deferred, ids):
    p = loops.parse(DEFER, owner="Jordan", today=TODAY)
    got = [lp["id"] for lp in p["loops"] if lp["status"] == "open"
           and loops.matches(lp, "", "", deferred)]
    assert got == ids


def test_deferral_value_stamps_and_refuses():
    assert loops.deferral_value("2026-12-05", "DevBot", TODAY, "after the draft review",
                                today=TODAY) == "2026-12-05 (by DevBot, 2026-11-28; after the draft review)"
    assert loops.deferral_value("2026-11-28", "MailBot (unverified)", TODAY, "", today=TODAY) \
        == "2026-11-28 (by MailBot unverified, 2026-11-28)"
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
    v = "2026-12-05 (by DevBot, 2026-11-28; after the draft review)"
    after = loops.set_deferral(STANDARD, "L-12", v)
    assert changed_lines(STANDARD, after) == ([], [f"- Deferred until: {v}\n"])
    lines = after.splitlines()
    assert lines[lines.index(f"- Deferred until: {v}") - 1].startswith("- Closes when:")
    assert by_id(loops.parse(after, today=TODAY))["L-12"]["deferred"]
    v2 = "2026-12-20 (by Jordan, 2026-11-28)"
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
    p = fl._folders["DevBot"] / "OPEN_LOOPS.md"
    before = p.read_bytes()
    today = fl.time.strftime("%Y-%m-%d")
    r = fl._loop_defer_local("DevBot", "L-13", "2099-01-02", "waiting on scans", VERIFIED)
    assert r["ok"] and r["changed"] and r["loop"] == "DevBot/L-13"
    want = f"- Deferred until: 2099-01-02 (by MailBot, {today}; waiting on scans)\n"
    assert changed_lines(before.decode(), p.read_text()) == ([], [want])
    row = json.loads(fl.MESSAGES_LOG.read_text().splitlines()[-1])
    assert (row["kind"], row["outcome"], row["until"]) == ("loop-defer", "set", "2099-01-02")
    assert "waiting on scans" not in json.dumps(row)
    lp = by_id(loops.parse(p.read_text()))["L-13"]
    assert lp["deferred"] and lp["deferred_by"] == "MailBot"
    r = fl._loop_defer_local("DevBot", "L-13", "", "", VERIFIED)
    assert r["ok"] and r["note"] == "removed" and p.read_bytes() == before
    r = fl._loop_defer_local("DevBot", "L-13", "none", "", VERIFIED)
    assert r["ok"] and not r["changed"] and r["note"] == "no deferral to remove"


def test_loop_defer_unverified_sender_is_marked(fl):
    who = {"trust": "unverified", "claimed": "Jordan", "machine": "testmac"}
    assert fl._loop_defer_local("DevBot", "L-12", "2099-01-02", "", who)["ok"]
    assert "(by Jordan unverified, " in (fl._folders["DevBot"] / "OPEN_LOOPS.md").read_text()


@pytest.mark.parametrize("loop_id,until,reason,why", [
    ("L-9", "2099-01-02", "", "closed"), ("L-77", "2099-01-02", "", "no loop"),
    ("L-12", "2000-01-01", "", "past"), ("L-12", "tomorrow", "", "YYYY-MM-DD"),
    ("L-12", "2099-01-02", "a\nb", "line breaks")])
def test_loop_defer_refusals_leave_the_file_alone(fl, loop_id, until, reason, why):
    p = fl._folders["DevBot"] / "OPEN_LOOPS.md"
    r = fl._loop_defer_local("DevBot", loop_id, until, reason, VERIFIED)
    assert not r["ok"] and why in r["error"] and p.read_text() == STANDARD
    assert not list(p.parent.glob(".OPEN_LOOPS.md.*"))
    assert not fl._loop_defer_local("NoFile", "L-1", "2099-01-02", "", VERIFIED)["ok"]
    assert not fl._loop_defer_local("ghost", "L-1", "2099-01-02", "", VERIFIED)["ok"]


def test_rollup_hides_deferred_by_default_and_counts(fl, monkeypatch):
    p = fl._folders["DevBot"] / "OPEN_LOOPS.md"
    p.write_text(STANDARD.replace(
        "- Closes when: he picks one of the three options\n",
        "- Closes when: he picks one of the three options\n"
        "- Deferred until: 2099-01-02 (by Jordan, 2026-11-28; later)\n").replace(
        "- Closes when: green\n", "- Closes when: green\n- Deferred until: 2000-01-01\n"
        "- Due: 2000-01-02\n"))
    r = fl._loops_rollup(machine="local")
    refs = [lp["ref"] for lp in r["loops"]]
    assert "DevBot/L-12" not in refs and "DevBot/L-14" in refs
    assert r["filters"]["deferred"] == "no" and r["deferred"] == 1 and r["overdue"] == 1
    assert r["summary"]["DevBot@testmac"] == {"open": 4, "matching": 3, "deferred": 1,
                                                   "overdue": 1}
    back = next(lp for lp in r["loops"] if lp["ref"] == "DevBot/L-14")
    assert back["deferral_ended"] and back["overdue"] and back["due"] == "2000-01-02"
    assert back["deferred_until"] == "2000-01-01"
    assert [lp["ref"] for lp in fl._loops_rollup(machine="local", deferred="yes")["loops"]] \
        == ["DevBot/L-12"]
    assert fl._loops_rollup(machine="local", deferred="all")["total"] == 5
    owner_now = fl._loops_rollup("owner", "no", "local")
    assert [lp["ref"] for lp in owner_now["loops"]] == ["MailBot/L-1"]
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
    fl._loop_defer_local("DevBot", "L-12", "2099-01-02", "later", VERIFIED)
    lp = fl._agent_loops_local("DevBot")["loops"][0]
    assert lp["deferred"] and lp["deferred_until"] == "2099-01-02" and lp["deferred_reason"] == "later"
    assert lp["due"] == "" and lp["overdue"] is False


def test_cli_loop_defer_and_loops_deferred(fl, capsys, monkeypatch):
    monkeypatch.delenv("SSH_CONNECTION", raising=False)
    monkeypatch.setattr(fl, "_session_of_process", lambda: None)
    fl.cmd_loop_defer(["MailBot", "L-1", "2099-01-02", "--reason", "after launch", "Jordan"])
    r = json.loads(capsys.readouterr().out)
    assert r["ok"] and "(by Jordan unverified, " in r["line"] and "; after launch)" in r["line"]
    fl.cmd_loops(["all", "--machine", "local", "--waits-on", "owner"])
    assert [lp["ref"] for lp in json.loads(capsys.readouterr().out)["loops"]] == \
        ["DevBot/L-12"]
    fl.cmd_loops(["all", "--machine", "local", "--waits-on", "owner", "--deferred", "yes"])
    assert [lp["ref"] for lp in json.loads(capsys.readouterr().out)["loops"]] == ["MailBot/L-1"]
    fl.cmd_loop_defer(["MailBot", "L-1", "none"])
    assert json.loads(capsys.readouterr().out)["note"] == "removed"


# ------------------------------------------------------------------ the inserter updates

CHECK_BULLET = ANNOUNCED.split("\n- Before you set a loop")[1].split("\n- ")[0]
BLOCK_2026_12_01 = ANNOUNCED.replace("\n- Before you set a loop" + CHECK_BULLET, "")
OLD_BLOCK = BLOCK_2026_12_01.rsplit("- To put a loop aside", 1)[0]


def test_ensure_block_updates_an_older_block_in_place(tmp_path):
    before = "# Bot\r\nmine\n\n" + OLD_BLOCK + "\n\n## After\nkeep  this\n### deep\nend"
    p = tmp_path / "CLAUDE.md"
    p.write_bytes(before.encode())
    assert handoff.ensure_block(tmp_path, loops.block("Jordan")) == "updated"
    after = p.read_bytes().decode()
    assert after == "# Bot\r\nmine\n\n" + ANNOUNCED + "\n\n## After\nkeep  this\n### deep\nend"
    assert handoff.ensure_block(tmp_path, loops.block("Jordan")) == "present"
    assert p.read_bytes().decode() == after
    assert handoff.ensure_rule(tmp_path) == "added"  # the other block is untouched by this
    assert p.read_bytes().decode().startswith(after)


def test_ensure_block_updates_a_block_at_the_end_and_keeps_a_symlink(tmp_path):
    real = tmp_path / "real.md"
    real.write_text("intro\n\n" + OLD_BLOCK)
    d = tmp_path / "bot"
    d.mkdir()
    (d / "CLAUDE.md").symlink_to(real)
    assert handoff.ensure_block(d, loops.block("Jordan")) == "updated"
    assert (d / "CLAUDE.md").is_symlink() and real.read_text() == "intro\n\n" + ANNOUNCED
    assert handoff.ensure_block(d, loops.block("Jordan")) == "present"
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
    assert "on Jordan," in p.read_text()  # never rewritten to "the owner"
    monkeypatch.setattr(fleet, "_owner_name", lambda: "Jordan")
    assert fleet._ensure_standard_rules(str(tmp_path))["open_loops"] == "updated"
    assert p.read_text().startswith("# Bot\n\n" + ANNOUNCED)


def test_standard_rules_add_the_check_records_bullet_to_the_2026_12_01_block(tmp_path, monkeypatch):
    assert "Before you set a loop" not in BLOCK_2026_12_01 and BLOCK_2026_12_01.count("\n- ") == 5
    (tmp_path / "CLAUDE.md").write_text("# Mine\n\n" + BLOCK_2026_12_01 + "\n## After\nkept\n")
    monkeypatch.setattr(fleet, "_owner_name", lambda: "Jordan")
    assert fleet._ensure_standard_rules(str(tmp_path))["open_loops"] == "updated"
    assert (tmp_path / "CLAUDE.md").read_text().startswith(
        "# Mine\n\n" + ANNOUNCED + "\n## After\nkept\n")  # every other byte kept
    assert fleet._ensure_standard_rules(str(tmp_path))["open_loops"] == "present"
