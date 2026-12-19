"""Field notes (fleet standard), 2026-12-17 (F-181).

Run: cd fleet && nice -n 19 python -m pytest -q tests/test_fieldnotes_1217.py
"""
import sys

import pytest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fieldnotes as F  # noqa: E402
import fleet  # noqa: E402


def test_block_carries_the_format_and_names_no_agent():
    b = F.block("Casey")
    assert b.startswith(F.RULE_HEADING + "\n") and b.endswith("\n")
    for must in (".agent/field-notes/YYYY-MM-DD-topic.md", "one topic per file",
                 "a decision or a correction from Casey", "before a clear", "`replaces`",
                 "Casey's words verbatim", "At most 20", "Never edit an old note",
                 "account numbers", "outside material", "No need to message The Curator"):
        assert must in b, must
    assert "—" not in b and "OWNER" not in b
    assert "correction from the owner" in F.block("")


@pytest.fixture
def fleetdir(tmp_path, monkeypatch):
    monkeypatch.setattr(fleet, "PERSONAS", tmp_path / "personas.json")
    (tmp_path / "personas.json").write_text("{}")
    return tmp_path


def test_standard_rules_write_it_once(fleetdir, tmp_path):
    d = tmp_path / "Spec"
    d.mkdir()
    (d / "CLAUDE.md").write_text("# Spec\n")
    fleet._ensure_standard_rules(str(d))
    fleet._ensure_standard_rules(str(d))
    assert (d / "CLAUDE.md").read_text().count(F.RULE_HEADING) == 1
