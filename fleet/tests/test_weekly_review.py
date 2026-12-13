"""GTD pass 3 (Dec 8, 2026): the agents' weekly review, the 7-day review gate, Chase after,
importance corrections and the overwhelm order.

Spec items 1, 4, 6 and 8 (~/code/TempBot/.agent/handoff/gtd-spec-for-operatorlab.md, every
decision Casey's). Approved Dec 8, about 12:10 AM: [the owner's words, omitted]
Every clock here is pinned (never the wall clock): the review day is Friday, Dec 11, 2026. Every
test runs on temp files with recorders for agent and operator messages; nothing reaches a session,
a phone or another Mac, and no `claude` is started."""
import json
from datetime import date, datetime

import pytest

import fleet
import importance
import loopfeed
import loops
import weeklyreview as W

FRI = datetime(2026, 12, 11, 13, 0)       # Friday, 1:00 PM local
T = FRI.timestamp()
OPERATOR = {"trust": "verified", "session_id": "OP", "name": "operator", "machine": "redmac"}
AGENT = {"trust": "verified", "session_id": "s1", "name": "PlumBot", "machine": "redmac"}

LOOPS = """# Open loops

## Open

### L-3 Invoice reminder
- Waits on: Casey
- Since: 2026-12-07
- Closes when: he says yes
- Important: normal
- Status: open

### L-4 Board from CUTSHOP
- Waits on: external: CUTSHOP
- Since: 2026-12-01
- Closes when: the board arrives
- Chase after: 2026-12-10
- Status: open

### L-5 Draft from DemoBot
- Waits on: DemoBot
- Since: 2026-12-01
- Closes when: the draft comes
- Chase after: 2026-12-20
- Status: open

### L-6 Waits on Casey with a chase date
- Waits on: Casey
- Since: 2026-12-01
- Closes when: he answers
- Chase after: 2026-12-09
- Status: open

## Closed
"""


@pytest.fixture
def F(tmp_path, monkeypatch):
    monkeypatch.delenv("FLEET_WEEKLY_REVIEW", raising=False)
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "INBOX_DIR", tmp_path / "inbox")
    monkeypatch.setattr(fleet, "MESSAGES_LOG", tmp_path / "messages.jsonl")
    monkeypatch.setattr(fleet, "LOOP_NOTE_LOCKS", tmp_path / "locks")
    monkeypatch.setattr(fleet, "LOOP_GATE_LOG", tmp_path / "loop-gate.jsonl")
    monkeypatch.setattr(fleet, "CLOSED_BY_AGENTS", tmp_path / "closed-by-agents.jsonl")
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: {"machine": "redmac", "persona": "operator"})
    monkeypatch.setattr(fleet, "_this_machine", lambda: "redmac")
    monkeypatch.setattr(fleet, "_operator_sid", lambda: "OP")
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: True)
    monkeypatch.setattr(fleet, "_ble_hub", lambda: ("redmac", None))
    monkeypatch.setattr(fleet, "_owner_name_known", lambda: "Casey")
    monkeypatch.setattr(fleet, "_owner_name", lambda: "Casey")
    monkeypatch.setattr(fleet, "_live_claude_sessions", lambda: pytest.fail("never read live sessions"))
    monkeypatch.setattr(fleet, "_message_wake", lambda sid, sender, wake=None, driven="": {"status": "woken"})
    monkeypatch.setattr(fleet, "_sender_is_operator",
                        lambda s, mode="local": (s or {}).get("session_id") == "OP")

    class O:
        pass
    o = O()
    o.cfg = {"weekly_review": {"chase": False}}
    monkeypatch.setattr(fleet, "_fleet_config", lambda: o.cfg)
    o.tmp = tmp_path
    o.told, o.records, o.op = [], [], []
    o.load = 1.0
    folders = {}
    for n in ("PlumBot", "BeanBot", "operator", "DemoBot"):
        d = tmp_path / "agents" / n
        d.mkdir(parents=True)
        folders[n] = d
    (folders["PlumBot"] / "OPEN_LOOPS.md").write_text(LOOPS)
    o.folders = folders
    monkeypatch.setattr(fleet, "_loops_agents",
                        lambda: [(n, str(folders[n]), []) for n in sorted(folders, key=str.casefold)])
    o.running = {"PlumBot", "BeanBot", "operator"}

    def tell(agent, machine, text, wake=True, kind=""):
        o.told.append({"agent": agent, "machine": machine, "text": text, "kind": kind})
        return {"ok": True}

    def record(payload):
        o.records.append(payload)
        return fleet._weekly_record(payload, now=o.now)
    o.now = T
    monkeypatch.setattr(fleet, "_CLOCK_IO", {
        "running": lambda n: n in o.running, "tell": tell, "load": lambda: (o.load, 8),
        "record": record, "send_operator": lambda text: o.op.append(text) or {"ok": True}})
    o.tell = tell

    def tick(now):
        o.now = now
        return fleet._clock_tick(now)
    o.tick = tick
    o.reviews = lambda: [t["agent"] for t in o.told if t["kind"] == "weekly-review"]
    o.reports = lambda: json.loads((tmp_path / "weekly-review-reports.json").read_text())
    o.log = lambda: [json.loads(x) for x in (tmp_path / "loop-gate.jsonl").read_text().splitlines()]
    return o


def _no_dash(t):
    assert "\u2014" not in t and "\u2013" not in t


def _at(h, m=0, day=11):
    return datetime(2026, 12, day, h, m).timestamp()


def _friday(F, until_min=12, start=(13, 0), day=11):
    """Ticks once a minute from start for until_min minutes."""
    t0 = _at(*start, day=day)
    for i in range(until_min + 1):
        F.tick(t0 + 60 * i)


# ------------------------------------------------------------------ the fleet clock itself

def _kinds(calls, **kw):
    clock = __import__("clock")
    k = {}
    k["a"] = clock.Kind("a", lambda e, now: calls.append((e["id"], e["state"], now)) or {"status": "done"}, **kw)
    return k


def test_clock_fires_once_saved_before_the_handler(tmp_path):
    import clock
    p = tmp_path / "clock.json"
    calls = []
    e, made = clock.add(p, "a", T, {"agent": "X"}, {"n": 1}, "test", "k1", now=T - 10)
    assert made and e["state"] == "pending" and e["at_local"].startswith("2026-12-11T13:00:00")
    assert e["zone"] and e["due"] == T
    assert clock.add(p, "a", T + 99, key="k1", now=T)[1] is False          # one key, once ever
    assert clock.tick(p, T - 1, kinds=_kinds(calls)) == []
    d = clock.tick(p, T, kinds=_kinds(calls))
    assert [x["event"] for x in d] == ["clock-fire", "clock-done"]
    assert calls == [(e["id"], "firing", T)]                                  # marked before it ran
    assert clock.entries(p)[0]["state"] == "fired"
    clock.tick(p, T + 60, kinds=_kinds(calls))
    assert len(calls) == 1


def test_clock_interrupted_entry_never_fires_again(tmp_path):
    import clock
    p = tmp_path / "clock.json"
    calls = []
    e, _ = clock.add(p, "a", T, now=T)

    def crash(entry, now):
        doc = clock.load(p)
        assert doc["entries"][entry["id"]]["state"] == "firing"
        raise SystemExit  # the process dies mid-handler
    with pytest.raises(SystemExit):
        clock.tick(p, T, kinds={"a": clock.Kind("a", crash)})
    assert clock.entries(p)[0]["state"] == "firing"
    d = clock.tick(p, T + 700, kinds=_kinds(calls))                            # after a restart
    assert d[0]["event"] == "clock-interrupted" and calls == []
    assert clock.entries(p)[0]["state"] == "fired" and clock.entries(p)[0]["result"]["status"] == "interrupted"


def test_clock_late_rule_missed_and_recurring(tmp_path):
    import clock
    p = tmp_path / "clock.json"
    calls, missed = [], []
    kinds = {"a": clock.Kind("a", lambda e, now: calls.append(now) or {"status": "done"}, late_s=3600,
                             on_missed=lambda e, now: missed.append(e["id"]))}
    e, _ = clock.add(p, "a", T, repeat={"weekly": {"weekday": 4, "time": "13:00"}}, now=T - 86400)
    clock.tick(p, T + 3601, kinds=kinds)                                      # the Mac was off
    assert calls == [] and missed == [e["id"]]
    nxt = clock.entries(p)[0]
    assert nxt["state"] == "pending" and nxt["due"] == _at(13, day=18) and nxt["last"]["state"] == "missed"
    clock.tick(p, _at(13, 30, day=18), kinds=kinds)                           # late, within the hour
    assert calls == [_at(13, 30, day=18)] and clock.entries(p)[0]["due"] == _at(13, day=25)
    assert clock.next_weekly(_at(12, 59), 4, "13:00") == T and clock.next_weekly(T, 4, "13:00") == _at(13, day=18)
    f, _ = clock.add(p, "b", T, repeat={"every_s": 1800}, now=T)
    assert clock.next_occurrence(f, T + 10) == T + 1800


def test_clock_group_spacing_ready_and_dry_run(tmp_path):
    import clock
    p = tmp_path / "clock.json"
    fired, ok = [], {"x"}
    kind = clock.Kind("w", lambda e, now: fired.append(e["target"]["agent"]) or {"status": "done"},
                      group="g", spacing_s=180, late_s=3 * 3600,
                      ready=lambda e, now: "" if e["target"]["agent"] in ok else "not running")
    for i, n in enumerate(["x", "y", "z"]):
        clock.add(p, "w", T + i, {"agent": n}, now=T)
    before = (tmp_path / "clock.json").read_text()
    d = clock.tick(p, T + 60, dry_run=True, kinds={"w": kind})
    assert [x["event"] for x in d] == ["clock-would-fire"] and (tmp_path / "clock.json").read_text() == before
    clock.tick(p, T + 60, kinds={"w": kind})
    assert fired == ["x"]
    clock.tick(p, T + 120, kinds={"w": kind})                                 # spacing
    assert fired == ["x"]
    ok.add("z")
    clock.tick(p, T + 240, kinds={"w": kind})                                 # y waits, z goes
    assert fired == ["x", "z"]
    y = next(e for e in clock.entries(p) if e["target"]["agent"] == "y")
    assert y["state"] == "pending" and y["why"] == "not running" and y["due"] == T + 1
    clock.tick(p, T + 3 * 3600 + 2, kinds={"w": kind})                        # never ran: missed
    assert next(e for e in clock.entries(p) if e["target"]["agent"] == "y")["state"] == "missed"


def test_clock_cancel_and_unknown_kind(tmp_path):
    import clock
    p = tmp_path / "clock.json"
    e, _ = clock.add(p, "a", T, now=T)
    u, _ = clock.add(p, "future-kind", T, now=T)
    assert clock.cancel(p, e["id"], by="test") == [e["id"]]
    calls = []
    clock.tick(p, T + 60, kinds=_kinds(calls))
    assert calls == [] and next(x for x in clock.entries(p) if x["id"] == u["id"])["state"] == "pending"


# ------------------------------------------------------------------ the weekly review on the clock

def test_cfg_values():
    assert W.cfg(False)["enabled"] is False and W.cfg("off")["enabled"] is False
    assert W.cfg({"enabled": False})["enabled"] is False and W.cfg(None)["enabled"] is True
    assert W.cfg({"start": "14:30"})["start"] == (14, 30) and W.cfg({"start": "99:00"})["start"] == (13, 0)
    c = W.cfg({})
    assert W.week_of(datetime(2026, 12, 14, 9), c) == "2026-12-11"   # a Monday report: last Friday
    assert W.monthly("2026-12-04") and not W.monthly("2026-12-11")


def test_friday_one_pm_staggered_operator_last_skipped_listed(F):
    F.tick(_at(12, 59))
    assert F.told == []
    _friday(F, 12)
    assert F.reviews() == ["BeanBot", "PlumBot", "operator"]
    assert all(t["machine"] == "redmac" for t in F.told)
    rec = F.reports()["weeks"]["2026-12-11"]
    assert set(rec["asked"]) == {"BeanBot@redmac", "PlumBot@redmac", "operator@redmac"}
    assert rec["macs"]["redmac"]["planned"] == ["BeanBot", "DemoBot", "PlumBot", "operator"]
    # DemoBot never ran: missed at 6 PM and listed; then the Mac is done
    F.tick(_at(18, 1))
    rec = F.reports()["weeks"]["2026-12-11"]
    assert rec["macs"]["redmac"]["done"] and rec["macs"]["redmac"]["skipped"] == {"DemoBot": "not running"}
    assert F.reviews() == ["BeanBot", "PlumBot", "operator"]


def test_stagger_is_three_minutes(F):
    times = []
    t0 = _at(13)
    for i in range(12):
        n = len(F.told)
        F.tick(t0 + 60 * i)
        if len(F.told) > n:
            times.append(i)
    assert times == [1, 4, 7]


def test_restarts_never_resend_and_a_late_start_still_gets_it_once(F):
    _friday(F, 12)
    _friday(F, 12)                                    # the same minutes again (a restarted loop)
    assert F.reviews() == ["BeanBot", "PlumBot", "operator"]
    F.running.add("DemoBot")                          # it starts later that afternoon
    F.tick(_at(15))
    assert F.reviews().count("DemoBot") == 1
    F.tick(_at(15, 5))
    assert F.reviews().count("DemoBot") == 1
    # next Friday: everyone once again, from the same recurring entry
    _friday(F, 12, day=18)
    assert F.reviews()[-4:] == ["BeanBot", "DemoBot", "PlumBot", "operator"]


def test_a_mac_started_during_friday_afternoon_still_sends_and_after_six_does_not(F):
    F.tick(_at(16, 40))
    F.tick(_at(16, 41))
    assert F.reviews() == ["BeanBot"]


def test_a_mac_first_started_after_six_waits_for_next_friday(F):
    F.tick(_at(18, 5))
    F.tick(_at(18, 6))
    assert F.told == []
    import clock
    e = clock.entries(F.tmp / "clock.json", kind="weekly-review")[0]
    assert e["due"] == _at(13, day=18)


def test_high_load_waits_and_logs_once(F):
    F.load = 13.0                                     # above 1.5 x 8 = 12
    _friday(F, 5)
    assert F.told == []
    waits = [r for r in F.log() if r.get("event") == "clock-wait" and "load" in r.get("why", "")]
    assert len({r["id"] for r in waits}) == len(waits)  # each entry logged once, not every minute
    F.load = 11.9
    F.tick(_at(13, 6))
    assert F.reviews() == ["BeanBot"]


def test_off_by_setting_or_env(F, monkeypatch):
    F.cfg["weekly_review"] = {"enabled": False}
    _friday(F, 4)
    assert F.told == []
    F.cfg["weekly_review"] = {"chase": False}
    monkeypatch.setenv("FLEET_WEEKLY_REVIEW", "off")
    _friday(F, 4, day=18)
    assert F.told == []
    monkeypatch.delenv("FLEET_WEEKLY_REVIEW")
    _friday(F, 2, day=25)
    assert F.reviews() == ["BeanBot"]


def test_operator_left_out_when_set(F):
    F.cfg["weekly_review"] = {"include_operator": False, "chase": False}
    _friday(F, 12)
    assert F.reviews() == ["BeanBot", "PlumBot"]


def test_by_hand_now_and_session(F, monkeypatch):
    monkeypatch.setattr(fleet, "_live_claude_sessions", lambda: {})
    monkeypatch.setattr(fleet, "_persona_live", lambda n, live: n in F.running)
    import clock
    # a Thursday: --now adds a one-shot entry due now; the clock does the rest
    p = F.tmp / "clock.json"
    now = _at(10, day=10)
    e, made = clock.add(p, "weekly-review", now, {}, {"until": now + 5 * 3600, "session": "PlumBot"},
                        "cli", "weekly-review-now:2026-12-10:plumbot", now=now)
    F.tick(now)
    F.tick(now + 60)
    assert F.reviews() == ["PlumBot"]
    assert "2026-12-10" in F.told[0]["text"]


# ------------------------------------------------------------------ the messages

def test_review_message_shape():
    t = W.review_text("PlumBot", "2026-12-11", "Casey")
    _no_dash(t)
    assert t.startswith("[weekly review] It is Casey's weekly review day (2026-12-11).")
    for must in ("hard evidence", "`- Next:`", "`- Context:`", "`- Shape:`", "`- Important:`",
                 "importance_corrections", "loop_times", "`- Reviewed: 2026-12-11`", "loop_confirm",
                 "Chase after", "Deferred until", "mis-weighted", "weekly_review_report(reviewed, "
                 "closed, reranked, chased, waiting)", "[quiet]"):
        assert must in t, must
    assert "someday" not in t
    assert "Status: someday" in W.review_text("X", "2026-12-04", "Casey", someday=True)


def test_report_merge_and_operator_message(F):
    F.running.add("DemoBot")
    _friday(F, 12)                                   # sends at 1:01, 1:04, 1:07, 1:10 PM
    assert F.reviews() == ["BeanBot", "DemoBot", "PlumBot", "operator"]
    assert F.reports()["weeks"]["2026-12-11"]["macs"]["redmac"]["done"] is True
    out = fleet._weekly_report_local(dict(AGENT), {"reviewed": 9, "closed": 2, "reranked": 1,
                                                   "chased": 1, "waiting": 3}, "", now=_at(13, 20))
    assert out["ok"] and out["day"] == "2026-12-11" and out["agent"] == "PlumBot@redmac"
    assert fleet._weekly_report_local(dict(AGENT), {"reviewed": -1, "closed": 0, "reranked": 0,
                                                    "chased": 0, "waiting": 0}, now=T)["ok"] is False
    assert fleet._weekly_report_local({"trust": "unverified"}, {k: 0 for k in W.COUNTS}, now=T)["ok"] is False
    F.tick(_at(13, 21))
    assert F.op == []                                # not all in yet, and no 45 minutes
    for who in ("BeanBot", "operator", "DemoBot"):
        fleet._weekly_report_local(dict(AGENT, name=who), {"reviewed": 4, "closed": 0, "reranked": 0,
                                                           "chased": 0, "waiting": 1}, "", now=_at(13, 25))
    F.tick(_at(13, 26))
    assert len(F.op) == 1
    text = F.op[0]
    _no_dash(text)
    assert "(4 of 4 asked agents reported)" in text
    assert "Totals: 21 reviewed, 2 closed with evidence, 1 re-ranked, 1 chased, 6 still waiting on the owner." in text
    assert "closed_by_agents_reopen" in text and "importance_correct" in text and "weekly_review_spoken()" in text
    for m in range(27, 120, 7):                       # never twice
        F.tick(_at(13 + m // 60, m % 60))
    assert len(F.op) == 1
    assert fleet._weekly_report_local(dict(AGENT, name="DemoBot"), {k: 0 for k in W.COUNTS},
                                      now=_at(16))["late"] is True


def test_merge_after_the_wait_lists_missing(F):
    _friday(F, 12)                                   # the last ask at 1:07 PM; DemoBot not running
    F.tick(_at(13, 51))
    assert F.op == []
    F.tick(_at(13, 53))
    assert len(F.op) == 1
    assert "No report yet: BeanBot@redmac, operator@redmac, PlumBot@redmac." in F.op[0]
    assert "DemoBot@redmac: not running yet" in F.op[0] and "the wait ran out" in F.op[0]


def test_operator_message_goes_to_its_inbox(F):
    r = fleet._weekly_tell_operator("[weekly review] x")
    assert r["ok"]
    rows = (F.tmp / "inbox" / "OP.jsonl").read_text().splitlines()
    assert len(rows) == 1 and "[weekly review] x" in rows[0] and "weekly-review" in rows[0]


def test_spoken_is_operator_only_and_stops_the_hook_line(F):
    _friday(F, 12)
    F.tick(_at(14))
    assert len(F.op) == 1
    line = fleet._gtd_hook_lines("hi", T + 3700)
    assert line.startswith("[weekly review]") and "weekly_review_spoken()" in line
    assert fleet._weekly_spoken(dict(AGENT))["refused"] == "not_operator"
    assert fleet._weekly_spoken(dict(OPERATOR), now=T + 3800)["ok"]
    assert fleet._gtd_hook_lines("hi", T + 3900) == ""


def test_hook_lines_overwhelm_and_rerank(F):
    assert fleet._gtd_hook_lines("Remind me about the board", T) == ""
    o = fleet._gtd_hook_lines("I'm feeling overwhelmed, what's important?", T)
    assert o.startswith("[what matters]") and 'open_loops(sort="importance")' in o
    r = fleet._gtd_hook_lines("That one can wait, the invoice matters more", T)
    assert r.startswith("[importance]") and "importance_correct(" in r
    _no_dash(o + r)


def test_operator_next_hook_prints_gtd_lines_without_a_queue(F, monkeypatch, capsys):
    import io
    monkeypatch.setattr(fleet, "_hook_prompt_origin", lambda e: "human")
    monkeypatch.setattr("sys.stdin", io.StringIO(json.dumps({"prompt": "what matters most today?"})))
    fleet.cmd_operator_next([])
    out = json.loads(capsys.readouterr().out)
    assert out["hookSpecificOutput"]["additionalContext"].startswith("[what matters]")
    monkeypatch.setattr("sys.stdin", io.StringIO(json.dumps({"prompt": "thanks"})))
    fleet.cmd_operator_next([])
    assert capsys.readouterr().out == ""


# ------------------------------------------------------------------ B: the 7-day review gate

def _row(**fresh):
    return {"ref": "P@redmac/L-1", "machine": "redmac", "title": "Invoice", "waits_on": "Casey",
            "since": "2026-12-01", "question": "Send it?", "fresh": dict(
                {"touched": "", "confirmed": "", "parked": False, "parked_on": "", "covered_by": None},
                **fresh)}


def test_gate_without_reviewed_line_is_f051_exactly():
    today = "2026-12-11"
    # no Reviewed line: whatever F-051 says, the review gate adds nothing (fresh 2 days, old confirm)
    r = _row(touched="2026-12-10", confirmed="2026-11-01")
    assert loopfeed.held_reason(r, [], today, 3, 7) == loopfeed.held_reason(r, [], today, 3, 0) == ("", {})
    stale = _row(touched="2026-12-01")
    assert loopfeed.held_reason(stale, [], today, 3, 7)[0] == "stale"
    assert "gate" not in loopfeed.held_reason(stale, [], today, 3, 7)[1]


def test_gate_with_reviewed_line():
    today = "2026-12-11"
    ok = _row(touched="2026-12-10", reviewed="2026-12-05")
    assert loopfeed.held_reason(ok, [], today, 3, 7) == ("", {})
    old = _row(touched="2026-12-10", reviewed="2026-12-03")   # notes fresh, review 8 days old
    why, d = loopfeed.held_reason(old, [], today, 3, 7)
    assert why == "stale" and d == {"touched": "2026-12-03", "fresh_days": 7, "gate": "review"}
    # a loop_confirm (Confirmed line) counts as a review, and so does a linked ask
    assert loopfeed.held_reason(_row(touched="2026-12-10", reviewed="2026-12-01", confirmed="2026-12-09"),
                                [], today, 3, 7) == ("", {})
    linked = [{"created": datetime(2026, 12, 9, 10).timestamp()}]
    assert loopfeed.held_reason(old, linked, today, 3, 7) == ("", {})
    assert "last review is older than 7 days" in loopfeed.held_line(dict(d, id="L-1", title="x", reason="stale"), "Casey")


def test_reviewed_stamp_counts_as_a_touch_and_releases_parked():
    text = ("## Open\n\n### L-1 Old thing\n- Waits on: Casey\n- Since: 2026-11-01\n- Closes when: done\n"
            "- 2026-11-02: Casey parked it\n- Reviewed: 2026-12-10\n- Status: open\n")
    f = loops.freshness_facts(loops.parse(text, owner="Casey")["loops"], today="2026-12-11")["L-1"]
    assert f["touched"] == "2026-12-10" and f["reviewed"] == "2026-12-10" and f["parked"] is False
    assert f["confirmed"] == ""   # a review never counts as his answer handed back (answered-pending)


def test_classify_log_mode_lists_and_holds_nothing():
    rows = [dict(_row(touched="2026-12-10", reviewed="2026-12-01"), ref="P/L-1"),
            dict(_row(touched="2026-12-10"), ref="P/L-2")]
    now = datetime(2026, 12, 11, 12).timestamp()
    on = loopfeed.classify(rows, now=now)
    # Dec 10, 2026 (age never hides a loop): a loop past its review is still offered, marked recheck;
    # its agent is still asked to review it (held, shown). Until Dec 10 it was held out (1 item).
    assert len(on["items"]) == 2 and on["held"][0]["gate"] == "review" and on["held"][0]["shown"]
    assert next(i for i in on["items"] if i["ref"] == "P@redmac/L-1")["recheck"]["gate"] == "review"
    assert loopfeed.gate_counts(on)["review_held"] == 1
    log = loopfeed.classify(rows, now=now, review_gate="log")
    assert len(log["items"]) == 2 and log["review_would_hold"] == ["P@redmac/L-1"]
    assert loopfeed.gate_counts(log)["review_would_hold"] == 1
    off = loopfeed.classify(rows, now=now, review_gate="off")
    assert len(off["items"]) == 2 and "review_would_hold" not in off


def test_loops_cfg_review_gate(F):
    assert fleet._loops_cfg()["review_gate"] == "on" and fleet._loops_cfg()["review_days"] == 7
    F.cfg["loops"] = {"review_gate": "log", "review_days": 10}
    assert fleet._loops_cfg()["review_gate"] == "log" and fleet._loops_cfg()["review_days"] == 10
    F.cfg["loops"] = {"review_gate": "nonsense"}
    assert fleet._loops_cfg()["review_gate"] == "on"


# ------------------------------------------------------------------ C: Chase after

def _chase_on(F):
    F.cfg["weekly_review"] = {"chase": True}


def test_chase_after_once_per_date_to_the_owning_agent(F):
    _chase_on(F)
    F.tick(_at(8, 59, day=10))                       # before 9 AM: the scan skips
    assert F.told == []
    F.tick(_at(9, 30, day=10))                       # the next scan, 30 minutes on: queues PlumBot
    F.tick(_at(9, 31, day=10))
    assert [t["agent"] for t in F.told] == ["PlumBot"]
    t = F.told[-1]
    assert t["kind"] == "chase-after" and "L-4" in t["text"] and "external: CUTSHOP" in t["text"]
    assert "L-6" not in t["text"] and "L-5" not in t["text"] and "[quiet]" in t["text"]
    _no_dash(t["text"])
    for i in range(1, 8):                            # never again for that date
        F.tick(_at(9, 31, day=10) + i * 1800)
    assert len(F.told) == 1
    p = F.folders["PlumBot"] / "OPEN_LOOPS.md"     # a new date is chased again on that date
    p.write_text(p.read_text().replace("Chase after: 2026-12-10", "Chase after: 2026-12-12"))
    for i in range(0, 5):
        F.tick(_at(10, i * 15, day=12) if i < 4 else _at(11, day=12))
    assert len(F.told) == 2


def test_chase_after_waits_for_a_stopped_session(F):
    _chase_on(F)
    F.running.discard("PlumBot")
    F.tick(_at(9, 0, day=10))
    F.tick(_at(9, 1, day=10))
    F.tick(_at(9, 2, day=10))
    assert F.told == []
    F.running.add("PlumBot")
    F.tick(_at(9, 3, day=10))
    assert [t["agent"] for t in F.told] == ["PlumBot"]


def test_chase_due_pure():
    lp = loops.parse(LOOPS, owner="Casey")["loops"]
    assert [x["id"] for x in W.chase_due(lp, "P", "2026-12-20", {})] == ["L-4", "L-5"]
    assert [x["id"] for x in W.chase_due(lp, "P", "2026-12-20", {W.chase_key("P", "L-4", "2026-12-10"): 1})] == ["L-5"]


# ------------------------------------------------------------------ D: importance corrections

def _lookup(agent, machine, lid):
    return {"id": lid, "title": "Invoice reminder", "important": "normal"}


def test_correction_guard_file_and_message(F):
    out = fleet._importance_correct_local(dict(AGENT), "PlumBot", "L-3", "high", "that matters more",
                                          tell=F.tell, lookup=_lookup, now=T)
    assert out["refused"] == "not_operator" and F.told == []
    assert fleet._importance_correct_local(dict(OPERATOR), "PlumBot", "L-3", "high", "  ",
                                           tell=F.tell, lookup=_lookup)["refused"] == "no_words"
    assert "rank is" in fleet._importance_correct_local(dict(OPERATOR), "PlumBot", "L-3", "huge", "x",
                                                         tell=F.tell, lookup=_lookup)["error"]
    out = fleet._importance_correct_local(dict(OPERATOR), "PlumBot", "L-3", "up",
                                          "That matters more, it is a client", "it is a client",
                                          tell=F.tell, lookup=_lookup, now=T)
    assert out["ok"] and out["agent_rank"] == "normal" and out["owner_rank"] == "high"
    assert out["direction"] == "raised" and out["told"]
    t = F.told[-1]
    assert t["kind"] == "importance-correction" and "`- Important: high`" in t["text"]
    assert "His words: \"That matters more, it is a client\"" in t["text"]
    _no_dash(t["text"])
    rows = importance.read(F.tmp / importance.FILE)
    assert len(rows) == 1
    r = rows[0]
    assert {k: r[k] for k in ("agent", "machine", "loop_id", "agent_rank", "owner_rank", "reason",
                              "words", "by", "day")} == {
        "agent": "PlumBot", "machine": "redmac", "loop_id": "L-3", "agent_rank": "normal",
        "owner_rank": "high", "reason": "it is a client", "words": "That matters more, it is a client",
        "by": "operator", "day": "2026-12-11"}
    assert oct((F.tmp / importance.FILE).stat().st_mode & 0o777) == "0o600"


def test_correction_unknown_loop_is_refused(F, monkeypatch):
    monkeypatch.setattr(fleet, "_agent_loops_local", lambda a, *x, **k: {"loops": [{"id": "L-9"}]})
    out = fleet._importance_correct_local(dict(OPERATOR), "PlumBot", "L-3", "low", "can wait",
                                          tell=F.tell, now=T)
    assert out["ok"] is False and "no open loop L-3" in out["error"]


def test_reader_and_patterns(F):
    for i, (b, why) in enumerate([("high", "client work"), ("high", "client work"), ("low", "")]):
        fleet._importance_correct_local(dict(OPERATOR), "PlumBot", "L-3", b, f"words {i}", why,
                                        tell=F.tell, lookup=_lookup, now=T + i)
    fleet._importance_correct_local(dict(OPERATOR), "BeanBot", "L-1", "down", "can wait",
                                    tell=F.tell, lookup=_lookup, now=T + 10)
    res = fleet._importance_corrections(30, local=True, now=T + 20)
    assert res["count"] == 4 and res["items"][0]["agent"] == "BeanBot"
    p = res["patterns"][0]
    assert p["agent"] == "PlumBot" and p["raised"] == 2 and p["lowered"] == 1
    assert p["reasons"] == ["client work"] and "client" in p["words"]
    assert p["line"] == 'PlumBot: 3 corrections (2 raised, 1 lowered); reasons: "client work"'
    assert fleet._importance_corrections(30, agent="beanbot", local=True, now=T + 20)["count"] == 1
    assert fleet._importance_corrections(1, local=True, now=T + 3 * 86400)["count"] == 0


def test_reader_goes_to_the_operators_mac_from_another(F, monkeypatch):
    calls = []
    monkeypatch.setattr(fleet, "_ble_hub", lambda: ("redmac", {"ssh": "redmac"}))
    monkeypatch.setattr(fleet, "_remote", lambda e, args, t=30, **k: calls.append(args) or {"count": 0})
    assert fleet._importance_corrections(7, "PlumBot") == {"count": 0}
    assert calls[0][:2] == ["importance", "corrections"] and "--local" in calls[0]


def test_resolve_ranks():
    assert importance.resolve("up", "low") == ("normal", "")
    assert importance.resolve("can wait", "high") == ("normal", "")
    assert importance.resolve("matters more", "") == ("high", "")
    assert importance.resolve("medium", "high") == ("normal", "")
    assert importance.direction("high", "low") == "lowered"


def test_standard_text_tells_agents_to_read_corrections():
    b = loops.block("Casey", gtd=True)
    assert "- Before you set `Important:`, read `importance_corrections`: how Casey re-ranked loops " \
           "before, and why. Rank the way he would." in b
    assert "importance_corrections" not in loops.block("Casey")       # gate off: unchanged
    _no_dash(b)


# ------------------------------------------------------------------ the overwhelm order

def test_overwhelm_order_due_first_then_important():
    today = date(2026, 12, 11)
    rows = [{"ref": "a", "important": "low", "due": "2026-12-12"},
            {"ref": "b", "important": "high"},
            {"ref": "c"},
            {"ref": "d", "important": "normal", "due": "2027-06-01"},   # far out: by importance
            {"ref": "e", "important": "high", "due": "2026-12-10"},    # overdue: first
            {"ref": "f", "important": "low"}]
    assert [r["ref"] for r in importance.sort_by_importance(rows, today)] == ["e", "a", "b", "d", "c", "f"]


def test_open_loops_sort_importance(F, monkeypatch):
    monkeypatch.setattr(fleet, "_hosts", lambda: {})
    monkeypatch.setattr(fleet, "_loops_mod", lambda: loops)
    monkeypatch.setattr(loops, "loop_day", lambda now=0.0: date(2026, 12, 11))
    out = fleet._loops_rollup("", "", "all", "no", sort="importance")
    assert out["sort"] == "importance"
    assert [r["ref"].split("/")[1] for r in out["loops"]][0] == "L-3"   # Important: normal before none
    plain = fleet._loops_rollup("", "", "all", "no")
    assert "sort" not in plain


def test_clock_cli_list_add_cancel_and_dry_run(F, capsys):
    fleet.cmd_clock(["add", "test-kind", "2026-12-11T13:00", "--target-json", '{"agent": "X"}',
                     "--key", "k-1"])
    made = json.loads(capsys.readouterr().out)
    assert made["created"] and made["entry"]["kind"] == "test-kind"
    fleet.cmd_clock(["list", "--kind", "test-kind"])
    rows = json.loads(capsys.readouterr().out)
    assert [r["key"] for r in rows] == ["k-1"]
    before = (F.tmp / "clock.json").read_text()
    fleet.cmd_clock(["tick", "--dry-run"])
    capsys.readouterr()
    assert (F.tmp / "clock.json").read_text() == before      # a dry run changes nothing
    fleet.cmd_clock(["cancel", made["entry"]["id"]])
    assert json.loads(capsys.readouterr().out)["cancelled"] == [made["entry"]["id"]]


def test_heartbeat_runs_the_clock_and_nothing_starts_claude():
    src = open(fleet.__file__).read()
    loop = src[src.index("def nag_loop():"):src.index("threading.Thread(target=nag_loop")]
    assert "_clock_tick()" in loop
    glue = src[src.index("# ---- The fleet clock (clock.py)"):src.index("def cmd_clock(")]
    assert "claude\"" not in glue and "Popen" not in glue and "security" not in glue
