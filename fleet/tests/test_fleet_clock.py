"""The fleet clock's deferral wakes, scheduled conversations and gates (Dec 8, 2026), end to end on
temp stores with fake agents, Macs and places. Casey, Dec 8: [the owner's words, omitted]
(timing), and on gates: "Yeah, that sounds awesome." Every clock is pinned: Tuesday,
Dec 8, 2026, 2:00 PM local. Nothing reaches a session, a phone or another Mac."""
import json
from datetime import datetime

import pytest

import asks as am
import clock
import fleet
import loops

T = datetime(2026, 12, 8, 14, 0).timestamp()
OPERATOR = {"trust": "verified", "session_id": "OP", "name": "operator", "machine": "redmac"}
AGENT = {"trust": "verified", "session_id": "s1", "name": "PlumBot", "machine": "redmac"}
OTHER = {"trust": "verified", "session_id": "s2", "name": "OakFX", "machine": "redmac"}
CONFIRMED = {"status": "confirmed", "quote": "the boards arrived", "said_at": T - 30}

LOOPS = """# Open loops: PlumBot

## Open

### L-1 Invoice reminder
- Waits on: Casey
- Since: 2026-12-07
- Closes when: he says yes
- Status: open

### L-2 Boards for the bar
- Waits on: Casey
- Since: 2026-12-07
- Closes when: the boards are in
- Gate: boards arrived
- Status: open

### L-3 Old deferral
- Waits on: self
- Since: 2026-12-01
- Deferred until: 2026-12-10 (by PlumBot, 2026-12-01)
- Status: open

## Closed
"""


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
    monkeypatch.setattr(fleet, "_owner_name_known", lambda: "Casey")
    monkeypatch.setattr(fleet, "_owner_name", lambda: "Casey")
    monkeypatch.setattr(fleet, "_hosts", lambda: {"bluemac": {"ssh": "bluemac"}})
    monkeypatch.setattr(fleet, "_live_claude_sessions", lambda: pytest.fail("never read live sessions"))
    monkeypatch.setattr(fleet, "_remote", lambda *a, **k: pytest.fail("never ssh"))
    monkeypatch.setattr(fleet, "_spawn_autowake", lambda sid, watch=False: None)
    monkeypatch.setattr(fleet, "_RECONCILE_SEEN", {})
    monkeypatch.setattr(fleet, "_sender_is_operator",
                        lambda s, mode="local": (s or {}).get("session_id") == "OP")

    class O:
        pass
    o = O()
    o.cfg = {"weekly_review": False}
    monkeypatch.setattr(fleet, "_fleet_config", lambda: o.cfg)
    o.tmp = tmp_path
    folders = {}
    for n in ("PlumBot", "OakFX", "operator"):
        d = tmp_path / "agents" / n
        d.mkdir(parents=True)
        folders[n] = d
    (folders["PlumBot"] / "OPEN_LOOPS.md").write_text(LOOPS)
    (folders["OakFX"] / "OPEN_LOOPS.md").write_text("# Open loops: OakFX\n\n## Open\n\n## Closed\n")
    o.folders = folders
    monkeypatch.setattr(fleet, "_loops_agents",
                        lambda: [(n, str(folders[n]), []) for n in sorted(folders, key=str.casefold)])
    o.told, o.asked_told = [], []
    o.places = {}
    o.machines = [{"machine": "redmac", "personas": []}]
    o.closed_loops = {}

    def tell(agent, machine, text, wake=True, kind=""):
        o.told.append({"agent": agent, "machine": machine, "text": text, "kind": kind})
        return {"ok": True}

    def rollup():
        rows = []
        for n, d in folders.items():
            if not (d / "OPEN_LOOPS.md").exists():
                continue
            for lp in loops.parse((d / "OPEN_LOOPS.md").read_text(), owner="Casey")["loops"]:
                if lp["status"] == "open":
                    rows.append(fleet._loops_brief(lp, n))
        return {"loops": rows}

    def agent_loops(agent, machine=""):
        if agent == "Missing":
            return {"error": "no agent"}
        st = o.closed_loops.get(agent, "open")
        return {"machine": "bluemac", "loops": [{"id": "L-7", "status": st}]}
    monkeypatch.setattr(fleet, "_CLOCK_IO", {
        "tell": tell, "machines": lambda: o.machines, "places": lambda agent: {"places": o.places},
        "places_list": lambda agent: ({"places": [{"name": "shop"}, {"name": "home"}]}
                                      if agent != "Stranger" else {"ok": False, "message": "not allowed"}),
        "agent_loops": agent_loops, "rollup": rollup,
        "quote_check": lambda who, words, now=None: dict(o.check, quote=words)})
    o.check = dict(CONFIRMED)
    monkeypatch.setattr(fleet, "_asks_tell_agent",
                        lambda sid, machine, text, wake: o.asked_told.append({"sid": sid, "text": text}))
    o.tick = lambda now: fleet._clock_tick(now)
    o.entries = lambda kind="", state="": clock.entries(tmp_path / "clock.json", state, kind)
    o.log = lambda: [json.loads(x) for x in (tmp_path / "loop-gate.jsonl").read_text().splitlines()] \
        if (tmp_path / "loop-gate.jsonl").exists() else []
    o.file = lambda n="PlumBot": (folders[n] / "OPEN_LOOPS.md").read_text()
    return o


def _no_dash(t):
    assert "—" not in t and "–" not in t


# ------------------------------------------------------------------ loop deferrals

def test_loop_defer_to_a_time_reads_back_and_wakes_once_at_that_time(F):
    r = fleet._loop_defer_local("PlumBot", "L-1", "tomorrow 3 PM", "after his call", AGENT, now=T)
    assert r["ok"] and r["changed"]
    assert r["until"] == "Wednesday, December 9 at 3:00 PM"
    assert r["readback"] == "Deferred until Wednesday, December 9 at 3:00 PM. Read that back to him."
    assert "- Deferred until: 2026-12-09 3:00 PM (by PlumBot, 2026-12-08; after his call)" in F.file()
    mine = F.entries("loop-deferral", "pending")
    at = _at(9, 15)
    assert [(e["target"]["loop"], e["at"]) for e in mine] == [("L-1", at), ("L-3", _at(10, 4))]
    # before, at and after: the feed's own reading, and exactly one wake
    lp = lambda now: {x["id"]: x for x in loops.parse(F.file(), now=now, today="2026-12-09")["loops"]}["L-1"]  # noqa: E731
    assert lp(at - 1)["deferred"] and not lp(at)["deferred"] and lp(at + 60)["deferral_ended"]
    F.tick(at - 60)
    assert F.told == []
    F.tick(at)
    assert len(F.told) == 1 and F.told[0]["agent"] == "PlumBot" and F.told[0]["kind"] == "clock-loop"
    t = F.told[0]["text"]
    assert t.startswith("[clock] It is now Wednesday, December 9, 2026, 3:00 PM")
    assert "L-1 (Invoice reminder), deferred until Wednesday, December 9 at 3:00 PM (by PlumBot; after his call)" in t
    assert "back in Casey's round" in t
    _no_dash(t)
    F.tick(at + 60)
    F.tick(at + 3600)
    assert len(F.told) == 1


def test_a_date_alone_keeps_todays_meaning_and_the_loop_day_start(F):
    r = fleet._loop_defer_local("PlumBot", "L-1", "Friday", "", AGENT, now=T)
    assert r["until"] == "Friday, December 11" and r["until_at"] == "Friday, December 11 at 4:00 AM"
    assert "- Deferred until: 2026-12-11 (by PlumBot, 2026-12-08)" in F.file()
    e = [x for x in F.entries("loop-deferral", "pending") if x["target"]["loop"] == "L-1"][0]
    assert e["at"] == _at(11, 4)


def test_unclear_words_are_refused_with_examples_and_nothing_changes(F):
    before = F.file()
    r = fleet._loop_defer_local("PlumBot", "L-1", "next friday", "", AGENT, now=T)
    assert not r["ok"] and "could mean" in r["error"] and r["examples"]
    r = fleet._loop_defer_local("PlumBot", "L-1", "tomorrow morning", "", AGENT, now=T)
    assert not r["ok"] and "'morning' is not a time" in r["error"]
    assert F.file() == before


def test_removing_the_deferral_cancels_its_wake(F):
    fleet._loop_defer_local("PlumBot", "L-1", "tomorrow 3 PM", "", AGENT, now=T)
    r = fleet._loop_defer_local("PlumBot", "L-1", "", "", AGENT, now=T)
    assert r["ok"] and r["note"] == "removed"
    assert [e["target"]["loop"] for e in F.entries("loop-deferral", "pending")] == ["L-3"]
    F.tick(_at(9, 15))
    assert F.told == []


def test_hand_edits_reconcile_on_the_tick(F):
    F.tick(T)  # first tick: the existing deferral (L-3) gets its wake
    assert [e["target"]["loop"] for e in F.entries("loop-deferral", "pending")] == ["L-3"]
    path = F.folders["PlumBot"] / "OPEN_LOOPS.md"
    text = path.read_text().replace("- Deferred until: 2026-12-10 (by PlumBot, 2026-12-01)\n", "")
    text = text.replace("- Closes when: he says yes\n", "- Closes when: he says yes\n"
                        "- Deferred until: 2026-12-09 9:00 AM (by Casey, 2026-12-08)\n")
    path.write_text(text)
    F.tick(T + 60)
    pend = F.entries("loop-deferral", "pending")
    assert [(e["target"]["loop"], e["at"]) for e in pend] == [("L-1", _at(9, 9))]
    assert any(e["state"] == "cancelled" and e["target"]["loop"] == "L-3" for e in F.entries("loop-deferral"))
    F.tick(_at(9, 9))
    assert [t["agent"] for t in F.told] == ["PlumBot"] and "L-1 (Invoice reminder)" in F.told[0]["text"]


def test_a_changed_line_at_fire_time_sends_nothing(F):
    fleet._loop_defer_local("PlumBot", "L-1", "tomorrow 3 PM", "", AGENT, now=T)
    path = F.folders["PlumBot"] / "OPEN_LOOPS.md"
    path.write_text(path.read_text().replace("2026-12-09 3:00 PM", "2026-12-09 5:00 PM"))
    fleet._RECONCILE_SEEN.clear()
    F.tick(_at(9, 15))  # the 3 PM entry fires, finds the line changed and says nothing
    assert F.told == []
    F.tick(_at(9, 17))
    assert len(F.told) == 1 and "5:00 PM" in F.told[0]["text"]


def test_clock_survives_a_restart_and_never_refires(F, monkeypatch):
    fleet._loop_defer_local("PlumBot", "L-1", "tomorrow 3 PM", "", AGENT, now=T)
    F.tick(_at(9, 15))
    assert len(F.told) == 1
    clock.KINDS.clear()            # a new process: nothing registered, the store on disk
    fleet._RECONCILE_SEEN.clear()
    F.tick(_at(9, 15, 1))
    F.tick(_at(9, 16))
    assert len(F.told) == 1


def test_clock_wakes_off_sends_nothing_but_keeps_deciding(F):
    F.cfg["clock_wakes"] = "off"
    fleet._loop_defer_local("PlumBot", "L-1", "tomorrow 3 PM", "", AGENT, now=T)
    F.tick(_at(9, 15))
    assert F.told == [] and any(r.get("event") == "clock-tell-off" for r in F.log())


# ------------------------------------------------------------------ ask deferrals

def _ask(F, rid="A-1", sid="s1", agent="PlumBot"):
    def mutate(d):
        d["asks"][rid] = am.new_record(rid, sid, "Ship the boards now?", T - 600, agent=agent,
                                       machine="redmac", source="ask_owner", registered=True,
                                       verified_at=T - 60, checked=["notes"])
    fleet._asks_edit(mutate)


def test_owner_answered_until_a_time_is_honoured_and_wakes_once(F):
    _ask(F)
    r = fleet._owner_answered_local(OPERATOR, "A-1", "ask me Friday at 3 PM", "deferred", "Friday 3 PM",
                                    now=T, check={"status": "confirmed"})
    assert r["ok"] and r["readback"] == "Friday, December 11 at 3:00 PM" and r["clock"].startswith("K-")
    rec = fleet._asks_read(fleet._asks_path())["asks"]["A-1"]
    assert rec["state"] == "deferred" and rec["deferred_until"] == _at(11, 15)
    F.tick(_at(11, 15) - 60)
    assert F.asked_told[-1]["text"].startswith("The owner put off")  # the answer itself, at once
    n = len(F.asked_told)
    F.tick(_at(11, 15))
    assert len(F.asked_told) == n + 1
    t = F.asked_told[-1]["text"]
    assert t.startswith("[clock] It is now Friday, December 11, 2026, 3:00 PM") and "That time has come" in t
    rec = fleet._asks_read(fleet._asks_path())["asks"]["A-1"]
    assert rec["state"] == "open" and rec["verified_at"] is None
    # the ledger's own heartbeat finds nothing left to reopen; the entry never fires twice
    assert fleet._cw_ask_back(F.entries("ask-deferral")[0], _at(11, 15, 5))["status"] == "skip"
    F.tick(_at(11, 16))
    assert len(F.asked_told) == n + 1


def test_owner_answered_refuses_time_words_it_cannot_read(F):
    _ask(F)
    r = fleet._owner_answered_local(OPERATOR, "A-1", "later", "deferred", "next friday", now=T,
                                    check={"status": "confirmed"})
    assert not r["ok"] and r["refused"] == "bad_until" and r["examples"]
    assert fleet._asks_read(fleet._asks_path())["asks"]["A-1"]["state"] == "open"


def test_explicit_time_in_his_words_beats_the_three_day_cap(F):
    _ask(F)
    r = fleet._owner_answered_local(OPERATOR, "A-1", "not now, ask me on December 14 at 10 AM",
                                    "deferred", "", now=T, check={"status": "confirmed"})
    assert r["ok"] and r["readback"] == "Monday, December 14 at 10:00 AM"
    # vague words keep the cap
    _ask(F, "A-2", "s2")
    fleet._owner_answered_local(OPERATOR, "A-2", "later", "deferred", "", now=T, check={"status": "confirmed"})
    rec = fleet._asks_read(fleet._asks_path())["asks"]["A-2"]
    assert rec["deferred_until"] <= T + 3 * 86400
    # and his own reply read by the ledger: an explicit day is honoured, vague words capped
    d = am.deferral("hold off, ask me December 20", T)
    assert d["explicit"] and d["until"] == _at(20, 9)
    d = am.deferral("later please", T)
    assert not d["explicit"] and d["until"] <= T + 3 * 86400


def test_a_condition_naming_a_gate_waits_on_it(F):
    fleet._gate_create_local(AGENT, "boards arrived", "owner", now=T)
    _ask(F)
    r = fleet._owner_answered_local(OPERATOR, "A-1", "after the boards arrive", "deferred",
                                    "after the boards arrive", now=T, check={"status": "confirmed"})
    assert r["gate"] == "boards arrived"
    rec = fleet._asks_read(fleet._asks_path())["asks"]["A-1"]
    assert rec["deferral"]["gate"] == "G-1" and rec["deferred_until"] is None
    assert "waits on the fleet gate 'boards arrived'" in F.asked_told[-1]["text"]
    fleet._gate_open_local(OTHER, "the boards arrived", words="the boards arrived", now=T + 60)
    rec = fleet._asks_read(fleet._asks_path())["asks"]["A-1"]
    assert rec["state"] == "open"
    _ask(F, "A-2", "s2")
    r = fleet._owner_answered_local(OPERATOR, "A-2", "after the trip", "deferred", "after the trip",
                                    now=T, check={"status": "confirmed"})
    assert "gate_create" in r["gate_hint"]


# ------------------------------------------------------------------ scheduled conversations

def test_scheduled_talk_needs_his_confirmed_words(F):
    F.check = {"status": "found_in_transcript", "why": "not_owner"}
    r = fleet._talk_schedule_local(AGENT, "the pricing", "Friday 3 PM", "let's talk pricing Friday at 3", now=T)
    assert not r["ok"] and r["refused"] == "not_confirmed"
    r = fleet._talk_schedule_local(AGENT, "the pricing", "Friday 3 PM", "", now=T)
    assert not r["ok"] and r["refused"] == "no_words"
    r = fleet._talk_schedule_local(AGENT, "the pricing", "Friday at 3", "x", now=T)
    assert not r["ok"] and r["refused"] == "bad_when"
    r = fleet._talk_schedule_local({"trust": "unverified"}, "the pricing", "Friday 3 PM", "x", now=T)
    assert not r["ok"] and r["refused"] == "no_session"
    assert F.entries("talk") == []


def test_scheduled_talk_wakes_the_agent_and_logs_its_reach(F):
    r = fleet._talk_schedule_local(AGENT, "the pricing", "Friday 3 PM", "let's talk pricing Friday at 3 PM",
                                   context="desk", now=T)
    assert r["ok"] and r["readback"] == "Friday, December 11 at 3:00 PM"
    F.tick(_at(11, 15) - 60)
    assert F.told == []
    F.tick(_at(11, 15))
    assert len(F.told) == 1 and F.told[0]["kind"] == "clock-talk"
    t = F.told[0]["text"]
    assert t.startswith("[clock] It is now Friday, December 11, 2026, 3:00 PM") and "the pricing" in t
    assert "shape conversation, priority 2" in t and "context desk" in t and "do not wait for him" in t
    _no_dash(t)
    F.tick(_at(11, 16))
    assert len(F.told) == 1
    _ask(F, "A-9")
    fleet._asks_edit(lambda d: d["asks"]["A-9"].update(created=_at(11, 15, 2)))
    F.tick(_at(11, 17))
    assert any(r.get("event") == "talk-raised" and r.get("ask") == "A-9" for r in F.log())
    fleet._asks_edit(lambda d: d["asks"]["A-9"].update(state="answered", answer={"at": _at(11, 15, 20)}))
    F.tick(_at(11, 18))
    reached = [r for r in F.log() if r.get("event") == "talk-reached"]
    assert len(reached) == 1 and reached[0]["after_s"] == 20 * 60


def test_a_talk_never_raised_is_logged_once(F):
    fleet._talk_schedule_local(AGENT, "the pricing", "Friday 3 PM", "words", now=T)
    F.tick(_at(11, 15))
    F.tick(_at(12, 15, 30))
    F.tick(_at(12, 15, 31))
    assert [r.get("event") for r in F.log()].count("talk-not-raised") == 1


def test_clock_cancel_only_the_maker(F):
    r = fleet._talk_schedule_local(AGENT, "the pricing", "Friday 3 PM", "words", now=T)
    assert fleet._clock_talk_cancel(OTHER, r["id"])["refused"] == "not_yours"
    assert fleet._clock_talk_cancel(AGENT, r["id"])["ok"]
    F.tick(_at(11, 15))
    assert F.told == []


# ------------------------------------------------------------------ gates

def test_owner_gate_holds_its_loop_then_his_words_open_it(F):
    r = fleet._gate_create_local(AGENT, "boards arrived", "owner", check_back="Friday", context="shop", now=T)
    assert r["ok"] and r["id"] == "G-1" and r["check_back"] == "Friday, December 11 at 9:00 AM"
    assert "- Gate: boards arrived" in r["how_to_wait"]
    j = fleet._gate_create_local(OTHER, "The boards have arrived", "owner", now=T)
    assert j["ok"] and j["joined"] and j["id"] == "G-1"
    rows = fleet._CLOCK_IO["rollup"]()["loops"]
    held = fleet._gate_hold_rows(rows)
    g2 = next(x for x in held if x["ref"] == "PlumBot/L-2")
    assert g2["deferred"] and g2["gate_state"] == "closed" and g2["gate_check_back"].startswith("Friday")
    assert not next(x for x in held if x["ref"] == "PlumBot/L-1").get("gate_state")
    split = fleet._gates_split({"loops": rows, "total": len(rows)}, "no")
    assert [x["ref"] for x in split["gated"]] == ["PlumBot/L-2"]
    assert "PlumBot/L-2" not in [x["ref"] for x in split["loops"]]
    # his words must be confirmed
    F.check = {"status": "found_in_transcript", "why": "not_owner"}
    r = fleet._gate_open_local(AGENT, "boards arrived", words="the boards arrived", now=T + 60)
    assert not r["ok"] and r["refused"] == "not_confirmed"
    r = fleet._gate_open_local(AGENT, "boards arrived", evidence="UPS tracking says delivered at 1 PM", now=T + 60)
    assert not r["ok"] and r["refused"] == "owner_only"
    F.check = dict(CONFIRMED)
    r = fleet._gate_open_local(OTHER, "the boards arrived", words="the boards arrived", now=T + 120)
    assert r["ok"] and r["state"] == "opened" and r["loops"] == ["PlumBot/L-2"]
    assert sorted(t["agent"] for t in F.told) == ["OakFX", "PlumBot"]
    pb = next(t for t in F.told if t["agent"] == "PlumBot")["text"]
    assert pb.startswith("[clock] It is now Tuesday, December 8, 2026, 2:02 PM")
    assert "The gate 'boards arrived' (G-1) opened: Casey said so" in pb and "L-2 (Boards for the bar)" in pb
    _no_dash(pb)
    held = fleet._gate_hold_rows(fleet._CLOCK_IO["rollup"]()["loops"])
    assert not next(x for x in held if x["ref"] == "PlumBot/L-2").get("deferred")
    assert F.entries("gate-checkback", "pending") == []
    assert fleet._gate_open_local(OTHER, "boards arrived", words="x", now=T + 180)["refused"] == "unknown_gate"


def test_evidence_opens_only_a_gate_that_allows_it(F):
    fleet._gate_create_local(AGENT, "invoice paid", "owner", allow_evidence=True, now=T)
    r = fleet._gate_open_local(OTHER, "invoice paid", evidence="short", now=T)
    assert r["refused"] == "no_evidence"
    r = fleet._gate_open_local(OTHER, "invoice paid", evidence="Stripe payout po_123 settled Dec 8", now=T)
    assert r["ok"] and "OakFX showed evidence: Stripe payout po_123 settled Dec 8" in r["how"]
    g = fleet._gates_read()["gates"]["G-1"]
    assert g["opened"]["how"] == "evidence" and g["opened"]["who"] == "OakFX"


def test_several_or_partial_matches_open_nothing(F):
    fleet._gate_create_local(AGENT, "printer fixed", "owner", now=T)
    fleet._gate_create_local(OTHER, "boards arrived", "owner", now=T)
    fleet._gate_create_local(OTHER, "board stencil arrived", "owner", now=T)
    r = fleet._gate_open_local(OTHER, "the boards and the stencil and the paint arrived", words="x", now=T)
    assert not r["ok"] and r["refused"] == "which" and len(r["candidates"]) == 2
    r = fleet._gate_open_local(OTHER, "printer", words="x", now=T)
    assert r["refused"] == "which" and [c["name"] for c in r["candidates"]] == ["printer fixed"]
    assert all(g["state"] == "closed" for g in fleet._gates_read()["gates"].values())
    r = fleet._gate_open_local(OTHER, "the stencil and the board arrived", words="x", now=T)
    assert r["ok"] and r["name"] == "board stencil arrived"   # the same words: that one


def test_place_signal_opens_by_itself(F):
    r = fleet._gate_create_local(AGENT, "at the shop", "signal", on="arrive shop", now=T)
    assert r["ok"] and r["opens_when"] == "he arrives at shop"
    assert fleet._gate_create_local(AGENT, "at the farm", "signal", on="arrive farm", now=T)["refused"] == "unknown_place"
    assert fleet._gate_create_local({**AGENT, "name": "Stranger"}, "x y", "signal", on="arrive shop",
                                    now=T)["refused"] == "not_allowed"
    F.places = {"shop": {"inside": False, "enter": T - 3600}}   # an arrival before the gate: not it
    F.tick(T + 60)
    assert fleet._gates_read()["gates"]["G-1"]["state"] == "closed"
    F.places = {"shop": {"inside": True, "enter": T + 90}}
    F.tick(T + 120)
    g = fleet._gates_read()["gates"]["G-1"]
    assert g["state"] == "opened" and g["opened"]["how"] == "signal"
    assert "Casey arrived at shop (Tuesday, December 8 at 2:01 PM, his iPhone's place event)" in F.told[0]["text"]


def test_place_signal_keeps_the_place_from_agents_not_allowed(F):
    fleet._gate_create_local(OTHER, "at the shop", "signal", on="arrive shop", now=T)
    F.places = {"shop": {"enter": T + 90}}
    F.tick(T + 120)
    pb = next(t for t in F.told if t["agent"] == "PlumBot")["text"] if any(
        t["agent"] == "PlumBot" for t in F.told) else ""
    assert pb == ""  # PlumBot's loop names "boards arrived", not this gate
    fx = next(t for t in F.told if t["agent"] == "OakFX")["text"]
    assert "arrived at shop" in fx
    assert fleet._gate_how_words({}, {"how": "signal", "signal": "place", "place": "shop",
                                      "event": "arrive"}, False) == "its signal fired (a place event)"


def test_session_and_mac_signals(F):
    fleet._gate_create_local(AGENT, "oakfx is up", "signal", on="session OakFX@bluemac", now=T)
    fleet._gate_create_local(AGENT, "bluemac back", "signal", on="mac bluemac", now=T)
    assert fleet._gate_create_local(AGENT, "tinymac back", "signal", on="mac tinymac", now=T)["refused"] == "unknown_mac"
    F.machines = [{"machine": "redmac", "personas": []}, {"machine": "bluemac", "error": "down"}]
    F.tick(T + 60)
    assert {g["state"] for g in fleet._gates_read()["gates"].values()} == {"closed"}
    F.machines = [{"machine": "bluemac", "personas": [{"name": "OakFX", "live": False}]}]
    F.tick(T + 60 + fleet.GATE_SIGNAL_EVERY_S)
    gs = fleet._gates_read()["gates"]
    assert gs["G-1"]["state"] == "closed" and gs["G-2"]["state"] == "opened"
    F.machines = [{"machine": "bluemac", "personas": [{"name": "OakFX", "live": True}]}]
    F.tick(T + 60 + 2 * fleet.GATE_SIGNAL_EVERY_S)
    assert fleet._gates_read()["gates"]["G-1"]["state"] == "opened"


def test_loop_gate_opens_when_that_loop_closes(F):
    r = fleet._gate_create_local(AGENT, "draft done", "loop", on="DemoBot/L-7", now=T)
    assert r["ok"] and r["opens_when"] == "DemoBot@bluemac/L-7 closes"
    assert fleet._gate_create_local(AGENT, "x y", "loop", on="DemoBot/L-8", now=T)["refused"] == "unknown_loop"
    F.tick(T + 60)
    assert fleet._gates_read()["gates"]["G-1"]["state"] == "closed"
    F.closed_loops["DemoBot"] = "closed"
    F.tick(T + 60 + fleet.GATE_SIGNAL_EVERY_S)
    g = fleet._gates_read()["gates"]["G-1"]
    assert g["state"] == "opened" and g["opened"]["loop_ref"] == "DemoBot/L-7"


def test_check_back_once_per_period_never_a_loop(F):
    fleet._gate_create_local(AGENT, "boards arrived", "owner", check_back="tomorrow 10 AM", context="shop", now=T)
    cb = _at(9, 10)
    F.tick(cb - 60)
    assert F.told == []
    F.tick(cb)
    assert len(F.told) == 1 and F.told[0]["kind"] == "clock-checkback"
    t = F.told[0]["text"]
    assert t.startswith("[clock] It is now Wednesday, December 9, 2026, 10:00 AM")
    assert "still closed" in t and "context shop" in t and "ask_owner" in t and "PlumBot/L-2" in t
    assert "Thursday, December 10 at 10:00 AM" in t  # the next one, a period (at least a day) later
    _no_dash(t)
    for m in range(1, 30):
        F.tick(cb + 60 * m)
    assert len(F.told) == 1
    F.tick(_at(10, 10))
    F.tick(_at(10, 14))  # L-3's own deferral ends the same morning and goes first (one wake per stagger)
    assert [t["kind"] for t in F.told].count("clock-checkback") == 2
    g = fleet._gates_read()["gates"]["G-1"]
    assert [c["n"] for c in g["checkbacks"]] == [0, 1]


def test_gate_cancel_by_its_maker_only(F):
    fleet._gate_create_local(AGENT, "boards arrived", "owner", now=T)
    assert fleet._gate_cancel_local(OTHER, "boards arrived", "no", now=T)["refused"] == "not_yours"
    r = fleet._gate_cancel_local(AGENT, "boards arrived", "ordered elsewhere", now=T)
    assert r["ok"] and r["state"] == "cancelled"
    t = F.told[-1]["text"]
    assert "was cancelled: PlumBot cancelled it (ordered elsewhere)" in t and "L-2" in t
    assert F.entries("gate-checkback", "pending") == []
    held = fleet._gate_hold_rows(fleet._CLOCK_IO["rollup"]()["loops"])
    assert next(x for x in held if x["ref"] == "PlumBot/L-2")["gate_state"] == "cancelled"


def test_gate_create_refusals_and_default_check_back(F):
    assert fleet._gate_create_local(AGENT, "the", "owner", now=T)["refused"] == "no_name"
    assert fleet._gate_create_local(AGENT, "x y", "weather", now=T)["refused"] == "bad_on"
    assert fleet._gate_create_local(AGENT, "x y", "owner", check_back="someday", now=T)["refused"] == "bad_when"
    assert fleet._gate_create_local({"trust": "unverified"}, "x y", "owner", now=T)["refused"] == "no_session"
    r = fleet._gate_create_local(AGENT, "x y", "owner", now=T)
    assert r["check_back"] == "Friday, December 11 at 9:00 AM"     # three days out, at 9 AM
    clash = fleet._gate_create_local(OTHER, "x y", "signal", on="mac bluemac", now=T)
    assert clash["refused"] == "name_taken"


def test_gates_list_with_waiting_loops(F):
    fleet._gate_create_local(AGENT, "boards arrived", "owner", now=T)
    out = fleet._gates_list_local("closed", now=T)
    assert out["gates"][0]["waiting_loops"] == ["PlumBot/L-2"]
    assert out["gates"][0]["check_back"] == "Friday, December 11 at 9:00 AM"


def test_no_wall_clock_and_nothing_starts_claude(F, monkeypatch):
    import subprocess
    import time as _t
    monkeypatch.setattr(subprocess, "Popen", lambda *a, **k: pytest.fail("started a process"))
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: pytest.fail("ran a process"))
    fleet._loop_defer_local("PlumBot", "L-1", "tomorrow 3 PM", "", AGENT, now=T)
    fleet._gate_create_local(AGENT, "boards arrived", "owner", now=T)
    fleet._talk_schedule_local(AGENT, "pricing", "Friday 3 PM", "words", now=T)
    real = _t.time
    monkeypatch.setattr(_t, "time", lambda: 4102444800.0)  # the wall clock says 2100: nothing follows it
    try:
        for d, h in ((9, 14), (9, 15), (11, 9), (11, 15)):
            F.tick(_at(d, h))
    finally:
        monkeypatch.setattr(_t, "time", real)
    assert [t["kind"] for t in F.told] == ["clock-loop", "clock-loop", "clock-checkback", "clock-talk"]
    assert "Wednesday, December 9, 2026, 3:00 PM" in F.told[0]["text"]


def test_standard_text_carries_the_clock_lines():
    b = loops.block("Casey", gtd=True)
    assert "Hand timing to the fleet clock and never track time yourself" in b
    assert "`gate_create`" in b and "- Gate: <name>" in b and "`schedule_talk`" in b
    assert "back to Casey" in b
    assert loops.block("Casey") == loops.block("Casey", gtd=False)
    assert "fleet clock" not in loops.block("Casey")
