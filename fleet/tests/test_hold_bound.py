"""The freshness gate's hold is bounded (Dec 8, 2026, about 2:15 AM).

Casey's Lightning round was empty while loops waited on him. Two of them were housekit's L-1 and
L-3 on graymac: held as stale (F-051) since Dec 4 and Dec 6, housekit asked to recheck them at
12:26 AM on Dec 7 and again at 12:31 AM on Dec 8, never answering, so they were held for good. Now
a held loop whose agent was first asked HOLD_MAX_HOURS ago and has not fixed or closed it is
offered with its stored question. The clock is pinned to the night's times (never the wall clock).

Dec 10, 2026 (Casey, about 12:30 PM: [the owner's words, omitted]
): a stale loop is not held at all any more (age never hides a
loop); it is offered at once, marked recheck, and its agent is still asked. The bound now applies to the
holds that are not about age (parked without a date, covered by a newer loop on the same subject): the
same two loops, parked, show it below.
"""

import json
import sys
from datetime import datetime
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402
import loopfeed as F  # noqa: E402

AT_215 = datetime(2026, 12, 8, 2, 15).timestamp()         # his question to the operator
NUDGE_DEC7 = datetime(2026, 12, 7, 0, 26, 51).timestamp()  # loop-gate.jsonl, housekit asked
NUDGE_DEC8 = datetime(2026, 12, 8, 0, 31, 24).timestamp()  # asked again, same two loops

ROWS = [  # the roll-up rows as the feed read them at 2:15 AM (fresh: loops.freshness_facts)
    {"ref": "housekit/L-1", "agent": "housekit", "machine": "graymac", "id": "L-1", "status": "open",
     "title": "SwitchBot Hub 2 IR via SwitchBot Cloud", "waits_on": "Casey",
     "question": "Shall I set up the SwitchBot Hub 2 through SwitchBot Cloud?",
     "fresh": {"touched": "2026-11-30"}},
    {"ref": "housekit/L-3", "agent": "housekit", "machine": "graymac", "id": "L-3", "status": "open",
     "title": "Off-Pi backup location", "waits_on": "Casey", "fresh": {"touched": "2026-12-02"}},
    {"ref": "TeamClip/L-7", "agent": "TeamClip", "machine": "greenmac", "id": "L-7",
     "status": "open", "title": "Finish migration", "waits_on": "Casey",
     "fresh": {"touched": "2026-12-07"}},
]


# The same two loops parked without a date (a hold that is not about age, still bounded).
PARKED = [dict(r, fresh={"touched": "2026-12-07", "parked": True, "parked_on": "2026-12-06"})
          if r["agent"] == "housekit" else r for r in ROWS]


def nudged(first=None, reason="parked"):
    """The gate state's entries as they stood at 2:15 AM (first: as the fix records it)."""
    out = {}
    for lid in ("L-1", "L-3"):
        out[f"housekit@graymac/{lid}|{reason}"] = dict(
            {"at": NUDGE_DEC8, "agent": "housekit", "machine": "graymac", "id": lid, "reason": reason},
            **({"first": first} if first else {}))
    return out


def test_stale_loops_are_offered_at_once_marked_recheck():
    # Until Dec 10 the incident's two stale loops were held (excluded stale 2) until the bound.
    res = F.classify(ROWS, now=AT_215)
    got = {i["ref"]: i for i in res["items"]}
    assert set(got) == {"housekit@graymac/L-1", "housekit@graymac/L-3", "TeamClip@greenmac/L-7"}
    assert got["housekit@graymac/L-1"]["line"] == ROWS[0]["question"]
    assert got["housekit@graymac/L-1"]["recheck"]["reason"] == "stale" and "hold_released" not in got["housekit@graymac/L-1"]
    assert res["excluded"] == {}
    assert {h["id"]: h.get("shown") for h in res["held"]} == {"L-1": True, "L-3": True}  # housekit still asked
    assert F.gate_counts(res) == {"offered": 3, "held": {}, "dismissed": 0, "recheck": 2}
    # a released stale key from before Dec 10 changes nothing
    res2 = F.classify(ROWS, now=AT_215, released=F.released_keys(nudged(NUDGE_DEC7, "stale"), AT_215))
    assert [i["ref"] for i in res2["items"]] == [i["ref"] for i in res["items"]] and "released" not in res2


def test_before_the_fix_they_were_held_for_good():
    res = F.classify(PARKED, now=AT_215)
    assert [i["ref"] for i in res["items"]] == ["TeamClip@greenmac/L-7"]
    assert res["excluded"] == {"parked": 2}


def test_held_past_the_bound_they_are_offered_with_their_question():
    rel = F.released_keys(nudged(first=NUDGE_DEC7), AT_215)  # first asked 25.8 hours before
    assert rel == {"housekit@graymac/L-1|parked", "housekit@graymac/L-3|parked"}
    res = F.classify(PARKED, now=AT_215, released=rel)
    got = {i["ref"]: i for i in res["items"]}
    assert set(got) == {"housekit@graymac/L-1", "housekit@graymac/L-3", "TeamClip@greenmac/L-7"}
    assert got["housekit@graymac/L-1"]["line"] == ROWS[0]["question"]
    assert got["housekit@graymac/L-1"]["hold_released"] == "parked"
    assert "parked" not in res["excluded"] and res["held"] == []
    assert F.gate_counts(res)["released"] == 2
    assert all(r["why"] == "" for r in res["all"] if r["ref"].startswith("housekit"))


def test_the_stored_state_without_first_counts_from_the_last_ask():
    # The state the fleet holds tonight has no "first": the bound runs from 12:31 AM.
    assert F.released_keys(nudged(), AT_215) == set()
    assert len(F.released_keys(nudged(), NUDGE_DEC8 + 12 * 3600)) == 2
    assert F.released_keys(nudged(first=NUDGE_DEC7), AT_215, 0) == set()  # 0: never


def test_fixed_or_closed_holds_are_not_released():
    st = nudged(first=NUDGE_DEC7)
    st["housekit@graymac/L-1|parked"]["outcome"] = "fixed"
    st["housekit@graymac/L-3|parked"]["outcome"] = "closed"
    assert F.released_keys(st, AT_215) == set()


@pytest.fixture()
def fl(tmp_path, monkeypatch):
    dd = tmp_path / "fleet"
    dd.mkdir()
    for name, path in {"FLEET_DIR": dd, "LOOP_NOTE_LOCKS": dd / "locks",
                       "LOOP_GATE_STATE": dd / "loop-gate-state.json",
                       "LOOP_GATE_LOG": dd / "loop-gate.jsonl"}.items():
        monkeypatch.setattr(fleet, name, path)
    monkeypatch.setattr(fleet, "_this_machine", lambda: "testmac")
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {})
    return fleet


def test_the_gate_pass_records_the_release_and_stops_asking(fl):
    told = []
    fl.LOOP_GATE_STATE.write_text(json.dumps({"nudged": nudged(first=NUDGE_DEC7)}))
    cfg = fl._loops_cfg()
    assert cfg["hold_max_hours"] == F.HOLD_MAX_HOURS
    rel = fl._loops_released(AT_215, cfg)
    res = F.classify(PARKED, now=AT_215, released=rel)
    ev = fl._loops_gate_pass(dict(res, owner="Casey"), {}, AT_215, cfg,
                             tell=lambda *a, **k: told.append(a) or {"ok": True})
    released = [e for e in ev if e["event"] == "loop-hold-released"]
    assert sorted(e["id"] for e in released) == ["L-1", "L-3"] and released[0]["asked_h"] == 25.8
    assert told == []  # not asked again
    st = json.loads(fl.LOOP_GATE_STATE.read_text())["nudged"]
    assert {n["outcome"] for n in st.values()} == {"released"}
    # Four days on, still never answered: kept released (not held and asked all over again).
    later = AT_215 + 4 * 86400
    res2 = F.classify(PARKED, now=later, released=fl._loops_released(later, cfg))
    assert {i["ref"] for i in res2["items"]} >= {"housekit@graymac/L-1", "housekit@graymac/L-3"}
    fl._loops_gate_pass(dict(res2, owner="Casey"), {}, later, cfg,
                        tell=lambda *a, **k: told.append(a) or {"ok": True})
    assert [t[0] for t in told] == ["TeamClip"]  # its L-7 went stale meanwhile (asked, still offered); housekit not asked
    assert any(i["ref"] == "TeamClip@greenmac/L-7" and i.get("recheck") for i in res2["items"])
    st = json.loads(fl.LOOP_GATE_STATE.read_text())["nudged"]
    assert {k: v["outcome"] for k, v in st.items() if k.startswith("housekit")} == {
        "housekit@graymac/L-1|parked": "released", "housekit@graymac/L-3|parked": "released"}


def test_a_second_ask_keeps_the_first_time(fl):
    fl.LOOP_GATE_STATE.write_text(json.dumps({"nudged": {
        k: dict(v, at=NUDGE_DEC7) for k, v in nudged().items()}}))
    cfg = dict(fl._loops_cfg(), hold_max_hours=48)  # not yet past the bound: asked again
    res = F.classify(PARKED, now=NUDGE_DEC8, released=fl._loops_released(NUDGE_DEC8, cfg))
    assert len(res["held"]) == 2
    fl._loops_gate_pass(dict(res, owner="Casey"), {}, NUDGE_DEC8, cfg, tell=lambda *a, **k: {"ok": True})
    st = json.loads(fl.LOOP_GATE_STATE.read_text())["nudged"]
    assert {(n["at"], n["first"]) for n in st.values()} == {(NUDGE_DEC8, NUDGE_DEC7)}
