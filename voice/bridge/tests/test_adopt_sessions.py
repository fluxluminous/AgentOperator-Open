"""Add an existing session from the app (app/newagent.py: /api/adoptable, /api/adopt).

Only a paired device may list or add; the tap is the approval, logged with the device; the
right fleet command runs on this Mac or over ssh on another; a session open somewhere is
refused in plain words and nothing is retried; the bridge's own quick chats and fleet-internal
folders never show. No test runs fleet.py or ssh: a fake stands in.
"""

import json

from app import newagent

from test_newagent import FakeFleet, cleanup, paired
from test_sessions import client  # noqa: F401  (fixture)

SID = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa"
SID2 = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb"
SID3 = "cccccccc-3333-4333-8333-cccccccccccc"


def row(sid, name, last, **kw):
    return {"session_id": sid, "name": name, "name_source": "claude", "cwd": f"/Users/me/code/{name}",
            "last_active": last, "started_in": "desktop", "permission_mode": "default",
            "open": False, "where": None, "addable": True, "reason": "", **kw}


LIST = {"machine": "x", "checked": True, "sessions": [
    row(SID2, "Older", 100),
    row(SID, "Trail News", 300),
    row(SID3, "Desk", 200, open=True, where="desktop", addable=False,
        reason="It is open in the Claude desktop app right now. Quit the Claude desktop app, then add it."),
]}


def test_unpaired_devices_cannot_list_or_add(client):  # noqa: F811
    c, m = client
    f = FakeFleet(c, LIST)
    try:
        for hdr in ({}, {"Authorization": "Device not-a-token"}, {"Authorization": "Bearer x"}):
            assert c.get("/api/adoptable", headers=hdr).status_code == 401
            r = c.post("/api/adopt", json={"session_id": SID}, headers=hdr)
            assert r.status_code == 401 and "not paired" in r.json()["detail"]
        assert f.calls == [] and not newagent.APPROVALS_LOG.exists()
    finally:
        cleanup(c)


def test_list_is_newest_first_with_open_ones_marked(client):  # noqa: F811
    c, m = client
    _, hdr = paired(c)
    f = FakeFleet(c, LIST)
    try:
        r = c.get("/api/adoptable", headers=hdr)
    finally:
        cleanup(c)
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
    body = r.json()
    assert body["machine"] == m.machine and body["checked"] is True
    assert [s["name"] for s in body["sessions"]] == ["Trail News", "Desk", "Older"]
    desk = body["sessions"][1]
    assert desk["open"] is True and desk["addable"] is False and "Claude desktop app" in desk["reason"]
    (call,) = f.calls
    assert call["args"] == ["adoptable"] and call["target"] is None
    assert not newagent.APPROVALS_LOG.exists()  # listing is not an approval


def test_list_leaves_out_the_bridges_own_chats_and_internal_folders(client):  # noqa: F811
    c, m = client
    _, hdr = paired(c)
    m.meta[SID2] = {"name": "Scratch", "cwd": str(m.scratch_root / "s")}
    rows = [row(SID, "Keep", 3), row(SID2, "Own chat", 2),
            row(SID3, "Scratch dir", 1, cwd=str(m.scratch_root / "t")),
            row("dddddddd-4444-4444-8444-dddddddddddd", "Fleet home", 4,
                cwd=str(newagent.Path.home() / ".agentoperator" / "fleet")),
            {"session_id": "not-an-id", "name": "Junk"}]
    f = FakeFleet(c, {"checked": True, "sessions": rows})
    try:
        names = [s["name"] for s in c.get("/api/adoptable", headers=hdr).json()["sessions"]]
    finally:
        cleanup(c)
        m.meta.pop(SID2, None)
    assert names == ["Keep"]


def test_list_on_another_mac_goes_over_ssh(client):  # noqa: F811
    c, m = client
    m.hosts_loader = lambda: {"workmac": "workmac@workmac"}
    _, hdr = paired(c)
    f = FakeFleet(c, {"checked": False, "sessions": [row(SID, "Remote", 1, addable=False, open=None,
                                                         reason="Could not check")]})
    try:
        body = c.get("/api/adoptable", params={"machine": "workmac"}, headers=hdr).json()
        assert body["machine"] == "workmac" and body["checked"] is False
        assert f.calls[-1]["target"] == "workmac@workmac" and f.calls[-1]["args"] == ["adoptable"]
        assert c.get("/api/adoptable", params={"machine": "nomac"}, headers=hdr).status_code == 404
    finally:
        cleanup(c)


def test_paired_add_runs_fleet_adopt_and_logs_the_device(client):  # noqa: F811
    c, m = client
    dev, hdr = paired(c)
    f = FakeFleet(c, {"adopted": "Trail-News", "claude_name": "Trail News", "session_id": SID, "was": SID,
                      "pane": "%4", "cwd": "/Users/me/code/trail-news", "permission_mode": "default",
                      "auth": "login", "remote_control": True})
    m.remote_cache[m.machine] = {"ts": 9e12}
    try:
        r = c.post("/api/adopt", json={"session_id": SID, "name": "Trail News"}, headers=hdr)
    finally:
        cleanup(c)
    assert r.status_code == 201, r.text
    b = r.json()
    assert b["added"] is True and b["created"] == "Trail News" and b["persona"] == "Trail-News"
    assert b["session_id"] == SID and b["machine"] == m.machine and b["remote_control"] is True
    (call,) = f.calls
    assert call["args"] == ["adopt", SID] and call["target"] is None
    (log,) = [json.loads(x) for x in newagent.APPROVALS_LOG.read_text().splitlines()]
    assert log["kind"] == "adopt_session" and log["answered_via"] == "app"
    assert log["device"] == {"id": dev["id"], "name": "iPhone"} and "Trail News" in log["question"]
    assert hdr["Authorization"].split()[1] not in newagent.APPROVALS_LOG.read_text()


def test_an_open_session_is_refused_in_plain_words(client):  # noqa: F811
    c, m = client
    _, hdr = paired(c)
    why = "It is open in the Claude desktop app right now. Quit the Claude desktop app, then add it."
    f = FakeFleet(c, {"error": why, "open": "desktop"})
    try:
        r = c.post("/api/adopt", json={"session_id": SID}, headers=hdr)
        assert r.status_code == 409 and r.json()["detail"] == why and r.json()["open"] == "desktop"
        f.reply = {"error": "It is already in Agent Operator as TrailNews.", "persona": "TrailNews"}
        assert c.post("/api/adopt", json={"session_id": SID}, headers=hdr).status_code == 409
        f.reply = {"error": "It did not start. Its screen is below.", "screen": "Resume failed"}
        r = c.post("/api/adopt", json={"session_id": SID}, headers=hdr)
        assert r.status_code == 502 and r.json()["screen"] == "Resume failed"
        assert "tmux" not in r.text
        assert len(f.calls) == 3  # one fleet call per tap, never a retry
    finally:
        cleanup(c)


def test_bad_ids_unknown_macs_and_own_chats_are_refused(client):  # noqa: F811
    c, m = client
    _, hdr = paired(c)
    f = FakeFleet(c, {"adopted": "x", "session_id": SID})
    m.meta[SID2] = {"name": "Scratch"}
    try:
        assert c.post("/api/adopt", json={"session_id": "x" * 36}, headers=hdr).status_code == 422
        assert c.post("/api/adopt", json={"session_id": "short"}, headers=hdr).status_code == 422
        assert c.post("/api/adopt", json={"session_id": SID, "machine": "nomac"}, headers=hdr).status_code == 404
        r = c.post("/api/adopt", json={"session_id": SID2}, headers=hdr)
        assert r.status_code == 409 and "quick chat" in r.json()["detail"]
        assert f.calls == []
    finally:
        cleanup(c)
        m.meta.pop(SID2, None)


def test_add_on_another_mac_goes_over_ssh(client):  # noqa: F811
    c, m = client
    m.hosts_loader = lambda: {"workmac": "workmac@workmac"}
    _, hdr = paired(c)
    f = FakeFleet(c, {"adopted": "Remote", "claude_name": "Remote", "session_id": SID})
    m.remote_cache["workmac"] = {"ts": 9e12}
    try:
        r = c.post("/api/adopt", json={"session_id": SID, "machine": "workmac"}, headers=hdr)
    finally:
        cleanup(c)
    assert r.status_code == 201 and r.json()["machine"] == "workmac"
    assert f.calls[0]["target"] == "workmac@workmac" and f.calls[0]["args"] == ["adopt", SID]
    assert "workmac" not in m.remote_cache
