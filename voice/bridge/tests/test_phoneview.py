"""The phone's session for a computer mirroring the iPhone (V-132, web/mirror.js): pages report
their kind with the session they show (POST /api/handoff/view); the bridge names "the phone" and
passes its session on the stream (event phone_view) and in GET /api/device/active."""
from app.livehandoff import HandoffBook

from test_sessions import client  # noqa: F401  (fixture)


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


def test_phone_view_is_the_last_phone_or_the_active_one():
    clock = Clock()
    b = HandoffBook(None, log_path=None, clock=clock)
    assert b.phone_view() is None
    assert b.page_view("mac-1", "s-a", "mac") is True
    assert b.phone_view() is None  # a computer is never the phone
    b.page_view("phone-1", "s-b", "phone")
    clock.t += 5
    b.page_view("phone-2", "s-c", "phone")
    assert b.phone_view() == {"device": "phone-2", "session_id": "s-c", "at": 1005.0}
    assert b.phone_view("phone-1")["session_id"] == "s-b"  # the phone he touched last wins
    assert b.phone_view("mac-1")["device"] == "phone-2"  # the floor on the Mac: the newest phone report
    assert b.page_view("phone-2", "s-c", "phone") is False  # the same session again: no change
    assert b.page_view("phone-2", "s-d") is True  # an old page without kind keeps the kind it had
    assert b.phone_view()["session_id"] == "s-d"


def test_view_route_broadcasts_a_phone_change_and_the_floor_read_carries_it(client):  # noqa: F811
    c, m = client
    sent = []
    m.broadcast_all = lambda ev: (sent.append(ev), 1)[1]
    c.post("/api/handoff/view", json={"device": "mac-1", "session_id": "s-a", "kind": "mac"})
    assert sent == []  # the Mac's own switch goes nowhere
    c.post("/api/handoff/view", json={"device": "phone-1", "session_id": "s-b", "kind": "phone"})
    assert [e["type"] for e in sent] == ["phone_view"] and sent[0]["device"] == "phone-1" and sent[0]["session_id"] == "s-b"
    c.post("/api/handoff/view", json={"device": "phone-1", "session_id": "s-b", "kind": "phone"})
    assert len(sent) == 1  # unchanged: nothing sent
    c.post("/api/device/active", json={"device_id": "mac-1", "name": "redmac"})
    g = c.get("/api/device/active").json()
    assert g["id"] == "mac-1" and g["phone_view"]["session_id"] == "s-b"
