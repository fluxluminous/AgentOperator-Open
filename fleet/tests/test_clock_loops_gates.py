"""The fleet clock's pure parts (Dec 8, 2026): a Deferred until with a time of day, the Gate line,
the deferral reconcile, gate names and specs. Every clock is pinned; nothing reads the wall clock
or touches a file outside the test."""
import time
from datetime import datetime

import pytest

import clockwork as K
import gates as G
import loops

TUE_2PM = datetime(2026, 12, 8, 14, 0).timestamp()   # this Mac's zone, as loop files are read

FILE = """# Open loops: CoinBot

## Open

### L-1 Timed
- Waits on: Casey
- Since: 2026-12-07
- Closes when: he says
- Deferred until: 2026-12-08 3:00 PM (by Casey, 2026-12-08; after his call)
- Status: open

### L-2 Dated
- Waits on: Casey
- Since: 2026-12-07
- Deferred until: 2026-12-09 (by operator, 2026-12-08)
- Status: open

### L-3 Gated
- Waits on: Casey
- Since: 2026-12-07
- Gate: "Boards arrived."
- Status: open

### L-4 Twenty-four hour time
- Waits on: self
- Deferred until: 2026-12-10 15:30 (by me, 2026-12-08)
- Status: open

### L-5 Two gates
- Waits on: Casey
- Gate: one
- Gate: two
- Status: open

## Closed

### L-9 Closed one
- Waits on: Casey
- Deferred until: 2026-12-20 (by me, 2026-12-08)
- Status: closed 2026-12-08 by CoinBot
"""


def by_id(text, now, today="2026-12-08"):
    return {lp["id"]: lp for lp in loops.parse(text, owner="Casey", today=today, now=now)["loops"]}


def test_a_timed_deferral_comes_back_at_its_time_not_at_midnight():
    before = by_id(FILE, TUE_2PM)["L-1"]
    assert before["deferred_until"] == "2026-12-08" and before["deferred_time"] == "15:00"
    assert before["deferred"] and not before["deferral_ended"]
    assert before["deferred_by"] == "Casey" and before["deferred_reason"] == "after his call"
    at = datetime(2026, 12, 8, 15, 0).timestamp()
    for now, deferred in ((at - 1, True), (at, False), (at + 1, False)):
        lp = by_id(FILE, now)["L-1"]
        assert lp["deferred"] is deferred and lp["deferral_ended"] is (not deferred)


def test_a_date_alone_keeps_the_loop_day_rule_exactly():
    lp = by_id(FILE, TUE_2PM)["L-2"]
    assert lp["deferred_time"] == "" and lp["deferred"] and lp["deferred_until"] == "2026-12-09"
    # the loop day decides, as before: on Dec 9 it has ended, whatever now says
    lp = by_id(FILE, TUE_2PM, today="2026-12-09")["L-2"]
    assert lp["deferral_ended"] and not lp["deferred"]


def test_24_hour_time_and_epoch():
    lp = by_id(FILE, TUE_2PM)["L-4"]
    assert lp["deferred_time"] == "15:30"
    assert loops.deferral_epoch("2026-12-10", "15:30") == datetime(2026, 12, 10, 15, 30).timestamp()
    assert loops.deferral_epoch("2026-12-10") == datetime(2026, 12, 10, loops.DAY_START_HOUR).timestamp()


def test_gate_line_and_problems():
    got = by_id(FILE, TUE_2PM)
    assert got["L-3"]["gate"] == "Boards arrived" and got["L-3"]["problems"] == []
    assert loops.gtd_fields(got["L-3"]) == {"gate": "Boards arrived"}
    assert got["L-5"]["gate"] == "two" and any("2 Gate: lines" in p for p in got["L-5"]["problems"])
    assert got["L-1"]["gate"] == "" and "gate" not in loops.gtd_fields(got["L-1"])


def test_old_lines_read_exactly_as_before():
    old = ("### L-1 x\n- Waits on: Casey\n- Deferred until: 2026-12-09 (by Casey, 2026-12-08; after the trip)\n"
           "### L-2 y\n- Deferred until: 2026-12-09 after the trip\n### L-3 z\n- Deferred until: soon\n"
           "### L-4 w\n- Gate: as a note? no, a bullet\n")
    got = {lp["id"]: lp for lp in loops.parse("## Open\n" + old, today="2026-12-08", now=TUE_2PM)["loops"]}
    assert got["L-1"]["deferred_reason"] == "after the trip" and got["L-1"]["deferred_time"] == ""
    assert got["L-2"]["deferred_reason"] == "after the trip" and got["L-2"]["deferred_until"] == "2026-12-09"
    assert got["L-3"]["deferred_invalid"] and got["L-3"]["deferred_time"] == ""


def test_deferral_value_with_and_without_a_time():
    assert loops.deferral_value("2026-12-09", "me", "2026-12-08", "r", today="2026-12-08") == \
        "2026-12-09 (by me, 2026-12-08; r)"
    assert loops.deferral_value("2026-12-09 3 PM", "me", "2026-12-08", today="2026-12-08", now=TUE_2PM) == \
        "2026-12-09 3:00 PM (by me, 2026-12-08)"
    assert loops.deferral_value("2026-12-09 15:00", "me", "2026-12-08", today="2026-12-08", now=TUE_2PM) == \
        "2026-12-09 3:00 PM (by me, 2026-12-08)"
    with pytest.raises(ValueError, match="past"):
        loops.deferral_value("2026-12-08 1:00 PM", "me", "2026-12-08", today="2026-12-08", now=TUE_2PM)
    with pytest.raises(ValueError, match="optionally with a time"):
        loops.deferral_value("2026-12-09 teatime", "me", "2026-12-08", today="2026-12-08", now=TUE_2PM)
    # written by set_deferral and read back the same
    text = loops.set_deferral(FILE, "L-2", loops.deferral_value("2026-12-10 9:30 AM", "me", "2026-12-08",
                                                                 now=TUE_2PM, today="2026-12-08"))
    lp = by_id(text, TUE_2PM)["L-2"]
    assert lp["deferred_until"] == "2026-12-10" and lp["deferred_time"] == "09:30"
    assert "- Deferred until: 2026-12-10 9:30 AM (by me, 2026-12-08)" in text


def epoch(u, t=""):
    return loops.deferral_epoch(u, t)


def test_reconcile_adds_cancels_and_never_rewakes():
    parsed = {"CoinBot": loops.parse(FILE, today="2026-12-08", now=TUE_2PM)["loops"]}
    add, cancel = K.reconcile(parsed, "redmac", [], TUE_2PM, epoch)
    bases = sorted(a["payload"]["base"] for a in add)
    assert bases == [K.loop_base("redmac", "CoinBot", "L-1", "2026-12-08", "15:00"),
                     K.loop_base("redmac", "CoinBot", "L-2", "2026-12-09"),
                     K.loop_base("redmac", "CoinBot", "L-4", "2026-12-10", "15:30")]
    assert cancel == []
    one = next(a for a in add if a["payload"]["loop"] == "L-1")
    assert one["at"] == datetime(2026, 12, 8, 15, 0).timestamp() and one["target"]["agent"] == "CoinBot"
    entries = [{"id": f"K-{i}", "state": "pending", "payload": a["payload"], "target": a["target"]}
               for i, a in enumerate(add)]
    assert K.reconcile(parsed, "redmac", entries, TUE_2PM, epoch) == ([], [])
    # a hand edit takes L-2's deferral off and moves L-1's time: the stale entries are cancelled
    edited = FILE.replace("- Deferred until: 2026-12-09 (by operator, 2026-12-08)\n", "") \
        .replace("2026-12-08 3:00 PM", "2026-12-08 5:00 PM")
    parsed2 = {"CoinBot": loops.parse(edited, today="2026-12-08", now=TUE_2PM)["loops"]}
    add2, cancel2 = K.reconcile(parsed2, "redmac", entries, TUE_2PM, epoch)
    assert sorted(cancel2) == ["K-0", "K-1"]
    assert [a["payload"]["time"] for a in add2] == ["17:00"]
    # one that already fired is never added again; an agent whose file was not read keeps its own
    fired = [dict(e, state="fired") for e in entries]
    assert K.reconcile(parsed, "redmac", fired, TUE_2PM, epoch) == ([], [])
    assert K.reconcile({}, "redmac", entries, TUE_2PM, epoch, known=["CoinBot"]) == ([], [])
    # an agent no longer on this Mac: cancelled
    assert sorted(K.reconcile({}, "redmac", entries, TUE_2PM, epoch, known=[])[1]) == ["K-0", "K-1", "K-2"]


def test_reconcile_skips_past_and_closed():
    later = datetime(2026, 12, 9, 12, 0).timestamp()
    parsed = {"CoinBot": loops.parse(FILE, today="2026-12-09", now=later)["loops"]}
    add, _ = K.reconcile(parsed, "redmac", [], later, epoch)
    assert [a["payload"]["loop"] for a in add] == ["L-4"]  # L-1 and L-2 have come; L-9 is closed


def test_back_text():
    t = K.back_text("Tuesday, December 8, 2026, 3:00 PM MST", "CoinBot", "Casey",
                    [{"loop": "L-1", "title": "Timed", "until_words": "Tuesday, December 8 at 3:00 PM",
                      "by": "Casey", "reason": "after his call", "waits_on": "owner"}])
    assert t == ("[clock] It is now Tuesday, December 8, 2026, 3:00 PM MST. The deferral of your loop "
                 "L-1 (Timed), deferred until Tuesday, December 8 at 3:00 PM (by Casey; after his call) "
                 "ended: it is back on your list, and back in Casey's round where it waits on him. Take "
                 "the Deferred until line off when you pick it up (loop_defer with until ''), or set a "
                 "new time with loop_defer if he put it off again. The fleet keeps the time; you do not "
                 "need to track it.")


def gate(gid, name, state="closed"):
    g = G.new_gate(gid, name, "owner", "", {"what": ""}, TUE_2PM + 86400, "", TUE_2PM, {"name": "ZestFX"})
    g["state"] = state
    return g


def test_gate_matching_loose_but_safe():
    gs = [gate("G-1", "Boards arrived"), gate("G-2", "shop printer fixed"),
          gate("G-3", "printer paper arrived"), gate("G-4", "old one", "opened")]
    for said in ("boards arrived", "The boards have arrived!", "board arrives", "the boards arrived at the shop"):
        assert G.match(gs, said)["gate"]["id"] == "G-1", said
    assert G.match(gs, "shop printer fixed")["gate"]["id"] == "G-2"
    # only some words in common: offered, never chosen
    m = G.match(gs, "printer arrived")
    assert "gate" not in m and {g["id"] for g in m["candidates"]} == {"G-1", "G-2", "G-3"} and m["partial"]
    assert G.match(gs, "boards") == {"candidates": [gs[0]], "partial": True}
    # two closed gates with the same words: several, none chosen
    twins = gs + [gate("G-5", "the boards arrive")]
    assert G.match(twins, "boards arrived")["gate"]["id"] == "G-1"    # the exact name wins
    assert {g["id"] for g in G.match(twins, "board arrives")["candidates"]} == {"G-1", "G-5"}
    assert G.match(gs, "old one") == {}                      # opened gates are not candidates
    assert G.match(gs, "old one", ("opened",))["gate"]["id"] == "G-4"
    assert G.match(gs, "") == {} and G.match(gs, "tulips") == {}


def test_gate_specs():
    assert G.parse_on("signal", "arrive shop") == {"signal": "place", "event": "arrive", "place": "shop"}
    assert G.parse_on("signal", "leave Home") == {"signal": "place", "event": "leave", "place": "home"}
    assert G.parse_on("signal", "session ZestFX@bluemac") == {"signal": "session", "session": "ZestFX",
                                                             "machine": "bluemac"}
    assert G.parse_on("signal", "mac bluemac") == {"signal": "mac", "machine": "bluemac"}
    assert G.parse_on("loop", "CoinBot/L-12") == {"agent": "CoinBot", "machine": "", "loop": "L-12"}
    assert G.parse_on("loop", "CoinBot@bluemac/L 3")["loop"] == "L-3"
    assert G.parse_on("owner", "he says they came")["what"] == "he says they came"
    for k, on in (("signal", "an email from Bob"), ("loop", "CoinBot"), ("weather", "x")):
        with pytest.raises(ValueError):
            G.parse_on(k, on)


def test_check_back_period_never_under_a_day():
    g = G.new_gate("G-1", "x", "owner", "", {}, TUE_2PM + 600, "", TUE_2PM, {"name": "A"})
    assert g["period_s"] == G.MIN_PERIOD_S
    assert G.next_check_back(g, TUE_2PM + 600) == TUE_2PM + 600 + 86400
    g = G.new_gate("G-2", "y", "owner", "", {}, TUE_2PM + 3 * 86400, "", TUE_2PM, {"name": "A"})
    assert G.next_check_back(g, TUE_2PM + 3 * 86400) == TUE_2PM + 6 * 86400
    assert g["owner_only"] is True
    assert G.new_gate("G-3", "z", "signal", "", {}, TUE_2PM + 9, "", TUE_2PM, {"name": "A"})["owner_only"] is False


def test_texts():
    g = gate("G-1", "Boards arrived")
    t = G.opened_text(g, "NOW", "Casey said so", [{"id": "L-3", "title": "Gated"}], ["A-4"], "Casey")
    assert t.startswith("[clock] It is now NOW. The gate 'Boards arrived' (G-1) opened: Casey said so.")
    assert "L-3 (Gated)" in t and "A-4" in t
    c = G.checkback_text(dict(g, context="shop"), "NOW", "Friday, December 11 at 9:00 AM", "Casey", [])
    assert "context shop" in c and "Friday, December 11 at 9:00 AM" in c and "gate_open" in c


def test_nothing_here_reads_the_wall_clock(monkeypatch):
    monkeypatch.setattr(time, "time", lambda: pytest.fail("read the wall clock"))
    by_id(FILE, TUE_2PM)
    K.reconcile({"CoinBot": loops.parse(FILE, today="2026-12-08", now=TUE_2PM)["loops"]},
                "redmac", [], TUE_2PM, epoch)
