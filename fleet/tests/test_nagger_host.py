"""The built-in nagger fails closed: it runs and speaks only on the Mac operator.json
names. A Mac with no operator.json never speaks pokes, so a second Mac cannot repeat
"<agent> has been waiting N hours" through the night."""
import json
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402


@pytest.fixture
def fleet_dir(monkeypatch, tmp_path):
    monkeypatch.setattr(fleet, "OPERATOR", tmp_path / "operator.json")
    monkeypatch.setattr(fleet, "NAG_STATE", tmp_path / "nag-state.json")
    monkeypatch.setattr(fleet, "NAG_MUTES", tmp_path / "nag-mutes.json")
    monkeypatch.setattr(fleet, "ALERTS_LOG", tmp_path / "alerts.jsonl")
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "_this_machine", lambda: "kitchenmac")
    monkeypatch.setattr(fleet, "_personas", lambda: {})
    monkeypatch.setattr(fleet, "_hosts", lambda: {"studiomac": {"ssh": "studiomac"}})
    # one session waiting three hours: due for a spoken poke on the operator host
    since = time.time() - 3 * 3600
    monkeypatch.setattr(fleet, "_all_machines", lambda *a, **k: [{
        "machine": "kitchenmac", "sessions": [{
            "session_id": "s1", "state": "idle", "cwd": "/x/AtlasBot",
            "last_event_ts": since}]}])
    spawned = []

    class FakeProc:
        def __init__(self, cmd, *a, **k):
            spawned.append(cmd)
    monkeypatch.setattr("subprocess.Popen", FakeProc)
    monkeypatch.setattr("subprocess.run", lambda cmd, *a, **k: spawned.append(cmd))
    return tmp_path, spawned


def _set_cfg(tmp, machine):
    (tmp / "operator.json").write_text(json.dumps({"machine": machine, "persona": "operator"}))


def _said(spawned):
    return [c for c in spawned if c and c[0] in ("say", "afplay", "osascript")]


def test_missing_config_means_no_nagging(fleet_dir):
    tmp, spawned = fleet_dir
    assert not fleet._is_operator_host()
    fleet._fleet_attention_pass()
    assert fleet._nag_scan() == []
    fleet._poke("AtlasBot", "kitchenmac", 180, 5, "", "idle")
    assert _said(spawned) == []
    assert not (tmp / "nag-state.json").exists()


def test_non_operator_host_means_no_nagging(fleet_dir):
    tmp, spawned = fleet_dir
    _set_cfg(tmp, "studiomac")
    assert not fleet._is_operator_host()
    fleet._fleet_attention_pass()
    assert fleet._nag_scan() == []
    fleet._poke("AtlasBot", "kitchenmac", 180, 5, "", "idle")
    assert _said(spawned) == []


def test_operator_host_keeps_nagging(fleet_dir):
    tmp, spawned = fleet_dir
    _set_cfg(tmp, "kitchenmac")
    assert fleet._is_operator_host()
    # mechanical ladder as before: pokes 0..3 for a 3 hour wait, the 4th one speaks
    state = {"s1": {"since": fleet._all_machines()[0]["sessions"][0]["last_event_ts"], "pokes": 3}}
    (tmp / "nag-state.json").write_text(json.dumps(state))
    poked = fleet._nag_scan()
    assert poked and poked[0]["session"] == "AtlasBot"
    assert any(c[0] == "say" and "AtlasBot has been waiting" in c[1] for c in spawned)


def test_urgent_alert_on_other_mac_goes_to_operator(fleet_dir, monkeypatch):
    tmp, spawned = fleet_dir
    _set_cfg(tmp, "studiomac")
    calls = []
    monkeypatch.setattr(fleet, "_remote", lambda entry, args, *a, **k:
                        calls.append((entry, args)) or {"alerted": True, "priority": 3})
    r = fleet._alert_owner("Build failed.", priority=3)
    assert r["forwarded_to"] == "studiomac"
    assert calls and calls[0][1][:1] == ["alert"] and "--no-forward" in calls[0][1]
    assert not [c for c in spawned if c[0] == "say"]


def test_urgent_alert_with_no_operator_never_speaks(fleet_dir):
    tmp, spawned = fleet_dir
    r = fleet._alert_owner("Build failed.", priority=3)
    assert r["alerted"] and not r["spoken"]
    assert not [c for c in spawned if c[0] == "say"]


def test_urgent_alert_on_operator_host_speaks(fleet_dir):
    tmp, spawned = fleet_dir
    _set_cfg(tmp, "kitchenmac")
    r = fleet._alert_owner("Build failed. Details follow.", priority=3)
    assert r["spoken"]
    assert ["say", "Build failed."] in spawned


def test_hosts_add_pushes_operator_config(fleet_dir, monkeypatch, capsys):
    tmp, _ = fleet_dir
    _set_cfg(tmp, "studiomac")
    hosts = tmp / "hosts.json"
    monkeypatch.setattr(fleet, "HOSTS", hosts)
    monkeypatch.setattr(fleet, "_hosts", lambda: json.loads(hosts.read_text()) if hosts.exists() else {})
    calls = []
    monkeypatch.setattr(fleet, "_remote", lambda entry, args, *a, **k:
                        calls.append((entry["ssh"], args)) or {"operator": "studiomac"})
    fleet.cmd_hosts(["add", "newmac", "newmac"])
    assert calls == [("newmac", ["operator", "set-config", "studiomac", "operator"])]
    assert "written" in capsys.readouterr().out


def test_operator_set_matches_machine_name_in_any_case(fleet_dir, monkeypatch):
    # `operator set "$(hostname -s)"` passes the name with capitals; the fleet keys it lowercase
    tmp, _ = fleet_dir
    created = []
    monkeypatch.setattr(fleet, "_operator_sid", lambda: "")
    monkeypatch.setattr(fleet, "_operator_workspace", lambda: str(tmp / "op"))
    monkeypatch.setattr(fleet, "_create_persona", lambda *a, **k: created.append(a) or {"ok": True})
    monkeypatch.setattr(fleet, "_push_operator_cfg", lambda *a, **k: {})
    monkeypatch.setattr(fleet, "_ensure_system_agent", lambda: {"system_agent": "created"})
    r = fleet._set_operator("KitchenMac")
    assert r["operator"] == "kitchenmac" and created
    assert r["system_agent"] == {"system_agent": "created"}
    assert json.loads((tmp / "operator.json").read_text())["machine"] == "kitchenmac"
    assert "error" in fleet._set_operator("nosuchmac")


def test_operator_is_shown_in_capitals(fleet_dir, monkeypatch):
    tmp, _ = fleet_dir
    kw = {}
    monkeypatch.setattr(fleet, "_operator_sid", lambda: "")
    monkeypatch.setattr(fleet, "_operator_workspace", lambda: str(tmp / "op"))
    monkeypatch.setattr(fleet, "_create_persona", lambda *a, **k: kw.update(k) or {"ok": True})
    monkeypatch.setattr(fleet, "_push_operator_cfg", lambda *a, **k: {})
    monkeypatch.setattr(fleet, "_ensure_system_agent", lambda: {})
    fleet._set_operator("KitchenMac")
    assert kw["title"] == "OPERATOR"


def test_system_agent_is_added_once(fleet_dir, monkeypatch, tmp_path):
    home = tmp_path / "sysagent"
    monkeypatch.setattr(fleet, "SYSTEM_AGENT_HOME", home)
    monkeypatch.setattr(fleet, "_pre_trust", lambda p: None)
    reg = {}

    def create(name, cwd, prompt="", **k):
        reg["sid1"] = {"name": name, "cwd": cwd, "title": k.get("title"), "hidden": k.get("hidden")}
        return {"created": name, "session_id": "sid1"}
    monkeypatch.setattr(fleet, "_create_persona", create)
    monkeypatch.setattr(fleet, "_personas", lambda: dict(reg))
    first = fleet._ensure_system_agent()
    assert first["system_agent"] == "created"
    assert reg["sid1"]["name"] == fleet.SYSTEM_AGENT and reg["sid1"]["title"] == fleet.SYSTEM_AGENT_NAME
    assert reg["sid1"]["hidden"] is True
    assert fleet._ensure_system_agent()["system_agent"] == "already there"  # never a second one
    md = (home / "CLAUDE.md").read_text()
    assert fleet.SYSTEM_AGENT_NAME in md and "{{" not in md
    assert "Never commit in the Agent Operator folder" in md
    settings = json.loads((home / ".claude" / "settings.json").read_text())
    assert settings["permissions"]["additionalDirectories"] == [str(Path(fleet.__file__).resolve().parent.parent)]
    (home / "CLAUDE.md").write_text("mine")
    fleet._system_agent_workspace()
    assert (home / "CLAUDE.md").read_text() == "mine"  # an existing CLAUDE.md is never overwritten


def test_a_visible_op_tech_is_converted_to_the_hidden_agent_never_a_second_one(fleet_dir, monkeypatch, tmp_path):
    """An install made when the system agent was a visible "OP TECH" with Remote Control:
    `fleet.py system-agent` marks it hidden, renames it, keeps its CLAUDE.md (names swapped, a
    short hidden note added once), restarts it only through the fleet's idle-only restart,
    and never creates another agent. Busy: it says the session keeps Remote Control."""
    home = tmp_path / "sysagent"
    home.mkdir()
    monkeypatch.setattr(fleet, "SYSTEM_AGENT_HOME", home)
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
    assert reg["sid1"]["hidden"] is True and reg["sid1"]["title"] == "OPERATOR SUPPORT"
    md = (home / "CLAUDE.md").read_text()
    assert md.startswith("# OPERATOR SUPPORT\nYou are OPERATOR SUPPORT, the system agent.\nMy own note.\n")
    assert md.count(fleet.HIDDEN_NOTE_MARK) == 1 and "The owner never talks to you" in md
    again = fleet._ensure_system_agent()  # second run: already hidden, nothing left to do
    assert "converted" not in again and len(restarts) == 1
    assert (home / "CLAUDE.md").read_text() == md
    # idle: restarted now, so Remote Control is gone at once
    reg["sid1"].pop("hidden")
    monkeypatch.setattr(fleet, "_restart_session", lambda ref, mode="now", **k: {"state": "restarted"})
    assert "no Remote Control" in fleet._ensure_system_agent()["converted"]["session"]
    # operator workspace converts too, but restarts nothing
    reg["sid1"].pop("hidden")
    monkeypatch.setattr(fleet, "_restart_session", lambda *a, **k: pytest.fail("workspace restarted it"))
    monkeypatch.setattr(fleet, "_operator_workspace", lambda: str(tmp_path / "op"))
    monkeypatch.setattr(fleet, "_operator_sid", lambda: "")
    fleet.cmd_operator(["workspace"])
    assert reg["sid1"]["hidden"] is True


def test_a_new_system_agent_is_created_hidden(fleet_dir, monkeypatch, tmp_path):
    monkeypatch.setattr(fleet, "SYSTEM_AGENT_HOME", tmp_path / "sysagent")
    monkeypatch.setattr(fleet, "_pre_trust", lambda p: None)
    monkeypatch.setattr(fleet, "_personas", lambda: {})
    kw = {}
    monkeypatch.setattr(fleet, "_create_persona", lambda *a, **k: kw.update(k) or {"session_id": "s"})
    out = fleet._ensure_system_agent()
    assert out["system_agent"] == "created" and out["hidden"] is True
    assert kw["hidden"] is True and kw["title"] == "OPERATOR SUPPORT"


def test_a_hidden_agents_wait_goes_to_the_operator_never_the_owner(fleet_dir):
    v = {"name": "OPERATOR SUPPORT", "machine": "kitchenmac", "state": "needs_attention",
         "summary": "Allow brew install?", "hidden": True, "ask": "", "persona": True}
    assert fleet._owner_wait_class(v, {}, "s1") == "operator"
    assert fleet._owner_wait_class(dict(v, hidden=False), {}, "s1") == "owner"
    lines, *_ = fleet._fleet_triggers({"s1": dict(v, age_m=5, inbox={})}, {}, 30)
    assert lines == []  # never in triage's diff, so never alerted to the owner from there


def test_operator_template_lets_the_operator_act(fleet_dir):
    md = fleet._fill_template((Path(fleet.__file__).resolve().parent.parent
                               / "templates" / "operator" / "CLAUDE.md").read_text())
    assert "{{" not in md
    for gone in ("never edit code", "not a developer", "not a worker", "whole job is attention"):
        assert gone not in md
    assert "only the operator" in md and "never ask the owner to use Terminal or tmux" in md
    assert "permission-default set ask --apply --restart" in md and "tap 'Yes, I accept'" in md
    assert fleet.SYSTEM_AGENT_NAME in md and "fleet.py system-agent" in md
