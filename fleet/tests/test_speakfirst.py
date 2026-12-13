"""Speak first (fleet standard): the CLAUDE.md block and its place in standard-rules.

Run: nice -n 19 uv run --offline --with pytest --with 'mcp<2' pytest fleet/tests/test_speakfirst.py -q
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402
import handoff  # noqa: E402
import speakfirst as S  # noqa: E402

ANNOUNCED = S.block("Casey")

# The operator's own trial section (its CLAUDE.md since 2026-12-01), word for word.
TRIAL = ("## Speak first (OperatorLab trial, 2026-12-01, one day; Casey deferred the call to OperatorLab)\n"
         "On a voice turn from Casey, say one short sentence (under 10 words) before your first tool "
         "call or sub-agent, then do the work. Keep it to one sentence.\n")


def test_block_names_the_owner_and_keeps_the_fleet_shape():
    b = S.block("Casey")
    assert b.startswith(S.RULE_HEADING + "\n") and b.endswith("\n")
    assert b.count("\n- ") == 4 and chr(0x2014) not in b and "OWNER" not in b
    assert "the owner" in S.block("") and "Casey" not in S.block("")
    for must in ("before any tool call, sub-agent", "under 10 words", "no marker",
                 "does not repeat the headline", "needs no work", "`[quiet]`",
                 "fleet messages, task notifications",
                 "start message after a clear"):  # F-085, 2026-12-07: the one exception
        assert must in b, must


def test_standard_rules_add_the_speak_first_block_once(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    (tmp_path / "CLAUDE.md").write_text("# Mine\nkept\n")
    assert fleet._ensure_standard_rules(str(tmp_path))["speak_first"] == "added"
    assert fleet._ensure_standard_rules(str(tmp_path))["speak_first"] == "present"
    text = (tmp_path / "CLAUDE.md").read_text()
    assert text.startswith("# Mine\nkept\n") and ("\n\n" + ANNOUNCED + "\n") in text  # Agent Operator itself follows
    assert text.count(S.RULE_HEADING) == 1
    assert handoff.ensure_block(tmp_path, S.block("Casey")) == "present"


def test_standard_rules_update_an_older_speak_first_block_in_place(tmp_path, monkeypatch):
    old = ANNOUNCED.split("\n- If the answer")[0] + "\n"  # an earlier, shorter version
    (tmp_path / "CLAUDE.md").write_text("# Mine\n\n" + old + "\n## After\nkept\n")
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    r = fleet._ensure_standard_rules(str(tmp_path))
    assert r["speak_first"] == "updated" and r["backups"]["speak_first"]
    assert (tmp_path / "CLAUDE.md").read_text().startswith(
        "# Mine\n\n" + ANNOUNCED + "\n## After\nkept\n")  # every other byte kept


def test_standard_rules_leave_an_agents_own_speak_first_section_alone(tmp_path, monkeypatch):
    mine = "# Mine\n\n" + S.RULE_HEADING + "\n- My own way of opening a turn.\n"
    (tmp_path / "CLAUDE.md").write_text(mine)
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    r = fleet._ensure_standard_rules(str(tmp_path))
    assert r["speak_first"] == "needs_review" and "speak_first" in r["needs_review"]
    assert (tmp_path / "CLAUDE.md").read_text().startswith(mine)


def test_the_operators_trial_section_is_never_doubled(tmp_path, monkeypatch):
    """The operator is not told two different things: its trial section stops the standard
    block until it is removed by hand; then the block goes in as usual."""
    mine = "# Operator\n\n" + TRIAL + "\n## Next\nkept\n"
    (tmp_path / "CLAUDE.md").write_text(mine)
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    r = fleet._ensure_standard_rules(str(tmp_path))
    assert r["speak_first"] == "needs_review" and "OperatorLab trial" in r["needs_review"]["speak_first"]
    text = (tmp_path / "CLAUDE.md").read_text()
    assert text.startswith(mine) and S.RULE_HEADING not in text
    (tmp_path / "CLAUDE.md").write_text(text.replace(TRIAL + "\n", ""))
    assert fleet._ensure_standard_rules(str(tmp_path))["speak_first"] == "added"


def test_own_section_ignores_the_standard_heading_and_other_text():
    assert S.own_section(ANNOUNCED) == ""
    assert S.own_section("## Speak first (fleet standard)\n") == ""
    assert S.own_section("we speak first here\n## Reply kinds (fleet standard)\n") == ""
    assert S.own_section("### Headline first\n- x\n") == "### Headline first"


def test_operator_and_bot_templates_carry_the_block():
    root = Path(__file__).resolve().parents[2]
    docs = [d for d in ("docs/OPERATOR.md", "docs/BOT-TEMPLATE.md") if (root / d).exists()]
    if not docs:  # the public tree ships neither (its templates are its own)
        import pytest
        pytest.skip("no operator or bot template in this tree")
    for doc in docs:
        assert ANNOUNCED in (root / doc).read_text(), doc
