"""Sidebar sections (Dec 17, 2026): the bridge serves each persona's kind (personas.json "kind",
"project") on its row as agent_kind and project; Claude's own row "kind" is left alone."""
from app.sessions import annotate_kinds


def test_kinds_ride_on_persona_rows():
    reg = {"s1": {"name": "Comets", "kind": "project"},
           "s2": {"name": "CometsCode", "kind": "codebase", "project": "Comets"},
           "s3": {"name": "PostBot", "kind": "service", "project": "Comets"},
           "s4": {"name": "Odd", "kind": "robot"}}
    rows = [{"session_id": "s1", "machine": "redmac", "persona": "Comets", "persona_main": True, "kind": "interactive"},
            {"session_id": "s2", "machine": "redmac", "persona": "CometsCode", "persona_main": True},
            {"session_id": "s3", "machine": "redmac", "persona": "PostBot", "persona_main": True},
            {"session_id": "s4", "machine": "redmac", "persona": "Odd", "persona_main": True},
            {"session_id": "x9", "machine": "redmac", "persona": "Comets", "persona_main": False},
            {"session_id": "s1", "machine": "bluemac", "persona": "Comets"},
            {"session_id": "y1", "machine": "redmac"}]
    annotate_kinds(rows, {"redmac": reg})
    got = [(r.get("agent_kind"), r.get("project")) for r in rows]
    assert got == [("project", None), ("codebase", "Comets"), ("service", "Comets"), (None, None),
                   (None, None), (None, None), (None, None)]
    assert rows[0]["kind"] == "interactive"


def test_code_base_on_another_mac_carries_its_project_mac():
    """COMETS-BLUEMAC on bluemac, its project Comets on goldmac (Dec 17): the row says which Mac."""
    regs = {"goldmac": {"p1": {"name": "Comets", "kind": "project"}},
            "bluemac": {"c1": {"name": "COMETS-BLUEMAC", "title": "COMETS", "kind": "codebase",
                              "project": "Comets", "project_machine": "goldmac"}}}
    rows = [{"session_id": "p1", "machine": "goldmac", "persona": "Comets", "persona_main": True},
            {"session_id": "c1", "machine": "bluemac", "persona": "COMETS-BLUEMAC", "persona_main": True}]
    annotate_kinds(rows, regs)
    assert rows[0]["agent_kind"] == "project" and "project_machine" not in rows[0]
    assert (rows[1]["agent_kind"], rows[1]["project"], rows[1]["project_machine"]) == \
        ("codebase", "Comets", "goldmac")


def test_confirmed_rename_becomes_the_expected_name(expected_names):
    """A rename through the fleet's route sets the agent's expected name on its own Mac (Dec 17:
    "The Bright Beacon" was reported as differing from "Beacon Project"); the name check's own are left out."""
    from app import rename

    class M:
        machine = "goldmac"
    rename.follow_expected(M(), "s1", "The Bright Beacon", "goldmac", "OperatorLab")
    rename.follow_expected(M(), "s2", "Comets Code", "bluemac", "")
    rename.follow_expected(M(), "s3", "Fixed", "goldmac", rename.NAME_CHECK)
    assert expected_names == [
        ["s1", "The Bright Beacon", "--by", "OperatorLab", "--why", "renamed through the fleet's rename route"],
        ["s2", "Comets Code", "--by", "app", "--why", "renamed through the fleet's rename route",
         "--machine", "bluemac"]]


def test_members_of_any_kind_and_a_leader_under_the_project_name():
    """Project members (Dec 17): a member of any kind or none carries its project; a session that
    leads a project (create_project) carries the project's name, never a project of its own."""
    regs = {"goldmac": {"a1": {"name": "TheExaminer", "kind": "service", "leads_project": "ZestFX Audit"},
                          "n1": {"name": "Plain", "project": "TheExaminer", "project_machine": "goldmac"}},
            "bluemac": {"f1": {"name": "ZestFX", "kind": "codebase", "project": "TheExaminer",
                              "project_machine": "goldmac"}}}
    rows = [{"session_id": "a1", "machine": "goldmac", "persona": "TheExaminer", "persona_main": True},
            {"session_id": "n1", "machine": "goldmac", "persona": "Plain", "persona_main": True},
            {"session_id": "f1", "machine": "bluemac", "persona": "ZestFX", "persona_main": True}]
    annotate_kinds(rows, regs)
    assert (rows[0]["agent_kind"], rows[0]["leads_project"], rows[0].get("project")) == ("service", "ZestFX Audit", None)
    assert "agent_kind" not in rows[1] and rows[1]["project"] == "TheExaminer"
    assert (rows[2]["project"], rows[2]["project_machine"]) == ("TheExaminer", "goldmac")
