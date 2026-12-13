"""The operator's hidden support agent, the stock operator's CLAUDE.md, and the gates that keep
both off an owner's fleet (ported from the public repo: 404e961, 56fb54c, 4dd7f64).

Gates under test:
- _stock_operator(): true only when neither ~/.agentoperator/owner/OPERATOR.md nor the
  checkout's docs/OPERATOR.md exists. The conftest gives every test an owner OPERATOR.md, so
  the default here is the owner's fleet; `stock()` removes it.
- _support_agent_on(): fleet/config.json "support_agent" wins when set; absent, a stock
  operator only.
On the owner's fleet nothing changes: the operator's CLAUDE.md is the owner's file byte for
byte, no support agent is created, no persona gets a shown name, and no hidden row appears.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_support_agent.py -q
"""
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402


@pytest.fixture
def fleet_dir(monkeypatch, tmp_path):
    monkeypatch.setattr(fleet, "OPERATOR", tmp_path / "operator.json")
    monkeypatch.setattr(fleet, "OPERATOR_HOME", tmp_path / "op")
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "_this_machine", lambda: "graymac")
    monkeypatch.setattr(fleet, "_hosts", lambda: {})
    monkeypatch.setattr(fleet, "_pre_trust", lambda p: None)
    monkeypatch.setattr(fleet, "_push_operator_cfg", lambda *a, **k: {})
    return tmp_path


def stock(monkeypatch):
    monkeypatch.setattr(fleet, "OWNER_OPERATOR_DOC", fleet.OWNER_OVERLAY / "absent-OPERATOR.md")
    assert fleet._stock_operator()


def config(data):
    fleet.FLEET_CONFIG.write_text(json.dumps(data))


# ---- the gates

def test_owner_fleet_gates_are_off_and_the_key_wins(fleet_dir, monkeypatch):
    assert not fleet._stock_operator() and not fleet._support_agent_on()
    config({"support_agent": True})
    assert fleet._support_agent_on()
    stock(monkeypatch)
    config({})
    assert fleet._support_agent_on()
    config({"support_agent": False})
    assert not fleet._support_agent_on()
    config({"support_agent": "yes"})  # not a boolean: as if unset
    assert fleet._support_agent_on()


def test_the_owner_overlay_also_makes_a_non_stock_operator(fleet_dir, monkeypatch):
    stock(monkeypatch)
    fleet.OWNER_OVERLAY.mkdir(parents=True)
    (fleet.OWNER_OVERLAY / "OPERATOR.md").write_text("mine")
    assert not fleet._stock_operator() and fleet._operator_claude_md() == "mine"


def test_owner_operator_claude_md_is_byte_identical(fleet_dir):
    """GATE: with docs/OPERATOR.md present, the operator's CLAUDE.md is that file word for word,
    exactly as private wrote it before (src.read_text() into CLAUDE.md)."""
    text = "# Operator\n\nThe owner's own words, {{OWNER_LINE}} left alone.\n"
    fleet.OWNER_OPERATOR_DOC.write_text(text)
    path = fleet._operator_workspace()
    assert (Path(path) / "CLAUDE.md").read_text() == text
    assert fleet._operator_claude_md() == text


def test_the_real_docs_operator_md_wins_over_the_template(monkeypatch):
    """In this checkout docs/OPERATOR.md is the owner's (it is never in the public repo): it is
    what the operator gets, word for word. Skipped where it is absent (the public mirror)."""
    real = fleet._REPO_DIR / "docs" / "OPERATOR.md"
    if not real.exists():
        pytest.skip("no docs/OPERATOR.md in this checkout (public mirror)")
    monkeypatch.setattr(fleet, "OWNER_OPERATOR_DOC", real)
    assert not fleet._stock_operator() and fleet._operator_claude_md() == real.read_text()


def test_owner_fleet_operator_set_is_as_before(fleet_dir, monkeypatch):
    """GATE: `operator set` on the owner's fleet: no title, no support agent, the old
    identity text, and the result has no system_agent key."""
    kw = {}
    monkeypatch.setattr(fleet, "_operator_sid", lambda: "")
    monkeypatch.setattr(fleet, "_create_persona", lambda *a, **k: kw.update(k, prompt=k.get("prompt")) or {"ok": True})
    monkeypatch.setattr(fleet, "_ensure_system_agent", lambda *a, **k: pytest.fail("support agent made"))
    r = fleet._set_operator("graymac")
    assert kw["title"] == "" and "system_agent" not in r
    assert "do not edit code" in kw["prompt"]  # the owner's operator identity, unchanged
    assert list(r)[:3] == ["operator", "persona", "created"]


def test_stock_operator_set_shows_operator_and_adds_the_support_agent(fleet_dir, monkeypatch):
    stock(monkeypatch)
    kw = {}
    monkeypatch.setattr(fleet, "_operator_sid", lambda: "")
    monkeypatch.setattr(fleet, "_create_persona", lambda *a, **k: kw.update(k) or {"ok": True})
    monkeypatch.setattr(fleet, "_ensure_system_agent", lambda *a, **k: {"system_agent": "created"})
    r = fleet._set_operator("graymac")
    assert kw["title"] == "OPERATOR" and r["system_agent"] == {"system_agent": "created"}
    assert "get things done" in kw["prompt"] and "do not edit code" not in kw["prompt"]
    md = (fleet.OPERATOR_HOME / "CLAUDE.md").read_text()
    assert "{{" not in md and fleet.SYSTEM_AGENT_NAME in md and fleet.ALERT_TOOL in md


def test_owner_fleet_never_gets_a_support_agent(fleet_dir, monkeypatch, capsys):
    """GATE: `fleet.py system-agent` and `operator workspace` change nothing on the owner's fleet."""
    monkeypatch.setattr(fleet, "_create_persona", lambda *a, **k: pytest.fail("support agent made"))
    monkeypatch.setattr(fleet, "_edit_personas", lambda m: pytest.fail("registry edited"))
    fleet.cmd_system_agent([])
    out = json.loads(capsys.readouterr().out)
    assert out["system_agent"] == "off" and "support_agent" in out["why"]
    assert not fleet.SYSTEM_AGENT_HOME.exists()
    monkeypatch.setattr(fleet, "_operator_sid", lambda: "op1")
    monkeypatch.setattr(fleet, "_ensure_standard_rules", lambda f: pytest.fail("operator blocks rewritten"))
    fleet.cmd_operator(["workspace"])
    assert json.loads(capsys.readouterr().out) == {"path": str(fleet.OPERATOR_HOME)}


# ---- the support agent (stock install)

def test_system_agent_is_added_once_and_hidden(fleet_dir, monkeypatch):
    stock(monkeypatch)
    home = fleet.SYSTEM_AGENT_HOME
    reg = {}

    def create(name, cwd, prompt="", **k):
        reg["sid1"] = {"name": name, "cwd": cwd, "shown_name": k.get("title"), "hidden": k.get("hidden")}
        return {"created": name, "session_id": "sid1"}
    monkeypatch.setattr(fleet, "_create_persona", create)
    monkeypatch.setattr(fleet, "_personas", lambda: dict(reg))
    first = fleet._ensure_system_agent()
    assert first["system_agent"] == "created" and first["hidden"] is True
    assert reg["sid1"]["name"] == fleet.SYSTEM_AGENT and reg["sid1"]["shown_name"] == fleet.SYSTEM_AGENT_NAME
    assert reg["sid1"]["hidden"] is True
    assert fleet._ensure_system_agent()["system_agent"] == "already there"  # never a second one
    md = (home / "CLAUDE.md").read_text()
    assert fleet.SYSTEM_AGENT_NAME in md and "{{" not in md
    assert "Never commit in the Agent Operator folder" in md and "## You are hidden" in md
    settings = json.loads((home / ".claude" / "settings.json").read_text())
    assert settings["permissions"]["additionalDirectories"] == [str(fleet._REPO_DIR)]
    (home / "CLAUDE.md").write_text("mine")
    fleet._system_agent_workspace()
    assert (home / "CLAUDE.md").read_text() == "mine"  # an existing CLAUDE.md is never overwritten


def test_the_key_turns_it_on_for_the_owner_too(fleet_dir, monkeypatch):
    config({"support_agent": True})
    kw = {}
    monkeypatch.setattr(fleet, "_personas", lambda: {})
    monkeypatch.setattr(fleet, "_create_persona", lambda *a, **k: kw.update(k) or {"session_id": "s"})
    assert fleet._ensure_system_agent()["system_agent"] == "created" and kw["hidden"] is True


def test_a_visible_op_tech_is_converted_to_the_hidden_agent_never_a_second_one(fleet_dir, monkeypatch):
    """A public install made when the support agent was a visible "OP TECH" with Remote Control
    (registry "title"): `fleet.py system-agent` marks it hidden, renames it, keeps its CLAUDE.md
    (names swapped, a short hidden note added once), restarts it only through the fleet's
    idle-only restart, and never creates another agent."""
    stock(monkeypatch)
    home = fleet.SYSTEM_AGENT_HOME
    home.mkdir(parents=True)
    (home / "CLAUDE.md").write_text("# OP TECH\nYou are OP TECH, the system agent.\nMy own note.\n")
    reg = {"sid1": {"name": fleet.SYSTEM_AGENT, "cwd": str(home), "title": "OP TECH"}}
    monkeypatch.setattr(fleet, "_personas", lambda: json.loads(json.dumps(reg)))
    monkeypatch.setattr(fleet, "_edit_personas", lambda mutate: mutate(reg))
    monkeypatch.setattr(fleet, "_follow", lambda sid, succ=None: [sid, "sid1-live"])
    monkeypatch.setattr(fleet, "_create_persona", lambda *a, **k: pytest.fail("made a second agent"))
    restarts = []
    monkeypatch.setattr(fleet, "_restart_session", lambda ref, mode="now", **k:
                        restarts.append((ref, mode)) or {"state": "busy", "why": "it is in the middle of a turn"})
    out = fleet._ensure_system_agent()
    assert out["system_agent"] == "already there" and out["hidden"] is True
    conv = out["converted"]
    assert conv["renamed"] == {"from": "OP TECH", "to": "OPERATOR SUPPORT"}
    assert "keeps Remote Control" in conv["session"] and "middle of a turn" in conv["session"]
    assert restarts == [("sid1-live", "now")]  # the idle-only restart, never "interrupt"
    assert reg["sid1"]["hidden"] is True and reg["sid1"]["shown_name"] == "OPERATOR SUPPORT"
    md = (home / "CLAUDE.md").read_text()
    assert md.startswith("# OPERATOR SUPPORT\nYou are OPERATOR SUPPORT, the system agent.\nMy own note.\n")
    assert md.count(fleet.HIDDEN_NOTE_MARK) == 1 and "The owner never talks to you" in md
    again = fleet._ensure_system_agent()  # second run: already hidden, nothing left to do
    assert "converted" not in again and len(restarts) == 1
    assert (home / "CLAUDE.md").read_text() == md
    # operator workspace converts too, but restarts nothing
    reg["sid1"].pop("hidden")
    monkeypatch.setattr(fleet, "_restart_session", lambda *a, **k: pytest.fail("workspace restarted it"))
    monkeypatch.setattr(fleet, "_operator_sid", lambda: "")
    fleet.cmd_operator(["workspace"])
    assert reg["sid1"]["hidden"] is True


# ---- hidden agents: waits go to the operator, never to the owner

def test_a_hidden_agents_wait_goes_to_the_operator_never_the_owner(fleet_dir):
    v = {"name": "OPERATOR SUPPORT", "machine": "graymac", "state": "needs_attention",
         "summary": "Allow brew install?", "hidden": True, "ask": "", "persona": True}
    assert fleet._owner_wait_class(v, {}, "s1") == "operator"
    assert fleet._owner_wait_class(dict(v, hidden=False), {}, "s1") == "owner"
    lines, *_ = fleet._fleet_triggers({"s1": dict(v, age_m=5, inbox={})}, {}, 30)
    assert lines == []  # never in triage's diff, so never alerted to the owner from there


def test_is_hidden_and_hidden_sid(fleet_dir, monkeypatch):
    assert fleet._is_hidden({"hidden": True}) and not fleet._is_hidden({}) and not fleet._is_hidden(None)
    monkeypatch.setattr(fleet, "_personas", lambda: {"a1": {"name": "atlasbot"}})
    assert not fleet._hidden_sid("a1")
    monkeypatch.setattr(fleet, "_personas", lambda: {"a1": {"name": "atlasbot"},
                                                     "s1": {"name": fleet.SYSTEM_AGENT, "hidden": True}})
    monkeypatch.setattr(fleet, "_successors", lambda: {"s1": "s2"})
    monkeypatch.setattr(fleet, "_follow", lambda sid, succ=None: [sid] + (["s2"] if sid == "s1" else []))
    assert fleet._hidden_sid("s2") and not fleet._hidden_sid("a1")


# ---- the templates

def test_operator_template_lets_the_operator_act(fleet_dir):
    md = fleet._fill_template((fleet._REPO_DIR / "templates" / "operator" / "CLAUDE.md").read_text())
    assert "{{" not in md
    for gone in ("never edit code", "not a developer", "not a worker", "whole job is attention"):
        assert gone not in md
    assert "only the operator" in md and "never ask the owner to use Terminal or tmux" in md
    assert "permission-default set ask --apply --restart" in md and "tap 'Yes, I accept'" in md
    assert fleet.SYSTEM_AGENT_NAME in md and "fleet.py system-agent" in md
    assert f"`{fleet.ALERT_TOOL}" in md


def test_templates_name_only_tools_this_checkout_has_and_no_dashes():
    import re
    tools = set()
    for f in Path(fleet.__file__).parent.glob("*.py"):
        tools |= set(re.findall(r"^\s+def (\w+)\(", f.read_text(), re.M))
    for rel in ("operator/CLAUDE.md", "system-agent/CLAUDE.md", "agent/CLAUDE.md", "../templates/session-rules.md"):
        text = fleet._fill_template((fleet._REPO_DIR / "templates" / rel).read_text())
        assert "—" not in text, rel
        for call in re.findall(r"`(\w+)\(", text):
            assert call in tools, (rel, call)
    rules = (fleet._REPO_DIR / "templates" / "session-rules.md").read_text()
    assert "the owner's private rules" not in rules
