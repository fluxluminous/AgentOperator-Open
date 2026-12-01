"""Live handoff (app/livehandoff.py): an agent passes the owner to another session,
which talks with the owner itself, and the owner comes back by its hand_back or by saying "next"."""
import json
import threading
import time

import pytest

from app import livehandoff
from app.livehandoff import HandoffBook, is_return_phrase

from test_sessions import client  # noqa: F401  (fixture)

OP = {"session_id": "s-op", "name": "operator", "machine": "studiomac"}
DES = {"session_id": "s-des", "name": "Design Bot", "machine": "workmac"}
BAKE = {"session_id": "s-bh", "name": "Bake Headquarters", "machine": "studiomac"}
RB = {"session_id": "s-rb", "name": "AtlasBot", "machine": "travelmac"}


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


def book(tmp_path=None):
    clock = Clock()
    log = tmp_path / "log.jsonl" if tmp_path else None
    return HandoffBook(tmp_path / "h.json" if tmp_path else None, log_path=log, clock=clock), clock


@pytest.mark.parametrize("text", ["next", "Next.", "okay, next", "Next one please", "back to the operator",
                                  "Take me back to the operator.", "go back to operator", "That's all, next",
                                  "thanks next", "I'm done", "back to Bake Headquarters"])
def test_return_phrases(text):
    assert is_return_phrase(text, "Bake Headquarters")


@pytest.mark.parametrize("text", ["next week works", "what is next", "the next stop is the north trail",
                                  "operator", "back to the reading room", "", "no", "done with the logo, use teal"])
def test_not_return_phrases(text):
    assert not is_return_phrase(text, "Bake Headquarters")


def test_start_and_hand_back_return_to_the_caller(tmp_path):
    b, clock = book(tmp_path)
    code, out = b.start(DES, OP, "the logo", "dev-phone")
    assert code == 200 and out["ok"]
    h = b.current()
    assert h["to"]["session_id"] == "s-des" and h["ret"]["session_id"] == "s-op" and h["topic"] == "the logo"
    assert b.holder_of("s-des") and not b.holder_of("s-op")
    assert b.back(OP, "x")[0] == 409  # only the holder hands back
    clock.t += 95
    code, out = b.back(DES, "Use the teal logo.  Rounded.")
    assert code == 200 and out["switch"] is True and out["handoff"]["ret"]["session_id"] == "s-op"
    assert b.current() is None
    rows = [json.loads(x) for x in (tmp_path / "log.jsonl").read_text().splitlines()]
    assert [r["event"] for r in rows] == ["start", "end"]
    assert rows[1]["how"] == "hand_back" and rows[1]["duration_s"] == 95 and rows[1]["summary"] == "Use the teal logo. Rounded."


def test_chain_keeps_the_first_return_target_and_never_loops():
    b, _ = book()
    b.start(DES, OP, "logo")
    code, out = b.start(BAKE, DES, "the croissant trays")  # the holder hands the owner on
    assert code == 200 and out["passed"]["how"] == "passed"
    h = b.current()
    assert h["to"]["session_id"] == "s-bh" and h["ret"]["session_id"] == "s-op" and h["chain"] == ["s-des", "s-bh"]
    code, out = b.start(OP, BAKE, "")  # "on" to the return target is hand_back
    assert code == 409 and out["code"] == "use_hand_back"
    assert b.start(BAKE, BAKE)[1]["code"] == "self"
    assert b.back(BAKE, "done")[1]["handoff"]["ret"]["session_id"] == "s-op"


def test_from_an_agent_he_goes_back_to_that_agent():
    b, _ = book()
    b.start(RB, BAKE, "the overdue list")
    assert b.current()["ret"]["session_id"] == "s-bh"


def test_chain_is_capped():
    b, _ = book()
    holder = OP
    for i in range(livehandoff.MAX_CHAIN):
        nxt = {"session_id": f"s{i}", "name": f"agent {i}", "machine": "m"}
        assert b.start(nxt, holder)[0] == 200
        holder = nxt
    code, out = b.start({"session_id": "s-last", "name": "last", "machine": "m"}, holder)
    assert code == 409 and out["code"] == "chain_too_long"


def test_someone_else_replaces_it():
    b, _ = book()
    b.start(DES, OP, "logo")
    code, out = b.start(RB, BAKE)  # Bake Headquarters is not the holder
    assert code == 200 and out["replaced"]["to"]["session_id"] == "s-des"
    assert b.current()["ret"]["session_id"] == "s-bh"
    assert b.start(RB, OP)[1]["code"] == "already"


def test_next_left_and_late_summary():
    b, clock = book()
    b.start(DES, OP, "logo")
    assert b.next("s-op") is None
    done = b.next("s-des")
    assert done["how"] == "next" and b.current() is None
    clock.t += 60
    code, out = b.back(DES, "teal it is")  # its summary after "next": quietly, no switch
    assert code == 200 and out["late"] and out["switch"] is False
    assert b.back(DES, "again")[0] == 409  # once
    b.start(DES, OP)
    assert b.left("s-des", "tap") is None      # still on the holder
    assert b.left("s-bh", "restore") is None  # the app reopening, not the owner's choice
    assert b.left("s-bh", "agent") is None    # an agent's switch
    assert b.left("s-bh", "tap")["how"] == "switched_away"
    clock.t += livehandoff.LATE_S + 1
    assert b.back(DES, "late")[0] == 409


def test_holder_matches_by_name_after_a_clear():
    b, _ = book()
    b.start(DES, OP)
    cleared = dict(DES, session_id="s-des-new")
    assert b.back(cleared, "ok")[0] == 200


def test_expires_and_survives_a_restart(tmp_path):
    b, clock = book(tmp_path)
    b.start(DES, OP, "logo")
    again = HandoffBook(tmp_path / "h.json", log_path=None, clock=clock)
    assert again.current()["to"]["session_id"] == "s-des"
    clock.t += livehandoff.MAX_S
    assert again.current() is None and again.recent[-1]["how"] == "expired"


# ----------------------------------------------------------------------------- HTTP
def _page(c, sent):
    def page(ev):  # a fake page: claims from another thread, as the real one posts back
        sent.append(ev)
        if ev.get("type") == "switch_session":
            threading.Thread(target=lambda: (time.sleep(0.05),
                                             c.post(f"/api/switch/claim/{ev['id']}", json={"device": ev["device"]})),
                             daemon=True).start()
        return 1
    return page


@pytest.fixture
def wired(client, tmp_path, monkeypatch):  # noqa: F811
    c, m = client
    monkeypatch.setattr(livehandoff, "LOG_PATH", tmp_path / "live-handoffs.jsonl")
    c.app.state.handoffs = None
    fleet = []

    async def fake_exec(target, machine, args, timeout):
        fleet.append((machine, args))
        return 0, '{"mode": "tmux"}'
    c.app.state.fleet_exec = fake_exec
    monkeypatch.setattr(m, "machine", "studiomac")
    monkeypatch.setattr(m, "hosts_loader", lambda: {"workmac": "workmac.tail", "travelmac": "travelmac.tail"})
    sent = []
    c.app.state.switches.broadcast = _page(c, sent)
    m.broadcast_all = lambda ev: (sent.append(ev), 1)[1]
    said = c.app.state.said = []  # what the bridge put on a session's own stream
    m.broadcast = lambda sid, ev: said.append((sid, ev))
    screens = c.app.state.screens = {}  # session id -> a terminal screen (paneprompts.read_screen)

    async def fake_screen(request, sid):
        return screens.get(sid) or {"state": "empty"}
    monkeypatch.setattr(livehandoff, "_screen", fake_screen)
    c.post("/api/device/active", json={"device_id": "dev-phone", "name": "iPhone"})
    c.get("/api/handoff", params={"device": "dev-phone", "proto": livehandoff.PROTO})  # a current page
    yield c, m, sent, fleet
    del c.app.state.fleet_exec


def test_http_start_switches_with_the_handoff_id_and_back_returns(wired, tmp_path):
    c, m, sent, fleet = wired
    r = c.post("/api/handoff", json={"to": DES, "caller": OP, "topic": "the logo", "by": "agent:operator"})
    assert r.status_code == 200, r.text
    j = r.json()
    assert j["applied"] is True and j["device"] == "dev-phone"
    hid = j["handoff"]["id"]
    sw = [e for e in sent if e.get("type") == "switch_session"]
    assert sw[-1]["session_id"] == "s-des" and sw[-1]["handoff"] == hid
    assert any(e.get("type") == "handoff" and (e.get("active") or {}).get("id") == hid for e in sent)
    assert c.get("/api/handoff").json()["active"]["to"]["name"] == "Design Bot"
    r = c.post("/api/handoff/back", json={"caller": DES, "summary": "the teal logo"})
    j = r.json()
    assert r.status_code == 200 and j["ret"]["session_id"] == "s-op" and j["applied"] is True and not j["late"]
    assert [e for e in sent if e.get("type") == "switch_session"][-1]["session_id"] == "s-op"
    assert c.get("/api/handoff").json()["active"] is None
    log = [json.loads(x) for x in (tmp_path / "live-handoffs.jsonl").read_text().splitlines()]
    assert [x["how"] for x in log if x["event"] == "end"] == ["hand_back"]


def test_http_next_returns_and_tells_both(wired):
    c, m, sent, fleet = wired
    c.post("/api/handoff", json={"to": DES, "caller": OP, "topic": "the logo"})
    assert c.post("/api/handoff/next", json={"session_id": "s-des", "text": "next week is fine"}).json()["ok"] is False
    assert c.post("/api/handoff/next", json={"session_id": "s-op", "text": "next"}).json()["ok"] is False
    j = c.post("/api/handoff/next", json={"session_id": "s-des", "device": "dev-phone", "text": "Back to the operator."}).json()
    assert j["ok"] and j["returned_to"]["session_id"] == "s-op" and j["applied"] is True
    for _ in range(50):
        if len(fleet) >= 2:
            break
        time.sleep(0.02)
    assert [(mach, a[0], a[1]) for mach, a in fleet] == [("studiomac", "wake", "s-op"), ("workmac", "wake", "s-des")]
    assert "hand_back" in fleet[1][1][2]


def test_http_off_refuses(wired):
    c, *_ = wired
    c.put("/api/settings", json={"scope": "global", "values": {"liveHandoff": False}, "by": "test"})
    r = c.post("/api/handoff", json={"to": DES, "caller": OP})
    assert r.status_code == 409 and r.json()["code"] == "off"
    assert c.get("/api/handoff").json()["on"] is False


def test_http_left_ends_quietly_and_cancel_switches_back(wired):
    c, m, sent, fleet = wired
    c.post("/api/handoff", json={"to": DES, "caller": OP})
    assert c.post("/api/handoff/left", json={"session_id": "s-rb", "by": "restore"}).json()["ended"] is False
    assert c.post("/api/handoff/left", json={"session_id": "s-rb", "by": "row"}).json()["ended"] is True
    hid = c.post("/api/handoff", json={"to": DES, "caller": OP}).json()["handoff"]["id"]
    assert c.post("/api/handoff/cancel", json={"id": hid, "why": "no wake"}).json()["cancelled"] is True
    assert [e for e in sent if e.get("type") == "switch_session"][-1]["session_id"] == "s-op"


# ----------------------------------------------------------------------------- prepared openings
@pytest.mark.parametrize("a,b,same", [
    ("the logo", "logo on card 2.3", True), ("", "anything", True), ("the logo", "The Logo.", True),
    ("spring issue: trail report or meetup list", "the trail report", True),
    ("the logo", "oven schedule, 6 or 7 am", False), ("rye loaf counts", "the poster for card 2.3", False)])
def test_same_topic(a, b, same):
    assert livehandoff.same_topic(a, b) is same


def test_clean_opening():
    assert livehandoff.clean_opening('[quiet]\n"MailBot here.\n  Newsletter footer, yes or no?"') == \
        "MailBot here. Newsletter footer, yes or no?"
    assert livehandoff.clean_opening("   ") == ""
    assert len(livehandoff.clean_opening("x" * 900)) == livehandoff.MAX_OPENING


@pytest.mark.parametrize("speed,synth", [(1, 1), (1.25, 1.25), (1.5, 1.25), (0.8, 0.8), (3, 1.25), (4, 1.25), (None, 1)])
def test_synth_speed_matches_the_page(speed, synth):
    # web/voicespeed.js synthSpeed: made at the speed itself up to 1.25, faster only by rate
    assert livehandoff.synth_speed(speed) == synth


def test_prepare_ready_then_the_handoff_carries_the_opening(tmp_path):
    b, clock = book(tmp_path)
    code, out = b.prepare(DES, OP, "the logo")
    assert code == 200 and out["status"] == "asked"
    assert b.prepare(DES, OP, "logo")[1]["status"] == "already"  # same topic: nothing new to send
    clock.t += 40
    code, out = b.ready(dict(DES, session_id="s-des"), "[quiet] Design Bot here. Teal poster, or the green one?")
    assert code == 200 and out["ready"] and out["opening"] == "Design Bot here. Teal poster, or the green one?"
    again = HandoffBook(tmp_path / "h.json", log_path=None, clock=clock)  # a bridge restart keeps it
    code, out = again.start(DES, OP, "the logo")
    assert code == 200 and out["opening"] == "ready"
    assert again.current()["opening"] == "Design Bot here. Teal poster, or the green one?"
    assert livehandoff.view(again.current())["opening"].startswith("Design Bot here.")
    assert again.prepared == {}  # used once
    rows = [json.loads(x)["event"] for x in (tmp_path / "log.jsonl").read_text().splitlines()]
    assert rows[:2] == ["prepare", "ready"]


def test_at_most_two_wait_and_they_expire():
    b, clock = book()
    assert b.prepare(DES, OP, "logo")[0] == 200
    assert b.prepare(BAKE, OP, "rye loaves")[0] == 200
    code, out = b.prepare(RB, OP, "shelf labels")
    assert code == 409 and out["code"] == "too_many_prepared" and "Design Bot" in out["detail"]
    assert b.prepare(BAKE, OP, "the bake list")[1]["status"] == "asked"  # a new topic for one that waits: re-asked
    clock.t += livehandoff.PREP_ASK_S
    assert b.waiting() == [] and b.prepare(RB, OP, "shelf labels")[0] == 200
    b.ready(RB, "AtlasBot here. Print the shelf labels?")
    clock.t += livehandoff.PREP_READY_S - 1
    assert b.waiting()[0]["ready"] is True
    clock.t += 1
    assert b.waiting() == []
    assert b.ready(RB, "late")[1]["code"] == "not_asked"


def test_other_topic_or_cold_agent_starts_as_before():
    b, clock = book()
    b.prepare(DES, OP, "the logo")
    b.ready(DES, "Design Bot here. Logo?")
    code, out = b.start(DES, OP, "the oven schedule")
    assert code == 200 and out["opening"] is None and "opening" not in b.current()
    b.back(DES, "x")
    code, out = b.start(BAKE, OP, "rye loaves")
    assert out["opening"] is None


def test_a_handoff_while_it_prepares_waits_and_the_late_opening_lands_in_it():
    b, clock = book()
    b.prepare(DES, OP, "the logo")
    clock.t += 20
    code, out = b.start(DES, OP, "the logo")
    assert out["opening"] == "awaiting" and b.current()["awaiting"] is True
    code, out = b.ready(DES, "Design Bot here. Logo?")
    assert code == 200 and out["live"] and b.current()["opening"] == "Design Bot here. Logo?"
    assert b.current()["awaiting"] is False
    assert b.ready(DES, "again")[1]["code"] == "live_now"
    # asked long ago and never ready: a cold start
    b.back(DES, "x")
    b.prepare(BAKE, OP, "rye loaves")
    clock.t += livehandoff.PREP_LATE_S
    assert b.start(BAKE, OP, "rye loaves")[1]["opening"] is None


def test_prepare_refusals():
    b, _ = book()
    assert b.prepare(OP, OP, "x")[1]["code"] == "self"
    b.start(DES, OP, "logo")
    assert b.prepare(DES, OP, "more")[1]["code"] == "already"
    assert b.prepare({"session_id": ""}, OP)[0] == 400
    assert b.ready(BAKE, "")[0] == 400


def test_notes_say_what_happened():
    h = {"id": "h1", "to": DES, "ret": OP, "by_session": OP, "topic": "the logo", "opening": "Design Bot here. Logo?"}
    n = livehandoff.spoken_note(h, "The owner")
    assert "\"Design Bot here. Logo?\" has already been spoken" in n and "hand_back(summary=...)" in n
    assert "back to operator" in n and "Handed back." in n
    s = livehandoff.speak_now_note(h, "The owner")
    assert "has not heard you yet" in s and "Do not call hand_ready" in s
    assert "\u2014" not in n + s


def test_http_prepare_ready_and_arrival(wired, monkeypatch):
    c, m, sent, fleet = wired
    made = []

    async def fake_synth(text, voice, speed, request):
        made.append((text, voice, speed))
    import app.proxy as proxy
    monkeypatch.setattr(proxy, "synth", fake_synth)
    r = c.post("/api/handoff/prepare", json={"to": DES, "caller": OP, "topic": "the logo"})
    assert r.status_code == 200 and r.json()["status"] == "asked"
    assert c.post("/api/handoff/ready", json={"caller": BAKE, "opening": "x"}).status_code == 409
    j = c.post("/api/handoff/ready", json={"caller": DES, "opening": "Design Bot here. Logo?",
                                            "voice": "am_eric", "speed": 1.5}).json()
    assert j["ok"] and j["ready"]
    assert any(e.get("type") == "handoff_ready" and e["session_id"] == "s-des" for e in sent)
    for _ in range(50):
        if made:
            break
        time.sleep(0.02)
    assert made == [("Design Bot here. Logo?", "am_eric", 1.25)]  # the page's own clip key
    assert c.get("/api/handoff").json()["prepared"][0]["ready"] is True
    j = c.post("/api/handoff", json={"to": DES, "caller": OP, "topic": "the logo"}).json()
    assert j["opening"] == "ready" and j["handoff"]["opening"] == "Design Bot here. Logo?"
    ann = [e for e in sent if e.get("type") == "handoff" and e.get("active")]
    assert ann[-1]["active"]["opening"] == "Design Bot here. Logo?"  # the page says it on arrival
    for _ in range(50):
        if fleet:
            break
        time.sleep(0.02)
    mach, args = fleet[-1]
    assert mach == "workmac" and args[:2] == ["msg", "s-des"] and "--no-wake" in args
    assert "has already been spoken" in args[2]


def test_http_unprepare_and_off(wired):
    c, *_ = wired
    c.post("/api/handoff/prepare", json={"to": DES, "caller": OP, "topic": "logo"})
    assert c.post("/api/handoff/unprepare", json={"session_id": "s-des"}).json()["removed"] is True
    c.put("/api/settings", json={"scope": "global", "values": {"liveHandoff": False}, "by": "test"})
    assert c.post("/api/handoff/prepare", json={"to": DES, "caller": OP}).json()["code"] == "off"


# ----------------------------------------------------------------------------- the trailing word
def test_text_after_a_hand_tool_is_never_spoken():
    from app.relay import Follower, hands_over

    assert hands_over("mcp__fleet__hand_to") and hands_over("hand_back") and hands_over("mcp__fleet__hand_ready")
    assert not hands_over("mcp__fleet__message_session") and not hands_over(None)

    class M:
        def __init__(self):
            self.events = []

        def broadcast(self, sid, ev):
            self.events.append(ev)

    class S:
        session_id = "s1"
        follow_done, prompt_seen, turn_text_seen = {}, set(), set()
        last_voice_at = 0.0
        page_ended = None

        def __init__(self):
            self.mgr = M()

        def claims(self, text, keep=False):
            return None

    def turn(f, *blocks):
        f.feed({"type": "user", "message": {"content": "put me through to Design Bot"}})
        for b in blocks:
            f.feed({"type": "assistant", "message": {"content": [b]}})
        f.feed({"type": "system", "subtype": "turn_duration"})

    said = lambda s: [(e["type"], e["text"]) for e in s.mgr.events if e["type"] in ("sentence", "quiet_sentence")]  # noqa: E731
    s = S()
    f = Follower(s, None)
    turn(f, {"type": "text", "text": "Putting you through to Design Bot."},
         {"type": "tool_use", "name": "mcp__fleet__hand_to", "input": {}}, {"type": "text", "text": "Handed over."})
    # the housekeeping word is not even shown (no bubble, no play button)
    assert said(s) == [("sentence", "Putting you through to Design Bot.")]
    assert not any("Handed" in (e.get("text") or "") for e in s.mgr.events)
    s = S()  # the call first, no line before it: the word after is never shown, no empty turn
    f = Follower(s, None)
    turn(f, {"type": "tool_use", "name": "mcp__fleet__hand_back", "input": {}}, {"type": "text", "text": "Handed back."})
    turn(f, {"type": "text", "text": "Next turn speaks."})
    assert said(s) == [("sentence", "Next turn speaks.")]
    assert not any("Handed" in (e.get("text") or "") for e in s.mgr.events)
    s = S()  # other words after the call are shown, never spoken (as before)
    f = Follower(s, None)
    turn(f, {"type": "tool_use", "name": "mcp__fleet__hand_to", "input": {}}, {"type": "text", "text": "Done, he is with them."})
    assert said(s) == [("quiet_sentence", "Done, he is with them.")]


# ----------------------------------------------------------------------------- heard, unheard, no answer
def test_heard_unheard_and_no_answer_in_the_book(tmp_path):
    b, clock = book(tmp_path)
    b.prepare(DES, OP, "the logo")
    h = b.start(DES, OP, "the logo")[1]["handoff"]
    b.ready(DES, "Design Bot here. Logo?")  # late: lands in the live handoff
    assert b.arrived("nope") is None and b.arrived(h["id"])["arrived"] == clock.t
    clock.t += 3
    assert b.unheard(h["id"])["unheard"] is True  # never heard: given back to the agent
    assert b.unheard(h["id"]) is None  # once
    assert livehandoff.view(b.current())["unheard"] is True
    assert b.heard(h["id"], "reply") is True and b.heard(h["id"], "reply") is False
    assert b.no_answer(h["id"], "s-des") is None  # it was heard: no "did not answer"
    b.back(DES, "x")
    h = b.start(DES, OP, "more")[1]["handoff"]
    assert b.unheard(h["id"]) is None  # no opening: nothing to give back
    assert b.no_answer(h["id"], "s-op") is None and b.no_answer("other", "s-des") is None
    assert b.no_answer(h["id"], "s-des")["how"] == "no_answer" and b.current() is None
    rows = [json.loads(x) for x in (tmp_path / "log.jsonl").read_text().splitlines()]
    assert [r["event"] for r in rows if r["event"] in ("opening_unheard", "heard")] == ["opening_unheard", "heard"]
    assert [r["how"] for r in rows if r["event"] == "end"][-1] == "no_answer"


def _late_ready_page(c, sent, opening):
    """hand_ready arrives while the switch waits for the gap."""
    def page(ev):
        sent.append(ev)
        if ev.get("type") == "switch_session":
            def go():
                time.sleep(0.05)
                if ev["session_id"] == "s-des" and opening:
                    c.post("/api/handoff/ready", json={"caller": DES, "opening": opening})
                c.post(f"/api/switch/claim/{ev['id']}", json={"device": ev["device"]})
            threading.Thread(target=go, daemon=True).start()
        return 1
    return page


def _wait(pred, n=100):
    for _ in range(n):
        if pred():
            return True
        time.sleep(0.02)
    return False


def test_http_late_opening_during_the_switch_is_noted_once_and_watched(wired, monkeypatch):
    c, m, sent, fleet = wired
    monkeypatch.setattr(livehandoff, "HEARD_WAIT_S", 0.1)
    c.app.state.switches.broadcast = _late_ready_page(c, sent, "MabelBot here. A croissant tray list?")
    c.post("/api/handoff/prepare", json={"to": DES, "caller": OP, "topic": "the tray list"})
    j = c.post("/api/handoff", json={"to": DES, "caller": OP, "topic": "the tray list"}).json()
    assert j["ok"] and j["applied"] is True and j["opening"] == "awaiting"
    ann = [e["active"] for e in sent if e.get("type") == "handoff" and e.get("active")]
    assert any(a.get("opening") == "MabelBot here. A croissant tray list?" for a in ann)  # the page says it on arrival
    # nothing posted heard: the bridge says it itself as a reply of the agent's session (never by
    # waking the agent), and the page is told not to say it as well
    said = c.app.state.said
    assert _wait(lambda: any(ev.get("type") == "turn_end" for _, ev in said))
    assert [(sid, ev["type"]) for sid, ev in said] == [("s-des", "turn_start"), ("s-des", "delta"), ("s-des", "sentence"),
                                                       ("s-des", "turn_end")]
    hid = j["handoff"]["id"]
    assert said[2][1] == {"type": "sentence", "turn_id": f"handoff-{hid}", "index": 0,
                          "text": "MabelBot here. A croissant tray list?", "external": True}
    assert said[0][1]["followup"] is True  # spoken by every page build, whatever its read-aloud setting
    assert not [a for _, a in fleet if a[0] == "wake"]
    notes = [a for _, a in fleet if a[0] == "msg" and "has already been spoken" in a[2]]
    assert len(notes) == 1  # the spoken note once (it went twice before)
    assert c.get("/api/handoff").json()["active"]["unheard"] is True
    assert [e["active"] for e in sent if e.get("type") == "handoff" and e.get("active")][-1]["unheard"] is True
    time.sleep(0.2)
    assert len(said) == 4  # once


def test_http_heard_stops_the_watch(wired, monkeypatch):
    c, m, sent, fleet = wired
    monkeypatch.setattr(livehandoff, "HEARD_WAIT_S", 0.2)
    c.post("/api/handoff/prepare", json={"to": DES, "caller": OP, "topic": "logo"})
    c.post("/api/handoff/ready", json={"caller": DES, "opening": "Design Bot here. Logo?"})
    hid = c.post("/api/handoff", json={"to": DES, "caller": OP, "topic": "logo"}).json()["handoff"]["id"]
    assert c.post("/api/handoff/heard", json={"id": hid, "what": "opening"}).json()["first"] is True
    time.sleep(0.4)
    assert not [a for _, a in fleet if a[0] == "wake"]
    assert not c.app.state.said  # heard: the bridge says nothing
    assert "unheard" not in c.get("/api/handoff").json()["active"]


def test_http_no_answer_brings_him_back_and_tells_both(wired, tmp_path):
    c, m, sent, fleet = wired
    hid = c.post("/api/handoff", json={"to": DES, "caller": OP, "topic": "the logo"}).json()["handoff"]["id"]
    fleet.clear()  # the brief is the fleet tool's (hand_to), not the bridge's
    assert c.post("/api/handoff/noanswer", json={"id": "x", "session_id": "s-des"}).json()["ok"] is False
    j = c.post("/api/handoff/noanswer", json={"id": hid, "session_id": "s-des", "device": "dev-phone"}).json()
    assert j["ok"] and j["returned_to"]["session_id"] == "s-op" and j["applied"] is True
    assert [e for e in sent if e.get("type") == "switch_session"][-1]["session_id"] == "s-op"
    assert c.get("/api/handoff").json()["active"] is None
    assert _wait(lambda: len(fleet) >= 2)
    (m1, a1), (m2, a2) = fleet[:2]
    assert a1[:2] == ["wake", "s-op"] and "did not answer" in a1[2] and "[attention]" in a1[2]
    assert a2[:2] == ["msg", "s-des"] and "--no-wake" in a2 and "Do not speak to them" in a2[2]
    log = [json.loads(x) for x in (tmp_path / "live-handoffs.jsonl").read_text().splitlines()]
    assert [x["how"] for x in log if x["event"] == "end"] == ["no_answer"]
    assert "\u2014" not in a1[2] + a2[2]


# ----------------------------------------------------------------------------- no_answer cases
PERMISSION = {"state": "none", "kind": "choice", "gate": True, "question": "Do you want to proceed?",
              "about": {"what": "wants to run a command to query a database", "say": "wants to query a database"}}


def test_blocked_view_reads_the_card_line():
    assert livehandoff.blocked_view({"state": "empty"}, "MabelBot") is None
    assert livehandoff.blocked_view(None, "MabelBot") is None
    b = livehandoff.blocked_view(PERMISSION, "MabelBot")
    assert b == {"kind": "permission", "about": "MabelBot wants to run a command to query a database",
                 "question": "Do you want to proceed?"}
    q = livehandoff.blocked_view({"state": "none", "kind": "choice", "question": "Which poster?  "}, "DesignBot")
    assert q["kind"] == "question" and q["about"] == "DesignBot asks: Which poster?"
    bare = livehandoff.blocked_view({"state": "none", "kind": "box", "gate": True}, "AtlasBot")
    assert bare["about"] == "AtlasBot is waiting on a permission prompt"
    r = livehandoff.blocked_refusal(b, "MabelBot")
    assert r["code"] == "blocked_on_prompt" and "answer its card first" in r["detail"] and "\u2014" not in r["detail"]
    assert "not prepared" in livehandoff.blocked_refusal(b, "MabelBot", "prepare")["detail"]


def test_http_blocked_agent_is_not_put_through_or_prepared(wired, tmp_path):
    c, m, sent, fleet = wired
    c.app.state.screens["s-des"] = PERMISSION
    r = c.post("/api/handoff", json={"to": DES, "caller": OP, "topic": "the posters"})
    assert r.status_code == 409 and r.json()["code"] == "blocked_on_prompt"
    assert r.json()["about"] == "Design Bot wants to run a command to query a database"
    assert not [e for e in sent if e.get("type") == "switch_session"]  # never switched into silence
    assert c.get("/api/handoff").json()["active"] is None
    r = c.post("/api/handoff/prepare", json={"to": DES, "caller": OP, "topic": "the posters"})
    assert r.status_code == 409 and r.json()["code"] == "blocked_on_prompt" and "not prepared" in r.json()["detail"]
    log = [json.loads(x) for x in (tmp_path / "live-handoffs.jsonl").read_text().splitlines()]
    assert [x["at"] for x in log if x["event"] == "blocked_on_prompt"] == ["hand_to", "prepare"]
    c.app.state.screens["s-des"] = {"state": "empty"}  # answered: goes through
    assert c.post("/api/handoff", json={"to": DES, "caller": OP, "topic": "the posters"}).json()["ok"] is True


def test_http_blocked_mid_handoff_the_return_session_says_so(wired):
    c, m, sent, fleet = wired
    hid = c.post("/api/handoff", json={"to": DES, "caller": OP, "topic": "the posters"}).json()["handoff"]["id"]
    fleet.clear()
    c.app.state.screens["s-des"] = PERMISSION  # a prompt came up after the owner was put through
    j = c.post("/api/handoff/noanswer", json={"id": hid, "session_id": "s-des"}).json()
    assert j["ok"] and j["blocked"]["kind"] == "permission"
    assert _wait(lambda: len(fleet) >= 1)
    assert fleet[0][1][:2] == ["wake", "s-op"]
    assert "waiting on a prompt in its terminal (Design Bot wants to run a command" in fleet[0][1][2]
    assert "answer its card first" in fleet[0][1][2] and "[attention]" in fleet[0][1][2]


def test_ready_opening_outlives_a_queue_and_a_re_prepare_keeps_it():
    b, clock = book()
    b.prepare(DES, OP, "which posters smudged")
    b.ready(DES, "DesignBot here. Which two posters smudged?")
    clock.t += 8 * 60  # a long queue: 8 minutes is well inside
    assert b.waiting()[0]["ready"] is True
    clock.t += 20 * 60
    assert b.prepare(DES, OP, "which posters smudged")[1]["status"] == "already"  # asked again: kept from now
    clock.t += livehandoff.PREP_READY_S - 1
    code, out = b.start(DES, OP, "which posters smudged")
    assert out["opening"] == "ready" and b.current()["opening"] == "DesignBot here. Which two posters smudged?"


def test_stale_page_never_gets_the_opening_the_bridge_says_it(wired, tmp_path):
    c, m, sent, fleet = wired
    c.post("/api/device/active", json={"device_id": "dev-old", "name": "iPhone"})  # its page never said a protocol
    c.post("/api/handoff/prepare", json={"to": DES, "caller": OP, "topic": "the posters"})
    c.post("/api/handoff/ready", json={"caller": DES, "opening": "DesignBot here. Which two posters smudged?"})
    j = c.post("/api/handoff", json={"to": DES, "caller": OP, "topic": "the posters"}).json()
    assert j["ok"] and j["opening"] == "ready" and j["applied"] is True
    assert "opening" not in j["handoff"] and j["handoff"]["stale"] is True
    ann = [e["active"] for e in sent if e.get("type") == "handoff" and e.get("active")]
    assert ann and not any(a.get("opening") for a in ann)  # an old page is never handed it
    said = c.app.state.said
    assert _wait(lambda: len(said) == 4)
    assert said[2][1]["text"] == "DesignBot here. Which two posters smudged?" and said[2][0] == "s-des"
    assert _wait(lambda: any(a[0] == "msg" and "has already been spoken" in a[2] for _, a in fleet))
    assert not [a for _, a in fleet if a[0] == "wake"]  # the agent is not needed for it
    log = [json.loads(x) for x in (tmp_path / "live-handoffs.jsonl").read_text().splitlines()]
    ev = [x["event"] for x in log]
    assert "stale_page" in ev and "opening_said_by_bridge" in ev
    assert [x for x in log if x["event"] == "stale_page"][0]["proto"] == 0


def test_stale_page_late_opening_is_said_by_the_bridge(wired):
    c, m, sent, fleet = wired
    c.post("/api/device/active", json={"device_id": "dev-old", "name": "iPhone"})
    c.app.state.switches.broadcast = _late_ready_page(c, sent, "MabelBot here. Rye first or croissants first?")
    c.post("/api/handoff/prepare", json={"to": DES, "caller": OP, "topic": "the bake order"})
    j = c.post("/api/handoff", json={"to": DES, "caller": OP, "topic": "the bake order"}).json()
    assert j["opening"] == "awaiting"
    said = c.app.state.said
    assert _wait(lambda: len(said) == 4)
    assert said[2][1]["text"] == "MabelBot here. Rye first or croissants first?"
    ann = [e["active"] for e in sent if e.get("type") == "handoff" and e.get("active")]
    assert not any(a.get("opening") for a in ann)


def test_page_protocol_is_remembered(tmp_path):
    b, clock = book(tmp_path)
    assert b.page_proto("dev-phone") == 0
    b.page_seen("dev-phone", "2")
    assert b.page_proto("dev-phone") == 2
    assert HandoffBook(tmp_path / "h.json", log_path=None, clock=clock).page_proto("dev-phone") == 2  # a restart keeps it
    clock.t += livehandoff.PAGE_SEEN_S + 1
    assert b.page_proto("dev-phone") == 0
    b.page_seen("dev-phone", "junk")
    assert b.page_proto("dev-phone") == 0
    # no device named (a test, an old caller): nothing to judge, the page is handed the opening
    b.prepare(DES, OP, "x")
    b.ready(DES, "Design Bot here.")
    assert b.start(DES, OP, "x")[1]["handoff"].get("opening") == "Design Bot here."


def test_switch_applied_late_still_says_a_stale_opening(wired, monkeypatch):
    c, m, sent, fleet = wired
    monkeypatch.setattr(livehandoff, "SWITCH_WAIT_S", 0.1)
    c.post("/api/device/active", json={"device_id": "dev-old", "name": "iPhone"})
    claims = []

    def slow_page(ev):  # the app in the background: it claims after the start gave up waiting
        sent.append(ev)
        if ev.get("type") == "switch_session":
            claims.append(ev)
        return 1
    c.app.state.switches.broadcast = slow_page
    c.post("/api/handoff/prepare", json={"to": DES, "caller": OP, "topic": "the posters"})
    c.post("/api/handoff/ready", json={"caller": DES, "opening": "DesignBot here. Which posters?"})
    j = c.post("/api/handoff", json={"to": DES, "caller": OP, "topic": "the posters"}).json()
    assert j["applied"] is False
    said = c.app.state.said
    time.sleep(0.3)
    assert not said  # not there yet: nothing said into the void
    c.post(f"/api/switch/claim/{claims[-1]['id']}", json={"device": claims[-1]["device"]})
    assert _wait(lambda: len(said) == 4, 200)
