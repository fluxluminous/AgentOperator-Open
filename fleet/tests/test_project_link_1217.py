"""A code base linked to a project agent on another Mac (Dec 17, 2026). The project agent Comets
lives on goldmac; the code session COMETS-BLUEMAC (shown COMETS) on bluemac. bluemac used to
resolve "Comets" among its own agents with case ignored, hit the code session itself and refuse
("a code base cannot be its own project"). Now the project is found across the fleet among agents
of kind project only, stored as fleet name plus Mac, never the agent being changed, and an exact
match wins over a case-insensitive one. Also: a rename through the fleet becomes the expected name.
Fixtures only: no real file under ~/.agentoperator is touched.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_project_link_1217.py -q
"""
import json

import fleet
import pytest

WHO = {"name": "OperatorLab", "trust": "verified"}


@pytest.fixture()
def fleet2(monkeypatch, tmp_path):
    """Two Macs: goldmac (this one) and bluemac (over a fake ssh that runs its fleet here)."""
    macs = {
        "goldmac": {"sid-bro": {"name": "Comets", "kind": "project"},
                      "sid-dev": {"name": "OperatorLab", "title": "The Surveyor"}},
        "bluemac": {"sid-big": {"name": "COMETS-BLUEMAC", "title": "COMETS"},
                   "sid-x": {"name": "comets", "kind": "specialist"}},
    }
    cur = {"mac": "goldmac"}
    calls = []
    monkeypatch.setattr(fleet, "_personas", lambda: macs[cur["mac"]])
    monkeypatch.setattr(fleet, "_edit_personas", lambda mutate: mutate(macs[cur["mac"]]))
    monkeypatch.setattr(fleet, "SESSION_KIND_LOG", tmp_path / "kind.jsonl")
    monkeypatch.setattr(fleet, "AGENT_NAMES_LOG", tmp_path / "names.jsonl")
    monkeypatch.setattr(fleet, "_this_machine", lambda: cur["mac"])
    monkeypatch.setattr(fleet, "_hosts", lambda: {
        "goldmac": {"ssh": "goldmac.local"}, "bluemac": {"ssh": "bluemac.local"}})

    def remote(entry, args, timeout=30, cached=True):
        mac = "bluemac" if entry["ssh"] == "bluemac.local" else "goldmac"
        calls.append((mac, list(args)))
        was, cur["mac"] = cur["mac"], mac
        try:
            if args == ["kind"]:
                return {"machine": mac, "agents": fleet._session_kinds()}
            if args[0] == "kind":
                a = list(args[1:])
                opt = {a[i]: a[i + 1] for i in range(2, len(a) - 1, 2)}
                return fleet._session_kind_set_local(a[0], a[1], opt.get("--project", ""), {"over_ssh": True},
                                                     opt.get("--project-machine", ""))
            if args[0] == "expected-name":
                return fleet._expected_name_set_local(args[1], args[2], "test")
        finally:
            cur["mac"] = was
        return {}
    monkeypatch.setattr(fleet, "_remote", remote)
    return macs, cur, calls


def test_codebase_on_bluemac_links_project_on_goldmac(fleet2):
    macs, _cur, calls = fleet2
    r = fleet._session_kind_set("COMETS-BLUEMAC", "codebase", "Comets", WHO, "bluemac")
    assert r["ok"], r
    assert r["machine"] == "bluemac" and r["project"] == "Comets" and r["project_machine"] == "goldmac"
    e = macs["bluemac"]["sid-big"]
    assert e == {"name": "COMETS-BLUEMAC", "title": "COMETS", "kind": "codebase", "project": "Comets",
                 "project_machine": "goldmac"}
    # an exact project match here: bluemac was asked only to store it, never to list its agents
    assert [c for c in calls if c[1] == ["kind"]] == []
    sent = next(a for m, a in calls if a[0] == "kind")
    assert sent[sent.index("--project-machine") + 1] == "goldmac"


def test_shown_name_on_the_code_session_never_counts(fleet2):
    """Asked on bluemac with no project Mac (an older fleet asking): only bluemac's project agents
    count, so the code session itself (COMETS) and a specialist (comets) are never the project."""
    macs, cur, _ = fleet2
    cur["mac"] = "bluemac"
    r = fleet._session_kind_set_local("COMETS-BLUEMAC", "codebase", "Comets", WHO)
    assert not r["ok"] and "project" not in macs["bluemac"]["sid-big"]
    # asked on bluemac with the full fleet: found on goldmac
    r = fleet._session_kind_set("COMETS", "codebase", "comets", WHO)
    assert r["ok"] and (r["project"], r["project_machine"]) == ("Comets", "goldmac")


def test_exact_project_wins_and_non_projects_never_match(fleet2):
    cands = [{"agent": "COMETS", "machine": "a", "names": []},
             {"agent": "Comets", "machine": "b", "names": []}]
    assert fleet._project_pick(cands, "Comets") == {"agent": "Comets", "machine": "b"}
    assert "more than one" in fleet._project_pick(cands, "comets")["why"]
    assert fleet._project_pick([{"agent": "Beacon", "machine": "a", "names": ["The Bright Beacon"]}],
                               "the bright beacon") == {"agent": "Beacon", "machine": "a"}
    macs, _cur, _ = fleet2
    macs["goldmac"]["sid-bro"].pop("kind")  # Comets is no project agent now
    r = fleet._session_kind_set("COMETS-BLUEMAC", "codebase", "Comets", WHO, "bluemac")
    assert not r["ok"] and "no project agent" in r["why"]
    assert "kind" not in macs["bluemac"]["sid-big"]


def test_never_its_own_project(fleet2):
    macs, _cur, _ = fleet2
    r = fleet._session_kind_set("Comets", "codebase", "Comets", WHO)
    assert not r["ok"] and macs["goldmac"]["sid-bro"]["kind"] == "project"


def test_listing_carries_names_and_link(fleet2):
    fleet._session_kind_set("COMETS-BLUEMAC", "codebase", "Comets", WHO, "bluemac")
    macs, cur, _ = fleet2
    cur["mac"] = "bluemac"
    row = next(a for a in fleet._session_kinds() if a["agent"] == "COMETS-BLUEMAC")
    assert row == {"agent": "COMETS-BLUEMAC", "kind": "codebase", "project": "Comets",
                   "project_machine": "goldmac", "names": ["COMETS"]}


def test_rename_through_fleet_becomes_expected_name(fleet2, monkeypatch, capsys):
    macs, _cur, _ = fleet2
    macs["goldmac"]["sid-ring"] = {"name": "BeaconProject", "title": "Beacon Project", "kind": "project",
                                     "title_map": True}
    r = fleet._expected_name_set_local("sid-ring", "The Bright Beacon", "test")
    assert r["ok"] and r["changed"] and r["was"] == "Beacon Project"
    e = macs["goldmac"]["sid-ring"]
    assert e["title"] == "The Bright Beacon" and "Beacon Project" in e["former_names"] and "title_map" not in e
    # the name check now reads the new name as the expected one; the fleet's title pass keeps it
    an = fleet._agentnames()
    assert an.verdict("The Bright Beacon", "user", e["title"]) == "ok"
    assert an.resolve(e, "", "", "", {}, "The Bright Beacon")[0] == "The Bright Beacon"
    # on another Mac through the CLI
    macs["bluemac"]["sid-big"]["title"] = "COMETS"
    fleet.cmd_expected_name(["sid-big", "Comets Code", "--machine", "bluemac"])
    out = json.loads(capsys.readouterr().out)
    assert out["ok"] and out["machine"] == "bluemac" and macs["bluemac"]["sid-big"]["title"] == "Comets Code"
