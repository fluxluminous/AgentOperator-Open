"""Session handoff (fleet standard): HANDOFF.md parsing, the CLAUDE.md block, and the kick a
fresh persona session gets when its handoff is pending with Start: NOW.

Everything runs in temp folders; no real session, pane or agent folder is touched.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_handoff.py -q
"""
import io
import json
import os
import sys
import time
from datetime import datetime
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402
import handoff  # noqa: E402

# The block exactly as announced to the fleet (2026-11-28), plus the announcement after a clear
# (2026-12-07, F-085). Reword it only on Casey's word, and keep each bullet's opening words so an
# older copy in an agent's CLAUDE.md is still recognized and updated in place.
ANNOUNCED = """## Session handoff (fleet standard)
- On a fresh start or after a clear, read `HANDOFF.md` in this folder before anything else. If it says `Status: PENDING`, first change that line to `Status: TAKEN <date and time>`, then follow it: with `Start: NOW` do its Next action at once; with `Start: WAIT_FOR_OWNER` tell Casey in one sentence what is waiting.
- After a clear, announce yourself as soon as you have read it, before any other work: one or two short spoken sentences saying who you are and what you will do next, what is waiting on Casey, or that you are back and nothing is pending. First line `[news]` (`[needs you]` when it waits on him), never `[quiet]`, even though the fleet's start message began the turn.
- Before a clear, or whenever a handoff is asked for, overwrite `HANDOFF.md` with the standard sections: Status, Start, Written, In flight, Next action, Approved, Do not, Open questions. Nothing pending: `Status: NONE`.
- When Casey says yes to clearing you (to your own question, spoken or typed, or the operator passes his words), call `request_clear` with `owner_quote` set to his exact whole reply, even a one-word "Yes.", also in a later turn: then no card. Never ask him again for a clear he already approved.
"""

TEMPLATE = """# Handoff
Status: PENDING            (PENDING, TAKEN <date time>, or NONE)
Start: NOW                 (NOW or WAIT_FOR_OWNER)
Written: {written}
## In flight
Status: TAKEN is not read from down here
## Next action
Run the tests.
## Approved
## Do not
## Open questions
"""


def now_text(days_ago=0.0):
    return datetime.fromtimestamp(time.time() - days_ago * 86400).strftime("%Y-%m-%d %I:%M %p")


# ---------------------------------------------------------------- parser

@pytest.fixture(autouse=True)
def _owner_casey(monkeypatch):
    """The block names the owner from settings: a Mac configured with the owner "Casey" gets
    ANNOUNCED, exactly (RULE_BLOCK is read once, at import, as on a live Mac)."""
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    monkeypatch.setattr(handoff, "RULE_BLOCK", handoff.block())


def test_block_without_an_owner_name_says_the_owner():
    assert handoff.block("") == ANNOUNCED.replace("Casey", "the owner")
    assert handoff.block("Casey") == ANNOUNCED


def test_parses_the_template_with_its_notes():
    p = handoff.parse(TEMPLATE.format(written="2026-11-28 7:55 PM"))
    assert p["status"] == "PENDING" and p["start"] == "NOW"
    assert p["written"] == datetime(2026, 11, 28, 19, 55).timestamp()


@pytest.mark.parametrize("text,status,start", [
    ("status:pending\nstart:now", "PENDING", "NOW"),
    ("  STATUS :   Pending  \n START:   Now  ", "PENDING", "NOW"),
    ("- **Status:** PENDING\n- **Start:** `WAIT_FOR_OWNER`", "PENDING", "WAIT_FOR_OWNER"),
    ("Status: PENDING\nStart: wait for casey", "PENDING", "WAIT_FOR_OWNER"),
    ("Status: PENDING\nStart: Wait-For-Casey (he decides)", "PENDING", "WAIT_FOR_OWNER"),
    ("Status: TAKEN 2026-11-28 8:01 PM\nStart: NOW", "TAKEN", "NOW"),
    ("Status: NONE", "NONE", ""),
    ("Status: maybe\nStart: later", "", ""),
    ("Status: (PENDING, TAKEN <date time>, or NONE)\nStart: (NOW or WAIT_FOR_OWNER)", "", ""),
    ("", "", ""),
])
def test_status_and_start_tolerance(text, status, start):
    p = handoff.parse(text)
    assert (p["status"], p["start"]) == (status, start)


@pytest.mark.parametrize("raw,expect", [
    ("2026-11-28 7:55 PM", datetime(2026, 11, 28, 19, 55)),
    ("2026-11-28 7:55pm", datetime(2026, 11, 28, 19, 55)),
    ("2026-11-28 19:55", datetime(2026, 11, 28, 19, 55)),
    ("2026-11-28T19:55:00", datetime(2026, 11, 28, 19, 55)),
    ("2026-11-28", datetime(2026, 11, 28)),
    ("Nov 28, 2026 7:55 PM", datetime(2026, 11, 28, 19, 55)),
    ("2026-11-28 7:55 PM MST", datetime(2026, 11, 28, 19, 55)),
])
def test_written_formats(raw, expect):
    assert handoff.parse_written(raw) == expect.timestamp()


def test_unreadable_written_is_none():
    assert handoff.parse("Written: last Tuesday")["written"] is None


# ---------------------------------------------------------------- the CLAUDE.md block

def test_block_is_exactly_the_announced_text():
    assert handoff.RULE_BLOCK == ANNOUNCED
    assert handoff.RULE_HEADING == ANNOUNCED.splitlines()[0]


def test_block_created_when_absent(tmp_path):
    assert handoff.ensure_rule(tmp_path) == "created"
    assert (tmp_path / "CLAUDE.md").read_text() == ANNOUNCED


@pytest.mark.parametrize("existing", ["# Bot\n\nRules.\n", "# Bot\nno newline", "# Bot\n\n"])
def test_block_appended_once_existing_untouched(tmp_path, existing):
    p = tmp_path / "CLAUDE.md"
    p.write_text(existing)
    assert handoff.ensure_rule(tmp_path) == "added"
    once = p.read_text()
    assert once.startswith(existing) and once.endswith(ANNOUNCED)
    assert "\n\n" + ANNOUNCED.splitlines()[0] in once  # one blank line before the heading
    assert handoff.ensure_rule(tmp_path) == "present"
    assert handoff.ensure_rule(str(tmp_path)) == "present"
    assert p.read_text() == once and once.count(handoff.RULE_HEADING) == 1


def test_block_heading_match_ignores_case_and_spacing(tmp_path):
    old = ANNOUNCED.splitlines(keepends=True)[1]  # only the first bullet: an older block
    (tmp_path / "CLAUDE.md").write_text("x\n  ## session HANDOFF (fleet standard)  \n" + old)
    # (2026-11-28) the heading is found whatever its case and spacing; older text under it
    # is brought up to the standard in place, and nothing is ever appended twice
    assert handoff.ensure_rule(tmp_path) == "updated"
    assert (tmp_path / "CLAUDE.md").read_text() == "x\n" + ANNOUNCED
    assert handoff.ensure_rule(tmp_path) == "present"


def test_the_nov_28_block_is_updated_in_place_to_announce_after_a_clear(tmp_path):
    # (2026-12-07, F-085) every agent's CLAUDE.md holds the Nov 28 block (two bullets): the
    # rollout swaps in the block with the announcement bullet, every other byte kept
    nov28 = "".join(ln for ln in ANNOUNCED.splitlines(keepends=True) if not ln.startswith(("- After a clear", "- When ")))
    assert nov28.count("\n- ") == 2
    p = tmp_path / "CLAUDE.md"
    p.write_text("# Bot\n\n" + nov28 + "\n## Mine\nkept\n")
    assert handoff.ensure_rule(tmp_path) == "updated"
    assert p.read_text() == "# Bot\n\n" + ANNOUNCED + "\n## Mine\nkept\n"
    b = handoff.RULE_BLOCK
    assert "[news]" in b and "[needs you]" in b and "never `[quiet]`" in b and chr(0x2014) not in b
    assert "nothing is pending" in b and "who you are" in b


def test_block_with_foreign_text_under_the_heading_is_left_for_review(tmp_path):
    # (2026-11-29) text that is not the standard's own is never rewritten
    p = tmp_path / "CLAUDE.md"
    p.write_text("x\n## Session handoff (fleet standard)\nmine\n")
    assert handoff.ensure_rule(tmp_path) == "needs_review"
    assert p.read_text() == "x\n## Session handoff (fleet standard)\nmine\n"


def test_block_keeps_a_symlinked_claude_md(tmp_path):
    real = tmp_path / "AGENTS.md"
    real.write_text("# Shared\n")
    (tmp_path / "CLAUDE.md").symlink_to(real)
    assert handoff.ensure_rule(tmp_path) == "added"
    assert (tmp_path / "CLAUDE.md").is_symlink() and real.read_text().endswith(ANNOUNCED)


def test_block_needs_a_real_folder(tmp_path):
    with pytest.raises(FileNotFoundError):
        handoff.ensure_rule(tmp_path / "nope")
    assert fleet._ensure_handoff_rule(str(tmp_path / "nope")).startswith("not added")


def test_cli_handoff_rule(tmp_path, capsys):
    fleet.cmd_handoff_rule([str(tmp_path)])
    assert json.loads(capsys.readouterr().out)["result"] == "created"
    fleet.cmd_handoff_rule([str(tmp_path)])
    assert json.loads(capsys.readouterr().out)["result"] == "present"


# ---------------------------------------------------------------- the decision table

NOW = datetime(2026, 11, 28, 20, 0).timestamp()
FRESH = datetime(2026, 11, 28, 19, 55).timestamp()


def P(status="PENDING", start="NOW", written=FRESH):
    return {"status": status, "start": start, "written": written, "written_raw": ""}


@pytest.mark.parametrize("parsed,last,action,record", [
    (P(), None, "kick", True),                                  # pending / now
    (P(start="WAIT_FOR_OWNER"), None, "skip", False),           # pending / wait: nothing sent
    (P(start=""), None, "skip", False),                         # start unreadable
    (P(status="TAKEN"), None, "skip", False),
    (P(status="NONE"), None, "skip", False),
    (P(status=""), None, "skip", False),
    (P(written=NOW - 8 * 86400), None, "skip", True),           # stale: logged once
    (P(), {"hash": "h1"}, "skip", False),                       # same hash twice
    (P(), {"hash": "other"}, "kick", True),                     # a new handoff
    (None, None, "skip", False),                                # missing file
])
def test_decide(parsed, last, action, record):
    d = handoff.decide(parsed, "h1", last, now=NOW)
    assert (d["action"], d["record"]) == (action, record)


def test_unreadable_written_falls_back_to_file_age():
    assert handoff.decide(P(written=None), "h", None, NOW, mtime=NOW - 60)["action"] == "kick"
    d = handoff.decide(P(written=None), "h", None, NOW, mtime=NOW - 9 * 86400)
    assert d["action"] == "skip" and d.get("stale")


# ---------------------------------------------------------------- the kick (fleet glue)

@pytest.fixture()
def fl(tmp_path, monkeypatch):
    d = tmp_path / "fleet"
    d.mkdir()
    for name, path in {"FLEET_DIR": d, "STATUS_LOG": d / "status.jsonl",
                       "INBOX_DIR": d / "inbox", "PERSONAS": d / "personas.json",
                       "POLICY": d / "policy.json", "NAG_MUTES": d / "nag-mutes.json",
                       "LINEAGE": d / "lineage.json", "OPERATOR": d / "operator.json",
                       "MESSAGES_LOG": d / "messages.jsonl",
                       "HANDOFF_KICKS": d / "handoff-kicks.json",
                       "AUTOWAKE_STATE": d / "autowake.json"}.items():
        monkeypatch.setattr(fleet, name, path)
    monkeypatch.setattr(fleet, "_this_machine", lambda: "testmac")
    monkeypatch.setattr(fleet, "_tmux_panes", lambda: {})
    fleet._spawned = []
    monkeypatch.setattr(fleet, "_spawn_autowake", lambda sid, watch=False: fleet._spawned.append(sid))
    fleet._watched = []
    monkeypatch.setattr(fleet, "_ensure_autowake_watch", lambda sid: fleet._watched.append(sid) or True)
    folder = tmp_path / "Bot"
    folder.mkdir()
    fleet._folder = folder
    return fleet


def persona(fl, sid, name="Bot", **kw):
    reg = json.loads(fl.PERSONAS.read_text()) if fl.PERSONAS.exists() else {}
    reg[sid] = {"name": name, "pane": "%5", "cwd": str(fl._folder), **kw}
    fl.PERSONAS.write_text(json.dumps(reg))


def write_handoff(fl, status="PENDING", start="NOW", days_ago=0.0, extra=""):
    (fl._folder / "HANDOFF.md").write_text(
        f"# Handoff\nStatus: {status}\nStart: {start}\nWritten: {now_text(days_ago)}\n"
        f"## Next action\nGo.{extra}\n")


def start(fl, sid, source="clear", **kw):
    return fl._handoff_kick({"event": "SessionStart", "session_id": sid, "cwd": str(fl._folder),
                             "source": source, **kw})


def inbox(fl, sid):
    p = fl.INBOX_DIR / f"{sid}.jsonl"
    return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


def test_pending_now_kicks_once_with_message_and_wake(fl):
    persona(fl, "S1")
    write_handoff(fl)
    d = start(fl, "S1")
    assert d["action"] == "kick" and fl._spawned == ["S1"] and fl._watched == ["S1"]
    (row,) = inbox(fl, "S1")
    assert row["text"] == handoff.KICK_TEXT and row["from"] and row["driven"] == "handoff"
    assert "Start: NOW" in row["text"]
    # a resume of the same conversation, or another clear, with the same handoff: nothing
    assert start(fl, "S1", source="resume")["action"] == "skip"
    assert len(inbox(fl, "S1")) == 1 and fl._spawned == ["S1"] and fl._watched == ["S1"]
    log = [json.loads(x) for x in fl.MESSAGES_LOG.read_text().splitlines()]
    assert [r["outcome"] for r in log] == ["delivered"] and log[0]["kind"] == "handoff-kick"


def test_a_new_handoff_kicks_again(fl):
    persona(fl, "S1")
    write_handoff(fl)
    start(fl, "S1")
    write_handoff(fl, extra=" Then ship.")
    assert start(fl, "S1")["action"] == "kick" and fl._spawned == ["S1", "S1"]


@pytest.mark.parametrize("status,start_", [("PENDING", "WAIT_FOR_OWNER"), ("TAKEN 2026-11-28 8 PM", "NOW"),
                                          ("NONE", "NOW")])
def test_nothing_sent(fl, status, start_):
    persona(fl, "S1")
    write_handoff(fl, status=status, start=start_)
    assert start(fl, "S1")["action"] == "skip"
    assert inbox(fl, "S1") == [] and fl._spawned == [] and not fl.HANDOFF_KICKS.exists()


def test_missing_file_sends_nothing(fl):
    persona(fl, "S1")
    assert start(fl, "S1")["why"] == "no HANDOFF.md" and fl._spawned == []


def test_stale_is_skipped_and_logged_once(fl):
    persona(fl, "S1")
    write_handoff(fl, days_ago=8)
    assert start(fl, "S1").get("stale")
    assert start(fl, "S1")["action"] == "skip"
    log = [json.loads(x) for x in fl.MESSAGES_LOG.read_text().splitlines()]
    assert [r["outcome"] for r in log] == ["skipped_stale"]
    assert inbox(fl, "S1") == [] and fl._spawned == []


def test_compact_and_strangers_are_never_kicked(fl):
    write_handoff(fl)
    assert start(fl, "X")["why"] == "not a fleet persona"  # a session fleet did not launch
    persona(fl, "S1")
    assert start(fl, "S1", source="compact")["action"] == "skip"
    persona(fl, "C1", name="Cx", harness="codex")
    assert "codex" in start(fl, "C1")["why"]
    assert fl._spawned == []


def test_a_revived_session_is_found_by_its_fleet_tmux_session(fl, monkeypatch):
    """A revive registers the new id only after the hook ran: the folder plus the pane's
    so-<name> tmux session identify the persona; a pane elsewhere does not."""
    persona(fl, "OLD")
    write_handoff(fl)
    monkeypatch.setattr(fl, "_tmux_panes", lambda: {"%9": {"session": "so-Bot"},
                                                    "%8": {"session": "scratch"}})
    assert start(fl, "OTHER", source="resume", pane="%8")["action"] == "skip"
    assert start(fl, "NEW", source="resume", pane="%9")["action"] == "kick"
    assert fl._spawned == ["NEW"]


def test_hook_clear_end_to_end(fl, monkeypatch):
    """The real hook (cmd_log) on a simulated /clear: SessionEnd of the persona's id, then
    SessionStart of a new id from the same CLI process. Lineage carries the persona over,
    and the new id gets the kick in its inbox and the wake."""
    persona(fl, "OLD")
    write_handoff(fl)
    monkeypatch.setenv("CLAUDE_PID", "4242")
    monkeypatch.delenv("TMUX_PANE", raising=False)
    for ev, sid, extra in (("SessionEnd", "OLD", {"reason": "clear"}),
                           ("SessionStart", "NEW", {"source": "clear"})):
        monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps(
            {"hook_event_name": ev, "session_id": sid, "cwd": str(fl._folder), **extra})))
        fl.cmd_log()
    assert "NEW" in json.loads(fl.PERSONAS.read_text())
    assert [r["text"] for r in inbox(fl, "NEW")] == [handoff.KICK_TEXT]
    assert fl._spawned == ["NEW"]
    state = json.loads(fl.HANDOFF_KICKS.read_text())
    assert state["Bot"]["sid"] == "NEW" and state["Bot"]["outcome"] == "kicked"


def test_hook_never_breaks_on_a_kick_error(fl, monkeypatch):
    monkeypatch.setattr(fl, "_handoff_kick", lambda r: 1 / 0)
    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps(
        {"hook_event_name": "SessionStart", "session_id": "A", "cwd": "/p", "source": "clear"})))
    fl.cmd_log()
    assert json.loads(fl.STATUS_LOG.read_text())["source"] == "clear"
