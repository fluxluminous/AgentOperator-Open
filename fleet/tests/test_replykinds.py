"""Reply kinds (fleet standard): the CLAUDE.md block and its place in standard-rules.

Run: nice -n 19 uv run --offline --with pytest --with 'mcp<2' pytest fleet/tests/test_replykinds.py -q
"""
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402
import handoff  # noqa: E402
import replykinds as R  # noqa: E402

ANNOUNCED = R.block("Casey")
ROOT = Path(__file__).resolve().parents[2]


def test_block_names_the_owner_and_keeps_the_fleet_shape():
    b = R.block("Casey")
    assert b.startswith(R.RULE_HEADING + "\n") and b.endswith("\n")
    assert b.count("\n- ") == 7 and "—" not in b and "OWNER" not in b
    assert "the owner" in R.block("") and "Casey" not in R.block("")
    for must in ("`[needs you]`", "`[news]`", "`[ack]`", "`[quiet]`", "`[attention]`",
                 "End with the one question", "alone on the first line", "Lightning round",
                 "announcement after a clear",  # F-085, 2026-12-07
                 "fenced block tagged `copy`", "plain code block"):  # copy blocks, 2026-12-09
        assert must in b, must


def test_the_copy_tag_in_the_block_is_one_the_app_reads():
    """The block tells agents to tag a fenced block `copy`; the page and the bridge read that tag
    as a copy block (voice/web/copyblock.js COPY_INFO, voice/bridge/app/copyblock.py)."""
    assert "tagged `copy`" in ANNOUNCED
    js = (ROOT / "voice" / "web" / "copyblock.js").read_text()
    py = (ROOT / "voice" / "bridge" / "app" / "copyblock.py").read_text()
    assert "/^(?:copy|text\\s+copy|copy\\s+text)$/i" in js
    assert 'r"(?:copy|text\\s+copy|copy\\s+text)"' in py


def test_the_block_uses_the_markers_the_app_reads():
    """The markers in the block are the ones in the page's table (voice/web/background.js MARKS),
    which the bridge reads too (quietmode.load_marks)."""
    js = (ROOT / "voice" / "web" / "background.js").read_text()
    table = re.search(r"// marks:begin\nexport const MARKS = (.*?);\n// marks:end", js, re.S).group(1)
    for marker in ("[needs you]", "[news]", "[ack]", "[quiet]", "[attention]"):
        assert f'"{marker}"' in table, marker
        assert f"`{marker}`" in ANNOUNCED, marker


def test_standard_rules_add_the_reply_kinds_block_once(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    (tmp_path / "CLAUDE.md").write_text("# Mine\nkept\n")
    assert fleet._ensure_standard_rules(str(tmp_path))["reply_kinds"] == "added"
    assert fleet._ensure_standard_rules(str(tmp_path))["reply_kinds"] == "present"
    text = (tmp_path / "CLAUDE.md").read_text()
    assert text.startswith("# Mine\nkept\n") and "\n\n" + ANNOUNCED + "\n## " in text  # speak first follows
    assert text.count(R.RULE_HEADING) == 1
    assert handoff.ensure_block(tmp_path, R.block("Casey")) == "present"


def test_standard_rules_update_an_older_reply_kinds_block_in_place(tmp_path, monkeypatch):
    old = ANNOUNCED.split("\n- `[ack]`")[0] + "\n"  # an earlier, shorter version
    (tmp_path / "CLAUDE.md").write_text("# Mine\n\n" + old + "\n## After\nkept\n")
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    r = fleet._ensure_standard_rules(str(tmp_path))
    assert r["reply_kinds"] == "updated" and r["backups"]["reply_kinds"]
    assert (tmp_path / "CLAUDE.md").read_text().startswith("# Mine\n\n" + ANNOUNCED + "\n## After\nkept\n")
