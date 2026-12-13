"""Screen control (fleet standard): the CLAUDE.md block and its place in standard-rules.

Run: nice -n 19 uv run --offline --with pytest --with 'mcp<2' pytest fleet/tests/test_screencontrol.py -q
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402
import handoff  # noqa: E402
import screencontrol as S  # noqa: E402

# The block with the owner "Casey" (2026-12-03): fleet-helper is the one screen tool on every
# Mac, the community computer-use MCP is retired. Never reword it without his say-so.
ANNOUNCED = S.block("Casey")


def test_block_names_the_owner_and_keeps_the_fleet_shape():
    b = S.block("Casey")
    assert b.startswith(S.RULE_HEADING + "\n") and b.endswith("\n")
    assert b.count("\n- ") == 6 and "—" not in b and "OWNER" not in b
    assert "2026-12-10" not in b  # the product carries no one's quote (a fleet's extension may add it)
    assert "needs Casey's yes each time" in b
    assert "the owner's yes" in S.block("") and "Casey" not in S.block("")
    for must in ("`~/.local/bin/fleet-helper`", "fleet-helper screenshot", "fleet-helper windows",
                 "fleet-helper acquire", "always `fleet-helper release", "Claude in Chrome",
                 "`cu-community`", "`computer-use-mcp`", "raw `screencapture`",
                 "fleet-helper status", "to the operator"):
        assert must in b, must


def test_block_brings_a_web_page_to_the_front_before_asking():
    # Casey, 2026-12-10: agents asked him to type a password while the page was minimized,
    # behind another window or on another tab.
    b = S.block("Casey")
    for must in ("Before you ask Casey to do something on a web page",
                 "bring that exact page to the front", "naming the Mac",
                 "not at that Mac", "which Mac, which window, which tab",
                 "Never type a password", "`fleet-helper activate \"Google Chrome\"`",
                 "cmd+shift+a", "Window menu", "lists Google Chrome first",
                 "release the lease before you ask"):
        assert must in b, must
    generic = S.block("")  # no owner named (the public template): the rule without his quote
    assert "Before you ask the owner to do something" in generic
    assert "2026-12-10" not in generic and "QUOTE" not in generic and "on screen. If" in generic


def test_standard_rules_bring_the_four_bullet_block_up_to_date(tmp_path, monkeypatch):
    # Every agent rolled out before Dec 10 holds the first four bullets: the rollout must
    # replace them in place (update), never needs_review, every other byte kept.
    four = ANNOUNCED.split("\n- Before you ask")[0] + "\n"
    assert four.count("\n- ") == 4
    (tmp_path / "CLAUDE.md").write_text("# Mine\n\n" + four + "\n## After\nkept\n")
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    r = fleet._ensure_standard_rules(str(tmp_path))
    assert r["screen_control"] == "updated" and "needs_review" not in r
    assert (tmp_path / "CLAUDE.md").read_text().startswith(
        "# Mine\n\n" + ANNOUNCED + "\n## After\nkept\n")
    assert fleet._ensure_standard_rules(str(tmp_path))["screen_control"] == "present"


def test_operator_and_bot_templates_carry_the_block():
    root = Path(__file__).resolve().parents[2]
    docs = [d for d in ("docs/OPERATOR.md", "docs/BOT-TEMPLATE.md") if (root / d).exists()]
    if not docs:  # the public tree ships neither (its templates are its own)
        import pytest
        pytest.skip("no operator or bot template in this tree")
    import re
    for doc in docs:
        # A fleet's extension may add its owner's dated words to the rule: compare without them.
        text = re.sub(r' \([A-Z][a-z]+, \d{4}-\d{2}-\d{2}: "[^"]*"\)', "", (root / doc).read_text())
        assert ANNOUNCED in text, doc


def test_standard_rules_add_the_screen_control_block_once(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    (tmp_path / "CLAUDE.md").write_text("# Mine\nkept\n")
    assert fleet._ensure_standard_rules(str(tmp_path))["screen_control"] == "added"
    assert fleet._ensure_standard_rules(str(tmp_path))["screen_control"] == "present"
    text = (tmp_path / "CLAUDE.md").read_text()
    assert text.startswith("# Mine\nkept\n") and ("\n\n" + ANNOUNCED) in text  # reply kinds follow it
    assert text.count(S.RULE_HEADING) == 1
    assert handoff.ensure_block(tmp_path, S.block("Casey")) == "present"


def test_standard_rules_update_an_older_screen_block_in_place(tmp_path, monkeypatch):
    old = ANNOUNCED.split("\n- Browser work")[0] + "\n"  # an earlier, shorter version
    (tmp_path / "CLAUDE.md").write_text("# Mine\n\n" + old + "\n## After\nkept\n")
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    r = fleet._ensure_standard_rules(str(tmp_path))
    assert r["screen_control"] == "updated" and r["backups"]["screen_control"]
    assert (tmp_path / "CLAUDE.md").read_text().startswith(
        "# Mine\n\n" + ANNOUNCED + "\n## After\nkept\n")  # every other byte kept


def test_standard_rules_leave_an_agents_own_screen_section_alone(tmp_path, monkeypatch):
    mine = "# Mine\n\n" + S.RULE_HEADING + "\n- Use my own screen notes.\n"
    (tmp_path / "CLAUDE.md").write_text(mine)
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    r = fleet._ensure_standard_rules(str(tmp_path))
    assert r["screen_control"] == "needs_review" and "screen_control" in r["needs_review"]
    assert (tmp_path / "CLAUDE.md").read_text().startswith(mine)
