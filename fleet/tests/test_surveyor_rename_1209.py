"""OperatorLab shows as "The Surveyor" and every name reaches it (L-212, F-129).

Casey, Dec 9, 2026, about 4:52 AM: [the owner's words, omitted]

and [the owner's words, omitted] then: "The Surveyor".

The persona name stays OperatorLab (its identity: messages, asks, loops, OPEN_LOOPS.md); the
Mac's name map gives it the expected name "The Surveyor"; that name and its voice-app nicknames
lead to the same session, here and from another Mac."""
import json

import pytest

import agentnames as an
import fleet

SID = "004dc29f-0000-c30d-9501-9f0c25d01d98"
CURATOR = "11111111-2222-3333-4444-555555555555"
REG = {SID: {"name": "OperatorLab", "cwd": "/x/AgentOperator", "title": "The Surveyor", "title_map": True},
       CURATOR: {"name": "TheCurator", "cwd": "/x/TheCurator", "title": "TheCurator"}}
NAMES = {"names": {
    "persona:redmac:operatorlab": {"label": "OperatorLab", "nicknames": ["Surveyor", "The Surveyor"]},
    "persona:redmac:thecurator": {"label": "TheCurator", "nicknames": ["Curator"]},
    "persona:bluemac:tideos": {"label": "TIDE OS", "nicknames": ["Tidebot"]}}}


@pytest.fixture()
def fx(tmp_path, monkeypatch):
    d = tmp_path / "fleet"
    d.mkdir()
    cfg = tmp_path / "bridge-config"
    cfg.mkdir()
    (cfg / "session_names.json").write_text(json.dumps(NAMES))
    reg = json.loads(json.dumps(REG))
    monkeypatch.setenv("FLEETVOICE_CONFIG_DIR", str(cfg))
    monkeypatch.setattr(fleet, "FLEET_DIR", d)
    monkeypatch.setattr(fleet, "POLICY", d / "policy.json")
    monkeypatch.setattr(fleet, "MESSAGES_LOG", d / "messages.jsonl")
    monkeypatch.setattr(fleet, "INBOX_DIR", d / "inbox")
    monkeypatch.setattr(fleet, "_this_machine", lambda: "redmac")
    monkeypatch.setattr(fleet, "_hosts", lambda: {})
    monkeypatch.setattr(fleet, "_personas", lambda: reg)
    monkeypatch.setattr(fleet, "_follow", lambda sid, succ=None: [sid])
    monkeypatch.setattr(fleet, "_successors", lambda: {})
    sessions = {SID: {"state": "busy"}, CURATOR: {"state": "idle"}}
    monkeypatch.setattr(fleet, "_load_sessions", lambda: sessions)
    asked = []
    monkeypatch.setattr(fleet, "_ask_approval", lambda q, *a, **k: asked.append(q) or {
        "outcome": "no_answer", "machine": "redmac", "timeout": 300, "detail": "x",
        "via": "timeout", "device": None, "app": False})
    monkeypatch.setattr(fleet, "_session_of_process", lambda *a, **k: None)
    monkeypatch.delenv("SSH_CONNECTION", raising=False)
    return {"d": d, "reg": reg, "cfg": cfg, "asked": asked}


@pytest.fixture()
def tools(fx, monkeypatch):
    fastmcp = pytest.importorskip("mcp.server.fastmcp")
    monkeypatch.setattr(fastmcp.FastMCP, "run", lambda self, *a, **k: None)
    monkeypatch.delenv("FLEET_MCP_ONLY", raising=False)
    try:
        return {t.name: t.fn for t in fleet.build_mcp()._tool_manager.list_tools()}
    except AttributeError:  # mcp 2.x (the bridge venv): no _tool_manager
        pytest.skip("this mcp has no _tool_manager")


@pytest.mark.parametrize("ref", ["OperatorLab", "operatorlab", "The Surveyor", "the surveyor",
                                 "TheSurveyor", "Surveyor", "SURVEYOR"])
def test_every_name_resolves_to_the_one_session(fx, ref):
    assert fleet._resolve(ref) == SID
    assert fleet._route(ref) == (SID, None)


def test_the_curator_keeps_its_own_names(fx):
    assert fleet._resolve("TheCurator") == CURATOR
    assert fleet._resolve("Curator") == CURATOR
    assert fleet._resolve("Surveyors") == "Surveyors"  # close is not a match


def _inbox(fx):
    assert sorted(p.name for p in (fx["d"] / "inbox").iterdir()) == [f"{SID}.jsonl"]  # no second agent
    return [json.loads(l) for l in (fx["d"] / "inbox" / f"{SID}.jsonl").read_text().splitlines()]


@pytest.mark.parametrize("ref", ["OperatorLab", "operatorlab", "The Surveyor", "Surveyor"])
def test_fleet_msg_to_old_and_new_name_lands_in_one_inbox(fx, ref, capsys):
    """fleet.py msg: the operator's relays, the name check's reports, the daily audit."""
    fleet.cmd_msg([ref, f"to {ref}", "name-check", "--priority", "0", "--no-wake"])
    out = json.loads(capsys.readouterr().out)
    assert out.get("to") == SID and "error" not in out, out
    assert _inbox(fx)[-1]["text"] == f"to {ref}"


@pytest.mark.parametrize("ref", ["OperatorLab", "The Surveyor", "Surveyor"])
def test_message_session_to_old_and_new_name_lands_in_one_inbox(fx, tools, ref):
    out = json.loads(tools["message_session"](session_id=ref, message=f"to {ref}", sender="CoinProjects"))
    assert out.get("to") == SID and "error" not in out, out
    assert _inbox(fx)[-1]["text"] == f"to {ref}"
    assert fx["asked"] == []


def test_loops_stay_under_the_persona_name(fx):
    for ref in ("OperatorLab", "The Surveyor", "Surveyor"):
        assert fleet._loops_agent(ref) == ("OperatorLab", "/x/AgentOperator")


def test_a_nickname_two_personas_share_leads_nowhere(fx):
    names = json.loads(json.dumps(NAMES))
    names["names"]["persona:redmac:thecurator"]["nicknames"] = ["Curator", "Surveyor"]
    (fx["cfg"] / "session_names.json").write_text(json.dumps(names))
    assert fleet._resolve("Surveyor") == "Surveyor"
    assert fleet._resolve("The Surveyor") == SID  # still OperatorLab's title and only its nickname


def test_another_macs_lookup_sees_the_new_names(fx):
    rows = fleet._names_here()["names"]
    me = next(r for r in rows if r["name"] == "OperatorLab")
    assert set(me["aliases"]) == {"surveyor", "thesurveyor"}
    for ref in ("The Surveyor", "Surveyor", "operatorlab"):
        assert fleet._roster_has([me], ref)
    assert not fleet._roster_has([me], "TheCurator")


def test_name_map_sets_the_title_and_marks_it(tmp_path, monkeypatch):
    """The revive pass with {"OperatorLab": "The Surveyor"} in the Mac's name map."""
    reg = {SID: {"name": "OperatorLab", "cwd": "/x/AgentOperator", "title": "OperatorLab"}}
    personas = tmp_path / "personas.json"
    personas.write_text(json.dumps(reg))
    monkeypatch.setattr(fleet, "PERSONAS", personas)
    monkeypatch.setattr(fleet, "AGENT_NAMES_LOG", tmp_path / "agent-names.jsonl")
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "_note_launch_records", lambda reg: None)
    names = {"OperatorLab": "The Surveyor"}
    monkeypatch.setattr(fleet, "_account_names", lambda: names)

    class IO:
        def procs(self):
            return [(1451, 1, "claude --resume x --remote-control OperatorLab")]

        def records(self):
            return {1451: {"pid": 1451, "sessionId": SID, "tmux": "so-OperatorLab:@1.%1",
                           "name": "OperatorLab", "nameSource": "user"}}

    changes = fleet._agent_titles(records={}, io=IO(), by="revive")
    assert [c["to"] for c in changes] == ["The Surveyor"]
    saved = json.loads(personas.read_text())[SID]
    assert saved["title"] == "The Surveyor" and saved["title_map"] is True and saved["name"] == "OperatorLab"
    assert fleet._agent_titles(records={}, io=IO(), by="revive") == []  # stable
    # after the rename in Claude the title stays; the check is "ok", never renamed back
    assert an.verdict("The Surveyor", "user", "The Surveyor", own=["OperatorLab"]) == "ok"
    assert an.verdict("OperatorLab", "user", "The Surveyor", own=["OperatorLab"]) == "fix"
    # undo: the map line removed, the persona name comes back and the mark goes
    names.clear()

    class IO2(IO):
        def records(self):
            r = super().records()
            r[1451]["name"] = "The Surveyor"
            return r

    fleet._agent_titles(records={}, io=IO2(), by="revive")
    saved = json.loads(personas.read_text())[SID]
    assert saved["title"] == "The Surveyor" and "title_map" not in saved  # the recorded title stands
    fleet._agent_titles(records={}, io=IO(), by="revive")
    assert json.loads(personas.read_text())[SID]["title"] == "OperatorLab"


def test_hand_to_and_app_tools_find_it_by_every_name():
    """hand_to and the app tools pick from the bridge roster: its shown name, persona, nicknames."""
    import apptools
    rows = [{"session_id": SID, "name": "The Surveyor", "persona": "OperatorLab", "live": True,
             "machine": "redmac", "nicknames": ["Surveyor"]},
            {"session_id": CURATOR, "name": "TheCurator", "persona": "TheCurator", "live": True,
             "machine": "redmac", "nicknames": ["Curator"]}]
    for ref in ("The Surveyor", "Surveyor", "OperatorLab", "operator lab"):
        row, err = apptools.pick(rows, ref)
        assert err is None and row["session_id"] == SID, (ref, err)
    assert apptools.pick(rows, "TheCurator")[0]["session_id"] == CURATOR
