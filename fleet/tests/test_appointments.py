"""Appointments (Dec 8, 2026): every session the owner scheduled with an agent gets an outcome
(kept, moved, cancelled, missed), decided only from the app's own records of him. The owner, Dec
8: [the owner's words, omitted]
Every clock is pinned (Tuesday, Dec 8, 2026, 2:00 PM local); owner records are fakes;
nothing reaches a session, a phone, the network or another Mac."""
import json
from datetime import datetime

import pytest

import appointments as A
import clock
import fleet

T = datetime(2026, 12, 8, 14, 0).timestamp()
AGENT = {"trust": "verified", "session_id": "s1", "name": "Planner", "machine": "redmac"}
OTHER = {"trust": "verified", "session_id": "s2", "name": "Builder", "machine": "redmac"}
OPERATOR = {"trust": "verified", "session_id": "OP", "name": "operator", "machine": "redmac"}
CONFIRMED = {"status": "confirmed", "said_at": T - 30}


def _at(day, h, m=0):
    return datetime(2026, 12, day, h, m).timestamp()


@pytest.fixture
def F(tmp_path, monkeypatch):
    monkeypatch.delenv("FLEET_CLOCK_WAKES", raising=False)
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "INBOX_DIR", tmp_path / "inbox")
    monkeypatch.setattr(fleet, "MESSAGES_LOG", tmp_path / "messages.jsonl")
    monkeypatch.setattr(fleet, "LOOP_NOTE_LOCKS", tmp_path / "locks")
    monkeypatch.setattr(fleet, "LOOP_GATE_LOG", tmp_path / "loop-gate.jsonl")
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: {"machine": "redmac", "persona": "operator"})
    monkeypatch.setattr(fleet, "_this_machine", lambda: "redmac")
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: True)
    monkeypatch.setattr(fleet, "_owner_name_known", lambda: "the owner")
    monkeypatch.setattr(fleet, "_owner_name", lambda: "the owner")
    monkeypatch.setattr(fleet, "_loops_agents", lambda: [])
    monkeypatch.setattr(fleet, "_live_claude_sessions", lambda: pytest.fail("never read live sessions"))
    monkeypatch.setattr(fleet, "_remote", lambda *a, **k: pytest.fail("never ssh"))
    monkeypatch.setattr(fleet, "_ble", lambda *a, **k: pytest.fail("never the bridge"))
    monkeypatch.setattr(fleet, "_sender_is_operator",
                        lambda s, mode="local": (s or {}).get("session_id") == "OP")

    class O:
        pass
    o = O()
    o.cfg = {"weekly_review": False}
    monkeypatch.setattr(fleet, "_fleet_config", lambda: o.cfg)
    o.check = dict(CONFIRMED)
    o.told = []
    monkeypatch.setattr(fleet, "_CLOCK_IO", {
        "tell": lambda agent, machine, text, wake=True, kind="": o.told.append(agent) or {"ok": True},
        "quote_check": lambda who, words, now=None: dict(o.check, quote=words)})
    o.rec = {"turns": [], "handoffs": []}
    o.rows = []
    monkeypatch.setattr(fleet, "_APPT_IO", {
        "records": lambda: o.rec, "roster": lambda: o.rows, "follow": lambda sid: [sid],
        "operator_sid": lambda: "OP"})
    o.talk = lambda who, topic, when, now=T, **k: fleet._talk_schedule_local(
        who, topic, when, "let us talk about it then", now=now, **k)
    o.doc = lambda: A.norm(json.loads((tmp_path / "appointments.json").read_text()))
    o.ap = lambda aid: o.doc()["appts"][aid]
    return o


def test_talk_is_an_appointment_with_a_calendar_hint(F):
    r = F.talk(AGENT, "the pricing", "Friday 3 PM")
    assert r["ok"] and r["appointment"] == "AP-1" and r["moves"] == 0
    cal = r["calendar"]
    assert cal["action"] == "create" and cal["appointment"] == "AP-1"
    assert cal["title"] == "Talk with Planner: the pricing"
    assert cal["start"].startswith("2026-12-11T15:00") and cal["minutes"] == 15
    assert "appointment_calendar" in cal["then"] and "old_start" not in cal
    a = F.ap("AP-1")
    assert a["state"] == "scheduled" and a["entry"] == r["id"] and a["session"] == "s1"
    assert a["words"] == "let us talk about it then"


def test_kept_inside_the_window(F):
    F.talk(AGENT, "the pricing", "Friday 3 PM")
    F.rec["turns"] = [("s1", _at(11, 15, 9))]
    assert fleet._appt_pass(_at(11, 14, 30)) == []          # before the window: nothing decided
    ch = fleet._appt_pass(_at(11, 15, 10))
    assert ch[0]["event"] == "appointment-kept"
    a = F.ap("AP-1")
    assert a["state"] == "kept" and a["outcome"]["how"] == "turn" and a["outcome"]["late_min"] == 9


def test_a_live_handoff_to_the_agent_keeps_it(F):
    F.talk(AGENT, "the pricing", "Friday 3 PM")
    F.rec["handoffs"] = [{"sid": "other-id", "name": "planner", "machine": "redmac", "at": _at(11, 14, 55)}]
    fleet._appt_pass(_at(11, 15, 0))
    assert F.ap("AP-1")["state"] == "kept" and F.ap("AP-1")["outcome"]["how"] == "handoff"


def test_missed_after_the_window_and_the_grace_setting(F):
    F.talk(AGENT, "the pricing", "Friday 3 PM")
    F.rec["turns"] = [("s1", _at(11, 14, 0)), ("s1", _at(11, 15, 40))]   # outside the window
    fleet._appt_pass(_at(11, 15, 14))
    assert F.ap("AP-1")["state"] == "scheduled"
    F.cfg["appointments"] = {"grace_min": 30}
    fleet._appt_pass(_at(11, 15, 20))
    assert F.ap("AP-1")["state"] == "scheduled"
    F.cfg["appointments"] = {}
    fleet._appt_pass(_at(11, 15, 16))
    a = F.ap("AP-1")
    assert a["state"] == "missed" and a["outcome"]["how"] == "no sign of the owner"


def test_the_bridge_roster_finds_a_cleared_session_before_missed(F):
    F.talk(AGENT, "the pricing", "Friday 3 PM")
    F.rec["turns"] = [("s1-new", _at(11, 15, 5))]
    F.rows = [{"session_id": "s1-new", "name": "Planner", "machine": "redmac"}]
    fleet._appt_pass(_at(11, 15, 6))
    assert F.ap("AP-1")["state"] == "scheduled"     # the roster is asked only before missed
    fleet._appt_pass(_at(11, 15, 16))
    assert F.ap("AP-1")["state"] == "kept"


def test_moved_keeps_the_chain_and_the_count(F):
    F.talk(AGENT, "the pricing", "Friday 3 PM")
    assert fleet._appt_calendar_local(AGENT, "AP-1", "evt-123", now=T)["ok"]
    old_entry = F.ap("AP-1")["entry"]
    r = F.talk(AGENT, "The pricing.", "Saturday 10 AM", now=T + 60)       # same topic: a move
    assert r["appointment"] == "AP-2" and r["moves"] == 1
    assert r["moved_from"]["appointment"] == "AP-1"
    cal = r["calendar"]
    assert cal["action"] == "move" and cal["old_start"].startswith("2026-12-11T15:00")
    assert cal["start"].startswith("2026-12-12T10:00") and cal["calendar_event"] == "evt-123"
    assert clock.entries(F.doc and fleet._clock_path(), state="cancelled")[0]["id"] == old_entry
    a1 = F.ap("AP-1")
    assert a1["state"] == "moved" and a1["moved_to"] == "AP-2" and a1["move"]["n"] == 1
    assert a1["move"]["words"] == "let us talk about it then" and a1["move"]["grade"] == "confirmed"
    r = F.talk(AGENT, "prices, again", "Monday 9 AM", now=T + 120, moves="AP-2")   # named move
    r = F.talk(AGENT, "prices, again", "Dec 15 9 AM", now=T + 180)
    assert r["moves"] == 3 and F.ap(r["appointment"])["root"] == "AP-1"
    out = fleet._appt_list_local(AGENT, 30, now=T + 200)
    up = out["upcoming"]
    assert len(up) == 1 and up[0]["moves"] == 3 and len(up[0]["history"]) == 3
    assert [h["n"] for h in up[0]["history"]] == [1, 2, 3]
    assert out["summary"]["overall"]["moved"] == 3
    assert out["summary"]["moved_many"][0]["moves"] == 3
    # moves names something not his: refused, nothing changes
    r = fleet._talk_schedule_local(OTHER, "x", "Friday 3 PM", "words here", now=T, moves="AP-4")
    assert r["refused"] == "unknown_appointment"


def test_the_same_time_again_is_not_a_move(F):
    F.talk(AGENT, "the pricing", "Friday 3 PM")
    r = F.talk(AGENT, "the pricing", "Friday 3 PM", now=T + 60)
    assert r["appointment"] == "AP-1" and r["moves"] == 0 and F.ap("AP-1")["state"] == "scheduled"


def test_cancelled_by_him_with_his_words(F):
    r = F.talk(AGENT, "the pricing", "Friday 3 PM")
    assert fleet._clock_talk_cancel(OTHER, r["id"], now=T)["refused"] == "not_yours"
    out = fleet._clock_talk_cancel(AGENT, "AP-1", now=T + 60, words="let us drop the pricing talk")
    assert out["ok"] and out["appointment"] == "AP-1"
    assert out["calendar"]["action"] == "cancel" and "then" not in out["calendar"]
    a = F.ap("AP-1")
    assert a["state"] == "cancelled" and a["outcome"]["by"] == "Planner"
    assert a["outcome"]["words"] == "let us drop the pricing talk" and a["outcome"]["grade"] == "confirmed"
    fleet._appt_pass(_at(11, 16))     # a cancelled one is never decided again
    assert F.ap("AP-1")["state"] == "cancelled"


def test_a_clock_entry_cancelled_elsewhere_closes_its_appointment(F):
    r = F.talk(AGENT, "the pricing", "Friday 3 PM")
    clock.cancel(fleet._clock_path(), r["id"], by="cli", now=T)
    fleet._appt_pass(T + 60)
    assert F.ap("AP-1")["state"] == "cancelled" and F.ap("AP-1")["outcome"]["by"] == "cli"


def test_an_agent_cannot_forge_kept(F, tmp_path, monkeypatch):
    """Only the app's records count: fleet-typed text (no owner digest), his feedback notes and
    turns in another session do not; the calendar tool changes nothing but the event."""
    F.talk(AGENT, "the pricing", "Friday 3 PM")
    bridge = tmp_path / "bridge"
    bridge.mkdir()
    monkeypatch.setenv("FLEETVOICE_CONFIG_DIR", str(bridge))
    at = _at(11, 15, 2)
    (bridge / "delivery.json").write_text(json.dumps({"items": [
        {"sid": "s1", "created": at, "state": "delivered"},                          # fleet typed
        {"sid": "s1", "created": at, "owner_digest": "d", "kind": "feedback"},       # a note
        {"sid": "s2", "created": at, "owner_digest": "d", "state": "delivered"},     # another agent
        {"sid": "s1", "created": at, "owner_digest": "d", "state": "failed"}]}))     # never sent
    (bridge / "live_handoff.json").write_text(json.dumps({"active": None, "recent": [
        {"to": {"session_id": "s1", "name": "Planner"}, "started": at}]}))          # never arrived
    monkeypatch.setitem(fleet._APPT_IO, "records", fleet._appt_records)
    r = fleet._appt_calendar_local(AGENT, "AP-1", "evt-9", now=T)
    assert r == {"ok": True, "appointment": "AP-1", "calendar_event": "evt-9", "scope": "occurrence"}
    assert fleet._appt_calendar_local(OTHER, "AP-1", "evt-x", now=T)["refused"] == "not_yours"
    assert fleet._appt_calendar_local({"trust": "unverified", "claimed": "Planner"}, "AP-1", "e",
                                      now=T)["refused"] == "no_session"
    fleet._appt_pass(_at(11, 15, 16))
    assert F.ap("AP-1")["state"] == "missed"
    # the same records with his real message from the app: kept
    F.talk(AGENT, "the budget", "Friday 4 PM")
    (bridge / "delivery.json").write_text(json.dumps({"items": [
        {"sid": "s1", "created": _at(11, 16, 3), "owner_digest": "d", "state": "delivered"}]}))
    fleet._appt_pass(_at(11, 16, 4))
    assert F.ap("AP-2")["state"] == "kept"


def test_weekly_review_and_its_parts_are_appointments(F):
    F.cfg = {}                                   # weekly review on (Friday 1:00 PM by default)
    fleet._clock_standing(T)
    (F.doc and fleet._parts_path()).write_text(json.dumps({"v": 1, "next": 2, "turns": {}, "parts": {
        "P-1": {"id": "P-1", "agent": "Builder", "machine": "redmac", "session": "s2",
                "title": "the budget", "estimate_min": 10, "order": 5, "state": "accepted",
                "decided": {"at": T}}}}))
    out = fleet._appt_list_local(OPERATOR, 30, now=T)
    up = {r["kind"]: r for r in out["upcoming"]}
    assert up["review"]["at_local"].startswith("2026-12-11T13:00") and up["review"]["agent"] == "operator"
    assert up["review-part"]["agent"] == "Builder" and up["review-part"]["minutes"] == 10
    # the recurring weekly review's calendar event, kept for later weeks
    rid = up["review"]["id"]
    r = fleet._appt_calendar_local(OTHER, rid, "weekly-evt", now=T)
    assert r["ok"] and r["series"] == "weekly-review"
    assert F.doc()["series"]["weekly-review"]["calendar_event"] == "weekly-evt"
    # he talks with the operator at 1:20 PM and is put through to the part's agent at 2:05 PM
    F.rec["turns"] = [("OP", _at(11, 13, 20))]
    F.rec["handoffs"] = [{"sid": "s2", "name": "Builder", "machine": "redmac", "at": _at(11, 14, 5)}]
    fleet._appt_pass(_at(11, 14, 6))
    d = F.doc()
    assert {a["kind"]: a["state"] for a in d["appts"].values()} == {"review": "kept", "review-part": "kept"}
    assert A.review_streak(d) == 1
    # next week's review inherits the calendar event
    nxt = fleet._appt_list_local(OPERATOR, 30, now=_at(12, 9))["upcoming"]
    assert nxt == [] or nxt[0].get("calendar_event") == "weekly-evt"


def _review_week(F):
    F.cfg = {}                                   # weekly review on (Friday 1:00 PM by default)
    fleet._clock_standing(T)
    up = fleet._appt_list_local(OPERATOR, 30, now=T)["upcoming"]
    return next(r for r in up if r["kind"] == "review")


def _move_week(rid, at):
    def mv(d):
        old = d["appts"][rid]
        return dict(A.move(d, old, at, T, "move it", "confirmed", "operator",
                           key=f"review:{old['day']}:m1", day=old["day"], series=A.SERIES_REVIEW))
    return fleet._appt_edit(mv)


def test_an_occurrence_id_on_a_moved_review_leaves_the_series(F):
    rid = _review_week(F)["id"]
    r = fleet._appt_calendar_local(OTHER, rid, "ser-1", now=T)
    assert r["scope"] == "series" and r["series"] == "weekly-review"
    new = _move_week(rid, _at(11, 15))
    assert new["moved_from"] == rid and new["calendar_event"] == "ser-1"
    r = fleet._appt_calendar_local(OTHER, new["id"], "ser-1_20261211T220000Z", now=T)
    assert r["ok"] and r["scope"] == "occurrence" and "series" not in r
    d = F.doc()
    assert d["series"]["weekly-review"]["calendar_event"] == "ser-1"
    assert d["appts"][new["id"]]["calendar_event"] == "ser-1_20261211T220000Z"
    # setting the series again later leaves the moved week's own event alone
    assert fleet._appt_calendar_local(OTHER, rid, "ser-2", now=T)["scope"] == "series"
    d = F.doc()
    assert d["series"]["weekly-review"]["calendar_event"] == "ser-2"
    assert d["appts"][new["id"]]["calendar_event"] == "ser-1_20261211T220000Z"


def test_a_series_id_on_an_unmoved_review_updates_the_series(F):
    rid = _review_week(F)["id"]
    r = fleet._appt_calendar_local(OTHER, rid, "ser-9", now=T)
    assert r["ok"] and r["scope"] == "series"
    d = F.doc()
    assert d["series"]["weekly-review"]["calendar_event"] == "ser-9"
    assert d["appts"][rid]["calendar_event"] == "ser-9"


def test_next_weeks_review_carries_the_series_id(F):
    rid = _review_week(F)["id"]
    fleet._appt_calendar_local(OTHER, rid, "ser-1", now=T)
    new = _move_week(rid, _at(11, 15))
    fleet._appt_calendar_local(OTHER, new["id"], "ser-1_20261211T220000Z", now=T)
    fleet._appt_edit(lambda d: fleet._appt_sync(d, T, [(_at(18, 13), "2026-12-18")], []))
    nxt = next(a for a in F.doc()["appts"].values() if a.get("day") == "2026-12-18")
    assert nxt["calendar_event"] == "ser-1"


def test_next_week_never_inherits_an_occurrence_id_left_in_the_series(F):
    rid = _review_week(F)["id"]
    new = _move_week(rid, _at(11, 15))
    fleet._appt_calendar_local(OTHER, new["id"], "ser-1_20261211T220000Z", now=T)

    def broken(d):  # the ledger as the old code left it
        d["series"]["weekly-review"] = {"calendar_event": "ser-1_20261211T220000Z"}
    fleet._appt_edit(broken)
    fleet._appt_edit(lambda d: fleet._appt_sync(d, T, [(_at(18, 13), "2026-12-18")], []))
    nxt = next(a for a in F.doc()["appts"].values() if a.get("day") == "2026-12-18")
    assert not nxt.get("calendar_event")


def test_a_part_no_longer_accepted_is_cancelled(F):
    F.cfg = {}
    fleet._clock_standing(T)
    p = fleet._parts_path()
    doc = {"v": 1, "next": 2, "turns": {}, "parts": {"P-1": {
        "id": "P-1", "agent": "Builder", "machine": "redmac", "session": "s2", "title": "the budget",
        "estimate_min": 10, "state": "accepted", "decided": {"at": T}}}}
    p.write_text(json.dumps(doc))
    fleet._appt_pass(T)
    doc["parts"]["P-1"]["state"] = "paused"
    p.write_text(json.dumps(doc))
    fleet._appt_pass(T + 60)
    part = next(a for a in F.doc()["appts"].values() if a["kind"] == "review-part")
    assert part["state"] == "cancelled" and part["outcome"]["by"] == "fleet"


def test_outcomes_ride_the_clock_tick(F):
    F.talk(AGENT, "the pricing", "Friday 3 PM")
    F.rec["turns"] = [("s1", _at(11, 15, 1))]
    fleet._clock_tick(_at(11, 15, 2))
    assert F.ap("AP-1")["state"] == "kept"


def _week(F):
    """One kept, one missed, one moved three times (still upcoming), one cancelled."""
    F.talk(AGENT, "one", "Wednesday 10 AM")
    F.rec["turns"] = [("s1", _at(9, 10, 1))]
    F.talk(AGENT, "two", "Wednesday 11 AM")
    F.talk(OTHER, "the pricing", "Friday 3 PM")
    for w in ("Saturday 3 PM", "Sunday 3 PM", "Monday 3 PM"):
        F.talk(OTHER, "the pricing", w)
    r = F.talk(AGENT, "three", "Thursday 9 AM")
    fleet._clock_talk_cancel(AGENT, r["id"], now=T + 5)
    fleet._appt_pass(_at(9, 12))


def test_the_weekly_report_section(F):
    _week(F)
    rep = fleet._appt_week(_at(9, 12))["report"]
    assert (rep["kept"], rep["moved"], rep["missed"], rep["cancelled"], rep["upcoming"]) == (1, 3, 1, 1, 1)
    assert rep["agents"]["Planner"]["kept"] == 1 and rep["agents"]["Builder"]["moved"] == 3
    assert rep["moved_many"] == [{"id": "AP-6", "title": "the pricing", "agent": "Builder", "moves": 3}]
    out = fleet._weekly_report_local(AGENT, {k: 0 for k in ("reviewed", "closed", "reranked", "chased",
                                                            "waiting")}, now=_at(9, 12))
    assert out["ok"] and out["appointments"]["kept"] == 1


def test_spoken_sentences_off_by_default_and_exact_when_on(F):
    _week(F)
    assert fleet._appt_week(_at(9, 12))["say"] == []
    F.cfg["appointments"] = {"spoken": "on"}
    assert fleet._appt_week(_at(9, 12))["say"] == [
        "Sessions with agents this week: 1 kept, 3 moved, 1 missed, 1 cancelled.",
        "The pricing with Builder has been moved 3 times."]
    s = {"total": {"kept": 2, "moved": 0, "missed": 0, "cancelled": 0},
         "moved_many": [{"title": "a", "agent": "x", "moves": 3}, {"title": "b", "agent": "y", "moves": 4}]}
    assert A.spoken(s) == ["Sessions with agents this week: 2 kept, 0 moved, 0 missed.",
                           "2 sessions have been moved three or more times."]
    assert A.spoken({"total": {"upcoming": 2}}) == []


def test_texts_have_no_dashes_and_nothing_personal():
    src = open(A.__file__).read()
    assert "—" not in src and "Casey" not in src


def test_calendar_agent_unset_is_told_nothing(F):
    sent = []
    fleet._APPT_IO["tell"] = lambda *a, **k: sent.append(a) or {"ok": True}
    r = F.talk(AGENT, "the pricing", "Friday 3 PM")
    F.talk(AGENT, "the pricing", "Saturday 3 PM")
    fleet._clock_talk_cancel(AGENT, "AP-2", now=T + 60)
    assert r["ok"] and sent == []


def test_calendar_agent_gets_one_message_per_change(F):
    sent = []
    fleet._APPT_IO["tell"] = lambda agent, machine, text, wake=True, kind="": \
        sent.append((agent, machine, text, kind)) or {"ok": True}
    F.cfg["appointments"] = {"calendar_agent": "Keeper"}

    def msg(i):
        head, body = sent[i][2].split("\n", 1)
        return head, json.loads(body)
    F.talk(AGENT, "the pricing", "Friday 3 PM")
    assert len(sent) == 1 and sent[0][:2] == ("Keeper", "redmac") and sent[0][3] == "appointment"
    head, o = msg(0)
    assert head == "APPOINTMENT created"
    assert o["id"] == "AP-1" and o["agent"] == "Planner" and o["kind"] == "talk" and o["minutes"] == 15
    assert o["title"] == "Talk with Planner: the pricing"
    assert datetime.fromisoformat(o["start"]).utcoffset() is not None
    assert datetime.fromisoformat(o["start"]).timestamp() == _at(11, 15)
    # the calendar agent records the event id; the move carries it and the old start
    assert fleet._appt_calendar_local({"trust": "verified", "session_id": "k", "name": "Keeper",
                                       "machine": "redmac"}, "AP-1", "evt-1", now=T)["ok"]
    F.talk(AGENT, "the pricing", "Saturday 3 PM", now=T + 60)
    head, o = msg(1)
    assert head == "APPOINTMENT moved" and o["id"] == "AP-2" and o["moves"] == 1
    assert o["calendar_event"] == "evt-1" and datetime.fromisoformat(o["old_start"]).timestamp() == _at(11, 15)
    F.talk(AGENT, "the pricing", "Saturday 3 PM", now=T + 90)      # asked again: no change, no message
    assert len(sent) == 2
    fleet._clock_talk_cancel(AGENT, "AP-2", now=T + 120)
    head, o = msg(2)
    assert head == "APPOINTMENT cancelled" and o["id"] == "AP-2" and o["outcome"] == "cancelled"
    F.talk(AGENT, "the budget", "Friday 4 PM", now=T + 150)
    F.talk(OTHER, "the plan", "Friday 5 PM", now=T + 160)
    F.rec["turns"] = [("s1", _at(11, 16, 1))]
    fleet._appt_pass(_at(11, 17, 20))
    heads = [s[2].split("\n", 1)[0] for s in sent[3:]]
    assert heads == ["APPOINTMENT created", "APPOINTMENT created", "APPOINTMENT kept", "APPOINTMENT missed"]
    kept, missed = json.loads(sent[5][2].split("\n", 1)[1]), json.loads(sent[6][2].split("\n", 1)[1])
    assert (kept["id"], kept["outcome"]) == ("AP-3", "kept") and (missed["id"], missed["outcome"]) == ("AP-4", "missed")
    fleet._appt_pass(_at(11, 18))                                   # decided once: told once
    assert len(sent) == 7
    # a review part's kind is review_part
    a = {"id": "AP-9", "kind": "review-part", "agent": "Builder", "title": "the budget",
         "at_local": "2026-12-11T13:00-07:00", "minutes": 10}
    assert A.notice(a, "created")["kind"] == "review_part"
