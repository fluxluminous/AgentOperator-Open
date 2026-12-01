"""Bridge-hosted sessions are fleet members for messaging.

A session (MabelPantry) must reach a scratch session the voice bridge hosts ("Shelf Labels")
even though fleet never launched it, and even after the bridge let it go (30 minutes idle, a
bridge restart) and it reads "closed". A hosted session answers to its bridge name
(any case, spaces or hyphens) and takes messages while resting; it reads them when it next
runs. A session nobody hosts still reads closed."""
import json

import pytest

import fleet

HOSTED = {
    "sid-shelf": {"name": "Shelf Labels", "cwd": "/x/voice/scratch/Shelf-Labels", "created": 10.0},
    "sid-blue-old": {"name": "blue check", "cwd": "/x/voice/scratch/blue-check", "created": 1.0},
    "sid-blue-new": {"name": "blue check", "cwd": "/x/voice/scratch/blue-check", "created": 5.0},
}


@pytest.fixture()
def fx(tmp_path, monkeypatch):
    fastmcp = pytest.importorskip("mcp.server.fastmcp")
    d = tmp_path / "fleet"
    d.mkdir()
    cfg = tmp_path / "bridge-config"
    cfg.mkdir()
    (cfg / "bridge_sessions.json").write_text(json.dumps(HOSTED))
    monkeypatch.setenv("FLEETVOICE_CONFIG_DIR", str(cfg))
    monkeypatch.setattr(fleet, "FLEET_DIR", d)
    monkeypatch.setattr(fleet, "POLICY", d / "policy.json")
    monkeypatch.setattr(fleet, "MESSAGES_LOG", d / "messages.jsonl")
    monkeypatch.setattr(fleet, "INBOX_DIR", d / "inbox")
    monkeypatch.setattr(fleet, "_this_machine", lambda: "studiomac")
    monkeypatch.setattr(fleet, "_hosts", lambda: {})
    monkeypatch.setattr(fleet, "_personas", lambda: {"sid-mabel": {"name": "mabelbot"}})
    monkeypatch.setattr(fleet, "_follow", lambda sid, succ=None: [sid])
    sessions = {"sid-mabel": {"state": "idle"}, "sid-shelf": {"state": "closed"},
                "sid-blue-new": {"state": "idle"}, "sid-gone": {"state": "closed"}}
    monkeypatch.setattr(fleet, "_load_sessions", lambda: sessions)
    asked = []
    monkeypatch.setattr(fleet, "_ask_approval", lambda q, *a, **k: asked.append(q) or {
        "outcome": "no_answer", "machine": "studiomac", "timeout": 300, "detail": "x",
        "via": "timeout", "device": None, "app": False})
    monkeypatch.setattr(fastmcp.FastMCP, "run", lambda self, *a, **k: None)
    monkeypatch.delenv("FLEET_MCP_ONLY", raising=False)
    tools = {t.name: t.fn for t in fleet.build_mcp()._tool_manager.list_tools()}
    return {"t": tools, "d": d, "asked": asked}


@pytest.mark.parametrize("ref", ["Shelf Labels", "Shelf-Labels", "shelf labels", "SHELF_LABELS"])
def test_hosted_name_resolves(fx, ref):
    assert fleet._resolve(ref) == "sid-shelf"


def test_newest_hosted_session_wins_a_shared_name(fx):
    assert fleet._resolve("blue check") == "sid-blue-new"


def test_persona_name_still_wins_and_unknown_stays_unknown(fx):
    assert fleet._resolve("mabelbot") == "sid-mabel"
    assert fleet._resolve("nobody here") == "nobody here"


def test_message_reaches_a_resting_hosted_session_by_name(fx):
    out = json.loads(fx["t"]["message_session"](session_id="Shelf-Labels", message="hours",
                                                sender="MabelPantry"))
    assert out["delivered"] == "on next turn" and out["to"] == "sid-shelf", out
    row = json.loads((fx["d"] / "inbox" / "sid-shelf.jsonl").read_text())
    assert row["text"] == "hours" and fx["asked"] == []
    log = [json.loads(l) for l in (fx["d"] / "messages.jsonl").read_text().splitlines()]
    assert log[-1]["outcome"] == "sent" and log[-1]["target_sid"] == "sid-shelf"


def test_a_closed_session_nobody_hosts_still_reads_closed(fx):
    out = json.loads(fx["t"]["message_session"](session_id="sid-gone", message="x",
                                                sender="mabelbot"))
    assert "closed" in out["error"] and fx["asked"] == []


def test_wildcard_grant_lets_the_old_gate_allow_every_pair(fx, monkeypatch):
    """Sessions started before the shim still run the July gate in memory. It reads the
    grants from policy.json on every call, so one {"from": "*", "to": "*"} grant opens it."""
    (fx["d"] / "policy.json").write_text(json.dumps({"grants": [{"from": "*", "to": "*"}]}))
    monkeypatch.setattr(fleet, "_persona_for", lambda sid, reg=None: None)
    assert fleet._allowed("MabelPantry", "sid-shelf")
    assert all(g.get("from") in ("homebot", "*") and g.get("to") in ("plannerbot", "*")
               for g in fleet._policy())
