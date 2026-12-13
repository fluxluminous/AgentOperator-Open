"""Owner events, part B (Dec 12, 2026): [the owner's words, omitted]. Casey, about 6:25 PM:
[the owner's words, omitted]


A received event opens every fleet gate whose condition names it (kind event), with the real time
through the existing gate wake, and tells the agent of each loop waiting on `external: <person>`
with no gate (no hold). Fixture and fakes from part A; nothing leaves the test."""
import json

import pytest

import fleet
import ownerevents as O
import ownereventsrun as R
from test_owner_events_1212 import (F, NAMES, REPORTER, SETTLED, T, TASKMASTER,  # noqa: F401
                                    feed, report)

RECEIVED = {"type": "received", "person": "Clara Hale", "channel": "chat",
            "when": "2026-12-12T17:50:00", "item": "wa-112356478718159-2026-12-12-in1",
            "about": "the drop-in time"}

MORE = """### L-50 Book the visit once Clara answers
- Waits on: Casey
- Since: 2026-12-12
- Question: Clara answered: book Wednesday?
- Gate: Clara replied
- Status: open

### L-51 Waiting for Clara's plans
- Waits on: external: Clara Hale (her week plan)
- Since: 2026-12-11
- Status: open

### L-52 Waiting for Clara, gated
- Waits on: external: Clara Hale
- Since: 2026-12-11
- Gate: Clara replied
- Status: open

### L-53 Waiting for Clara Lee
- Waits on: external: Clara Lee
- Since: 2026-12-11
- Status: open

## Closed
"""


@pytest.fixture
def B(F, monkeypatch):
    p = F.folders["Taskmaster"] / "OPEN_LOOPS.md"
    p.write_text(p.read_text().replace("## Closed\n", MORE))
    F.clock_told = []

    def ctell(agent, machine, text, wake=True, kind=""):
        F.clock_told.append({"agent": agent, "text": text, "kind": kind})
        return {"ok": True}
    monkeypatch.setattr(fleet, "_CLOCK_IO", {"tell": ctell,
                                             "rollup": lambda: fleet._OWNER_EVENTS_IO["rollup"]("")})
    return F


def gate(on, name="Clara replied", now=T - 3600):
    return fleet._gate_create_local(TASKMASTER, name, "event", on=on, now=now)


def test_received_opens_its_event_gate_with_the_real_time(B):
    g = gate("received from Clara Hale on chat")
    assert g["ok"] and g["kind"] == "event" and "something arrives from Clara Hale" in g["opens_when"]
    assert "person_note" not in g
    held = fleet._gate_hold_rows(fleet._OWNER_EVENTS_IO["rollup"]("owner")["loops"])
    assert next(r for r in held if r["ref"] == "Taskmaster/L-50")["deferred"]
    # a received event on another channel does not open it
    r = report(dict(RECEIVED, channel="message", item="sms-1"))
    assert r["ok"] and r["gates_opened"] == []
    r = report(RECEIVED)
    assert r["ok"] and r["gates_opened"] == ["G-1"]
    assert fleet._gates_read()["gates"]["G-1"]["state"] == "opened"
    text = next(t for t in B.clock_told if t["agent"] == "Taskmaster")["text"]
    assert text.startswith("[clock] It is now Saturday, December 12, 2026, 6:00 PM")
    assert "something arrived from Clara Hale on a chat" in text and "owner event E-2" in text
    assert "L-50" in text
    held = fleet._gate_hold_rows(fleet._OWNER_EVENTS_IO["rollup"]("owner")["loops"])
    assert not next(r for r in held if r["ref"] == "Taskmaster/L-50").get("deferred")
    assert any(x["event"] == "gate-opened" and x["gate"] == "G-1" for x in B.log())
    # the same event again: one row, nothing opened or told
    n = len(B.clock_told)
    assert report(RECEIVED)["duplicate"] and len(B.clock_told) == n


def test_external_loops_get_one_notice_and_no_hold(B):
    r = report(RECEIVED)
    assert r["noticed"] == ["redmac:Taskmaster/L-51"]       # not the gated one, not Clara Lee
    msgs = [t for t in B.told if t["agent"] == "Taskmaster"]
    assert len(msgs) == 1 and "Something arrived from Clara Hale on a chat" in msgs[0]["text"]
    assert "L-51" in msgs[0]["text"] and "L-52" not in msgs[0]["text"]
    assert "drop-in time" in msgs[0]["text"]
    assert R.holds(fleet._oe_io(), T + 10) == []
    # the watch's pass later does not tell again
    R.run_pass(fleet._oe_io(), T + 600)
    assert len([t for t in B.told if t["agent"] == "Taskmaster"]) == 1


def test_settled_by_owner_condition_and_late_gate(B):
    report()                                                   # settled_by_owner, Dec 9
    g = gate("settled_by_owner Clara Hale", name="he settled the visit", now=T + 60)
    assert g["ok"] and g["state"] == "opened" and g["opened_by"] == "E-1"
    assert any(x["event"] == "gate-opened" and x.get("late") for x in B.log())


def test_unknown_person_is_accepted_and_logged(B):
    g = gate("received from Zoe Quinn on email", name="Zoe answered")
    assert g["ok"] and "not in the names list" in g["person_note"]
    assert any(x["event"] == "gate-person-not-in-names-list" for x in B.log())
    r = report(dict(RECEIVED, person="Zoe Quinn", channel="email", item="g-1"))
    assert r["gates_opened"] == ["G-1"]
    # a bad condition is refused with the forms
    bad = fleet._gate_create_local(TASKMASTER, "x y", "event", on="whenever", now=T)
    assert not bad["ok"] and "received from <person>" in bad["why"]


def test_received_carries_no_text_and_the_watch_skips_event_gates(B):
    r = report(dict(RECEIVED, quote="see you Wednesday"))
    assert r["quote"].startswith("dropped")
    gate("received from Clara Lee", name="Lee replied")
    fleet._cw_watch({}, T + 120)                                # never opened by the minute watch
    assert fleet._gates_read()["gates"]["G-1"]["state"] == "closed"


def test_condition_parse():
    assert O.parse_condition("received from Clara Hale on Chat") == {
        "type": "received", "person": "Clara Hale", "channel": "chat"}
    assert O.parse_condition("settled_by_owner Clara Hale")["type"] == "settled_by_owner"
    with pytest.raises(ValueError):
        O.parse_condition("received from Clara on fax")
