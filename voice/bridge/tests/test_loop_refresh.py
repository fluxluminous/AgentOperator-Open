"""The round's refresh on the bridge (H-039, Dec 7, 2026): POST /api/loops/refresh groups the page's
stops by agent, leaves out the ones with no session (archived, closed) or no longer offered, runs
fleet.py loop-refresh in the background (a stub here) and reads the fleet faster for a while."""
import time

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import loopfeed as L

ITEMS = [
    {"ref": "DeskBot@redmac/L-3", "id": "L-3", "agent": "DeskBot", "machine": "redmac",
     "line": "Q3?", "source": "question", "sig": "s3", "confirmed": "", "due": "", "since": "2026-12-01"},
    {"ref": "DeskBot@redmac/L-4", "id": "L-4", "agent": "DeskBot", "machine": "redmac",
     "line": "Q4?", "source": "question", "sig": "s4", "confirmed": "2026-12-07 (by DeskBot; checked: x)",
     "due": "", "since": "2026-12-01"},
    {"ref": "ZestFX@bluemac/L-9", "id": "L-9", "agent": "ZestFX", "machine": "bluemac",
     "line": "Q9?", "source": "question", "sig": "s9", "confirmed": "", "due": "2026-12-08", "since": ""},
    {"ref": "Ghost@redmac/L-1", "id": "L-1", "agent": "Ghost", "machine": "redmac",
     "line": "x?", "source": "question", "sig": "g", "confirmed": "", "due": "", "since": ""},
]
ROWS = [
    {"session_id": "biz-main", "persona": "DeskBot", "persona_main": True, "machine": "redmac", "live": True},
    {"session_id": "zest", "name": "ZestFX", "machine": "bluemac", "live": True},
    {"session_id": "ghost", "persona": "Ghost", "machine": "redmac", "archived": True},
]


def test_targets_group_by_agent_and_leave_out_no_session_and_gone():
    items = [dict(i, sid=L.session_for(ROWS, i["agent"], i["machine"])) for i in ITEMS]
    refs = ["ZestFX@bluemac/L-9", "DeskBot@redmac/L-3", "Ghost@redmac/L-1", "DeskBot@redmac/L-4",
            "Gone@redmac/L-7", "DeskBot@redmac/L-3"]
    targets, skipped = L.refresh_targets(items, refs)
    assert [(t["agent"], t["ids"]) for t in targets] == [("ZestFX", ["L-9"]), ("DeskBot", ["L-3", "L-4"])]
    assert targets[1]["sid"] == "biz-main" and targets[1]["machine"] == "redmac"
    assert targets[1]["snap"]["DeskBot@redmac/L-4"] == {"sig": "s4", "conf": "2026-12-07 (by DeskBot; checked: x)"}
    assert skipped == {"no-session": 1, "gone": 1}  # the archived Ghost, a loop no longer offered


@pytest.fixture
def B(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_FLEET_DIR", str(tmp_path))

    class O:
        pass
    o = O()
    o.runs = 0
    o.calls = []

    async def runner():
        o.runs += 1
        return {"items": ITEMS, "excluded": {}, "by_agent": {}, "at": time.time()}

    async def refresher(targets, why):
        o.calls.append((targets, why))
        return {"ok": True, "asked": len(targets), "skipped": {},
                "events": [{"event": "loop-refresh-asked", "agent": t["agent"]} for t in targets]}
    app = FastAPI()
    app.include_router(L.router)

    class M:
        _last_rows = ROWS
    app.state.mgr = M()
    feed = L.Feed(runner=runner, store=L.AnswerStore(tmp_path / "loop-answers.json"))
    feed.refresher = refresher
    app.state.loopfeed = feed
    o.feed = feed
    o.c = TestClient(app)
    o.on = "all"
    monkeypatch.setattr(L, "mode", lambda request: o.on)
    return o


def test_the_route_answers_at_once_and_asks_in_the_background(B):
    B.c.get("/api/loops/owner")  # the first read
    j = B.c.post("/api/loops/refresh", json={"refs": ["DeskBot@redmac/L-3", "ZestFX@bluemac/L-9",
                                                     "Ghost@redmac/L-1"], "why": "round-tap"}).json()
    assert j == {"ok": True, "agents": 2, "skipped": {"no-session": 1}}
    assert len(B.calls) == 1 and B.calls[0][1] == "round-tap"
    assert sorted(t["agent"] for t in B.calls[0][0]) == ["DeskBot", "ZestFX"]
    assert B.feed.fast_until > time.time() + L.FAST_FOR_S - 5


def test_answered_loops_are_not_asked_about(B):
    B.c.get("/api/loops/owner")
    B.feed.store.record("DeskBot@redmac/L-3", "s3", time.time())
    j = B.c.post("/api/loops/refresh", json={"refs": ["DeskBot@redmac/L-3"]}).json()
    assert j == {"ok": True, "agents": 0, "skipped": {"gone": 1}} and B.calls == []
    assert B.feed.fast_until == 0.0


def test_off_asks_nobody(B):
    B.on = "off"
    j = B.c.post("/api/loops/refresh", json={"refs": ["DeskBot@redmac/L-3"]}).json()
    assert j["agents"] == 0 and B.calls == [] and B.runs == 0


def test_after_a_request_the_fleet_is_read_faster_for_a_while():
    f = L.Feed(runner=lambda: None)
    now = 10_000.0
    f.read_at = now - L.REFRESH_FAST_S
    assert not f.due(now)  # the usual minute
    f.fast_until = now + 60
    assert f.due(now)
    f.read_at = now - L.REFRESH_FAST_S + 1
    assert not f.due(now)
    f.fast_until = now - 1
    f.read_at = now - L.REFRESH_S
    assert f.due(now)


def test_a_bad_why_is_cleaned_and_too_many_refs_are_cut(B):
    B.c.get("/api/loops/owner")
    refs = ["DeskBot@redmac/L-3"] + [f"X@m/L-{n}" for n in range(100)]
    j = B.c.post("/api/loops/refresh", json={"refs": refs, "why": "round tap; rm -rf"}).json()
    assert j["agents"] == 1 and j["skipped"] == {"gone": L.REFRESH_REFS_MAX - 1}
    assert B.calls[0][1] == "roundtaprm-rf"


def test_list_loops_are_asked_to_refresh_with_the_rounds_own_stops(B):
    """Dec 9: CoinBot's L-14 was read at a list stop though its agent was never asked to refresh it
    (its refresh notices that day named only L-75 and L-83). The list stops' fleet loops (to-do and
    message loops, not held) are now asked with the page's Lightning round stops."""
    todo = {"ref": "CoinBot@redmac/L-14", "agent": "CoinBot", "machine": "redmac", "id": "L-14", "why": "to-do",
            "say": "Plug in your iPhone?", "title": "Plug in", "sig": "p14", "confirmed": ""}
    held = dict(todo, ref="CoinBot@redmac/L-15", id="L-15", held={"reason": "stale"})

    async def runner():
        return {"items": ITEMS, "all": [todo, held], "excluded": {}, "by_agent": {}, "at": time.time()}
    B.feed.runner = runner

    class M:
        _last_rows = ROWS + [{"session_id": "pb", "persona": "CoinBot", "machine": "redmac", "live": True}]
    B.c.app.state.mgr = M()
    B.c.get("/api/loops/owner")
    j = B.c.post("/api/loops/refresh", json={"refs": ["DeskBot@redmac/L-3"], "why": "round-tap"}).json()
    assert j["agents"] == 2
    asked = {t["agent"]: t["ids"] for t in B.calls[0][0]}
    assert asked == {"DeskBot": ["L-3"], "CoinBot": ["L-14"]}, "the held L-15 is not asked here (the gate asks)"
