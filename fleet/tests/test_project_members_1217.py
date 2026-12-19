"""Project members and leaders across Macs (Dec 17, 2026; the owner)
Any session can be a member of one project and keeps its kind; a project is led by
its own project agent or by an existing session under the project's name (leads_project). Fixtures
only: no real file under ~/.agentoperator is touched.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_project_members_1217.py -q
"""
import json

import fleet
import pytest

WHO = {"name": "OperatorLab", "trust": "verified"}


@pytest.fixture()
def fl(monkeypatch, tmp_path):
    macs = {
        "goldmac": {"sid-aud": {"name": "TheExaminer", "title": "The Examiner", "kind": "service"},
                      "sid-disc": {"name": "ZestFX-Discord", "shown_name": "ZestFX"},
                      "sid-ta": {"name": "ThistleAlley", "title": "Thistle Alley", "kind": "project"},
                      "sid-3d": {"name": "2DBot", "kind": "specialist"},
                      "sid-mm": {"name": "PostBot", "title": "The Mailman", "kind": "service"}},
        "bluemac": {"sid-fx": {"name": "ZestFX", "kind": "codebase"},
                   "sid-core": {"name": "RETRO_CORE", "kind": "codebase"}},
    }
    cur = {"mac": "goldmac"}
    monkeypatch.setattr(fleet, "_personas", lambda: macs[cur["mac"]])
    monkeypatch.setattr(fleet, "_edit_personas", lambda mutate: mutate(macs[cur["mac"]]))
    monkeypatch.setattr(fleet, "SESSION_KIND_LOG", tmp_path / "kind.jsonl")
    monkeypatch.setattr(fleet, "_this_machine", lambda: cur["mac"])
    monkeypatch.setattr(fleet, "_hosts", lambda: {
        "goldmac": {"ssh": "goldmac.local"}, "bluemac": {"ssh": "bluemac.local"}})

    def remote(entry, args, timeout=30, cached=True):
        mac = "bluemac" if entry["ssh"] == "bluemac.local" else "goldmac"
        was, cur["mac"] = cur["mac"], mac
        try:
            if args == ["kind"]:
                return {"machine": mac, "agents": fleet._session_kinds()}
            if args[0] == "kind":
                a = list(args[1:])
                opt = {a[i]: a[i + 1] for i in range(2, len(a) - 1, 2)}
                return fleet._session_kind_set_local(a[0], a[1], opt.get("--project", ""), {"over_ssh": True},
                                                     opt.get("--project-machine", ""))
            if args[0] == "membership":
                return fleet._membership_set_local(args[1], json.loads(args[3]), {"over_ssh": True})
        finally:
            cur["mac"] = was
        return {}
    monkeypatch.setattr(fleet, "_remote", remote)
    return macs, tmp_path


def test_create_project_led_by_an_existing_session(fl):
    macs, _ = fl
    r = fleet._create_project("ZestFX Audit", "The Examiner", WHO)
    assert r["ok"] and r["agent"] == "TheExaminer" and r["machine"] == "goldmac"
    aud = macs["goldmac"]["sid-aud"]
    assert aud["leads_project"] == "ZestFX Audit" and aud["kind"] == "service"  # keeps its kind and name
    assert aud["name"] == "TheExaminer" and aud["title"] == "The Examiner"
    again = fleet._create_project("zestfx audit", "2DBot", WHO)
    assert not again["ok"] and "already" in again["why"]


def test_name_shared_by_two_macs_is_refused_until_the_mac_is_said(fl):
    macs, _ = fl
    fleet._create_project("ZestFX Audit", "TheExaminer", WHO)
    r = fleet._move_to_project("ZestFX", "ZestFX Audit", WHO)
    assert not r["ok"] and "ZestFX-Discord on goldmac" in r["why"] and "ZestFX on bluemac" in r["why"]
    assert "project" not in macs["bluemac"]["sid-fx"] and "project" not in macs["goldmac"]["sid-disc"]
    r = fleet._move_to_project("ZestFX", "ZestFX Audit", WHO, machine="bluemac")
    assert r["ok"] and r["machine"] == "bluemac"
    fx = macs["bluemac"]["sid-fx"]
    assert (fx["project"], fx["project_machine"], fx["kind"]) == ("TheExaminer", "goldmac", "codebase")
    assert "project" not in macs["goldmac"]["sid-disc"]


def test_move_across_macs_any_kind_and_out(fl):
    macs, tmp = fl
    fleet._create_project("ZestFX Audit", "TheExaminer", WHO)
    assert fleet._move_to_project("RETRO_CORE", "ZestFX Audit", WHO)["ok"]
    assert macs["bluemac"]["sid-core"]["project"] == "TheExaminer"
    r = fleet._move_to_project("The Mailman", "Thistle Alley", WHO)  # a service, into a project agent's project
    assert r["ok"]
    mm = macs["goldmac"]["sid-mm"]
    assert (mm["project"], mm["project_machine"], mm["kind"]) == ("ThistleAlley", "goldmac", "service")
    r = fleet._move_to_project("The Mailman", "ZestFX Audit", WHO)  # one project at most: moved, not added
    assert r["ok"] and macs["goldmac"]["sid-mm"]["project"] == "TheExaminer"
    r = fleet._move_to_project("The Mailman", "", WHO)
    assert r["ok"] and "project" not in mm and "project_machine" not in mm and mm["kind"] == "service"
    log = [json.loads(x) for x in (tmp / "kind.jsonl").read_text().splitlines()]
    assert log and all(x["action"] == "membership" and x["by"] for x in log)


def test_refusals_say_what_to_do(fl):
    fleet._create_project("ZestFX Audit", "TheExaminer", WHO)
    r = fleet._move_to_project("The Examiner", "Thistle Alley", WHO)
    assert not r["ok"] and "set_project_leader" in r["why"]
    r = fleet._move_to_project("Thistle Alley", "ZestFX Audit", WHO)
    assert not r["ok"] and "set_session_kind" in r["why"]
    r = fleet._move_to_project("2DBot", "Nowhere", WHO)
    assert not r["ok"] and "create_project" in r["why"]
    r = fleet._move_to_project("Nobody", "ZestFX Audit", WHO)
    assert not r["ok"] and "no agent named" in r["why"]
    r = fleet._set_project_leader("Thistle Alley", "2DBot", WHO)
    assert not r["ok"] and "set_session_kind" in r["why"]


def test_leader_change_is_one_call_and_members_follow(fl):
    macs, _ = fl
    fleet._create_project("ZestFX Audit", "TheExaminer", WHO)
    fleet._move_to_project("ZestFX", "ZestFX Audit", WHO, machine="bluemac")
    fleet._move_to_project("RETRO_CORE", "ZestFX Audit", WHO)
    r = fleet._set_project_leader("ZestFX Audit", "2DBot", WHO)
    assert r["ok"] and r["members"] == 2
    d3 = macs["goldmac"]["sid-3d"]
    assert d3["leads_project"] == "ZestFX Audit" and d3["kind"] == "specialist"
    aud = macs["goldmac"]["sid-aud"]
    assert "leads_project" not in aud and aud["project"] == "2DBot"  # the old leader stays a member
    for sid in ("sid-fx", "sid-core"):
        assert (macs["bluemac"][sid]["project"], macs["bluemac"][sid]["project_machine"]) == ("2DBot", "goldmac")


def test_set_session_kind_keeps_working_and_keeps_a_membership(fl):
    macs, _ = fl
    fleet._create_project("ZestFX Audit", "TheExaminer", WHO)
    fleet._move_to_project("2DBot", "ZestFX Audit", WHO)
    r = fleet._session_kind_set_local("2DBot", "service", "", WHO)
    assert r["ok"] and macs["goldmac"]["sid-3d"]["project"] == "TheExaminer"
    r = fleet._session_kind_set("ZestFX-Discord", "codebase", "ZestFX Audit", WHO)
    assert r["ok"] and macs["goldmac"]["sid-disc"]["project"] == "TheExaminer"
    listing = {a["agent"]: a for a in fleet._session_kinds()}
    assert listing["TheExaminer"]["leads_project"] == "ZestFX Audit"
    assert "ZestFX Audit" in listing["TheExaminer"]["names"]


def test_setting_a_members_kind_to_codebase_keeps_it_in_its_project(fl):
    """Live Dec 17: ZestFX (bluemac) moved into ZestFX Audit, then `fleet.py kind ZestFX codebase`
    without --project dropped the link. A kind change never takes a session out of its project."""
    macs, _ = fl
    fleet._create_project("ZestFX Audit", "TheExaminer", WHO)
    macs["bluemac"]["sid-fx"].pop("kind")
    fleet._move_to_project("ZestFX", "ZestFX Audit", WHO, machine="bluemac")
    r = fleet._session_kind_set("ZestFX", "codebase", "", WHO, machine="bluemac")
    assert r["ok"]
    fx = macs["bluemac"]["sid-fx"]
    assert (fx["kind"], fx["project"], fx["project_machine"]) == ("codebase", "TheExaminer", "goldmac")
