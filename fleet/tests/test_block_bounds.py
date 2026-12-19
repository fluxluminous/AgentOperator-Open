"""(2026-11-29) A fleet standard block update replaces only the block's own lines.

The bug: `standard-rules` on an agent folder replaced everything from `## Open loops (fleet
standard)` down to the next `## ` heading, deleting seven `###` sections the agent had
written after the block. FIXTURE is that file's shape, trimmed, with neutral text.
"""

import json

import pytest

import fleet
import handoff
import humanfiles
import loops

OWNER = "Alex"
NEW_LOOPS = loops.block(OWNER)
OLD_LOOPS = NEW_LOOPS.rsplit("- To put a loop aside", 1)[0]  # the block before 2026-11-28

TAIL = """
### No dialogs on the screen (2026-11-25)

The owner, after repeated password dialogs: "please make sure this does not happen again."

- Nothing you run may raise a dialog on the screen.
- Git over existing SSH keys only.

### Scheduled checkups (set 2026-10-27)

- **One check-in: 9:00 AM, Monday to Friday.**
- **Test without sending:** `tools/checkup.sh --dry-run`.

### One-shot reminders (added 2026-11-04)

- Queue lives in `state/reminders.json`.

### Notes integration (added 2026-10-30)

- Read only.

### Tasks integration (added 2026-11-06)

- Read only.

### List API (added 2026-11-05)

- The list API runs on port 8000.

### Mirror (re-integrated 2026-10-29)

- Mirrors one way.

---

## Setup notes (read first)

### Pairing

Use the namespaced state dir.
"""

FIXTURE = ("# Bot\n\nA short description.\n\n---\n\n## Standing rules (set 2026-10-27)\n\n"
           "- **Voice-first replies.** Short spoken prose.\n\n" + handoff.RULE_BLOCK + "\n"
           + OLD_LOOPS + TAIL)


@pytest.fixture
def folder(tmp_path):
    d = tmp_path / "bot"
    d.mkdir()
    return d


def _run(d, block=NEW_LOOPS):
    return handoff.ensure_block_detail(d, block)


def test_the_reported_case_keeps_every_section_after_the_block(folder):
    p = folder / "CLAUDE.md"
    p.write_text(FIXTURE)
    r = _run(folder)
    assert r["status"] == "updated"
    after = p.read_text()
    assert after == FIXTURE.replace(OLD_LOOPS, NEW_LOOPS)
    assert after.endswith(TAIL) and after.count("\n### ") == FIXTURE.count("\n### ")
    assert open(r["backup"]).read() == FIXTURE  # the old bytes are kept, outside the repo
    assert not str(r["backup"]).startswith(str(folder))
    assert _run(folder) == {"status": "present"}  # idempotent: nothing changes again
    assert p.read_text() == after


@pytest.mark.parametrize("tail", [
    "\n### Mine\n\n- my own rule\n",                   # trailing ### section
    "\nPlain text of my own.\nMore.\n",                # trailing paragraph
    "\n- my own bullet after a blank line\n",          # other bullets after a blank line
    "## Next section\n- not the block\n",              # directly another ## heading
    "### Mine, right after\nkeep\n",                   # directly a ### heading
    "---\n\nkeep\n",                                   # directly a rule
])
def test_text_after_the_block_stays_byte_for_byte(folder, tail):
    p = folder / "CLAUDE.md"
    before = "# Bot\r\n\n" + OLD_LOOPS + tail
    p.write_bytes(before.encode())
    assert _run(folder)["status"] == "updated"
    assert p.read_bytes().decode() == "# Bot\r\n\n" + NEW_LOOPS + tail
    assert _run(folder)["status"] == "present"


@pytest.mark.parametrize("ending", ["", "\n", "\n\n"])
def test_block_at_the_end_of_the_file(folder, ending):
    p = folder / "CLAUDE.md"
    p.write_text("intro\n\n" + OLD_LOOPS.rstrip("\n") + ending)
    assert _run(folder)["status"] == "updated"
    want = "intro\n\n" + (NEW_LOOPS.rstrip("\n") if not ending else NEW_LOOPS + ending[1:])
    assert p.read_text() == want
    assert _run(folder)["status"] == "present"


def test_indented_continuation_lines_belong_to_the_block(folder):
    p = folder / "CLAUDE.md"
    first, rest = OLD_LOOPS.split("\n", 1)[1].split(" one ", 1)
    wrapped = "## Open loops (fleet standard)\n" + first + "\n  one " + rest
    p.write_text(wrapped + "\n### Mine\nkeep\n")
    assert _run(folder)["status"] == "updated"
    assert p.read_text() == NEW_LOOPS + "\n### Mine\nkeep\n"


@pytest.mark.parametrize("body, why", [
    ("\n- Keep every open item in a list\n", "no bullet list"),        # blank after heading
    ("- my own unrelated rule here\n", "not part of the standard"),
    ("- Keep every open item in OPEN_LOOPS.md\n  - my sub point\n", "nested list"),
    ("- Keep every open item in OPEN_LOOPS.md\nwrapped on, no indent\n", "runs on"),
])
def test_an_unclear_block_is_never_rewritten(folder, body, why):
    p = folder / "CLAUDE.md"
    before = "# Bot\n\n## Open loops (fleet standard)\n" + body + "\n### Mine\nkeep\n"
    p.write_text(before)
    n = len(list(handoff.backup_dir().glob("*")))  # the backups other tests already made
    r = _run(folder)
    assert r["status"] == "needs_review" and why in r["why"]
    assert p.read_text() == before
    assert len(list(handoff.backup_dir().glob("*"))) == n  # and no backup was made


def test_a_doubled_heading_is_never_rewritten(folder):
    p = folder / "CLAUDE.md"
    before = OLD_LOOPS + "\n" + OLD_LOOPS
    p.write_text(before)
    assert _run(folder)["status"] == "needs_review"
    assert p.read_text() == before


def test_an_owner_rename_still_bounds_the_block(folder):
    p = folder / "CLAUDE.md"
    p.write_text(humanfiles.block("Sam") + "\n### Mine\nkeep\n")
    assert _run(folder, humanfiles.block(OWNER))["status"] == "updated"
    assert p.read_text() == humanfiles.block(OWNER) + "\n### Mine\nkeep\n"


def test_every_caller_keeps_the_tail(folder, monkeypatch, capsys):
    """standard-rules, handoff-rule and the shared helper used by create_persona and adopt."""
    monkeypatch.setenv("FLEET_OWNER_NAME", OWNER)
    p = folder / "CLAUDE.md"
    old_handoff = handoff.RULE_BLOCK.split("- Before a clear", 1)[0]
    p.write_text("# Bot\n\n" + old_handoff + "\n### Mine A\nkeep a\n\n" + OLD_LOOPS
                 + "\n### Mine B\nkeep b\n")
    fleet.cmd_handoff_rule([str(folder)])
    r = json.loads(capsys.readouterr().out)
    assert r["result"] == "updated" and r["backup"]
    fleet.cmd_standard_rules([str(folder)])
    r = json.loads(capsys.readouterr().out)["result"]
    assert r["handoff"] == "present" and r["open_loops"] == "updated"
    assert r["human_files"] == "added" and set(r["backups"]) == {"open_loops"}
    text = p.read_text()
    assert ("### Mine A\nkeep a\n" in text and "### Mine B\nkeep b\n" in text
            and NEW_LOOPS in text and handoff.RULE_BLOCK in text)
    assert fleet._ensure_standard_rules(str(folder)) == {
        "handoff": "present", "open_loops": "present", "human_files": "present",
        "screen_control": "present", "reply_kinds": "present", "speak_first": "present",
        "system_asks": "present", "other_agents": "present", "projects": "present",
        "field_notes": "present"}


def test_standard_rules_reports_needs_review(folder, monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", OWNER)
    p = folder / "CLAUDE.md"
    before = "## Open loops (fleet standard)\nmy own text\n"
    p.write_text(before)
    r = fleet._ensure_standard_rules(str(folder))
    assert r["open_loops"] == "needs_review" and "open_loops" in r["needs_review"]
    assert p.read_text().startswith(before)  # the other blocks are appended, this one kept
