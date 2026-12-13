"""Agent switches (app/appswitch.py): an agent puts Casey on the line with another session.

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
    code, out = b.post(sid="s-zest", by="agent:operator", name="Zest Effects", machine="bluemac")
    assert code == 200 and out["ok"] and out["device"] == "dev-phone" and out["pages"] == 1
    ev = sent[0]
    assert ev["type"] == "switch_session" and ev["session_id"] == "s-zest" and ev["device"] == "dev-phone"
    assert ev["by"] == "agent:operator" and ev["name"] == "Zest Effects" and ev["machine"] == "bluemac"
    assert ev["id"] == out["id"] and ev["ttl_ms"] == 60000


def test_open_needs_you_card_instead_of_a_switch():
    """A18 (F-048; Casey, Dec 5: [the owner's words, omitted]): the operator's [the owner's words, omitted] opens that
    session's Needs you card on his phone; the same command, delivered and claimed the same way."""
    b, sent, _ = book()
    code, out = b.post(sid="s-skt", by="agent:operator", name="Sketch2CNC", open="needs")
    assert code == 200 and out["ok"]
    assert sent[-1]["open"] == "needs" and sent[-1]["session_id"] == "s-skt"
    assert b.pending_for("dev-phone")["open"] == "needs"  # a frozen page gets it when it is back
    assert b.claim(out["id"], "dev-phone") is True
    b.post(sid="s1")
    assert "open" not in sent[-1]  # a plain switch is unchanged
    code, out = b.post(sid="s1", open="settings")
    assert code == 400 and out["code"] == "bad_args"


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
    r = c.post("/api/switch", json={"session_id": "s-zest", "by": "agent:operator", "name": "Zest"})
    assert r.status_code == 200, r.text
    j = r.json()
    assert j["applied"] is True and j["device"] == "dev-phone" and sent[0]["session_id"] == "s-zest"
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


# ----------------------------------------------------------------------------- arrival note
# Casey, 2026-12-10, by voice: [the owner's words, omitted]
#
# 
import pytest  # noqa: E402

from app import appswitch, livehandoff  # noqa: E402

OP = {"session_id": "s-op", "name": "Operator", "machine": "redmac"}


def test_should_tell_skips_a_holder_one_answering_him_and_a_second_note():
    b, _, _ = book()
    assert b.should_tell("s1", now=5000.0) == ""
    assert b.should_tell("s1", holds_handoff=True, now=5000.0) == "handoff"
    # its turn runs and he spoke to it after its last reply: it is answering him
    assert b.should_tell("s1", working=True, last_talk=4990.0, last_reply=4900.0, now=5000.0) == "answering"
    # working on something else (its last reply came after his words): still told
    assert b.should_tell("s1", working=True, last_talk=4800.0, last_reply=4900.0, now=5000.0) == ""
    # his words long ago: not answering him
    assert b.should_tell("s1", working=True, last_talk=5000.0 - appswitch.ANSWERING_S - 1, now=5000.0) == ""
    b.mark_told("s1", now=5000.0)
    assert b.should_tell("s1", now=5000.0 + 30) == "told"
    assert b.should_tell("s1", now=5000.0 + appswitch.TELL_DEDUPE_S + 1) == ""


def test_tell_is_kept_only_on_a_plain_switch():
    b, sent, _ = book()
    tell = {"by": OP, "topic": "the dowels"}
    _, out = b.post(sid="s1", by="agent:operator", tell=tell)
    assert "tell" not in sent[-1]  # never broadcast to the pages
    assert b.claim_rec(out["id"], "dev-phone")["tell"] == {"by": OP, "topic": "the dowels"}
    _, out = b.post(sid="s2", open="needs", tell=tell)
    assert "tell" not in b.claim_rec(out["id"], "dev-phone")


@pytest.fixture
def told(client, tmp_path, monkeypatch):  # noqa: F811
    c, m = client
    monkeypatch.setattr(livehandoff, "LOG_PATH", tmp_path / "live-handoffs.jsonl")
    c.app.state.handoffs = None
    sw = c.app.state.switches
    sw.told.clear()
    fleet, answers = [], []

    async def fake_exec(target, machine, args, timeout):
        fleet.append((target, machine, args))
        return 0, answers.pop(0) if answers else '{"mode": "tmux"}'
    c.app.state.fleet_exec = fake_exec
    monkeypatch.setattr(m, "machine", "redmac")
    monkeypatch.setattr(m, "hosts_loader", lambda: {"goldmac": "goldmac.tail"})
    c.post("/api/device/active", json={"device_id": "dev-phone", "name": "iPhone"})
    yield c, m, sw, fleet, answers
    del c.app.state.fleet_exec


def _claiming(c, sent):
    def page(ev):  # a fake page: claims from another thread, as the real one posts back
        sent.append(ev)
        threading.Thread(target=lambda: (time.sleep(0.05),
                                         c.post(f"/api/switch/claim/{ev['id']}", json={"device": ev["device"]})),
                         daemon=True).start()
        return 1
    return page


def _switch(c, sid="s-zest", name="Zest", machine="goldmac", topic="the new LED order"):
    return c.post("/api/switch", json={"session_id": sid, "by": "agent:operator", "name": name, "machine": machine,
                                       "tell": {"by": OP, "topic": topic}}).json()


def test_landing_wakes_the_target_on_its_own_mac_once(told):
    c, m, sw, fleet, _ = told
    sw.broadcast = _claiming(c, [])
    j = _switch(c)
    assert j["applied"] is True and j["told"] == {"status": "told"}
    target, machine, args = fleet[-1]
    assert target == "goldmac.tail" and machine == "goldmac"
    assert args[:2] == ["wake", "s-zest"] and args[3] == "live-handoff"
    note = args[2]
    assert note.startswith("[live handoff] ") and "switched over to you by Operator, about: the new LED order" in note
    assert "[attention]" in note and "one short spoken sentence" in note and "hand_back" not in note
    # a second switch to the same agent within the dedupe window: one greeting only
    j = _switch(c)
    assert j["told"] == {"status": "skipped", "why": "told"} and len(fleet) == 1


def test_not_reached_is_in_the_answer(told):
    c, m, sw, fleet, answers = told
    sw.broadcast = _claiming(c, [])
    answers.append('{"wake": {"status": "inbox"}}')
    j = _switch(c, sid="s-cold", name="Cold")
    assert j["told"] == {"status": "not_reached", "why": "inbox"}
    assert "s-cold" not in sw.told  # a later switch may try again
    assert len(fleet) == 1  # the mover hears it in its own answer, not by a wake


def test_no_arrival_note_while_it_answers_him(told, monkeypatch):
    c, m, sw, fleet, _ = told
    sw.broadcast = _claiming(c, [])
    livehandoff.book_for(c.app).heard_talk("s-busy", "what about the dowels?")
    monkeypatch.setattr(livehandoff, "holder_working", lambda app, sid: sid == "s-busy")
    assert _switch(c, sid="s-busy", name="Busy")["told"] == {"status": "skipped", "why": "answering"}
    assert fleet == []


def test_a_locked_phone_tells_it_on_arrival_and_a_failure_goes_to_the_mover(told):
    c, m, sw, fleet, answers = told
    sw.broadcast = lambda ev: 0  # no page awake: the switch waits for the phone
    j = _switch(c, sid="s-late", name="Late", machine="")
    assert j["applied"] is False and j["told"] == {"status": "on_arrival"} and fleet == []
    answers.append('{"error": "no pane"}')
    cmd = c.get("/api/switch/pending", params={"device": "dev-phone"}).json()["command"]
    assert c.post(f"/api/switch/claim/{cmd['id']}", json={"device": "dev-phone"}).json() == {"ok": True}
    for _ in range(150):
        if len(fleet) >= 2:
            break
        time.sleep(0.02)
    assert fleet[0][2][1] == "s-late" and fleet[1][2][1] == "s-op"
    assert fleet[1][2][2].startswith("[live handoff] You switched") and "Late could not be woken" in fleet[1][2][2]


def test_a_switch_without_tell_wakes_nobody(told):
    c, m, sw, fleet, _ = told
    sw.broadcast = _claiming(c, [])
    j = c.post("/api/switch", json={"session_id": "s-x", "by": "agent:x"}).json()
    assert j["applied"] is True and "told" not in j and fleet == []
