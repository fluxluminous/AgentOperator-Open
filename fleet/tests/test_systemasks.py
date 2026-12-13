"""Agent Operator itself (fleet standard): the CLAUDE.md block and its place in standard-rules.

Run: cd fleet && nice -n 19 python -m pytest -q tests/test_systemasks.py
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402
import handoff  # noqa: E402
import systemasks as S  # noqa: E402

# The owner's rule, word for word (Dec 10, 2026, after an agent asked Greta to run tmux).
RULE = ("For anything about Agent Operator itself, never ask the person to use Terminal or tmux "
        "or to deal with technical details: do it yourself, or tell the operator. Your own "
        "project's technical work with a technical user is not covered.")


def test_block_carries_the_rule_word_for_word():
    b = S.block("Casey")
    assert b.startswith(S.RULE_HEADING + "\n") and b.endswith("\n")
    assert b.count("\n- ") == 1 and "—" not in b and RULE in b
    assert "one-line install on a brand new Mac" in b
    assert S.block("") == b  # names nobody: "the person" is whoever is at the Mac or phone


def test_standard_rules_add_it_once(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    (tmp_path / "CLAUDE.md").write_text("# Mine\nkept\n")
    assert fleet._ensure_standard_rules(str(tmp_path))["system_asks"] == "added"
    assert fleet._ensure_standard_rules(str(tmp_path))["system_asks"] == "present"
    text = (tmp_path / "CLAUDE.md").read_text()
    assert text.startswith("# Mine\nkept\n") and text.count(S.RULE_HEADING) == 1
    assert handoff.ensure_block(tmp_path, S.block()) == "present"


def test_standard_rules_add_it_without_an_owner_name(tmp_path, monkeypatch):
    monkeypatch.delenv("FLEET_OWNER_NAME", raising=False)
    monkeypatch.setattr(fleet, "_owner_name", lambda: "")
    assert fleet._ensure_standard_rules(str(tmp_path))["system_asks"] in ("added", "created")


def test_the_permission_question_never_sends_the_person_to_terminal():
    q = fleet.MAC_MODE_QUESTION
    assert "fleet.py" not in q and "Terminal" not in q and "ask any agent" in q
