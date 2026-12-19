"""Sidebar sections (Dec 17, 2026): an agent's kind (project, codebase, specialist, service, or
none) lives on its persona record ("kind"), and a code base may name its project ("project").
fleet.py kind and the set_session_kind MCP tool change it; nothing else does. Fixtures only: no
real file under ~/.agentoperator is touched.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_session_kind.py -q
"""
import copy

import fleet
import pytest


@pytest.fixture()
def reg(monkeypatch, tmp_path):
    r = {"sid-dev": {"name": "OperatorLab", "title": "The Surveyor"},
         "sid-com": {"name": "PostBot", "title": "The Mailman", "former_names": ["PosterBot"]},
         "sid-bro": {"name": "Comets", "kind": "project"},
         "sid-brc": {"name": "CometsCode", "kind": "specialist"}}
    monkeypatch.setattr(fleet, "_personas", lambda: r)

    def edit(mutate):
        mutate(r)
    monkeypatch.setattr(fleet, "_edit_personas", edit)
    monkeypatch.setattr(fleet, "SESSION_KIND_LOG", tmp_path / "kind.jsonl")
    monkeypatch.setattr(fleet, "_this_machine", lambda: "redmac")
    monkeypatch.setattr(fleet, "_hosts", lambda: {})
    return r


WHO = {"name": "OperatorLab", "trust": "verified"}


def test_set_by_shown_name_and_spoken_word(reg):
    r = fleet._session_kind_set("the mailman", "Services", "", WHO)
    assert r["ok"] and r["agent"] == "PostBot" and r["kind"] == "service"
    assert reg["sid-com"]["kind"] == "service" and "project" not in reg["sid-com"]
    assert fleet._session_kind_set("posterbot", "specialist", "", WHO)["ok"]  # a former name
    assert reg["sid-com"]["kind"] == "specialist"


def test_codebase_links_its_project_by_identity(reg):
    r = fleet._session_kind_set("CometsCode", "code base", "comets", WHO)
    assert r["ok"] and r["kind"] == "codebase" and r["project"] == "Comets"
    assert reg["sid-brc"] == {"name": "CometsCode", "kind": "codebase", "project": "Comets",
                              "project_machine": "redmac"}
    assert "under Comets" in r["note"]


def test_a_kind_change_keeps_the_membership(reg):
    # Dec 17 (project members): membership is its own thing; any kind can be a member and a kind
    # change leaves it alone (move_to_project with no project takes it out).
    fleet._session_kind_set("CometsCode", "codebase", "Comets", WHO)
    fleet._session_kind_set("CometsCode", "specialist", "Comets", WHO)
    assert reg["sid-brc"]["kind"] == "specialist" and reg["sid-brc"]["project"] == "Comets"
    r = fleet._session_kind_set("CometsCode", "none", "", WHO)
    assert r["ok"] and r["kind"] is None and "kind" not in reg["sid-brc"] and reg["sid-brc"]["project"] == "Comets"
    r = fleet._session_kind_set("CometsCode", "project", "", WHO)  # a project agent is no member
    assert r["ok"] and reg["sid-brc"] == {"name": "CometsCode", "kind": "project"}


def test_refusals_change_nothing(reg):
    before = copy.deepcopy(reg)
    assert not fleet._session_kind_set("PostBot", "robot", "", WHO)["ok"]
    assert not fleet._session_kind_set("Nobody", "service", "", WHO)["ok"]
    assert not fleet._session_kind_set("Comets", "codebase", "Comets", WHO)["ok"]
    assert reg == before


def test_list_shows_every_agent(reg):
    got = {a["agent"]: a["kind"] for a in fleet._session_kinds()}
    assert got == {"OperatorLab": "", "PostBot": "", "Comets": "project", "CometsCode": "specialist"}
