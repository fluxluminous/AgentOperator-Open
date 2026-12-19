"""The product alone (AO_EXTENSIONS=off): standard-rules writes only the product's blocks and
reports only their keys, whatever fleet settings are present, and no block the fleet writes
matches the mirror scanner's hard (never overridable) terms (scripts/mirror, when this checkout has it).

Run: AO_EXTENSIONS=off voice/bridge/.venv/bin/python -m pytest fleet/tests/test_product_alone.py -q
"""
import importlib.util
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import extensions  # noqa: E402
import fleet  # noqa: E402

REPO = Path(__file__).resolve().parents[2]
PRODUCT_KEYS = {"handoff", "open_loops", "human_files", "screen_control", "reply_kinds", "git_repos",
                "speak_first", "system_asks", "other_agents", "projects", "field_notes"}
SETTINGS = {"FLEET_OWNER_NAME": "Jordan", "FLEET_GTD_LOOP_RULE": "1", "FLEET_TASK_LOOP_RULE": "1",
            "FLEET_GIT_REPOS_RULE": "1"}


@pytest.fixture
def alone(monkeypatch):
    monkeypatch.setenv("AO_EXTENSIONS", "off")
    extensions._REG = None
    yield
    extensions._REG = None


def _private_rules():
    """The scanner's private term rules, or None when this checkout has no scripts/mirror."""
    f = REPO / "scripts" / "mirror" / "scan.py"
    if not f.is_file():
        return None
    spec = importlib.util.spec_from_file_location("ao_mirror_scan", f)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod, [r for r in mod.load_terms() if r.hard]  # the never-overridable rule


def test_standard_rules_report_only_the_product_blocks(alone, monkeypatch, tmp_path):
    for k, v in SETTINGS.items():
        monkeypatch.setenv(k, v)
    d = tmp_path / "agent"
    d.mkdir()
    r = fleet._ensure_standard_rules(str(d))
    assert set(r) == PRODUCT_KEYS and all(v in ("created", "added") for v in r.values()), r


def test_no_block_holds_a_private_term(alone, monkeypatch, tmp_path):
    got = _private_rules()
    if got is None:
        pytest.skip("no scripts/mirror in this checkout")
    scan, rules = got
    assert rules, "the scanner has no hard rule"
    for k, v in SETTINGS.items():
        monkeypatch.setenv(k, v)
    d = tmp_path / "agent"
    d.mkdir()
    fleet._ensure_standard_rules(str(d))
    text = (d / "CLAUDE.md").read_text()
    assert scan.text_term_hits(text, rules) == []
    import loops
    for gtd in (False, True):
        for task in (False, True):
            assert scan.text_term_hits(fleet._loops_block(str(tmp_path), "Jordan"), rules) == []
            assert scan.text_term_hits(loops.block("Jordan", gtd=gtd, task=task), rules) == []
