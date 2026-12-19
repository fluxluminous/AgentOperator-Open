"""Poke agents (Casey, Dec 17, 2026): who the bridge pokes, who it skips and why, the 5 minute guard,
the log line. Fakes only: the fleet run is replaced (app.state.poker)."""
import logging

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import poke as P


def row(sid, name, machine="redmac", **k):
    return {"session_id": sid, "name": name, "machine": machine, "state": "idle", **k}


ROWS = [row("s1", "DeskBot", persona="DeskBot", persona_main=True),
        row("s1b", "DeskBot", persona="DeskBot"),  # a second session of the same agent: one poke
        row("s2", "Flex"),
        row("s3", "Old", archived=True),
        row("s4", "Gone", state="closed"),
        row("s5", "Tired", cannot_work=True),
        row("s6", "Operator", persona="operator"),
        row("s7", "PCB", machine="greenmac")]


def client(rows=ROWS):
    class M:
        _last_rows = rows
    app = FastAPI()
    app.include_router(P.router)
    app.state.mgr = M()
    calls = []

    async def poker(targets):
        calls.append(targets)
        return {"ok": True, "asked": [t["agent"] for t in targets]}
    app.state.poker = poker
    return TestClient(app), calls


def test_pick_everyone_skips_archived_closed_out_of_usage_and_left_out():
    t, sk = P.pick(ROWS, None, ["s6"], {}, 1000.0)
    assert [(x["agent"], x["machine"], x["session_id"]) for x in t] == [
        ("DeskBot", "redmac", "s1"), ("Flex", "redmac", "s2"), ("PCB", "greenmac", "s7")]
    assert sk == {"Old": "archived", "Gone": "closed", "Tired": "cannot work now", "operator": "left out of rounds"}


def test_pick_a_group_takes_only_it_and_its_left_out_member():
    t, sk = P.pick(ROWS, ["s2", "s6", "s3"], ["s6"], {}, 1000.0)
    assert [x["agent"] for x in t] == ["Flex", "operator"] and sk == {"Old": "archived"}


def test_pick_guard_five_minutes():
    last = {("flex", "redmac"): 1000.0}
    assert P.pick(ROWS, ["s2"], [], last, 1000.0 + 299)[1] == {"Flex": "poked a moment ago"}
    assert [x["agent"] for x in P.pick(ROWS, ["s2"], [], last, 1000.0 + 301)[0]] == ["Flex"]


def test_endpoint_pokes_then_says_already_and_logs(caplog):
    c, calls = client()
    with caplog.at_level(logging.INFO, logger="fleetvoice.poke"):
        r = c.post("/api/poke", json={"group": None, "left_out": ["s6"]}).json()
        assert r["ok"] and r["poked"] == 3 and r["recent"] == 0
        assert r["skipped"] == {"archived": 1, "closed": 1, "cannot work now": 1, "left out of rounds": 1}
        r2 = c.post("/api/poke", json={"group": None, "left_out": ["s6"]}).json()
    assert r2["poked"] == 0 and r2["recent"] == 3
    assert len(calls) == 1 and [t["agent"] for t in calls[0]] == ["DeskBot", "Flex", "PCB"]
    text = caplog.text
    assert "DeskBot@redmac" in text and "archived" in text and "poked a moment ago" in text
    assert "poke-sent" in text


def test_endpoint_bad_body_is_everyone():
    c, calls = client([row("s2", "Flex")])
    assert c.post("/api/poke", content=b"nope").json()["poked"] == 1
