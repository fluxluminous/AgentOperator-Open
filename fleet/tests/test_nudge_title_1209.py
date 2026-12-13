"""The fleet never takes its own nudge for a session's title (OperatorLab, 2026-12-09): Claude
titles a session copied after an account change from its first prompt, often the wake nudge."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import panesend as ps  # noqa: E402
import fleet  # noqa: E402

NUDGE = "[fleet] You have 1 unread fleet inbox message; they arrive with this prompt. Please read and act on (Branch)"


def test_fleet_typed_and_branch_titles():
    for t in (NUDGE, fleet._nudge_text(2), "[live handoff] Casey is on the line", "  [clock] due now"):
        assert ps.fleet_typed(t), t
    for t in ("OperatorLab", "[WIP] refactor", "Fix [fleet] names", ""):
        assert not ps.fleet_typed(t), t
    assert ps.branch_title("Fix the login (Branch)") and not ps.branch_title("Branch work")


def test_adopt_titles_skip_the_nudge():
    assert fleet._clean_title(NUDGE) == ""
    assert fleet._clean_title("  Fix the\nlogin ") == "Fix the login"
