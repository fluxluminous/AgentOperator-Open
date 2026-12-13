"""New sessions (fleet standard, 2026-12-06): the CLAUDE.md block's text source (R-056).
Not rolled out yet: standard-rules does not add it until the owner says so."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402
import handoff  # noqa: E402
import newsessions as N  # noqa: E402


def test_block_names_the_owner_and_keeps_the_fleet_shape():
    b = N.block("Casey")
    assert b.startswith(N.RULE_HEADING + "\n") and b.endswith("\n")
    assert b.count("\n- ") == 2 and "—" not in b and "OWNER" not in b
    assert "Casey's explicit spoken yes" in b and "the owner's explicit" in N.block("")
    for must in ("sub-agents", "never as a new visible session", "`create_scratch_session`",
                 "`owner_quote`", "confirmed quote", "`create_persona`"):
        assert must in b, must


def test_block_goes_in_through_the_one_inserter(tmp_path):
    (tmp_path / "CLAUDE.md").write_text("# Mine\nkept\n")
    assert handoff.ensure_block(tmp_path, N.block("Casey")) == "added"
    assert handoff.ensure_block(tmp_path, N.block("Casey")) == "present"


def test_not_rolled_out_by_standard_rules(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    (tmp_path / "CLAUDE.md").write_text("# Mine\n")
    fleet._ensure_standard_rules(str(tmp_path))
    assert N.RULE_HEADING not in (tmp_path / "CLAUDE.md").read_text()
