"""Loop freshness enforced in code (F-051) and "No longer relevant" (Casey, Dec 6, 2026, about 10:30 PM:
[the owner's words, omitted]
).

The real failure is the fixture: TideOS L-10 (the iPad, waits on him since Nov 19, no notes) was read
to him while its L-20 got five dated notes that day about the same iPad (its title here shares
more than the one word "iPad" since Dec 9: one shared word is never the same subject), ending in an Asana task for
someone else; L-14 and L-32 were "parked by Casey until ..." with no Deferred until date. Dates are
relative to today so the fixture never ages.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_loop_freshness.py -q
"""
import json
import sys
import time
from datetime import date, timedelta
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402
import loopfeed as F  # noqa: E402
import loops  # noqa: E402

T = date.today()


def d(n):
    return (T - timedelta(days=n)).isoformat()


TIDEOS = f"""# Open loops: TideOS

## Open

### L-10 Wren's iPad: unlock and tap Trust, then install
- Waits on: Casey
- Since: {d(17)}
- Closes when: the app is on the iPad
- Question: Can you unlock Wren's iPad and tap Trust so I can install the build?
- Status: open

### L-14 Pick the launch video music
- Waits on: Casey
- Since: {d(10)}
- Closes when: he picks a track
- Question: Which track for the launch video?
- Status: open
- Notes:
  - {d(2)} TideOS: parked by Casey until after the trip

### L-32 Choose the booth layout
- Waits on: Casey
- Since: {d(9)}
- Closes when: he picks A or B
- Question: Booth layout A or B?
- Status: open
- Notes:
  - {d(1)} TideOS: Casey said wait until after the expo call

### L-40 Approve the newsletter copy
- Waits on: Casey
- Since: {d(1)}
- Closes when: he approves
- Question: Is the newsletter copy good to go?
- Status: open

### L-41 Renew the domain
- Waits on: Casey
- Since: {d(20)}
- Closes when: he says renew or let it lapse
- Question: Renew tideos.app for another year?
- Status: open

## Closed

### L-20 Wren's iPad hand-off: unlock it and tap Trust for the demo
- Waits on: Casey
- Since: {d(3)}
- Closes when: someone has the iPad set up
- Status: closed {d(0)} by TideOS
- Notes:
  - {d(0)} TideOS: Casey looked at the iPad with me
  - {d(0)} TideOS: the iPad needs the build reinstalled
  - {d(0)} TideOS: Casey decided Nora does the iPad setup
  - {d(0)} TideOS: made the Asana task for the iPad setup
  - {d(0)} TideOS: Asana task assigned to Nora; off his plate
"""


def by_id(p):
    return {lp["id"]: lp for lp in p["loops"]}


# ------------------------------------------------------------------ the facts (pure)

def test_tideos_facts_l10_is_covered_by_the_newer_ipad_loop():
    facts = loops.freshness_facts(loops.parse(TIDEOS, owner="Casey")["loops"], today=T.isoformat())
    f10 = facts["L-10"]
    assert f10["touched"] == d(17) and not f10["parked"]
    assert f10["covered_by"]["id"] == "L-20" and f10["covered_by"]["words"] == ["ipad", "tap", "trust", "unlock"]
    assert f10["covered_by"]["status"] == "closed" and f10["covered_by"]["on"] == d(0)
    assert facts["L-14"]["parked"] and facts["L-14"]["parked_on"] == d(2)
    assert facts["L-32"]["parked"]  # "said wait until after"
    assert not facts["L-40"]["parked"] and facts["L-40"]["covered_by"] is None
    assert facts["L-41"]["touched"] == d(20)


def test_a_real_deferred_date_or_a_later_note_is_not_parked():
    text = TIDEOS.replace(f"- Closes when: he picks a track\n",
                          f"- Closes when: he picks a track\n- Deferred until: {(T + timedelta(days=5)).isoformat()} (by Casey, {d(2)}; the trip)\n")
    assert not loops.freshness_facts(loops.parse(text)["loops"], today=T.isoformat())["L-14"]["parked"]
    text = TIDEOS.replace(f"  - {d(2)} TideOS: parked by Casey until after the trip\n",
                          f"  - {d(2)} TideOS: parked by Casey until after the trip\n  - {d(1)} TideOS: resumed, he is back\n")
    assert not loops.freshness_facts(loops.parse(text)["loops"], today=T.isoformat())["L-14"]["parked"]


def test_a_confirmation_after_the_parking_note_clears_it():
    text = TIDEOS.replace("- Question: Which track for the launch video?\n",
                          f"- Question: Which track for the launch video?\n- Confirmed: {d(0)} (by TideOS; checked: notes)\n")
    f = loops.freshness_facts(loops.parse(text)["loops"], today=T.isoformat())["L-14"]
    assert not f["parked"] and f["confirmed"] == d(0)


def test_subject_words_drop_common_words():
    assert loops.subject_words("Wren's iPad: unlock and tap Trust, then install") == \
        {"wren", "ipad", "unlock", "tap", "trust"}  # install: a generic work word (Dec 7)
    assert loops.subject_marks("Wren's iPad: unlock and tap Trust, then install") == \
        {"wren": False, "ipad": True, "unlock": False, "tap": False, "trust": True}
    assert loops.subject_marks("Unanswered: Should the bridge use BLE only, or WiFi too?") == \
        {"bridge": False, "too": False}
    assert loops.subject_marks("Flash f71697e1 on both Mosaics, ask Casey", ignore=("Casey",)) == \
        {"flash": False, "f71697e1": True, "both": False, "mosaic": True}


def test_set_confirmed_adds_then_replaces_one_line_only():
    v = loops.confirm_value("TideOS", d(0), "my notes and the Asana board")
    once = loops.set_confirmed(TIDEOS, "L-41", v)
    assert once.count("- Confirmed: ") == 1
    assert f"- Confirmed: {d(0)} (by TideOS; checked: my notes and the Asana board)" in once
    twice = loops.set_confirmed(once, "L-41", loops.confirm_value("TideOS", d(0), "again"))
    assert twice.count("- Confirmed: ") == 1 and "checked: again" in twice
    assert len(twice.splitlines()) == len(TIDEOS.splitlines()) + 1
    with pytest.raises(ValueError):
        loops.confirm_value("TideOS", d(0), "")
    with pytest.raises(ValueError):
        loops.set_confirmed(TIDEOS, "L-20", v)  # closed


# ------------------------------------------------------------------ the gate (classify)

@pytest.fixture()
def fl(tmp_path, monkeypatch):
    dd = tmp_path / "fleet"
    dd.mkdir()
    for name, path in {"FLEET_DIR": dd, "STATUS_LOG": dd / "status.jsonl",
                       "PERSONAS": dd / "personas.json", "LINEAGE": dd / "lineage.json",
                       "MESSAGES_LOG": dd / "messages.jsonl", "HOSTS": dd / "hosts.json",
                       "LOOP_NOTE_LOCKS": dd / "locks", "INBOX_DIR": dd / "inbox",
                       "LOOP_GATE_STATE": dd / "loop-gate-state.json",
                       "LOOP_GATE_LOG": dd / "loop-gate.jsonl",
                       "LOOP_DISMISSED": dd / "loop-dismissed.json",
                       "LOOP_ANSWERS": dd / "loop-answers.json"}.items():
        monkeypatch.setattr(fleet, name, path)
    monkeypatch.setattr(fleet, "_this_machine", lambda: "testmac")
    monkeypatch.setattr(fleet, "_hosts", lambda: {})
    monkeypatch.setattr(fleet, "_spawn_autowake", lambda sid, watch=False: None)
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {})
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    f = tmp_path / "TideOS"
    f.mkdir()
    (f / "OPEN_LOOPS.md").write_text(TIDEOS)
    (dd / "personas.json").write_text(json.dumps({"flow-sid": {"name": "TideOS", "cwd": str(f)}}))
    fleet._flow = f
    return fleet


def feed(fl, dismissed=None):
    roll = fl._loops_rollup_local("owner", "", None, "all")
    rows = roll["loops"]
    return F.classify(rows, [], [], {}, time.time(), dismissed=dismissed or {}), rows


def test_tideos_l10_is_held_and_not_offered_l40_and_stale_l41_are(fl):
    res, _ = feed(fl)
    offered = [i["id"] for i in res["items"]]
    # Age never hides a loop (Casey, Dec 10, 2026): stale L-41 (20 days, nothing dated) is offered,
    # marked recheck, first (open more than 14 days: one step up); until Dec 10 it was held.
    assert offered == ["L-41", "L-40"]
    l41 = res["items"][0]
    # The feed counts ages from the loop day (starts at 4 AM): before 4 AM that is yesterday.
    early = (T - loops.loop_day()).days
    assert l41["recheck"]["reason"] == "stale" and l41["age_days"] >= 20 - early and "old" not in l41
    held = {h["id"]: h for h in res["held"]}
    assert held["L-10"]["reason"] == "covered" and held["L-10"]["covered_by"]["id"] == "L-20"
    assert held["L-14"]["reason"] == "parked" and held["L-32"]["reason"] == "parked"
    assert held["L-41"]["reason"] == "stale" and held["L-41"]["shown"] is True  # its agent still asked
    assert res["excluded"] == {"covered": 1, "parked": 2}
    assert F.gate_counts(res) == {"offered": 2, "held": {"parked": 2, "covered": 1},
                                  "dismissed": 0, "recheck": 1}
    row = next(r for r in res["all"] if r["id"] == "L-10")  # still listed, marked held
    assert row["why"] == "covered" and row["held"]["reason"] == "covered"


def test_the_agent_is_asked_once_a_day_not_owner(fl):
    told = []

    def tell(agent, machine, text, wake=True, kind=""):
        told.append((agent, machine, text, wake))
        return {"ok": True}
    res, _ = feed(fl)
    res.update(owner="Casey")
    cfg = fl._loops_cfg()
    ev = fl._loops_gate_pass(res, {}, time.time(), cfg, tell=tell)
    assert len(told) == 1 and told[0][0] == "TideOS" and told[0][3] is True
    text = told[0][2]
    for lid in ("L-10", "L-14", "L-32", "L-41"):
        assert lid in text
    assert "loop_confirm" in text and "L-20" in text and "Deferred until" in text
    assert "L-40" not in text
    nudge = next(e for e in ev if e["event"] == "loop-nudge")
    assert sorted(nudge["ids"]) == ["L-10", "L-14", "L-32", "L-41"]
    assert any(e["event"] == "loop-gate" for e in ev)
    # the same day: nothing again
    told.clear()
    ev = fl._loops_gate_pass(res, {}, time.time() + 60, cfg, tell=tell)
    assert told == [] and not any(e["event"] == "loop-nudge" for e in ev)
    logged = [json.loads(x)["event"] for x in fl.LOOP_GATE_LOG.read_text().splitlines()]
    assert logged.count("loop-nudge") == 1


def test_a_confirmed_loop_is_offered_again_and_counted(fl):
    res, _ = feed(fl)
    fl._loops_gate_pass(res, {}, time.time(), fl._loops_cfg(), tell=lambda *a, **k: {"ok": True})
    me = {"trust": "verified", "session_id": "flow-sid", "name": "TideOS", "machine": "testmac"}
    r = fl._loop_confirm_local("L-41", "my notes, the registrar, the ask ledger", me)
    assert r["ok"] and r["line"].startswith(f"Confirmed: {T.isoformat()} (by TideOS; checked:")
    assert "- Confirmed: " in (fl._flow / "OPEN_LOOPS.md").read_text()
    res2, _ = feed(fl)
    assert sorted(i["id"] for i in res2["items"]) == ["L-40", "L-41"]
    ev = fl._loops_gate_pass(res2, {}, time.time() + 60, fl._loops_cfg(),
                             tell=lambda *a, **k: {"ok": True})
    assert any(e["event"] == "loop-nudge-confirmed" and e["id"] == "L-41" for e in ev)
    # closing L-10 by hand: counted as closed after the nudge
    text = (fl._flow / "OPEN_LOOPS.md").read_text().replace(
        "### L-10 Wren's iPad: unlock and tap Trust, then install\n- Waits on: Casey",
        "### L-10 Wren's iPad: unlock and tap Trust, then install\n- Waits on: Nora")
    (fl._flow / "OPEN_LOOPS.md").write_text(text)
    res3, _ = feed(fl)
    ev = fl._loops_gate_pass(res3, {}, time.time() + 120, fl._loops_cfg(),
                             tell=lambda *a, **k: {"ok": True})
    assert any(e["event"] == "loop-nudge-closed" and e["id"] == "L-10" for e in ev)


def test_loop_confirm_only_by_the_agent_and_only_for_loops_on_him(fl):
    me = {"trust": "verified", "session_id": "flow-sid", "name": "TideOS", "machine": "testmac"}
    assert not fl._loop_confirm_local("L-41", "notes", {"trust": "unverified", "claimed": "TideOS"})["ok"]
    before = (fl._flow / "OPEN_LOOPS.md").read_text()
    text = before.replace("### L-41 Renew the domain\n- Waits on: Casey", "### L-41 Renew the domain\n- Waits on: self")
    (fl._flow / "OPEN_LOOPS.md").write_text(text)
    r = fl._loop_confirm_local("L-41", "notes", me)
    assert not r["ok"] and "does not wait on Casey" in r["error"]
    assert not fl._loop_confirm_local("L-20", "notes", me)["ok"]  # closed
    assert not fl._loop_confirm_local("L-41", "", me)["ok"]  # say what you checked


# ------------------------------------------------------------------ "No longer relevant"

def test_dismissed_is_out_and_a_rewritten_question_returns(fl):
    res, rows = feed(fl)
    l40 = next(i for i in res["items"] if i["id"] == "L-40")
    store = F.record_dismiss({}, {"ref": l40["ref"], "sig": l40["sig"], "id": "L-40", "agent": "TideOS",
                                  "machine": "testmac"}, time.time())
    res2, _ = feed(fl, store)
    # stale L-41 stays (age never hides a loop, Dec 10); the dismissed L-40 is out
    assert [i["id"] for i in res2["items"]] == ["L-41"] and res2["excluded"]["dismissed"] == 1
    text = (fl._flow / "OPEN_LOOPS.md").read_text().replace(
        "Is the newsletter copy good to go?", "Is the December newsletter copy good to go?")
    (fl._flow / "OPEN_LOOPS.md").write_text(text)
    res3, _ = feed(fl, store)
    assert [i["id"] for i in res3["items"]] == ["L-41", "L-40"]


def test_dismissal_followed_up_after_30_minutes(fl):
    told = []

    def tell(agent, machine, text, wake=True, kind=""):
        told.append(text)
        return {"ok": True}
    res, _ = feed(fl)
    l40 = next(i for i in res["items"] if i["id"] == "L-40")
    now = time.time()
    store = F.record_dismiss({}, {"ref": l40["ref"], "sig": l40["sig"], "id": "L-40", "agent": "TideOS",
                                  "machine": "testmac", "delivered": True}, now - 31 * 60)
    store = F.record_dismiss(store, {"ref": "TideOS@testmac/L-99", "sig": "x", "id": "L-99",
                                     "agent": "TideOS", "machine": "testmac", "delivered": False}, now - 40 * 60)
    res, _ = feed(fl, store)
    res.update(owner="Casey")
    ev = fl._loops_gate_pass(res, store, now, dict(fl._loops_cfg(), nudge_agents_per_pass=0), tell=tell)
    names = [e["event"] for e in ev]
    assert "loop-dismiss-ignored" in names and "loop-dismiss-honored" in names
    assert "loop-dismiss-delivered" in names  # the undelivered one went through the fleet
    assert any(t.startswith("[loop L-99] No longer relevant (Casey, ") for t in told)
    assert any(t.startswith("Reminder: Casey said your loop L-40 is no longer relevant") for t in told)
    told.clear()
    ev = fl._loops_gate_pass(res, store, now + 600, dict(fl._loops_cfg(), nudge_agents_per_pass=0), tell=tell)
    assert told == [] and not any(e["event"].startswith("loop-dismiss") for e in ev)  # once only


def test_the_texts_are_the_approved_ones():
    assert F.dismiss_text("L-10", "Casey", "10:31 PM") == (
        "[loop L-10] No longer relevant (Casey, 10:31 PM). Close this loop, or correct who it waits on. "
        "Then recheck every other loop of yours that waits on Casey: close what is done, delegated or "
        "answered, and put a Deferred until date on what is parked.")
    # the page writes the same words (voice/web/loopdismiss.js dismissText)
    js = (Path(__file__).resolve().parents[2] / "voice" / "web" / "loopdismiss.js").read_text()
    assert "Close this loop, or correct who it waits on. ` +" in js
    assert "close what is done, delegated or answered, and put a Deferred until date on what is parked." in js


# ------------------------------------------------------------------ ZestFX's three faults (Dec 6, 2026, night)

ZESTFX = f"""# Open loops: ZestFX

## Open

### L-3 Mosaic budget for the January run
- Waits on: Casey
- Since: {d(1)}
- Closes when: he sets the number
- Question: How much can the January Mosaic run spend?
- Status: open

### L-5 WiFi control from the phone app
- Waits on: Casey
- Since: {d(1)}
- Closes when: he says yes or no
- Question: Should the phone app control the lights over WiFi?
- Status: open

### L-8 Pick the stencil vendor
- Waits on: Casey
- Since: {d(9)}
- Closes when: he picks one
- Question: Which stencil vendor?
- Confirmed: {d(0)} (by ZestFX; checked: my notes, the ask ledger)
- Status: open

### L-15 Ship the demo units
- Waits on: Casey
- Since: {d(9)}
- Closes when: he says ship
- Question: Ship the demo units this week?
Confirmed: {d(0)} (by ZestFX; checked: Asana and my handoff)
- Status: open

### L-19 Flower budget: how much to spend
- Waits on: Casey
- Since: {d(1)}
- Closes when: he sets the number
- Question: What is the Flower budget?
- Status: open
- Notes:
  - {d(0)} ZestFX: priced the parts

### L-67 Unanswered: Should the bridge use BLE only, or WiFi too?
- Waits on: Casey
- Since: {d(0)}
- Closes when: he answers
- Question: Should the bridge use BLE only, or WiFi too?
- Status: open
"""


def test_handwritten_confirmed_lines_count_with_or_without_the_dash():
    lps = by_id(loops.parse(ZESTFX, owner="Casey"))
    assert lps["L-8"]["confirmed"] == d(0) and lps["L-15"]["confirmed"] == d(0)
    for form in (f"- Confirmed: {d(0)} (by ZestFX; checked: notes)", f"Confirmed: {d(0)} (by ZestFX; checked: notes)",
                 f"* **Confirmed:** {d(0)} (by ZestFX; checked: notes)"):
        text = ZESTFX.replace("- Question: Which stencil vendor?\n", f"- Question: Which stencil vendor?\n{form}\n") \
            .replace(f"- Confirmed: {d(0)} (by ZestFX; checked: my notes, the ask ledger)\n", "")
        assert by_id(loops.parse(text))["L-8"]["confirmed"] == d(0), form
    facts = loops.freshness_facts(loops.parse(ZESTFX)["loops"], today=T.isoformat())
    res = F.classify([{"ref": f"ZestFX@m/{i}", "machine": "m", "title": "t", "waits_on": "Casey", "fresh": facts[i]}
                      for i in ("L-8", "L-15")], now=time.time())
    assert sorted(i["id"] for i in res["items"]) == ["L-15", "L-8"]


def test_loop_confirm_writes_the_documented_line_just_before_status():
    v = loops.confirm_value("ZestFX", d(0), "my notes")
    out = loops.set_confirmed(ZESTFX, "L-3", v)
    block = out.split("### L-3 ")[1].split("###")[0].splitlines()
    assert block[-3:-1] == [f"- Confirmed: {d(0)} (by ZestFX; checked: my notes)", "- Status: open"]
    assert "`- Confirmed: YYYY-MM-DD (by <your name>; checked: <what you checked>)`" in loops.block("Casey")
    assert "just before `Status:`" in loops.block("Casey")


def test_the_subject_rule_needs_real_overlap():
    facts = loops.freshness_facts(loops.parse(ZESTFX, owner="Casey")["loops"], today=T.isoformat(),
                                  ignore=("Casey", "ZestFX"))
    assert facts["L-3"]["covered_by"] is None  # Mosaic budget vs Flower budget: "budget" is a generic word
    assert facts["L-5"]["covered_by"] is None  # WiFi control vs the bridge's BLE or WiFi: a transport, not a subject
    # one shared name is never enough (Dec 9: before, one name or identifier was)
    flow = TIDEOS.replace("### L-20 Wren's iPad hand-off: unlock it and tap Trust for the demo",
                          "### L-20 iPad installs from the Air need Casey's Apple signing setup there")
    f10 = loops.freshness_facts(loops.parse(flow, owner="Casey")["loops"], today=T.isoformat(),
                                ignore=("Casey", "TideOS"))["L-10"]
    assert f10["covered_by"] is None
    # two ordinary shared words are enough; one ordinary word is not
    two = "### L-1 Order the walnut frames\n- Waits on: Casey\n- Since: 2026-11-01\n- Status: open\n\n" \
          f"### L-2 Walnut frames arrived cracked\n- Waits on: Casey\n- Since: {d(0)}\n- Status: open\n\n" \
          f"### L-6 Gallery lighting\n- Waits on: Casey\n- Since: {d(0)}\n- Status: open\n"
    ff = loops.freshness_facts(loops.parse("## Open\n" + two)["loops"], today=T.isoformat())
    assert ff["L-1"]["covered_by"]["id"] == "L-2" and ff["L-1"]["covered_by"]["words"] == ["frame", "walnut"]
    # an identifier alone is one word too (Dec 9: ZestFX's "mini1 card" and "Mini1 products" are two subjects)
    ids = f"## Open\n### L-1 Review PR-482 copy\n- Waits on: Casey\n- Since: 2026-11-01\n- Status: open\n\n" \
          f"### L-2 PR-482 merged, check the site\n- Waits on: Casey\n- Since: {d(0)}\n- Status: open\n"
    assert loops.freshness_facts(loops.parse(ids)["loops"], today=T.isoformat())["L-1"]["covered_by"] is None


def test_a_subject_hold_names_the_other_loop_and_a_confirmation_releases_it():
    flow = TIDEOS
    facts = loops.freshness_facts(loops.parse(flow)["loops"], today=T.isoformat(), ignore=("Casey", "TideOS"))
    row = {"ref": "TideOS@m/L-10", "machine": "m", "title": "Wren's iPad: unlock and tap Trust, then install",
           "waits_on": "Casey", "fresh": facts["L-10"]}
    res = F.classify([row], now=time.time())
    assert res["held"][0]["reason"] == "covered"
    text = F.nudge_text(res["held"], "Casey")
    assert "L-20" in text and "iPad hand-off: unlock it" in text and "ipad" in text
    assert "loop_confirm" in text and "different subjects" in text
    # confirmed today: the subject rule does not hold it again within the freshness window
    confirmed = flow.replace("- Question: Can you unlock Wren's iPad and tap Trust so I can install the build?\n",
                             "- Question: Can you unlock Wren's iPad and tap Trust so I can install the build?\n"
                             f"- Confirmed: {d(0)} (by TideOS; checked: they are different iPads)\n")
    f2 = loops.freshness_facts(loops.parse(confirmed)["loops"], today=T.isoformat(), ignore=("Casey", "TideOS"))
    assert F.held_reason(dict(row, fresh=f2["L-10"]), [], T.isoformat()) == ("", {})
    later = dict(f2["L-10"], covered_by=dict(f2["L-10"]["covered_by"] or {"id": "L-20", "status": "open", "words": ["ipad"]},
                                             on=(T + timedelta(days=1)).isoformat()))
    assert F.held_reason(dict(row, fresh=later), [], (T + timedelta(days=1)).isoformat()) == ("", {})


def test_loop_confirm_works_on_a_mac_with_no_owner_name_set(fl, monkeypatch):
    """ZestFX on bluemac: `- Waits on: Casey`, no owner name configured on that Mac."""
    monkeypatch.delenv("FLEET_OWNER_NAME", raising=False)
    monkeypatch.setattr(fl, "_owner_name", lambda: "")
    monkeypatch.setattr(fl, "OWNER_SEEN", fl.FLEET_DIR / "owner-seen.json")
    me = {"trust": "verified", "session_id": "flow-sid", "name": "TideOS", "machine": "testmac"}
    r = fl._loop_confirm_local("L-41", "my notes, the registrar", me)
    assert r["ok"], r
    # still refused for a loop on itself, or on another agent of this Mac
    reg = json.loads(fl.PERSONAS.read_text())
    reg["other-sid"] = {"name": "DemoBot", "cwd": "/tmp"}
    fl.PERSONAS.write_text(json.dumps(reg))
    text = (fl._flow / "OPEN_LOOPS.md").read_text()
    (fl._flow / "OPEN_LOOPS.md").write_text(
        text.replace("### L-40 Approve the newsletter copy\n- Waits on: Casey", "### L-40 Approve the newsletter copy\n- Waits on: DemoBot")
            .replace("### L-14 Pick the launch video music\n- Waits on: Casey", "### L-14 Pick the launch video music\n- Waits on: self"))
    assert not fl._loop_confirm_local("L-40", "notes", me)["ok"]
    assert not fl._loop_confirm_local("L-14", "notes", me)["ok"]
    # the owner's name the roll-up passed this Mac (--owner) is remembered and used
    fl._owner_seen_note("Casey")
    (fl._flow / "OPEN_LOOPS.md").write_text(
        (fl._flow / "OPEN_LOOPS.md").read_text().replace("### L-32 Choose the booth layout\n- Waits on: Casey",
                                                        "### L-32 Choose the booth layout\n- Waits on: Nora"))
    assert fl._owner_name_known() == "Casey"
    r = fl._loop_confirm_local("L-32", "notes", me)
    assert not r["ok"] and "does not wait on Casey" in r["error"]


def test_a_row_from_older_fleet_code_is_never_held():
    row = {"ref": "Old@m/L-1", "machine": "m", "title": "x", "waits_on": "Casey", "since": "2020-01-01"}
    res = F.classify([row], now=time.time())
    assert [i["id"] for i in res["items"]] == ["L-1"] and res["held"] == []


def test_loop_confirm_refuses_a_loop_with_two_question_lines(fl):
    # Dec 7 (FitBot L-22): one Question line per loop; the agent is told to keep one.
    me = {"trust": "verified", "session_id": "flow-sid", "name": "TideOS", "machine": "testmac"}
    p = fl._flow / "OPEN_LOOPS.md"
    p.write_text(p.read_text().replace("- Question: Renew tideos.app for another year?\n",
                                       "- Question: Renew tideos.app for another year?\n"
                                       "- Question: Or move it to the new registrar?\n"))
    r = fl._loop_confirm_local("L-41", "my notes", me)
    assert not r["ok"] and "L-41 has 2 Question: lines; keep one" in r["error"]
    assert "Confirmed:" not in p.read_text()
    view = next(x for x in fl._agent_loops_local("TideOS", False, "Casey")["loops"] if x["id"] == "L-41")
    assert view["problems"] and "keep one" in view["problems"][0]
