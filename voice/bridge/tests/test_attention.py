"""Spoken attention requests (attention.py): the routes the page uses. The ledger and the state
live in a temp fleet folder (FLEETVOICE_FLEET_DIR); nothing is spoken here, the page speaks."""
import json
import time

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import attention as A


def rec(rid, agent="FitBot", sid="s2", **kw):
    now = time.time()
    r = {"id": rid, "sid": sid, "agent": agent, "source": "ask_owner", "kind": "question",
         "created": now, "verified_at": now, "state": "open", "checked": ["memory"],
         "attention": "routine", "headline": "", "priority": 1}
    r.update(kw)
    return r


@pytest.fixture
def F(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_FLEET_DIR", str(tmp_path))
    monkeypatch.setattr(A, "quiet_now", lambda now: False)

    class O:
        pass
    o = O()
    o.tmp = tmp_path
    o.ledger = lambda *recs: (tmp_path / "asks.json").write_text(
        json.dumps({"next": 9, "asks": {r["id"]: r for r in recs}}))
    o.state = lambda: json.loads((tmp_path / "attention.json").read_text())
    app = FastAPI()
    app.include_router(A.router)
    o.c = TestClient(app)
    o.mode = "on"
    monkeypatch.setattr(A, "mode", lambda request: o.mode)
    return o


def test_nothing_waits(F):
    j = F.c.get("/api/attention").json()
    assert j["items"] == [] and j["due"] == {"urgent": False, "routine": False}
    assert F.c.post("/api/attention/say", json={"routine": True}).json()["line"] == ""


def test_routine_is_said_once_and_only_in_a_pause(F):
    F.ledger(rec("A-1", headline="the daily check-in"))
    j = F.c.get("/api/attention").json()
    assert j["due"] == {"urgent": False, "routine": True} and j["items"][0]["status"] == "due"
    assert F.c.post("/api/attention/say", json={"routine": False}).json()["line"] == ""
    out = F.c.post("/api/attention/say", json={"routine": True, "device": "phone"}).json()
    assert out["line"] == "FitBot would like to talk about the daily check-in."
    assert [i["id"] for i in out["items"]] == ["A-1"]
    # a second device asking right after: nothing (it was claimed)
    assert F.c.post("/api/attention/say", json={"routine": True, "device": "mac"}).json()["line"] == ""
    j = F.c.get("/api/attention").json()
    assert j["due"]["routine"] is False and j["items"][0]["said"] == 1
    assert F.state()["items"]["A-1"]["line"].startswith("FitBot")


def test_urgent_is_said_without_a_pause_and_dismiss_sticks(F):
    F.ledger(rec("A-1", agent="CoinBot", sid="s1", attention="urgent", priority=3,
                 headline="the order", urgent_why="the order closes at 5 PM"))
    assert F.c.get("/api/attention").json()["due"]["urgent"] is True
    out = F.c.post("/api/attention/say", json={"routine": False}).json()
    assert out["line"] == "Urgent: CoinBot would like to talk about the order. The order closes at 5 PM."
    assert F.c.post("/api/attention/close", json={"id": "A-1", "how": "dismissed"}).json()["ok"]
    st = F.state()
    st["items"]["A-1"]["said"] = [time.time() - 3600]  # long past the repeat time
    (F.tmp / "attention.json").write_text(json.dumps(st))
    assert F.c.post("/api/attention/say", json={"routine": True}).json()["line"] == ""
    assert F.c.get("/api/attention").json()["items"][0]["done"] == "dismissed"


def test_the_session_on_screen_is_not_announced(F):
    F.ledger(rec("A-1", agent="CoinBot", sid="s1", attention="urgent", urgent_why="closes at 5 PM"))
    assert F.c.get("/api/attention?here=s1").json()["due"]["urgent"] is False
    out = F.c.post("/api/attention/say", json={"here": "s1", "routine": True}).json()
    assert out["line"] == "" and out["opened"] == ["A-1"]


def test_setting_urgent_only_and_off(F):
    F.ledger(rec("A-1", headline="the check-in"),
             rec("A-2", agent="CoinBot", sid="s1", attention="urgent", urgent_why="closes at 5 PM"))
    F.mode = "off"
    j = F.c.get("/api/attention").json()
    assert j["on"] == "off" and j["due"] == {"urgent": False, "routine": False}
    assert F.c.post("/api/attention/say", json={"routine": True}).json()["line"] == ""
    F.mode = "urgent"
    assert F.c.get("/api/attention").json()["due"] == {"urgent": True, "routine": False}
    out = F.c.post("/api/attention/say", json={"routine": True}).json()
    assert out["line"].startswith("Urgent: CoinBot") and "FitBot" not in out["line"]
    F.mode = "on"
    assert F.c.post("/api/attention/say", json={"routine": True}).json()["line"] == \
        "FitBot would like to talk about the check-in."


def test_answered_or_detected_asks_are_not_announced(F):
    F.ledger(rec("A-1", state="answered"), rec("A-2", source="detected", checked=[]),
             rec("A-3", verified_at=time.time() - 3600))  # stale: out of the queue
    assert F.c.get("/api/attention").json()["items"] == []


def test_a_broken_ledger_announces_nothing(F):
    (F.tmp / "asks.json").write_text("{not json")
    assert F.c.get("/api/attention").json()["items"] == []


def test_mode_reads_the_setting_with_a_safe_default():
    assert A.mode(None) == "on"


def test_only_the_ids_the_page_allows_are_said_and_important_is_listed(F):
    """Dec 17 (L-299): the page sends the ids that may interrupt him (Important high, or an agent he
    started with in the last hour, with its pill on screen); the rest stay unsaid, as pills."""
    F.ledger(rec("A-1", agent="HouseKit", sid="s1", headline="the porch light"),
             rec("A-2", agent="CoinBot", sid="s2", headline="the order", important="high"))
    items = {i["id"]: i for i in F.c.get("/api/attention").json()["items"]}
    assert items["A-2"]["important"] == "high" and items["A-1"]["important"] == ""
    out = F.c.post("/api/attention/say", json={"routine": True, "ids": ["A-2"]}).json()
    assert [i["id"] for i in out["items"]] == ["A-2"] and "CoinBot" in out["line"] and "HouseKit" not in out["line"]
    assert F.c.post("/api/attention/say", json={"routine": True, "ids": []}).json()["line"] == ""
    left = {i["id"]: i for i in F.c.get("/api/attention").json()["items"]}
    assert left["A-1"]["said"] == 0 and not left["A-1"]["done"]
