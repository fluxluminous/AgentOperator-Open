"""Agent switches (app/appswitch.py): an agent puts the owner on the line with another session.

A command goes to the pages at once for one device (the active one by default), waits for a
frozen page to ask, is applied once (the claim) and never after it expired."""
import threading
import time

from app.appswitch import SwitchBook

from test_sessions import client  # noqa: F401  (fixture)


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


def book(active="dev-phone", ttl=60):
    sent, clock = [], Clock()
    b = SwitchBook(lambda ev: (sent.append(ev), 1)[1], lambda: {"id": active} if active else {}, ttl=ttl, clock=clock)
    return b, sent, clock


def test_queues_for_the_active_device_and_broadcasts_at_once():
    b, sent, _ = book()
    code, out = b.post(sid="s-bh", by="agent:operator", name="Bake Headquarters", machine="workmac")
    assert code == 200 and out["ok"] and out["device"] == "dev-phone" and out["pages"] == 1
    ev = sent[0]
    assert ev["type"] == "switch_session" and ev["session_id"] == "s-bh" and ev["device"] == "dev-phone"
    assert ev["by"] == "agent:operator" and ev["name"] == "Bake Headquarters" and ev["machine"] == "workmac"
    assert ev["id"] == out["id"] and ev["ttl_ms"] == 60000


def test_named_device_wins_and_no_device_is_refused():
    b, sent, _ = book()
    assert b.post(sid="s1", device="dev-ipad")[1]["device"] == "dev-ipad"
    assert sent[-1]["device"] == "dev-ipad"
    b2, _, _ = book(active=None)
    code, out = b2.post(sid="s1")
    assert code == 409 and out["code"] == "no_device"
    assert b.post(sid="", device="dev-x")[0] == 400
    assert b.post(sid="s1", device="bad id!")[0] == 400


def test_claimed_once_only_by_its_device():
    b, sent, _ = book()
    cid = b.post(sid="s1")[1]["id"]
    assert b.claim(cid, "dev-ipad") is False
    assert b.claim("other", "dev-phone") is False
    assert b.claim(cid, "dev-phone") is True
    assert b.claim(cid, "dev-phone") is False
    assert b.pending_for("dev-phone") is None


def test_expires_unclaimed():
    b, _, clock = book()
    cid = b.post(sid="s1")[1]["id"]
    clock.t += 30
    ev = b.pending_for("dev-phone")
    assert ev["id"] == cid and 29000 <= ev["ttl_ms"] <= 30000
    clock.t += 31
    assert b.pending_for("dev-phone") is None
    assert b.claim(cid, "dev-phone") is False


def test_a_newer_command_replaces_the_older():
    b, _, _ = book()
    first = b.post(sid="s1")[1]["id"]
    out = b.post(sid="s2")[1]
    assert out["replaced"] is True
    assert b.claim(first, "dev-phone") is False
    assert b.pending_for("dev-phone")["session_id"] == "s2"
    assert b.claim(out["id"], "dev-phone") is True


def test_http_round_trip_reports_applied(client):  # noqa: F811
    c, _ = client
    c.post("/api/device/active", json={"device_id": "dev-phone", "name": "iPhone"})
    sw = c.app.state.switches
    sent = []

    def page(ev):  # a fake page: claims from another thread, as the real one posts back
        sent.append(ev)
        threading.Thread(target=lambda: (time.sleep(0.05),
                                         c.post(f"/api/switch/claim/{ev['id']}", json={"device": ev["device"]})),
                         daemon=True).start()
        return 1
    sw.broadcast = page
    r = c.post("/api/switch", json={"session_id": "s-bh", "by": "agent:operator", "name": "MabelBot"})
    assert r.status_code == 200, r.text
    j = r.json()
    assert j["applied"] is True and j["device"] == "dev-phone" and sent[0]["session_id"] == "s-bh"
    assert c.get("/api/switch/pending", params={"device": "dev-phone"}).json() == {"command": None}


def test_http_no_page_stays_pending_for_a_waking_page(client):  # noqa: F811
    c, _ = client
    sw = c.app.state.switches
    sw.broadcast = lambda ev: 0
    r = c.post("/api/switch", json={"session_id": "s1", "device": "dev-phone", "by": "agent:x"})
    j = r.json()
    assert r.status_code == 200 and j["applied"] is False and j["pages"] == 0
    cmd = c.get("/api/switch/pending", params={"device": "dev-phone"}).json()["command"]
    assert cmd["id"] == j["id"] and cmd["session_id"] == "s1"
    assert c.post(f"/api/switch/claim/{cmd['id']}", json={"device": "dev-phone"}).json() == {"ok": True}
    assert c.post(f"/api/switch/claim/{cmd['id']}", json={"device": "dev-phone"}).json() == {"ok": False}
