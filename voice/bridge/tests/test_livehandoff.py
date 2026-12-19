"""Live handoff (app/livehandoff.py, trial 2026-11-29): an agent passes Casey to another session,
which talks with him itself, and he comes back by its hand_back or by saying "next"."""
import json
import threading
import time
from pathlib import Path

import pytest

from app import livehandoff
from app.livehandoff import HandoffBook, is_return_phrase

from test_sessions import client  # noqa: F401  (fixture)

OP = {"session_id": "s-op", "name": "operator", "machine": "redmac"}
VEC = {"session_id": "s-vec", "name": "Sketch to CNC", "machine": "bluemac"}
FLEX = {"session_id": "s-flex", "name": "Lamp Works", "machine": "redmac"}
HB = {"session_id": "s-hb", "name": "FitBot", "machine": "greenmac"}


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
                                  "thanks next", "I'm done", "back to Lamp Works"])
def test_return_phrases(text):
    assert is_return_phrase(text, "Lamp Works")


@pytest.mark.parametrize("text", ["next week works", "what is next", "the next via goes on layer two",
                                  "operator", "back to the drawing board", "", "no", "done with the vias, use 0.3 mm"])
def test_not_return_phrases(text):
    assert not is_return_phrase(text, "Lamp Works")


def test_start_and_hand_back_return_to_the_caller(tmp_path):
    b, clock = book(tmp_path)
    code, out = b.start(VEC, OP, "the vias", "dev-phone")
    assert code == 200 and out["ok"]
    h = b.current()
    assert h["to"]["session_id"] == "s-vec" and h["ret"]["session_id"] == "s-op" and h["topic"] == "the vias"
    assert b.holder_of("s-vec") and not b.holder_of("s-op")
    assert b.back(OP, "x")[0] == 409  # only the holder hands back
    clock.t += 95
    code, out = b.back(VEC, "Use 0.3 mm vias.  Tented.")
    assert code == 200 and out["switch"] is True and out["handoff"]["ret"]["session_id"] == "s-op"
    assert b.current() is None
    rows = [json.loads(x) for x in (tmp_path / "log.jsonl").read_text().splitlines()]
    assert [r["event"] for r in rows] == ["start", "end"]
    assert rows[1]["how"] == "hand_back" and rows[1]["duration_s"] == 95 and rows[1]["summary"] == "Use 0.3 mm vias. Tented."


def test_chain_keeps_the_first_return_target_and_never_loops():
    b, _ = book()
    b.start(VEC, OP, "vias")
    code, out = b.start(FLEX, VEC, "the LED strip")  # the holder hands him on
    assert code == 200 and out["passed"]["how"] == "passed"
    h = b.current()
    assert h["to"]["session_id"] == "s-flex" and h["ret"]["session_id"] == "s-op" and h["chain"] == ["s-vec", "s-flex"]
    code, out = b.start(OP, FLEX, "")  # "on" to the return target is hand_back
    assert code == 409 and out["code"] == "use_hand_back"
    assert b.start(FLEX, FLEX)[1]["code"] == "self"
    assert b.back(FLEX, "done")[1]["handoff"]["ret"]["session_id"] == "s-op"


def test_from_an_agent_he_goes_back_to_that_agent():
    b, _ = book()
    b.start(HB, FLEX, "sleep data")
    assert b.current()["ret"]["session_id"] == "s-flex"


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
    b.start(VEC, OP, "vias")
    code, out = b.start(HB, FLEX)  # Flex is not the holder
    assert code == 200 and out["replaced"]["to"]["session_id"] == "s-vec"
    assert b.current()["ret"]["session_id"] == "s-flex"
    assert b.start(HB, OP)[1]["code"] == "already"


def test_next_left_and_late_summary():
    b, clock = book()
    b.start(VEC, OP, "vias")
    assert b.next("s-op") is None
    done = b.next("s-vec")
    assert done["how"] == "next" and b.current() is None
    clock.t += 60
    code, out = b.back(VEC, "0.3 mm")  # its summary after "next": quietly, no switch
    assert code == 200 and out["late"] and out["switch"] is False
    assert b.back(VEC, "again")[0] == 409  # once
    b.start(VEC, OP)
    assert b.left("s-vec", "tap") is None      # still on the holder
    assert b.left("s-flex", "restore") is None  # the app reopening, not his choice
    assert b.left("s-flex", "agent") is None    # an agent's switch
    assert b.left("s-flex", "tap")["how"] == "switched_away"
    clock.t += livehandoff.LATE_S + 1
    assert b.back(VEC, "late")[0] == 409


def test_round_skip_ends_the_handoff_here_too():
    """Dec 14, 11:20 PM to 11:41 PM: his skip press in Lightning round ended the handoff on the page
    (livehandoff.js LEFT_BY has "skip") but this book refused "skip", so the handoff stayed live, the
    page took it up again on each return, and the round held his sends ("stay handoff")."""
    b, _ = book()
    b.start(VEC, OP)
    assert b.left("s-flex", "skip")["how"] == "switched_away"
    assert b.current() is None


def test_left_by_matches_the_page():
    """The page and the bridge agree on which switches of his end a handoff (no drift again)."""
    import re
    js = (Path(__file__).resolve().parents[2] / "web" / "livehandoff.js").read_text()
    m = re.search(r"LEFT_BY\s*=\s*new Set\(\[([^\]]*)\]\)", js)
    assert m
    assert set(re.findall(r'"([^"]+)"', m.group(1))) == livehandoff.DELIBERATE


def test_holder_matches_by_name_after_a_clear():
    b, _ = book()
    b.start(VEC, OP)
    cleared = dict(VEC, session_id="s-vec-new")
    assert b.back(cleared, "ok")[0] == 200


def test_expires_and_survives_a_restart(tmp_path):
    b, clock = book(tmp_path)
    b.start(VEC, OP, "vias")
    again = HandoffBook(tmp_path / "h.json", log_path=None, clock=clock)
    assert again.current()["to"]["session_id"] == "s-vec"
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
    monkeypatch.setattr(m, "machine", "redmac")
    monkeypatch.setattr(m, "hosts_loader", lambda: {"bluemac": "bluemac.tail", "greenmac": "greenmac.tail"})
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
    # The flow tests hand over as the trial did (handoffAuto on); test_ask_* cover it off.
    c.put("/api/settings", json={"scope": "global", "values": {"handoffAuto": True}, "by": "test"})
    yield c, m, sent, fleet
    del c.app.state.fleet_exec


def test_http_start_switches_with_the_handoff_id_and_back_returns(wired, tmp_path):
    c, m, sent, fleet = wired
    r = c.post("/api/handoff", json={"to": VEC, "caller": OP, "topic": "the vias", "by": "agent:operator"})
    assert r.status_code == 200, r.text
    j = r.json()
    assert j["applied"] is True and j["device"] == "dev-phone"
    hid = j["handoff"]["id"]
    sw = [e for e in sent if e.get("type") == "switch_session"]
    assert sw[-1]["session_id"] == "s-vec" and sw[-1]["handoff"] == hid
    assert any(e.get("type") == "handoff" and (e.get("active") or {}).get("id") == hid for e in sent)
    assert c.get("/api/handoff").json()["active"]["to"]["name"] == "Sketch to CNC"
    r = c.post("/api/handoff/back", json={"caller": VEC, "summary": "0.3 mm vias"})
    j = r.json()
    assert r.status_code == 200 and j["ret"]["session_id"] == "s-op" and j["applied"] is True and not j["late"]
    assert [e for e in sent if e.get("type") == "switch_session"][-1]["session_id"] == "s-op"
    assert c.get("/api/handoff").json()["active"] is None
    log = [json.loads(x) for x in (tmp_path / "live-handoffs.jsonl").read_text().splitlines()]
    assert [x["how"] for x in log if x["event"] == "end"] == ["hand_back"]


def test_http_next_returns_and_tells_both(wired):
    c, m, sent, fleet = wired
    c.post("/api/handoff", json={"to": VEC, "caller": OP, "topic": "the vias"})
    assert c.post("/api/handoff/next", json={"session_id": "s-vec", "text": "next week is fine"}).json()["ok"] is False
    assert c.post("/api/handoff/next", json={"session_id": "s-op", "text": "next"}).json()["ok"] is False
    j = c.post("/api/handoff/next", json={"session_id": "s-vec", "device": "dev-phone", "text": "Back to the operator."}).json()
    assert j["ok"] and j["returned_to"]["session_id"] == "s-op" and j["applied"] is True
    for _ in range(50):
        if len(fleet) >= 2:
            break
        time.sleep(0.02)
    assert [(mach, a[0], a[1]) for mach, a in fleet] == [("redmac", "wake", "s-op"), ("bluemac", "wake", "s-vec")]
    assert "hand_back" in fleet[1][1][2]


def test_http_off_refuses(wired):
    c, *_ = wired
    c.put("/api/settings", json={"scope": "global", "values": {"liveHandoff": False}, "by": "test"})
    r = c.post("/api/handoff", json={"to": VEC, "caller": OP})
    assert r.status_code == 409 and r.json()["code"] == "off"
    assert c.get("/api/handoff").json()["on"] is False


def test_http_left_ends_quietly_and_cancel_switches_back(wired):
    c, m, sent, fleet = wired
    c.post("/api/handoff", json={"to": VEC, "caller": OP})
    assert c.post("/api/handoff/left", json={"session_id": "s-hb", "by": "restore"}).json()["ended"] is False
    assert c.post("/api/handoff/left", json={"session_id": "s-hb", "by": "row"}).json()["ended"] is True
    hid = c.post("/api/handoff", json={"to": VEC, "caller": OP}).json()["handoff"]["id"]
    assert c.post("/api/handoff/cancel", json={"id": hid, "why": "no wake"}).json()["cancelled"] is True
    assert [e for e in sent if e.get("type") == "switch_session"][-1]["session_id"] == "s-op"


# ----------------------------------------------------------------------------- prepared openings
@pytest.mark.parametrize("a,b,same", [
    ("the vias", "vias on card 2.3", True), ("", "anything", True), ("the vias", "The Vias.", True),
    ("housemate moved out: house meeting or not", "the house meeting", True),
    ("the vias", "lease notice, 30 or 60 days", False), ("LED strip colours", "the quote for card 2.3", False)])
def test_same_topic(a, b, same):
    assert livehandoff.same_topic(a, b) is same


def test_clean_opening():
    assert livehandoff.clean_opening('[quiet]\n"PlannerBot here.\n  House meeting, yes or no?"') == \
        "PlannerBot here. House meeting, yes or no?"
    assert livehandoff.clean_opening("   ") == ""
    # Never cut (Dec 10: it was 320 and cut an agent's drafts); too_long refuses a runaway instead.
    assert livehandoff.clean_opening("x " * 900) == ("x " * 900).strip()
    assert livehandoff.too_long("x" * (livehandoff.MAX_OPENING + 1)) and not livehandoff.too_long("x" * 900)
    # A closing quote of a quoted draft stays (until Dec 10 it was stripped by itself).
    assert livehandoff.clean_opening('Shall I email him: "Hey Theo, works great."') == \
        'Shall I email him: "Hey Theo, works great."'
    # lines: a round opening keeps its line breaks (a draft in a copy block).
    assert livehandoff.clean_opening("[quiet]\nDraft:\n```copy\nHi Sam,\n\tthanks.  \n```\r\nReady?", lines=True) == \
        "Draft:\n```copy\nHi Sam,\n\tthanks.\n```\nReady?"


@pytest.mark.parametrize("speed,synth", [(1, 1), (1.25, 1.25), (1.5, 1.25), (0.8, 0.8), (3, 1.25), (4, 1.25), (None, 1)])
def test_synth_speed_matches_the_page(speed, synth):
    # web/voicespeed.js synthSpeed: made at the speed itself up to 1.25, faster only by rate
    assert livehandoff.synth_speed(speed) == synth


def test_prepare_ready_then_the_handoff_carries_the_opening(tmp_path):
    b, clock = book(tmp_path)
    code, out = b.prepare(VEC, OP, "the vias")
    assert code == 200 and out["status"] == "asked"
    assert b.prepare(VEC, OP, "vias")[1]["status"] == "already"  # same topic: nothing new to send
    clock.t += 40
    code, out = b.ready(dict(VEC, session_id="s-vec"), "[quiet] Sketch to CNC here. Pay for the fill, or re-lay?")
    assert code == 200 and out["ready"] and out["opening"] == "Sketch to CNC here. Pay for the fill, or re-lay?"
    again = HandoffBook(tmp_path / "h.json", log_path=None, clock=clock)  # a bridge restart keeps it
    code, out = again.start(VEC, OP, "the vias")
    assert code == 200 and out["opening"] == "ready"
    assert again.current()["opening"] == "Sketch to CNC here. Pay for the fill, or re-lay?"
    assert livehandoff.view(again.current())["opening"].startswith("Sketch to CNC here.")
    assert again.prepared == {}  # used once
    rows = [json.loads(x)["event"] for x in (tmp_path / "log.jsonl").read_text().splitlines()]
    assert rows[:2] == ["prepare", "ready"]


def test_at_most_two_wait_and_they_expire():
    b, clock = book()
    assert b.prepare(VEC, OP, "vias")[0] == 200
    assert b.prepare(FLEX, OP, "LEDs")[0] == 200
    code, out = b.prepare(HB, OP, "sleep")
    assert code == 409 and out["code"] == "too_many_prepared" and "Sketch to CNC" in out["detail"]
    assert b.prepare(FLEX, OP, "the quote")[1]["status"] == "asked"  # a new topic for one that waits: re-asked
    clock.t += livehandoff.PREP_ASK_S
    assert b.waiting() == [] and b.prepare(HB, OP, "sleep")[0] == 200
    b.ready(HB, "FitBot here. Bed by eleven?")
    clock.t += livehandoff.PREP_READY_S - 1
    assert b.waiting()[0]["ready"] is True
    clock.t += 1
    assert b.waiting() == []
    assert b.ready(HB, "late")[1]["code"] == "not_asked"


def test_other_topic_or_cold_agent_starts_as_before():
    b, clock = book()
    b.prepare(VEC, OP, "the vias")
    b.ready(VEC, "Sketch to CNC here. Vias?")
    code, out = b.start(VEC, OP, "the lease notice")
    assert code == 200 and out["opening"] is None and "opening" not in b.current()
    b.back(VEC, "x")
    code, out = b.start(FLEX, OP, "LEDs")
    assert out["opening"] is None


def test_a_handoff_while_it_prepares_waits_and_the_late_opening_lands_in_it():
    b, clock = book()
    b.prepare(VEC, OP, "the vias")
    clock.t += 20
    code, out = b.start(VEC, OP, "the vias")
    assert out["opening"] == "awaiting" and b.current()["awaiting"] is True
    code, out = b.ready(VEC, "Sketch to CNC here. Vias?")
    assert code == 200 and out["live"] and b.current()["opening"] == "Sketch to CNC here. Vias?"
    assert b.current()["awaiting"] is False
    assert b.ready(VEC, "again")[1]["code"] == "live_now"
    # asked long ago and never ready: a cold start
    b.back(VEC, "x")
    b.prepare(FLEX, OP, "LEDs")
    clock.t += livehandoff.PREP_LATE_S
    assert b.start(FLEX, OP, "LEDs")[1]["opening"] is None


def test_prepare_refusals():
    b, _ = book()
    assert b.prepare(OP, OP, "x")[1]["code"] == "self"
    b.start(VEC, OP, "vias")
    assert b.prepare(VEC, OP, "more")[1]["code"] == "already"
    assert b.prepare({"session_id": ""}, OP)[0] == 400
    assert b.ready(FLEX, "")[0] == 400


def test_notes_say_what_happened():
    h = {"id": "h1", "to": VEC, "ret": OP, "by_session": OP, "topic": "the vias", "opening": "Sketch to CNC here. Vias?"}
    n = livehandoff.spoken_note(h, "Casey")
    assert "\"Sketch to CNC here. Vias?\" has already been spoken" in n and "hand_back(summary=...)" in n
    assert "back to operator" in n and "Handed back." in n
    s = livehandoff.speak_now_note(h, "Casey")
    assert "has not heard you yet" in s and "Do not call hand_ready" in s
    assert "—" not in n + s


def test_http_prepare_ready_and_arrival(wired, monkeypatch):
    c, m, sent, fleet = wired
    made = []

    async def fake_synth(text, voice, speed, request, **kw):  # kw: the spoken log's path and words (Dec 10)
        made.append((text, voice, speed))
    import app.proxy as proxy
    monkeypatch.setattr(proxy, "synth", fake_synth)
    r = c.post("/api/handoff/prepare", json={"to": VEC, "caller": OP, "topic": "the vias"})
    assert r.status_code == 200 and r.json()["status"] == "asked"
    assert c.post("/api/handoff/ready", json={"caller": FLEX, "opening": "x"}).status_code == 409
    j = c.post("/api/handoff/ready", json={"caller": VEC, "opening": "Sketch to CNC here. Vias?",
                                            "voice": "am_eric", "speed": 1.5}).json()
    assert j["ok"] and j["ready"]
    assert any(e.get("type") == "handoff_ready" and e["session_id"] == "s-vec" for e in sent)
    for _ in range(50):
        if made:
            break
        time.sleep(0.02)
    assert made == [("Sketch to CNC here. Vias?", "am_eric", 1.25)]  # the page's own clip key
    assert c.get("/api/handoff").json()["prepared"][0]["ready"] is True
    j = c.post("/api/handoff", json={"to": VEC, "caller": OP, "topic": "the vias"}).json()
    assert j["opening"] == "ready" and j["handoff"]["opening"] == "Sketch to CNC here. Vias?"
    ann = [e for e in sent if e.get("type") == "handoff" and e.get("active")]
    assert ann[-1]["active"]["opening"] == "Sketch to CNC here. Vias?"  # the page says it on arrival
    for _ in range(50):
        if fleet:
            break
        time.sleep(0.02)
    mach, args = fleet[-1]
    assert mach == "bluemac" and args[:2] == ["msg", "s-vec"] and "--no-wake" in args
    assert "has already been spoken" in args[2]


def test_http_unprepare_and_off(wired):
    c, *_ = wired
    c.post("/api/handoff/prepare", json={"to": VEC, "caller": OP, "topic": "vias"})
    assert c.post("/api/handoff/unprepare", json={"session_id": "s-vec"}).json()["removed"] is True
    c.put("/api/settings", json={"scope": "global", "values": {"liveHandoff": False}, "by": "test"})
    assert c.post("/api/handoff/prepare", json={"to": VEC, "caller": OP}).json()["code"] == "off"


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
        f.feed({"type": "user", "message": {"content": "put me through to Sketch to CNC"}})
        for b in blocks:
            f.feed({"type": "assistant", "message": {"content": [b]}})
        f.feed({"type": "system", "subtype": "turn_duration"})

    said = lambda s: [(e["type"], e["text"]) for e in s.mgr.events if e["type"] in ("sentence", "quiet_sentence")]  # noqa: E731
    s = S()
    f = Follower(s, None)
    turn(f, {"type": "text", "text": "Putting you through to Sketch to CNC."},
         {"type": "tool_use", "name": "mcp__fleet__hand_to", "input": {}}, {"type": "text", "text": "Handed over."})
    # Nov 30: the housekeeping word is not even shown (it was a bubble with a play button)
    assert said(s) == [("sentence", "Putting you through to Sketch to CNC.")]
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
    b.prepare(VEC, OP, "the vias")
    h = b.start(VEC, OP, "the vias")[1]["handoff"]
    b.ready(VEC, "Sketch to CNC here. Vias?")  # late: lands in the live handoff
    assert b.arrived("nope") is None and b.arrived(h["id"])["arrived"] == clock.t
    clock.t += 3
    assert b.unheard(h["id"])["unheard"] is True  # never heard: given back to the agent
    assert b.unheard(h["id"]) is None  # once
    assert livehandoff.view(b.current())["unheard"] is True
    assert b.heard(h["id"], "reply") is True and b.heard(h["id"], "reply") is False
    assert b.no_answer(h["id"], "s-vec") is None  # it was heard: no "did not answer"
    b.back(VEC, "x")
    h = b.start(VEC, OP, "more")[1]["handoff"]
    assert b.unheard(h["id"]) is None  # no opening: nothing to give back
    assert b.no_answer(h["id"], "s-op") is None and b.no_answer("other", "s-vec") is None
    assert b.no_answer(h["id"], "s-vec")["how"] == "no_answer" and b.current() is None
    rows = [json.loads(x) for x in (tmp_path / "log.jsonl").read_text().splitlines()]
    assert [r["event"] for r in rows if r["event"] in ("opening_unheard", "heard")] == ["opening_unheard", "heard"]
    assert [r["how"] for r in rows if r["event"] == "end"][-1] == "no_answer"


def _late_ready_page(c, sent, opening):
    """The 2026-11-29 CoinBot timeline: hand_ready arrives while the switch waits for the gap."""
    def page(ev):
        sent.append(ev)
        if ev.get("type") == "switch_session":
            def go():
                time.sleep(0.05)
                if ev["session_id"] == "s-vec" and opening:
                    c.post("/api/handoff/ready", json={"caller": VEC, "opening": opening})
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
    c.app.state.switches.broadcast = _late_ready_page(c, sent, "CoinBot here. A reserve log?")
    c.post("/api/handoff/prepare", json={"to": VEC, "caller": OP, "topic": "the reserve log"})
    j = c.post("/api/handoff", json={"to": VEC, "caller": OP, "topic": "the reserve log"}).json()
    assert j["ok"] and j["applied"] is True and j["opening"] == "awaiting"
    ann = [e["active"] for e in sent if e.get("type") == "handoff" and e.get("active")]
    assert any(a.get("opening") == "CoinBot here. A reserve log?" for a in ann)  # the page says it on arrival
    # nothing posted heard: the bridge says it itself as a reply of the agent's session (never by
    # waking the agent: Nov 29 night), and the page is told not to say it as well
    said = c.app.state.said
    assert _wait(lambda: any(ev.get("type") == "turn_end" for _, ev in said))
    assert [(sid, ev["type"]) for sid, ev in said] == [("s-vec", "turn_start"), ("s-vec", "delta"), ("s-vec", "sentence"),
                                                       ("s-vec", "turn_end")]
    hid = j["handoff"]["id"]
    assert said[2][1] == {"type": "sentence", "turn_id": f"handoff-{hid}", "index": 0,
                          "text": "CoinBot here. A reserve log?", "external": True}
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
    c.post("/api/handoff/prepare", json={"to": VEC, "caller": OP, "topic": "vias"})
    c.post("/api/handoff/ready", json={"caller": VEC, "opening": "Sketch to CNC here. Vias?"})
    hid = c.post("/api/handoff", json={"to": VEC, "caller": OP, "topic": "vias"}).json()["handoff"]["id"]
    assert c.post("/api/handoff/heard", json={"id": hid, "what": "opening"}).json()["first"] is True
    time.sleep(0.4)
    assert not [a for _, a in fleet if a[0] == "wake"]
    assert not c.app.state.said  # heard: the bridge says nothing
    assert "unheard" not in c.get("/api/handoff").json()["active"]


def test_http_no_answer_brings_him_back_and_tells_both(wired, tmp_path):
    c, m, sent, fleet = wired
    hid = c.post("/api/handoff", json={"to": VEC, "caller": OP, "topic": "the vias"}).json()["handoff"]["id"]
    fleet.clear()  # the brief is the fleet tool's (hand_to), not the bridge's
    assert c.post("/api/handoff/noanswer", json={"id": "x", "session_id": "s-vec"}).json()["ok"] is False
    j = c.post("/api/handoff/noanswer", json={"id": hid, "session_id": "s-vec", "device": "dev-phone"}).json()
    assert j["ok"] and j["returned_to"]["session_id"] == "s-op" and j["applied"] is True
    assert [e for e in sent if e.get("type") == "switch_session"][-1]["session_id"] == "s-op"
    assert c.get("/api/handoff").json()["active"] is None
    assert _wait(lambda: len(fleet) >= 2)
    (m1, a1), (m2, a2) = fleet[:2]
    assert a1[:2] == ["wake", "s-op"] and "did not answer" in a1[2] and "[attention]" in a1[2]
    assert a2[:2] == ["msg", "s-vec"] and "--no-wake" in a2 and "Do not speak to him" in a2[2]
    log = [json.loads(x) for x in (tmp_path / "live-handoffs.jsonl").read_text().splitlines()]
    assert [x["how"] for x in log if x["event"] == "end"] == ["no_answer"]
    assert "\u2014" not in a1[2] + a2[2]


def test_http_no_answer_is_refused_while_he_talked_or_the_holder_works(wired, tmp_path):
    """2026-12-04, 5:49 PM: the guard gave up the instant he let go of a 24 s talk to CoinBot,
    whose turn was running. Any page's no-answer is refused (409) once he has talked to the holder
    since he arrived, or while its turn runs; a check asks without ending anything."""
    c, m, sent, fleet = wired
    hid = c.post("/api/handoff", json={"to": VEC, "caller": OP, "topic": "the vias"}).json()["handoff"]["id"]
    switches = len([e for e in sent if e.get("type") == "switch_session"])
    m._last_rows = [{"session_id": "s-vec", "state": "working"}]  # its turn is running
    r = c.post("/api/handoff/noanswer", json={"id": hid, "session_id": "s-vec", "device": "dev-phone", "check": True})
    assert r.status_code == 409 and r.json()["code"] == "working"
    r = c.post("/api/handoff/noanswer", json={"id": hid, "session_id": "s-vec", "device": "dev-phone"})
    assert r.status_code == 409 and r.json()["code"] == "working"
    m._last_rows = []  # idle again, but he has talked to it since he arrived
    livehandoff.book_for(c.app).heard_talk("s-vec", "Find a similar Mac on Amazon.")
    r = c.post("/api/handoff/noanswer", json={"id": hid, "session_id": "s-vec", "device": "dev-phone"})
    assert r.status_code == 409 and r.json()["code"] == "engaged"
    assert c.get("/api/handoff").json()["active"]["id"] == hid  # he stays with the holder
    assert len([e for e in sent if e.get("type") == "switch_session"]) == switches  # never switched back
    log = [json.loads(x) for x in (tmp_path / "live-handoffs.jsonl").read_text().splitlines()]
    assert [x["why"] for x in log if x["event"] == "no_answer_refused"] == ["working", "working", "engaged"]
    assert not [x for x in log if x["event"] == "end"]


def test_http_no_answer_check_then_return_for_an_idle_silent_holder(wired):
    """Idle and silent past the give-up time: the check says yes, nothing ends; the real call
    brings him back as before."""
    c, m, sent, fleet = wired
    hid = c.post("/api/handoff", json={"to": VEC, "caller": OP, "topic": "the vias"}).json()["handoff"]["id"]
    j = c.post("/api/handoff/noanswer", json={"id": hid, "session_id": "s-vec", "check": True}).json()
    assert j == {"ok": True, "check": True} and c.get("/api/handoff").json()["active"]["id"] == hid
    j = c.post("/api/handoff/noanswer", json={"id": hid, "session_id": "s-vec", "device": "dev-phone"}).json()
    assert j["ok"] and j["returned_to"]["session_id"] == "s-op"


def test_http_working_but_blocked_on_a_prompt_may_still_return(wired):
    c, m, sent, fleet = wired
    hid = c.post("/api/handoff", json={"to": VEC, "caller": OP, "topic": "the boards"}).json()["handoff"]["id"]
    m._last_rows = [{"session_id": "s-vec", "state": "working"}]
    c.app.state.screens["s-vec"] = PERMISSION  # its turn waits on a prompt only he can answer
    j = c.post("/api/handoff/noanswer", json={"id": hid, "session_id": "s-vec"}).json()
    assert j["ok"] and j["blocked"]["kind"] == "permission"


# ----------------------------------------------------------------------------- Nov 29 night: no_answer cases
PERMISSION = {"state": "none", "kind": "choice", "gate": True, "question": "Do you want to proceed?",
              "about": {"what": "wants to run a command to query a database", "say": "wants to query a database"}}


def test_blocked_view_reads_the_card_line():
    assert livehandoff.blocked_view({"state": "empty"}, "CoinBot") is None
    assert livehandoff.blocked_view(None, "CoinBot") is None
    b = livehandoff.blocked_view(PERMISSION, "CoinBot")
    assert b == {"kind": "permission", "about": "CoinBot wants to run a command to query a database",
                 "question": "Do you want to proceed?"}
    q = livehandoff.blocked_view({"state": "none", "kind": "choice", "question": "Which board?  "}, "Sketch2CNC")
    assert q["kind"] == "question" and q["about"] == "Sketch2CNC asks: Which board?"
    bare = livehandoff.blocked_view({"state": "none", "kind": "box", "gate": True}, "FitBot")
    assert bare["about"] == "FitBot is waiting on a permission prompt"
    r = livehandoff.blocked_refusal(b, "CoinBot")
    assert r["code"] == "blocked_on_prompt" and "answer its card first" in r["detail"] and "\u2014" not in r["detail"]
    assert "not prepared" in livehandoff.blocked_refusal(b, "CoinBot", "prepare")["detail"]


def test_http_blocked_agent_is_not_put_through_or_prepared(wired, tmp_path):
    c, m, sent, fleet = wired
    c.app.state.screens["s-vec"] = PERMISSION
    r = c.post("/api/handoff", json={"to": VEC, "caller": OP, "topic": "the boards"})
    assert r.status_code == 409 and r.json()["code"] == "blocked_on_prompt"
    assert r.json()["about"] == "Sketch to CNC wants to run a command to query a database"
    assert not [e for e in sent if e.get("type") == "switch_session"]  # never switched into silence
    assert c.get("/api/handoff").json()["active"] is None
    r = c.post("/api/handoff/prepare", json={"to": VEC, "caller": OP, "topic": "the boards"})
    assert r.status_code == 409 and r.json()["code"] == "blocked_on_prompt" and "not prepared" in r.json()["detail"]
    log = [json.loads(x) for x in (tmp_path / "live-handoffs.jsonl").read_text().splitlines()]
    assert [x["at"] for x in log if x["event"] == "blocked_on_prompt"] == ["hand_to", "prepare"]
    c.app.state.screens["s-vec"] = {"state": "empty"}  # answered: goes through
    assert c.post("/api/handoff", json={"to": VEC, "caller": OP, "topic": "the boards"}).json()["ok"] is True


def test_http_blocked_mid_handoff_the_return_session_says_so(wired):
    c, m, sent, fleet = wired
    hid = c.post("/api/handoff", json={"to": VEC, "caller": OP, "topic": "the boards"}).json()["handoff"]["id"]
    fleet.clear()
    c.app.state.screens["s-vec"] = PERMISSION  # a prompt came up after he was put through
    j = c.post("/api/handoff/noanswer", json={"id": hid, "session_id": "s-vec"}).json()
    assert j["ok"] and j["blocked"]["kind"] == "permission"
    assert _wait(lambda: len(fleet) >= 1)
    assert fleet[0][1][:2] == ["wake", "s-op"]
    assert "waiting on a prompt in its terminal (Sketch to CNC wants to run a command" in fleet[0][1][2]
    assert "answer its card first" in fleet[0][1][2] and "[attention]" in fleet[0][1][2]


def test_ready_opening_outlives_a_queue_and_a_re_prepare_keeps_it():
    b, clock = book()
    b.prepare(VEC, OP, "which boards broke")
    b.ready(VEC, "Sketch2CNC here. Which two boards broke?")
    clock.t += 8 * 60  # the Nov 29 queue: 8 minutes is well inside
    assert b.waiting()[0]["ready"] is True
    clock.t += 20 * 60
    assert b.prepare(VEC, OP, "which boards broke")[1]["status"] == "already"  # asked again: kept from now
    clock.t += livehandoff.PREP_READY_S - 1
    code, out = b.start(VEC, OP, "which boards broke")
    assert out["opening"] == "ready" and b.current()["opening"] == "Sketch2CNC here. Which two boards broke?"


def test_stale_page_never_gets_the_opening_the_bridge_says_it(wired, tmp_path):
    c, m, sent, fleet = wired
    c.post("/api/device/active", json={"device_id": "dev-old", "name": "iPhone"})  # its page never said a protocol
    c.post("/api/handoff/prepare", json={"to": VEC, "caller": OP, "topic": "the boards"})
    c.post("/api/handoff/ready", json={"caller": VEC, "opening": "Sketch2CNC here. Which two boards broke?"})
    j = c.post("/api/handoff", json={"to": VEC, "caller": OP, "topic": "the boards"}).json()
    assert j["ok"] and j["opening"] == "ready" and j["applied"] is True
    assert "opening" not in j["handoff"] and j["handoff"]["stale"] is True
    ann = [e["active"] for e in sent if e.get("type") == "handoff" and e.get("active")]
    assert ann and not any(a.get("opening") for a in ann)  # an old page is never handed it
    said = c.app.state.said
    assert _wait(lambda: len(said) == 4)
    assert said[2][1]["text"] == "Sketch2CNC here. Which two boards broke?" and said[2][0] == "s-vec"
    assert _wait(lambda: any(a[0] == "msg" and "has already been spoken" in a[2] for _, a in fleet))
    assert not [a for _, a in fleet if a[0] == "wake"]  # the agent is not needed for it
    log = [json.loads(x) for x in (tmp_path / "live-handoffs.jsonl").read_text().splitlines()]
    ev = [x["event"] for x in log]
    assert "stale_page" in ev and "opening_said_by_bridge" in ev
    assert [x for x in log if x["event"] == "stale_page"][0]["proto"] == 0


def test_stale_page_late_opening_is_said_by_the_bridge(wired):
    c, m, sent, fleet = wired
    c.post("/api/device/active", json={"device_id": "dev-old", "name": "iPhone"})
    c.app.state.switches.broadcast = _late_ready_page(c, sent, "CoinBot here. Owed back or owner pay?")
    c.post("/api/handoff/prepare", json={"to": VEC, "caller": OP, "topic": "the reserves"})
    j = c.post("/api/handoff", json={"to": VEC, "caller": OP, "topic": "the reserves"}).json()
    assert j["opening"] == "awaiting"
    said = c.app.state.said
    assert _wait(lambda: len(said) == 4)
    assert said[2][1]["text"] == "CoinBot here. Owed back or owner pay?"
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
    b.prepare(VEC, OP, "x")
    b.ready(VEC, "Vector here.")
    assert b.start(VEC, OP, "x")[1]["handoff"].get("opening") == "Vector here."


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
    c.post("/api/handoff/prepare", json={"to": VEC, "caller": OP, "topic": "the boards"})
    c.post("/api/handoff/ready", json={"caller": VEC, "opening": "Sketch2CNC here. Which boards?"})
    j = c.post("/api/handoff", json={"to": VEC, "caller": OP, "topic": "the boards"}).json()
    assert j["applied"] is False
    said = c.app.state.said
    time.sleep(0.3)
    assert not said  # not there yet: nothing said into the void
    c.post(f"/api/switch/claim/{claims[-1]['id']}", json={"device": claims[-1]["device"]})
    assert _wait(lambda: len(said) == 4, 200)


# ----------------------------------------------------------------------------- two return rules (Nov 30)
@pytest.mark.parametrize("text", ["next", "okay, send me back", "Take me back to the operator please.",
                                  "I'm done, thanks", "back to Lamp Works", "go back to operator", "bye",
                                  "ok next"])
def test_back_requests(text):
    assert livehandoff.is_back_request(text, "Lamp Works")


@pytest.mark.parametrize("text", ["yes", "next week works for the shop", "what about the vias?",
                                  "go with the cheaper one", "back the order up a day", ""])
def test_not_back_requests(text):
    assert not livehandoff.is_back_request(text, "Lamp Works")


def test_yes_no_offer_and_own_question():
    assert livehandoff.is_yes("Yes please.") and livehandoff.is_yes("sure, go ahead") and livehandoff.is_yes("okay thanks")
    assert not livehandoff.is_yes("yes but first the vias") and not livehandoff.is_yes("")
    assert livehandoff.is_no("No, not yet.") and livehandoff.is_no("later") and not livehandoff.is_no("now is fine")
    assert livehandoff.offers_return("Want me to send you back to the operator?")
    assert livehandoff.offers_return("Shall I take you back to Lamp Works?", "Lamp Works")
    assert not livehandoff.offers_return("Should I pay for the via fill?")
    assert livehandoff.is_own_question("What's on my calendar") and livehandoff.is_own_question("the fill costs how much?")
    assert livehandoff.is_own_question("Can you remind me about Owen")
    assert not livehandoff.is_own_question("Do the fill.") and not livehandoff.is_own_question("Pay for the fill")


def test_question_handoff_returns_once_its_question_is_settled(tmp_path):
    b, clock = book(tmp_path)
    b.start(VEC, OP, "the vias", reason="offered")
    assert b.current()["kind"] == "question"
    b.reply_ended("s-vec", "Should I pay for the via fill, or re-lay the mic area?")
    clock.t += 5
    b.heard_talk("s-vec", "Which one is cheaper?")  # his first words: his answer, even as a question
    code, out = b.back(VEC, "He asked which is cheaper.")
    assert code == 200 and out["switch"] is True


def test_question_handoff_stays_after_his_own_question_then_is_a_visit(tmp_path):
    """OKRbot, Nov 30: it answered his direct question and handed him straight back."""
    b, clock = book(tmp_path)
    b.start(FLEX, OP, "today's plan")
    b.reply_ended("s-flex", "Shop first, then the controller?")
    clock.t += 3
    b.heard_talk("s-flex", "Yes, shop first.")
    b.reply_ended("s-flex", "Good, shop first then.")
    clock.t += 3
    b.heard_talk("s-flex", "What did Owen say last week?")  # his own question
    code, out = b.back(FLEX, "Plan set.")  # answering it and leaving in one breath
    assert code == 409 and out["code"] == "stay" and b.holder_of("s-flex")
    assert b.current()["kind"] == "visit" and b.current()["visit_why"] == "own_question"
    b.reply_ended("s-flex", "Owen asked about the order date. Anything else?")
    clock.t += 3
    b.heard_talk("s-flex", "No, that's fine.")
    assert b.back(FLEX, "Plan set.")[1]["code"] == "ask_first"  # a visit now: he did not ask to go
    b.reply_ended("s-flex", "Want me to send you back to the operator?")
    b.heard_talk("s-flex", "Yeah.")
    assert b.back(FLEX, "Plan set.")[0] == 200
    rows = [json.loads(x) for x in (tmp_path / "log.jsonl").read_text().splitlines()]
    assert [r["event"] for r in rows] == ["start", "kind_changed", "refused", "refused", "end"]
    assert [r.get("code") for r in rows if r["event"] == "refused"] == ["stay", "ask_first"]
    assert rows[-1]["kind"] == "visit" and rows[-1]["visit_why"] == "own_question"


def test_question_answered_in_an_earlier_turn_may_return():
    b, clock = book()
    b.start(VEC, OP, "the vias")
    b.heard_talk("s-vec", "Re-lay it.")
    b.heard_talk("s-vec", "How long does that take?")
    b.reply_ended("s-vec", "Two days.")  # it answered and stayed
    clock.t += 1
    assert b.back(VEC, "Re-lay, two days.")[0] == 200


def test_visit_he_asked_for_keeps_him_until_he_asks():
    b, clock = book()
    code, out = b.start(HB, OP, "sleep data", reason="asked")
    assert out["handoff"]["kind"] == "visit" and out["handoff"]["visit_why"] == "asked"
    assert b.back(HB, "x")[1]["code"] == "ask_first"  # not a word from him yet
    b.heard_talk("s-hb", "How did I sleep?")
    b.reply_ended("s-hb", "Seven hours.")
    b.heard_talk("s-hb", "Thanks.")
    assert b.back(HB, "x")[0] == 409  # a thanks is not a goodbye
    b.heard_talk("s-hb", "okay, back to the operator please")
    assert b.back(HB, "Slept seven hours.")[0] == 200
    assert b.next("s-hb") is None


def test_next_still_works_in_a_visit_and_his_words_elsewhere_do_not_count():
    b, _ = book()
    b.start(HB, OP, "sleep", reason="asked")
    b.heard_talk("s-op", "send me back")  # words to another session
    assert b.back(HB, "x")[0] == 409
    assert b.next("s-hb")["how"] == "next"


def test_ask_refusals_when_auto_is_off():
    b, clock = book()
    no = b.ask_refusal(OP, "question", auto=False)
    assert no["code"] == "ask_first" and "reason=\"offered\"" in no["detail"]
    assert b.ask_refusal(OP, "question", auto=True) is None
    assert b.ask_refusal(OP, "offered", auto=False)["code"] == "no_ask_seen"  # nothing from him yet
    b.heard_talk("s-op", "Not now.")
    assert b.ask_refusal(OP, "offered", auto=False)["code"] == "he_said_no"
    b.heard_talk("s-op", "Yes, put me through.")
    assert b.ask_refusal(OP, "offered", auto=False) is None
    b.heard_talk("s-op", "Put Sketch to CNC on the line.")
    assert b.ask_refusal(OP, "asked", auto=False) is None
    clock.t += livehandoff.CONSENT_S + 1
    assert b.ask_refusal(OP, "asked", auto=False)["code"] == "no_ask_seen"  # too long ago


def test_http_ask_first_when_auto_is_off(wired, tmp_path):
    c, m, sent, fleet = wired
    c.put("/api/settings", json={"scope": "global", "values": {"handoffAuto": False}, "by": "test"})
    assert c.get("/api/handoff").json()["auto"] is False
    r = c.post("/api/handoff", json={"to": VEC, "caller": OP, "topic": "the vias"})
    assert r.status_code == 409 and r.json()["code"] == "ask_first"
    assert c.post("/api/handoff", json={"to": VEC, "caller": OP, "reason": "maybe"}).status_code == 400
    r = c.post("/api/handoff", json={"to": VEC, "caller": OP, "topic": "the vias", "reason": "offered"})
    assert r.status_code == 409 and r.json()["code"] == "no_ask_seen"
    livehandoff.book_for(c.app).heard_talk("s-op", "Sure.")
    r = c.post("/api/handoff", json={"to": VEC, "caller": OP, "topic": "the vias", "reason": "offered"})
    assert r.status_code == 200 and r.json()["handoff"]["kind"] == "question"
    log = [json.loads(x) for x in (tmp_path / "live-handoffs.jsonl").read_text().splitlines()]
    assert [x["code"] for x in log if x["event"] == "refused"] == ["ask_first", "no_ask_seen"]
    assert [x["kind"] for x in log if x["event"] == "start"] == ["question"]


def test_http_his_words_and_its_replies_reach_the_book(wired):
    c, m, sent, fleet = wired
    c.post("/api/handoff", json={"to": VEC, "caller": OP, "topic": "the vias", "reason": "asked"})
    tap = livehandoff.tap(c.app)
    tap("s-vec", {"type": "turn_end", "turn_id": "t1", "text": "Want me to send you back to the operator?"})
    livehandoff.heard_talk(c.app, "s-vec", "yes")
    j = c.post("/api/handoff/back", json={"caller": VEC, "summary": "done"}).json()
    assert j["ok"] and j["kind"] == "visit"


def test_resume_tells_the_agent_it_is_a_visit(wired):
    c, m, sent, fleet = wired
    c.post("/api/handoff", json={"to": VEC, "caller": OP, "topic": "the vias"})
    c.post("/api/handoff/left", json={"session_id": "s-hb", "by": "row"})
    fleet.clear()
    assert c.post("/api/handoff/resume", json={"session_id": "s-vec"}).json()["handoff"]["kind"] == "visit"
    for _ in range(50):
        if fleet:
            break
        time.sleep(0.02)
    assert fleet and fleet[0][1][0] == "msg" and "came back to you himself" in fleet[0][1][2]
    assert "--no-wake" in fleet[0][1]


def test_notes_carry_the_rule_of_their_kind():
    h = {"to": VEC, "ret": OP, "by_session": OP, "topic": "the vias", "opening": "Hi."}
    q = livehandoff.spoken_note(h)
    v = livehandoff.spoken_note(dict(h, kind="visit"))
    assert "once it is settled" in q and "same breath" in q and "never call hand_back on your own" not in q
    assert "never call hand_back on your own" in v and "Want me to send you back to operator?" in v
    for s in (q, v, livehandoff.speak_now_note(h), livehandoff.resume_note(h)):
        assert "—" not in s and "reason=\"asked\"" in s


def test_a_hidden_agent_is_never_a_handoff_target():
    """The operator's hidden support agent (roster row hidden_agent) is never put through to
    (ported from the public repo, 4dd7f64); every other row is unaffected."""
    from types import SimpleNamespace

    from app import livehandoff as lh
    mgr = SimpleNamespace(_last_rows=[{"session_id": "sys1", "hidden_agent": True}, {"session_id": "a1"}])
    req = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(mgr=mgr)))
    assert lh._hidden_target(req, {"session_id": "sys1"})
    assert not lh._hidden_target(req, {"session_id": "a1"}) and not lh._hidden_target(req, {})
    assert lh.HIDDEN_REFUSAL["code"] == "hidden"


def test_cold_handoff_says_at_once_who_he_is_with(wired, tmp_path):
    """Dec 16, 10:09 PM (2DBot, no prepared opening): he heard only the thinking sound while the
    agent woke. Now the bridge says one plain line on arrival, in the agent's session, once."""
    c, m, sent, fleet = wired
    j = c.post("/api/handoff", json={"to": VEC, "caller": OP, "topic": "a printer", "reason": "asked"}).json()
    assert j["ok"] and j["opening"] is None and j["applied"] is True and j["handoff"]["coming"] is True
    said = c.app.state.said
    assert _wait(lambda: len(said) == 4)
    assert said[0][0] == "s-vec" and said[0][1]["turn_id"].endswith(livehandoff.COMING_SUFFIX)
    assert said[3][1]["text"].endswith("is coming on the line.")
    log = [json.loads(x) for x in (tmp_path / "live-handoffs.jsonl").read_text().splitlines()]
    assert [x for x in log if x["event"] == "coming_said"]


def test_coming_line_only_before_the_agent_or_he_spoke(tmp_path):
    b, clock = book(tmp_path)
    h = b.start(VEC, OP, "x", reason="asked")[1]["handoff"]
    assert h["coming"] is True
    assert b.coming_turn(h["id"])["said"].endswith("is coming on the line.")
    assert b.coming_turn(h["id"]) is None  # once
    h2 = b.start({"session_id": "s-skt", "name": "Sketch"}, OP, "y", reason="asked")[1]["handoff"]
    b.reply_ended("s-skt", "Sketch here.")
    assert b.coming_turn(h2["id"]) is None  # its own opening came first
    b.prepare(VEC, OP, "z")
    b.ready(VEC, "Vector here.")
    assert "coming" not in b.start(VEC, OP, "z")[1]["handoff"]  # a prepared opening says who it is
