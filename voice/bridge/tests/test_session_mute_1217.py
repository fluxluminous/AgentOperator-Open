"""Muted sessions (F-178, Dec 17, 2026): the persona record's "muted" rides on its row for every
device (muted, and mute_leader: the project it reports to); unmuting takes it off again."""
from app.sessions import annotate_kinds


def test_muted_rides_on_the_row_and_unmute_restores():
    reg = {"s1": {"name": "Thistle", "kind": "project", "muted": True},
           "s2": {"name": "ThistleCode", "kind": "codebase", "project": "Thistle", "muted": True},
           "s3": {"name": "Loner", "muted": True},
           "s4": {"name": "Other", "muted": "yes"}}
    rows = [{"session_id": s, "machine": "redmac", "persona": reg[s]["name"], "persona_main": True}
            for s in ("s1", "s2", "s3", "s4")]
    annotate_kinds(rows, {"redmac": reg})
    assert [(r.get("muted"), r.get("mute_leader")) for r in rows] == [
        (True, None), (True, "Thistle"), (True, None), (None, None)]
    reg["s2"].pop("muted")
    rows2 = [{"session_id": "s2", "machine": "redmac", "persona": "ThistleCode", "persona_main": True}]
    annotate_kinds(rows2, {"redmac": reg})
    assert "muted" not in rows2[0] and rows2[0]["agent_kind"] == "codebase"
