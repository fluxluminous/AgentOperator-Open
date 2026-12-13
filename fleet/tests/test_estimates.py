"""Time estimates (Dec 10, 2026): the detector's table of real phrasing styles (rewritten with
neutral names), the ledger, finishes, the check that asks agents, the record and its feedback, and
fleet.py's tools. Every clock is pinned; nothing touches a file outside the test.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_estimates.py -q
"""
import json
import os
import stat
from datetime import datetime

import pytest

import estimates as E
import fleet

NOW = datetime(2026, 12, 10, 14, 20).timestamp()   # a Thursday, 2:20 PM in this Mac's zone
OWNER = "Sam"

# --------------------------------------------------------------------------------------------
# the detector: (sentence, low minutes, high minutes) kept as estimates of future work

POSITIVE = [
    ("The build should take about fifteen minutes.", 15, 15),
    ("I'll have the parser done in about an hour.", 60, 60),
    ("That should take 10 to 15 min.", 10, 15),
    ("That should take 10-15 minutes.", 10, 15),
    ("Expect the Mac to stay busy for an hour or two before it calms down.", 60, 120),
    ("The mirror plan is ready, roughly ten to fifteen helper-days.", 14400, 21600),
    ("The shared app kit is about two to three weeks of agent work in total.", 20160, 30240),
    ("It should offer an update within about ten minutes.", 10, 10),
    ("I'll be back in a few minutes.", 2, 5),
    ("Should take a day.", 1440, 1440),
    ("That reaches your phone with the next update in about fifteen minutes.", 15, 15),
    ("I need about forty-five minutes of preparation first.", 45, 45),
    ("So plan on two to two and a half hours at the shop.", 120, 150),
    ("I'll hold the design until the inventory is in, a few more minutes.", 2, 5),
    ("The full list of earlier payments should come in about 3 minutes.", 3, 3),
    ("I just need the screen to myself for about two minutes.", 2, 2),
    ("The phone part is in its release cycle now and should offer an update within about "
     "fifteen minutes.", 15, 15),
    ("I've got a helper pulling together a list of every app, ready in about ten minutes.", 10, 10),
    ("That's about a week of helper work, and I'd start it after the move.", 10080, 10080),
    ("The mirror is about six to eight days of helper work.", 8640, 11520),
    ("ETA 20 min.", 20, 20),
    ("Another twenty minutes or so for the tests.", 20, 20),
    ("The rebuild needs roughly 2h.", 120, 120),
    ("It'll take an hour and a half.", 90, 90),
    ("Give it half an hour.", 30, 30),
    ("The helper should be done in 1.5 hours.", 90, 90),
    ("We're about thirty minutes away from a working build.", 30, 30),
    ("Twenty-five more minutes on the merge.", 25, 25),
    ("The fix will take a couple of hours.", 120, 180),
    ("The helper is drawing the concept image, due in ~20 minutes.", 20, 20),
    ("The product code gets cleaned of your personal names and the public repo becomes a filtered "
     "mirror, roughly ten to fifteen helper-days.", 14400, 21600),
    ("The forced deploy should land in roughly five to seven minutes.", 5, 7),
    ("I'd estimate a day of agent work, not an hour.", 1440, 1440),
    ("The tests take about nine minutes, and then the app reconnects.", 9, 9),
]

NEGATIVE = [
    "The deploy took 6 minutes.",
    "Today those have taken about ten minutes.",
    "It retries after 250 ms.",
    "The sitting needs about fifteen minutes of your hands within two hours at the shop.",
    "The certificate expires in 90 days.",
    "Open this link in Safari on your phone within 5 minutes.",
    "A queued question is kept for thirty minutes.",
    "It checks every 10 minutes or so.",
    "It sat dead for sixteen hours.",
    'Sam said "give it fifteen minutes" and left.',
    "Your own hands-on time is only about twenty minutes.",
    "It takes one five-minute step from you on the website.",
    "Today's noon reply session is ready: 12 people, about 31 minutes.",
    "If it takes more than an hour, I'll stop.",
    "The agent drops out of the round for ten minutes.",
    "Five agents had their questions ready within 36 seconds.",
    "The round fix went live at 9:37 AM.",
    "I'll ask him once tomorrow which to keep.",
    "Screen sends now wait until the Mac has been untouched for 3 minutes.",
    "About 20 minutes later it finished.",
    "The plan from Monday needed about an hour of your time.",
    "The builder has been asking for almost an hour to clear its memory.",
    "Over the last ten days the private code gained 878 commits.",
    "Leave that Chrome window alone for a few minutes.",
    "Each of those agents gets about a minute to check its loops.",
    "Holds with the phone locked still stop at five minutes.",
    "The hold time is adjustable from zero to about half a second.",
    "Okay, I'll bring the reminder back at 4:08 PM.",
    "Are you ready to start it now, or what new time before Saturday?",
    "Sam needs about 15 minutes at your computer for the tax form.",
    "It took about two hours yesterday.",
    "The session is held back for a day after you answer.",
    "Two days ago the planner said it was done.",
    "Anything you put off gets looked at about once a month.",
    "The backup window is 30 minutes.",
    "The token lease lasts 12 hours.",
    "This voice reads 3 minutes of text per page.",
    # from a week of real replies (Dec 4 to 10), wrongly kept before the second pass
    "A person who answers at once takes a second or more before saying anything with content.",
    "She takes home about forty-two thousand, or thirty-five hundred a month.",
    "The Mac holds about 2.7 terabytes, and 3D and render files will only add to it.",
    "A due date only raises a loop once it's within seven days.",
    "It's having forty hours a week of real work lined up for her.",
    "The order sheet will not be ready tonight.",
    "Daily spending more than doubled in three weeks.",
    "Next is the planner, and it's the alley work you wanted done this afternoon.",
    "It takes about ten minutes of your clicks in the shop settings, and I would walk you through it.",
    "BLOCKED: take hands off the Mac's screen for two minutes, then reply done.",
    "Noted for Thursday's timesheet: content work from 9:30 PM with an hour and a half out.",
    "Your shop fund would leave under a week of normal costs.",
    "One correction: the fleet says it goes ahead by 11:56 PM at the latest.",
    "Adding the charger yourself takes half a minute.",
]


@pytest.mark.parametrize("text,lo,hi", POSITIVE)
def test_positive_table(text, lo, hi):
    got = E.detect(text, NOW, OWNER)
    assert len(got) == 1, (text, E.candidates(text, NOW, OWNER))
    assert got[0]["low_min"] == pytest.approx(lo) and got[0]["high_min"] == pytest.approx(hi)
    assert got[0]["confidence"] >= E.STORE_MIN and got[0]["why"]


@pytest.mark.parametrize("text", NEGATIVE)
def test_negative_table(text):
    assert E.detect(text, NOW, OWNER) == [], E.candidates(text, NOW, OWNER)


def test_deadlines_become_a_due_time():
    got = E.detect("I'll have it done by 3 PM.", NOW, OWNER)
    assert len(got) == 1
    assert got[0]["due_ts"] == datetime(2026, 12, 10, 15, 0).timestamp()
    assert got[0]["high_min"] == pytest.approx(40)
    tom = E.detect("The fix is ready tomorrow.", NOW, OWNER)[0]
    assert tom["due_ts"] == datetime(2026, 12, 11, *E.DEADLINE_DAY_END).timestamp()
    eod = E.detect("The planner will finish the write-up by end of day.", NOW, OWNER)[0]
    assert eod["due_ts"] == datetime(2026, 12, 10, 18, 0).timestamp()
    # a time that has passed is no deadline
    assert E.detect("I'll have it done by 1 PM.", NOW, OWNER) == []


def test_a_plan_gives_one_estimate_per_part_and_a_later_start():
    got = E.detect("My plan is two parts: the builder first, about forty minutes, then the bridge "
                   "and me, about an hour.", NOW, OWNER)
    assert [g["high_min"] for g in got] == [40, 60]
    assert got[0]["subject"] == "the builder first" and got[1]["subject"] == "the bridge and me"
    later = E.detect("That's about a week of helper work, and I'd start it tomorrow.", NOW, OWNER)[0]
    assert later["later"] == "tomorrow" and later["start_ts"] > NOW


def test_quotes_code_and_markers_are_never_read():
    text = ('[news]\nThe planner wrote "it should take about ten minutes" earlier.\n'
            "```\nsleep 600  # wait ten minutes\n```\nNothing else.")
    assert E.detect(text, NOW, OWNER) == []


def test_numbers_as_words():
    assert E.word_num("twenty-five") == 25 and E.word_num("forty five") == 45
    assert E.word_num("an") == 1 and E.word_num("1.5") == 1.5 and E.word_num("lots") is None


def test_subject_kind_and_context():
    text = ("The fix for the canned question is merged. It is in its test cycle and should offer an "
            "update within about fifteen minutes.")
    g = E.detect(text, NOW, OWNER)[0]
    assert g["kind"] == "deploy" and "update" in g["subject"]
    assert g["context"].startswith("The fix for the canned question")
    assert E.kind_of("rebuild the parser") == "build"
    assert E.kind_of("move the builder to the new Mac") == "migration"
    assert E.kind_of("check the logs for the cause") == "research"
    assert E.kind_of("the handoff write-up") == "document"
    assert E.kind_of("waiting on Sam's answer", "Sam") == "waiting"
    assert E.kind_of("lunch") == "other"
    # "Should take a day." names nothing: the sentence before says what
    g = E.detect("Next is the export tool for the planner. Should take a day.", NOW, OWNER)[0]
    assert "export tool" in g["subject"]


def test_seconds_are_never_kept():
    assert E.detect("The app updates itself in a few seconds.", NOW, OWNER) == []
    assert E.detect("Back in 30 seconds.", NOW, OWNER) == []


# --------------------------------------------------------------------------------------------
# the ledger, finishes and the record

def est_row(i, agent="builder", ts=NOW, lo=10, hi=15, subject="the parser rebuild", kind="build",
            session="s1", conf=0.9, machine="m1", **kw):
    r = {"type": "estimate", "id": f"E-{i}", "ts": ts, "agent": agent, "machine": machine,
         "session": session, "turn": f"t{i}", "source": "reply", "to": "owner", "text": subject,
         "phrase": f"{lo} to {hi} minutes", "low_min": lo, "high_min": hi, "subject": subject,
         "kind": kind, "confidence": conf}
    r.update(kw)
    return r


def test_ledger_ids_mode_and_read(tmp_path):
    p = tmp_path / "estimates.jsonl"
    out = E.add(p, [{"type": "estimate", "agent": "builder", "ts": NOW},
                    {"type": "estimate", "agent": "planner", "ts": NOW}])
    assert [r["id"] for r in out] == ["E-1", "E-2"]
    assert E.add(p, [{"type": "estimate", "agent": "builder", "ts": NOW}])[0]["id"] == "E-3"
    assert stat.S_IMODE(os.stat(p).st_mode) == 0o600
    with open(p, "a") as f:
        f.write("not json\n")
    assert len(E.read(p)) == 3


def test_a_later_reply_reporting_it_done_closes_it():
    rows = [est_row(1, subject="the parser rebuild")]
    state = E.fold(rows)
    later = NOW + 25 * 60
    assert E.match_done(state, "builder", "s1", "The parser rebuild will be done soon.", later) == []
    assert E.match_done(state, "builder", "s1", "Is the parser rebuild done?", later) == []
    assert E.match_done(state, "planner", "s1", "The parser rebuild is done.", later) == []
    d = E.match_done(state, "builder", "s9", "Parser rebuild is merged and live.", later)
    assert d and d[0]["id"] == "E-1" and d[0]["how"] == "reply" and d[0]["finished_ts"] == later
    r = E.results(E.fold(rows + d))[0]
    assert r["actual_min"] == 25 and r["said_min"] == 12.5 and r["ratio"] == 2.0 and r["late"]


def test_weak_finish_only_for_the_one_open_estimate_of_that_session():
    rows = [est_row(1, subject="the thing"), est_row(2, subject="another job", session="s2")]
    state = E.fold(rows)
    d = E.match_done(state, "builder", "s1", "Done. Everything passed.", NOW + 600)
    assert [(x["id"], x["how"]) for x in d] == [("E-1", "reply-weak")]
    # leading with something else: no weak match
    assert E.match_done(state, "builder", "s1", "Quick note first. It's done.", NOW + 600) == []


def test_what_never_closes_an_estimate():
    rows = [est_row(1, subject="the parser rebuild update", kind="deploy")]
    state = E.fold(rows)
    later = NOW + 600
    for text in ("[quiet]\nOpening ready.",
                 "The parser rebuild update is merged, and reaches the phone with the next update.",
                 "The parser rebuild is live on the fleet and reaches the phone with the next update.",
                 "Not done: the parser rebuild is still running.",
                 "Once the parser rebuild is done I'll tell you."):
        assert E.match_done(state, "builder", "s1", text, later) == [], text
    # a bare "Done." long after the estimate's time is not taken as its finish
    assert E.match_done(state, "builder", "s1", "Done.", NOW + 5 * 3600) == []


def test_a_new_time_for_the_same_work_is_not_counted_twice():
    rows = [est_row(1, ts=NOW, lo=15, hi=15),
            est_row(2, ts=NOW + 1800, lo=20, hi=20, revises="E-1"),
            {"type": "done", "id": "E-1", "ts": NOW + 3000, "finished_ts": NOW + 3000},
            {"type": "done", "id": "E-2", "ts": NOW + 3000, "finished_ts": NOW + 3000}]
    assert [r["id"] for r in E.results(E.fold(rows))] == ["E-1"]


def test_scan_dedupes_and_links_a_new_time_for_the_same_work(tmp_path):
    p = tmp_path / "e.jsonl"
    t = "The parser rebuild should take about twenty minutes."
    new = E.scan([], t, NOW, "builder", "m1", "s1", "turn-1", OWNER)
    E.add(p, new)
    assert E.scan(E.read(p), t, NOW + 5, "builder", "m1", "s1", "turn-1", OWNER) == []
    again = E.scan(E.read(p), "The parser rebuild needs another ten minutes.", NOW + 1500,
                   "builder", "m1", "s1", "turn-2", OWNER)
    assert again[-1]["type"] == "estimate" and again[-1]["revises"] == "E-1"


def finished(agent, n, ratio, kind="build", start=0):
    rows = []
    for k in range(n):
        i = start + k + 1
        ts = NOW - 86400 + k * 3600
        rows.append(est_row(i, agent=agent, ts=ts, lo=10, hi=10, kind=kind))
        rows.append({"type": "done", "id": f"E-{i}", "ts": ts + 600 * ratio,
                     "finished_ts": ts + 600 * ratio, "how": "reply"})
    return rows


def test_record_calibration_and_the_one_note_line():
    rows = finished("builder", 5, 2.0) + finished("planner", 4, 1.0, "deploy", start=10)
    state = E.fold(rows)
    rec = E.record(state)
    assert rec["by_agent"]["builder"]["by_kind"]["build"]["median_ratio"] == 2.0
    assert rec["by_agent"]["builder"]["all"]["on_time"] == 0.0
    assert E.calibration(state, "planner", "deploy") is None  # 4 is too few
    cal = E.calibration(state, "builder", "build")
    assert cal == {"ratio": 2.0, "n": 5, "scope": "build"}
    line = E.note_line(cal)
    assert "2 times longer" in line and "estimate_times" in line and "\u2014" not in line
    assert E.note_line({"ratio": 1.1, "n": 6, "scope": "all"}) == ""
    # a new estimate from the builder gets its calibrated range and one note
    new = E.scan(rows, "The export tool fix should take about 30 minutes.", NOW, "builder", "m1",
                 "s1", "t-new", OWNER)
    est = [r for r in new if r["type"] == "estimate"][0]
    assert est["calibrated"]["high_min"] == 60.0
    notes = [r for r in new if r["type"] == "note"]
    assert len(notes) == 1 and E.pending_note(rows + new, "builder") == notes[0]["line"]
    sent = rows + new + [{"type": "note-sent", "agent": "builder", "ts": NOW + 1}]
    assert E.pending_note(sent, "builder") == ""
    # a note already waiting: no second one
    assert not [r for r in E.scan(rows + new, "The tool fix needs about 10 minutes more.", NOW + 9,
                                  "builder", "m1", "s1", "t-2", OWNER) if r["type"] == "note"]


def test_summary_words_and_status_line():
    rows = finished("builder", 3, 2.3) + finished("planner", 2, 1.0, "deploy", start=10)
    rows.append(est_row(99, agent="planner", ts=NOW - 7200, lo=10, hi=10))
    words = E.summary_words(rows, NOW, 7, OWNER)
    assert words.startswith("This week agents gave 6 time estimates, 5 finished with a time.")
    assert "builds and fixes took 2.3 times longer than said" in words.lower()
    assert "updates reaching the phone were about on time" in words
    assert "1 is past its time" in words
    assert E.status_line(rows, NOW).startswith("Estimates: 1 open, 1 overdue")
    assert E.summary_words([], NOW) == "This week no agent gave a time estimate the fleet caught."
    assert "\u2014" not in words


# --------------------------------------------------------------------------------------------
# the check

def test_check_asks_after_the_high_end_batched_and_spaced():
    rows = [est_row(1, ts=NOW, hi=15), est_row(2, ts=NOW, hi=15, subject="the other fix"),
            est_row(3, agent="planner", ts=NOW, hi=60), est_row(4, ts=NOW, hi=15, conf=0.65)]
    state = E.fold(rows)
    assert E.plan_check(state, rows, NOW + 15 * 60)["ask"] == {}  # within the grace
    plan = E.plan_check(state, rows, NOW + 26 * 60)
    assert [e["id"] for e in plan["ask"]["builder"]] == ["E-1", "E-2"]  # E-4 is not sure enough
    assert "planner" not in plan["ask"] and plan["machines"]["builder"] == "m1"
    asked = rows + [{"type": "ask", "id": i, "ts": NOW + 26 * 60, "try": 1, "agent": "builder"}
                    for i in ("E-1", "E-2")]
    # no second message within the hour, and none while the answer is awaited
    assert E.plan_check(E.fold(asked), asked, NOW + 45 * 60)["ask"] == {}


def test_no_answer_then_2x_then_given_up_after_three():
    rows = [est_row(1, ts=NOW, hi=60)]
    t = NOW
    for k in (1, 2, 3):
        due = NOW + k * 3600 + E.GRACE_MIN_S
        plan = E.plan_check(E.fold(rows), rows, max(due, t + E.AGENT_SPACING_S))
        assert [e["id"] for e in plan["ask"].get("builder", [])] == ["E-1"], k
        t = max(due, t + E.AGENT_SPACING_S)
        rows += [{"type": "no-answer", "id": x["id"], "ts": t, "try": x["try"]}
                 for x in plan["no_answer"]]
        rows.append({"type": "ask", "id": "E-1", "ts": t, "try": k, "agent": "builder"})
    plan = E.plan_check(E.fold(rows), rows, t + E.ANSWER_WAIT_S)
    assert plan["no_answer"] == [{"id": "E-1", "try": 3}] and plan["give_up"] == ["E-1"]
    assert plan["ask"] == {}


def test_a_not_done_answer_restarts_the_clock():
    rows = [est_row(1, ts=NOW, hi=15),
            {"type": "ask", "id": "E-1", "ts": NOW + 1600, "try": 1, "agent": "builder"},
            {"type": "not-done", "id": "E-1", "ts": NOW + 1700, "new_high_min": 30}]
    state = E.fold(rows)
    assert state["E-1"]["tries"] == 0 and state["E-1"]["span_start"] == NOW + 1700
    assert E.plan_check(state, rows, NOW + 1700 + 25 * 60)["ask"] == {}
    late = NOW + 1700 + 41 * 60 + E.AGENT_SPACING_S
    assert E.plan_check(state, rows, late)["ask"]["builder"][0]["id"] == "E-1"


def test_ask_text_says_what_and_how_to_answer():
    rows = [est_row(1, ts=NOW - 3600, hi=15)]
    e = E.fold(rows)["E-1"]
    text = E.ask_text("builder", [e], NOW, OWNER, note="")
    assert "E-1: you told Sam \"the parser rebuild\" would take 10 to 15 minutes" in text
    assert "estimate_result(id=\"E-1\", done=true" in text and "wrong=true" in text
    assert "[quiet]" in text and "\u2014" not in text


def test_parse_finished_and_new_estimate():
    assert E.parse_finished("now", NOW) == NOW
    assert E.parse_finished("20 minutes ago", NOW) == NOW - 1200
    assert E.parse_finished("2:05 PM", NOW) == datetime(2026, 12, 10, 14, 5).timestamp()
    assert E.parse_finished("3 PM", NOW) == datetime(2026, 12, 9, 15, 0).timestamp()
    assert E.parse_finished("whenever", NOW) is None
    assert E.parse_new_estimate("another hour or two", NOW) == \
        {"low_min": 60.0, "high_min": 120.0, "due_ts": None}
    assert E.parse_new_estimate("by 5 PM", NOW)["due_ts"] == datetime(2026, 12, 10, 17, 0).timestamp()
    assert E.parse_new_estimate("soonish", NOW) is None


# --------------------------------------------------------------------------------------------
# fleet.py: the tools, the check on the clock, fleet messages, the prepare line

@pytest.fixture
def F(tmp_path, monkeypatch):
    monkeypatch.setattr(fleet, "ESTIMATES", tmp_path / "estimates.jsonl")
    monkeypatch.setattr(fleet, "_ble_hub", lambda: ("m1", None))
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: True)
    monkeypatch.setattr(fleet, "_owner_name_known", lambda: OWNER)
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {})
    monkeypatch.setattr(fleet, "_loop_gate_log", lambda row: None)
    return fleet


def test_estimate_result_done_not_done_wrong(F):
    E.add(F.ESTIMATES, [est_row(1, ts=NOW), est_row(2, ts=NOW), est_row(3, ts=NOW)])
    r = F._estimate_result_local("builder", "e-1", done=True, finished_at="20 minutes ago",
                                 now=NOW + 3600)
    assert r == {"ok": True, "id": "E-1", "recorded": "done"}
    assert F._estimate_result_local("planner", "E-2", done=True, now=NOW + 60)["ok"] is False
    r = F._estimate_result_local("builder", "E-2", done=False, new_estimate="30 minutes",
                                 why="tests were slow", now=NOW + 1800)
    assert r["recorded"] == "not-done"
    assert F._estimate_result_local("builder", "E-2", done=False, new_estimate="soonish",
                                    now=NOW)["ok"] is False
    assert F._estimate_result_local("builder", "E-3", wrong=True, why="a setting", now=NOW)["ok"]
    state = E.fold(E.read(F.ESTIMATES))
    assert state["E-1"]["status"] == "done" and state["E-1"]["finished_ts"] == NOW + 2400
    assert state["E-2"]["span_s"] == 1800 and state["E-3"]["status"] == "wrong"
    assert F._estimate_result_local("builder", "E-1", done=True, now=NOW)["kept"] is False


def test_the_check_tells_each_agent_once_and_records_it(F):
    E.add(F.ESTIMATES, [est_row(1, ts=NOW, hi=15), est_row(2, agent="planner", ts=NOW, hi=15,
                                                            machine="m2")])
    told = []

    def tell(agent, machine, text, kind):
        told.append((agent, machine, kind, text))
        return {"ok": agent == "builder", "why": "no session"}
    assert F._estimates_check(NOW + 60, tell=tell)["asked"] == {}
    out = F._estimates_check(NOW + 30 * 60, tell=tell)
    assert out["asked"] == {"builder": ["E-1"]} and out["failed"] == {"planner": "no session"}
    assert [t[:3] for t in told] == [("builder", "m1", "estimates-check"),
                                     ("planner", "m2", "estimates-check")]
    rows = E.read(F.ESTIMATES)
    assert [(r["type"], r["id"]) for r in rows if r["type"] == "ask"] == [("ask", "E-1")]
    told.clear()
    assert F._estimates_check(NOW + 31 * 60, tell=tell)["asked"] == {}  # builder waits; planner retried
    assert [t[0] for t in told] == ["planner"]
    assert F._estimates_check(NOW + 31 * 60, dry_run=True)["dry_run"] is True


def test_the_check_is_off_elsewhere_and_by_setting(F, monkeypatch):
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {"estimates": {"check": "off"}})
    assert F._estimates_check(NOW)["skipped"] == "estimates check is off"
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: False)
    assert F._estimates_check(NOW)["skipped"] == "not the operator's Mac"


def test_overdue_to_owner_is_off_by_default_and_once_a_day_when_on(F, monkeypatch):
    E.add(F.ESTIMATES, [est_row(1, ts=NOW, hi=15)])
    told = []
    tell = lambda a, m, t, k: told.append((a, k)) or {"ok": True}  # noqa: E731
    F._estimates_check(NOW + 30 * 60, tell=tell)
    assert ("operator", "estimates-overdue") not in told
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {"estimates": {"overdue_to_owner": "on"}})
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: {"persona": "operator", "machine": "m1"})
    F._estimates_check(NOW + 40 * 60, tell=tell)
    F._estimates_check(NOW + 50 * 60, tell=tell)
    assert told.count(("operator", "estimates-overdue")) == 1


def test_the_clock_keeps_one_recurring_check(F, tmp_path, monkeypatch):
    monkeypatch.setattr(fleet, "_clock_path", lambda: tmp_path / "clock.json")
    F._estimates_standing(NOW)
    F._estimates_standing(NOW + 1)
    C = F._clock_mod()
    have = C.entries(tmp_path / "clock.json", state="pending", kind="estimates-check")
    assert len(have) == 1 and have[0]["repeat"] == {"every_s": 300.0}
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: False)
    F._estimates_standing(NOW + 2)
    assert C.entries(tmp_path / "clock.json", state="pending", kind="estimates-check") == []


def test_fleet_message_estimates_are_marked_and_only_from_sessions(F):
    who = {"trust": "verified", "name": "planner", "session_id": "s7"}
    got = F._estimates_note_message(who, "builder", "I'll send you the table in about ten minutes.",
                                    NOW)
    assert got and got[0]["source"] == "fleet-message" and got[0]["to"] == "builder"
    assert F._estimates_note_message({"trust": "unverified", "claimed": "x"}, "builder",
                                     "Done in ten minutes.", NOW) == []
    assert F._estimates_note_message(who, "builder", "Thanks, got it.", NOW) == []


# E-2 (Dec 10): an order to the receiving agent in a fleet message was kept as the sender's estimate
ORDERS_TO_AGENT = [
    "(3) When the fleet sends you a QUOTED message, always answer it with round ready within a minute.",
    "Please reply within ten minutes.",
    "2. Send me the draft by 3 PM.",
    "When Casey is back, answer him within a minute.",
    "You should have the build done in about an hour.",
    "Can you finish the review in twenty minutes?",
    "Always answer a prepare message within a minute.",
]
OWN_WORK_TO_AGENT = [
    ("I'll send you the table in about ten minutes.", 10),
    ("The build should take about fifteen minutes.", 15),
    ("I'll have the fix pushed within an hour, then you can test.", 60),
    ("Deploy takes about five minutes.", 5),
]


@pytest.mark.parametrize("text", ORDERS_TO_AGENT)
def test_an_order_to_the_receiving_agent_is_not_an_estimate(text):
    assert E.detect(text, NOW, OWNER, audience="agent") == []


@pytest.mark.parametrize("text,mins", OWN_WORK_TO_AGENT)
def test_own_work_told_to_another_agent_still_counts(text, mins):
    got = E.detect(text, NOW, OWNER, audience="agent")
    assert len(got) == 1 and got[0]["high_min"] == mins


def test_the_reply_detector_is_unchanged_by_the_agent_rule():
    # a reply to the owner keeps its old reading (the agent rule applies only to fleet messages)
    assert E.detect("I'll have the fix pushed within an hour, then you can test.", NOW, OWNER)
    for text, mins in OWN_WORK_TO_AGENT:
        assert [g["high_min"] for g in E.detect(text, NOW, OWNER)] == [mins]


def test_fleet_message_order_to_the_receiver_is_not_kept(F):
    who = {"trust": "verified", "name": "planner", "session_id": "s7"}
    assert F._estimates_note_message(who, "builder", ORDERS_TO_AGENT[0], NOW) == []
    got = F._estimates_note_message(who, "builder", ORDERS_TO_AGENT[0] + " I'll check back in about "
                                    "twenty minutes.", NOW)
    assert [g["high_min"] for g in got] == [20]


def test_pending_line_goes_out_once(F):
    E.add(F.ESTIMATES, [{"type": "note", "agent": "builder", "ts": NOW, "line": "[estimates] x"}])
    assert F._estimates_pending_line("builder", "round-prepare") == "[estimates] x"
    assert F._estimates_pending_line("builder", "round-prepare") == ""
    assert F._estimates_pending_line("planner", "clear-start") == ""


def test_views_and_times(F):
    E.add(F.ESTIMATES, finished("builder", 5, 2.0) + [est_row(50, ts=NOW - 7200, hi=15)])
    v = F._estimates_view("overdue", now=NOW)
    assert [b["id"] for b in v["items"]] == ["E-50"] and v["items"][0]["overdue"]
    rec = F._estimates_view("record", "builder", now=NOW)["record"]
    assert rec["all"]["n"] == 5 and rec["all"]["median_ratio"] == 2.0
    recent = F._estimates_view("recent", now=NOW)["items"]
    assert len(recent) == 5 and recent[0]["ratio"] == 2.0
    assert F._estimates_view("summary", now=NOW)["line"].startswith("Estimates: 1 open")
    assert "error" in F._estimates_view("bogus", now=NOW)
    t = F._estimate_times("builder", local=True)
    assert t["multiply_by"] == {"build": 2.0, "all": 2.0} and len(t["open"]) == 1
