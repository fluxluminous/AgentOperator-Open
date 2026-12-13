"""Owner events, part A (Dec 12, 2026): [the owner's words, omitted]. Casey, about 6:15 PM: [the owner's words, omitted]


The Clara Hale case (.agent/handoff/cross-agent-settled-by-owner-prep-2026-12-12.md): he replied
to Clara on a chat himself; DeskBot closed its item, and the Taskmaster's to-do on her
was read to him again. Here DeskBot reports settled_by_owner, and code holds, notes and
messages once. Every clock is pinned; nothing reaches a session, a phone or another Mac."""
import json
import os
import stat
from datetime import datetime

import pytest

import fleet
import loopfeed
import loops
import ownerevents as O
import ownereventsrun as R

T = datetime(2026, 12, 12, 18, 0).timestamp()
REPORTER = {"trust": "verified", "session_id": "r1", "name": "DeskBot", "machine": "redmac"}
TASKMASTER = {"trust": "verified", "session_id": "t1", "name": "Taskmaster", "machine": "redmac"}
NAMES = [{"name": "Clara Hale", "kind": "person", "heard_as": ["Clara Hail"]},
         {"name": "Clara Lee", "kind": "person"}, {"name": "Taskmaster", "kind": "agent"}]
SETTLED = {"type": "settled_by_owner", "person": "Clara Hale", "channel": "chat",
           "when": "2026-12-09T15:29:45-07:00", "item": "wa-112356478718159-2026-12-07-l1",
           "about": "drop-in visit this week"}

TASKS = """# Open loops: Taskmaster

## Open

### L-39 To-do: Get back to Clara
- Waits on: Casey
- Since: 2026-12-06
- Closes when: he replied to her
- Person: Clara Hale
- Status: open

### L-40 Ask Clara Lee about the venue
- Waits on: Casey
- Since: 2026-12-10
- Question: Should I book Clara Lee's venue for Friday?
- Status: open

### L-41 Invoice for Clara Hale
- Waits on: Casey
- Since: 2026-12-11
- Question: Send Clara Hale the December invoice?
- Status: open

### L-42 Clara on her own
- Waits on: Casey
- Since: 2026-12-11
- Question: Did Clara say yes?
- Status: open

### L-43 My own note on Clara Hale
- Waits on: self
- Since: 2026-12-11
- Status: open

## Closed
"""

DESK = """# Open loops: DeskBot

## Open

### L-60 Message: Clara Hale asks about the evening
- Waits on: Casey
- Since: 2026-12-10
- Status: open

## Closed
"""


@pytest.fixture
def F(tmp_path, monkeypatch):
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
    monkeypatch.setattr(fleet, "_remote", lambda *a, **k: pytest.fail("never ssh"))
    monkeypatch.setattr(fleet, "_spawn_autowake", lambda sid, watch=False: None)

    class O_:
        pass
    o = O_()
    o.cfg = {}
    monkeypatch.setattr(fleet, "_fleet_config", lambda: o.cfg)
    folders = {}
    for n, text in (("Taskmaster", TASKS), ("DeskBot", DESK)):
        d = tmp_path / "agents" / n
        d.mkdir(parents=True)
        (d / "OPEN_LOOPS.md").write_text(text)
        folders[n] = d
    o.folders = folders
    monkeypatch.setattr(fleet, "_loops_agents",
                        lambda: [(n, str(folders[n]), []) for n in sorted(folders, key=str.casefold)])
    o.told, o.remote_notes, o.rollups = [], [], []
    o.bluemac = [{"ref": "OtherBot/L-5", "machine": "bluemac", "title": "Call Clara Hale back",
                 "waits_on": "Casey", "since": "2026-12-11"}]
    o.down = {}

    def rollup(waits_on):
        o.rollups.append(waits_on)
        rows = []
        for n, d in folders.items():
            for lp in loops.parse((d / "OPEN_LOOPS.md").read_text(), owner="Casey", me=n)["loops"]:
                if lp["status"] == "open" and loops.matches(lp, waits_on, "", "all"):
                    rows.append(fleet._loops_brief(lp, n))
        if waits_on == "owner" and "bluemac" not in o.down:
            rows += [dict(r) for r in o.bluemac]
        return {"loops": rows, **({"unreachable": dict(o.down)} if o.down else {})}

    def tell(agent, machine, text, wake=True, kind=""):
        o.told.append({"agent": agent, "machine": machine, "text": text, "kind": kind})
        return {"ok": True}

    def note(agent, machine, lid, text):
        if machine == "bluemac":  # the cross-Mac path: `fleet.py owner-event note` over ssh
            o.remote_notes.append((agent, lid, text))
            return {"ok": True}
        return fleet._owner_event_note(agent, machine, lid, text)
    monkeypatch.setattr(fleet, "_OWNER_EVENTS_IO", {
        "rollup": rollup, "tell": tell, "note": note, "names": lambda: NAMES, "clock": lambda: T})
    o.file = lambda n="Taskmaster": (folders[n] / "OPEN_LOOPS.md").read_text()
    o.log = lambda: [json.loads(x) for x in (tmp_path / R.LOG_NAME).read_text().splitlines()]
    o.tmp = tmp_path
    return o


def report(fields=SETTLED, who=REPORTER, now=T):
    return fleet._owner_event_report_local(who, dict(fields), now)


def feed(F, now):
    """The loop feed's own steps: the owner roll-up, the owner-event holds, then classify."""
    roll = fleet._OWNER_EVENTS_IO["rollup"]("owner")
    rows = fleet._owner_hold_rows(roll, now)
    return loopfeed.classify(rows, now=now, owner="Casey", fresh_days=30, review_gate="off")


def _r(ref):
    a, lid = ref.split("/")
    return f"{a}@{'bluemac' if a == 'OtherBot' else 'redmac'}/{lid}"


def _why(res, ref):
    return next(x for x in res["all"] if x["ref"] == _r(ref))["why"]


def _no_dash(t):
    assert "—" not in t and "–" not in t


def test_anna_margolis_holds_notes_and_messages_once(F):
    r = report()
    assert r["ok"] and r["id"] == "E-1" and r["person_id"] == "person:clara-hale"
    held = set(r["held"])
    assert held == {"redmac:Taskmaster/L-39", "redmac:Taskmaster/L-41", "bluemac:OtherBot/L-5"}
    how = {m["loop"]: m["how"] for m in r["matched"]}
    assert how["redmac:Taskmaster/L-39"] == "person-id"       # its Person line
    assert how["redmac:Taskmaster/L-41"] == "name-fallback"   # full name, no Person line
    # another Clara, a first name alone, the reporter's own loop and a loop on self: never
    for ref in ("Taskmaster/L-40", "Taskmaster/L-42", "Taskmaster/L-43", "DeskBot/L-60"):
        assert f"redmac:{ref}" not in how
    # one message per agent, listing its loops; nothing to the reporter
    assert sorted(t["agent"] for t in F.told) == ["OtherBot", "Taskmaster"]
    tm = next(t for t in F.told if t["agent"] == "Taskmaster")
    assert tm["kind"] == "owner-event" and "L-39" in tm["text"] and "L-41" in tm["text"]
    assert "Casey settled something himself with Clara Hale on a chat" in tm["text"]
    assert "reported by DeskBot" in tm["text"] and "loop_confirm" in tm["text"]
    assert "drop-in visit" in tm["text"]
    _no_dash(tm["text"])
    # a dated note on each local loop through loop_note's path; the bluemac one over the remote path
    text = F.file()
    assert text.count("owner-events: [owner event E-1] Casey settled something himself") == 2
    assert F.remote_notes and F.remote_notes[0][:2] == ("OtherBot", "L-5")
    # held out of his round and his counts, with the new reason; others stay
    res = feed(F, T + 60)
    assert _why(res, "Taskmaster/L-39") == "settled-by-owner"
    assert _why(res, "Taskmaster/L-41") == "settled-by-owner"
    assert _why(res, "OtherBot/L-5") == "settled-by-owner"
    assert _why(res, "Taskmaster/L-40") == ""
    assert res["excluded"]["settled-by-owner"] == 3
    assert _r("Taskmaster/L-39") not in [i["ref"] for i in res["items"]]
    h = next(x for x in res["held"] if x["ref"] == _r("Taskmaster/L-39"))
    assert h["reason"] == "settled-by-owner" and h["owner_event"]["event"] == "E-1"
    assert loopfeed.gate_counts(res)["held"]["settled-by-owner"] == 3
    g, why = loopfeed.audit_reason(next(x for x in res["all"] if x["ref"] == _r("Taskmaster/L-39")), now=T)
    assert g == "held" and "Clara Hale" in why
    # the log has the event, every match with its reason, the holds, notes and messages
    kinds = [x["event"] for x in F.log()]
    for k in ("event-reported", "match", "hold", "note", "told"):
        assert k in kinds
    assert all("text" not in x for x in F.log())


def test_a_second_identical_event_does_nothing(F):
    report()
    before = (len(F.told), F.file(), len(F.remote_notes))
    r = report()
    assert r["ok"] and r["duplicate"] and r["id"] == "E-1"
    assert (len(F.told), F.file(), len(F.remote_notes)) == before
    assert F.log()[-1]["event"] == "event-duplicate"
    assert fleet._owner_events_list_local(now=T + 5)["events"][0]["duplicates"] == 1


def test_loop_confirm_releases_its_hold(F):
    report()
    r = fleet._loop_confirm_local("L-39", "checked DeskBot: he replied Dec 9, a new question remains",
                                  TASKMASTER)
    assert r["ok"]
    res = feed(F, T + 120)
    assert _why(res, "Taskmaster/L-39") == "to-do"        # back where a to-do goes, at once
    assert _why(res, "Taskmaster/L-41") == "settled-by-owner"
    ev = [x for x in F.log() if x["event"].startswith("hold-")]
    assert [(x["event"], x["loop"]) for x in ev] == [("hold-released-confirm", "redmac:Taskmaster/L-39")]


def test_close_releases_and_twelve_hours_time_out(F):
    report()
    text = F.file().replace("- Person: Clara Hale\n- Status: open", "- Person: Clara Hale\n- Status: closed 2026-12-12 by Taskmaster")
    (F.folders["Taskmaster"] / "OPEN_LOOPS.md").write_text(text)
    R.run_pass(fleet._oe_io(), T + 600)
    states = {x["loop"]: x["event"] for x in F.log() if x["event"].startswith("hold-")}
    assert states == {"redmac:Taskmaster/L-39": "hold-released-close"}
    # the rest run out after 12 hours, logged as unanswered by their agents
    R.run_pass(fleet._oe_io(), T + 12 * 3600 + 1)
    out = [x for x in F.log() if x["event"] == "hold-timed-out"]
    assert {x["loop"] for x in out} == {"redmac:Taskmaster/L-41", "bluemac:OtherBot/L-5"}
    assert all("unanswered by" in x["why"] for x in out)
    res = feed(F, T + 12 * 3600 + 2)
    assert _why(res, "Taskmaster/L-41") == "" and _why(res, "OtherBot/L-5") == ""
    # never released twice, never held again by the same event
    told = len(F.told)
    R.run_pass(fleet._oe_io(), T + 13 * 3600)
    assert len(F.told) == told and len([x for x in F.log() if x["event"].startswith("hold-")]) == 3


def test_an_unreachable_mac_is_not_released_as_closed(F):
    report()
    F.down = {"bluemac": "timeout"}
    R.run_pass(fleet._oe_io(), T + 600)
    assert not [x for x in F.log() if x["event"].startswith("hold-")]


def test_late_match_a_loop_that_appears_later_is_held_once(F):
    report()
    told = len(F.told)
    add = ("### L-44 Gift for Clara Hale\n- Waits on: Casey\n- Since: 2026-12-12\n"
           "- Question: Buy Clara Hale the thank-you gift?\n- Status: open\n\n## Closed\n")
    (F.folders["Taskmaster"] / "OPEN_LOOPS.md").write_text(F.file().replace("## Closed\n", add))
    res = feed(F, T + 3600)                                  # the feed's own read runs the pass
    assert _why(res, "Taskmaster/L-44") == "settled-by-owner"
    assert len(F.told) == told + 1 and "L-44" in F.told[-1]["text"] and "L-39" not in F.told[-1]["text"]
    feed(F, T + 3700)
    feed(F, T + 3800)
    assert len(F.told) == told + 1
    late = [x for x in F.log() if x["event"] == "match" and x.get("late")]
    assert [x["loop"] for x in late] == ["redmac:Taskmaster/L-44"]


def test_refusals_privacy_and_file_modes(F):
    assert report(who={"trust": "unverified", "claimed": "x"})["refused"] == "no_session"
    assert "channel" in report(dict(SETTLED, channel="fax"))["why"]
    assert "12 words" in report(dict(SETTLED, about=" ".join(["word"] * 13)))["why"]
    assert "name only" in report(dict(SETTLED, person="anna@example.com"))["why"]
    long = "sure, come by Wednesday " + "and bring the plans " * 20
    r = report(dict(SETTLED, quote=long))
    assert r["ok"] and "quote" not in r                     # on by default (his yes, Dec 12)
    con = R._db(fleet._oe_io())
    q = con.execute("SELECT quote FROM events").fetchone()[0]
    con.close()
    assert q.startswith("sure, come by Wednesday") and len(q) <= O.QUOTE_MAX and q.endswith("...")
    assert "He wrote: \"sure, come by Wednesday" in F.told[0]["text"]
    assert "He wrote:" in F.file()
    for name in (R.DB_NAME, R.LOG_NAME):
        assert stat.S_IMODE(os.stat(F.tmp / name).st_mode) == 0o600
    assert all("sure, come by" not in json.dumps(x) for x in F.log())   # never in the log
    F.cfg = {"owner_events": {"allow_quote": False}}
    r = report(dict(SETTLED, item="other-item", quote="sure"))
    assert r["quote"].startswith("dropped")


def test_matching_rules_are_narrow():
    w = O.resolve("Clara Hale", NAMES)
    assert w["id"] == "person:clara-hale" and w["listed"]
    assert O.resolve("Clara Hail", NAMES)["id"] == "person:clara-hale"   # a heard_as form
    assert O.resolve("Clara", NAMES)["id"] == ""                              # never a first name
    assert O.resolve("Zoe Quinn", NAMES)["id"] == "person:zoe-quinn"         # unlisted full name
    assert O.match_row({"title": "Reply to Clara"}, w, "", NAMES) == ("", "")
    assert O.match_row({"title": "Ask Clara Lee"}, w, "", NAMES) == ("", "")
    # a loop with keys matches by its keys only
    assert O.match_row({"title": "Clara Hale visit", "person": "Clara Lee"}, w, "", NAMES) == ("", "")
    assert O.match_row({"title": "x", "thread": "wa-1"}, w, "wa-1", NAMES)[0] == "thread-id"
    assert O.match_row({"title": "x", "person": "person:clara-hale"}, w, "", NAMES)[0] == "person-id"


def test_person_and_thread_lines_parse_and_reach_the_rollup_row():
    lp = loops.parse(TASKS.replace("- Person: Clara Hale", "- Person: Clara Hale\n- Thread: wa-1"),
                     owner="Casey")["loops"][0]
    assert lp["person"] == "Clara Hale" and lp["thread"] == "wa-1" and lp["problems"] == []
    row = fleet._loops_brief(lp, "Taskmaster")
    assert row["person"] == "Clara Hale" and row["thread"] == "wa-1"


def test_the_daily_nudge_never_repeats_the_event_message(F, monkeypatch):
    monkeypatch.setattr(fleet, "LOOP_GATE_STATE", F.tmp / "loop-gate-state.json")
    monkeypatch.setattr(fleet, "_loops_audit", lambda *a, **k: {})
    report()
    res = feed(F, T + 60)
    res["owner"] = "Casey"
    sent = []
    cfg = dict(fleet._loops_cfg(), nudge="on")
    fleet._loops_gate_pass(res, {}, T + 60, cfg, tell=lambda *a, **k: sent.append(a) or {"ok": True})
    assert not any("settled" in str(a) for a in sent)
