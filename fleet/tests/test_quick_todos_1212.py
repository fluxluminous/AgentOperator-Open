"""Quick to-dos in Lightning round, the to-do purge, the return rule (L-252, Dec 12, 2026).

The owner's words, relayed by his to-do agent: [the owner's words, omitted]
Agreed design: a loop
with Kind: to-do AND Shape: quick counts in the normal round like any loop on him, at most about five of
one agent per pass; the round for one agent brings ALL its to-dos (the purge); after he answered a
to-do in a round it comes back only when its Deferred until or Due date arrives or after 14 days; the
audit shows the to-dos by these reasons.

Neutral names only (owner Sam; agents OKRbot, CoinBot).
Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_quick_todos_1212.py -q
"""
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import liveround  # noqa: E402
import loopfeed as F  # noqa: E402

NOW = time.mktime((2026, 12, 12, 14, 0, 0, 0, 0, -1))  # Dec 12, 2026, 2 PM local
DAY = 86400.0
OWNER = "Sam"


def row(agent="OKRbot", lid="L-1", kind="to-do", shape="quick", **kw):
    r = {"ref": f"{agent}/{lid}", "machine": "mac1", "title": f"Book the {lid} slot", "waits_on": OWNER,
         "since": "2026-12-10", "closes_when": "he says which day", "question": "Which day for it?",
         "kind": kind, "shape": shape,
         "fresh": {"touched": "2026-12-11", "confirmed": "", "parked": False, "parked_on": "",
                   "covered_by": None}}
    r.update(kw)
    return r


def classify(rows, **kw):
    return F.classify(rows, [], [], {}, NOW, owner=OWNER, **kw)


def ids(res):
    return [i["id"] for i in res["items"]]


def why(res, lid):
    return next(x["why"] for x in res["all"] if x["id"] == lid)


def test_a_quick_todo_is_an_item_and_another_todo_is_not():
    res = classify([row(lid="L-1"), row(lid="L-2", shape=""), row(lid="L-3", shape="conversation")])
    assert ids(res) == ["L-1"]
    assert res["items"][0]["todo"] is True and res["items"][0]["quick"] is True
    assert why(res, "L-2") == "to-do" and why(res, "L-3") == "to-do"
    assert res["excluded"] == {"to-do": 2}
    # a title "To-do:" with Shape quick counts too; a to-do with no Shape never does (a list kind an
    # extension adds never does either: its test lives with the extension)
    t = row(lid="L-4", kind="", title="To-do: call the printer")
    m = row(lid="L-5", shape="")
    res = classify([t, m])
    assert ids(res) == ["L-4"] and why(res, "L-5") == "to-do"
    assert F.is_quick_todo(t) and not F.is_quick_todo(m)


def test_at_most_five_quick_todos_of_one_agent_per_pass():
    rows = [row(lid=f"L-{n}") for n in range(1, 8)] + [row(agent="CoinBot", lid="L-9")]
    res = classify(rows)
    mine = [i for i in res["items"] if i["agent"] == "OKRbot"]
    assert len(mine) == 5 and [i for i in res["items"] if i["agent"] == "CoinBot"]
    assert res["excluded"]["to-do-cap"] == 2
    assert res["by_agent"]["OKRbot@mac1"]["items"] == 5 and res["by_agent"]["OKRbot@mac1"]["to-do-cap"] == 2
    assert sum(1 for x in res["all"] if x["why"] == "to-do-cap") == 2
    # the setting: todo_cap 2; 0 is no cap
    assert len(classify(rows, todo_cap=2)["items"]) == 3
    assert len(classify(rows, todo_cap=0)["items"]) == 8


def test_an_ordinary_loop_is_never_capped():
    rows = [row(lid=f"L-{n}", kind="", shape="") for n in range(1, 9)]
    assert len(classify(rows)["items"]) == 8


def test_answered_in_a_round_it_comes_back_after_fourteen_days():
    seen = F.record_todo_seen({}, "OKRbot@mac1/L-1", NOW - 2 * DAY)
    res = classify([row()], todo_seen=seen)
    assert ids(res) == [] and why(res, "L-1") == "to-do-answered"
    h = res["all"][0]["todo_hold"]
    assert h["until"] == NOW - 2 * DAY + 14 * DAY
    assert ids(classify([row()], todo_seen=F.record_todo_seen({}, "OKRbot@mac1/L-1", NOW - 14 * DAY))) == ["L-1"]
    assert ids(classify([row()], todo_seen=seen, todo_return_days=2)) == ["L-1"]  # the setting


def test_its_date_brings_it_back_sooner():
    seen = F.record_todo_seen({}, "OKRbot@mac1/L-1", NOW - 5 * DAY)  # answered Dec 7
    # a Deferred until date after that day that has now arrived (the loop is no longer deferred)
    assert ids(classify([row(deferred_until="2026-12-11")], todo_seen=seen)) == ["L-1"]
    # a Due date after that day, arrived
    assert ids(classify([row(due="2026-12-12")], todo_seen=seen)) == ["L-1"]
    # a date that had passed before his answer, or is still ahead, does not
    assert ids(classify([row(due="2026-12-01")], todo_seen=seen)) == []
    assert ids(classify([row(due="2026-12-20")], todo_seen=seen)) == []


def test_only_a_to_do_is_held_by_the_seen_store():
    seen = F.record_todo_seen({}, "OKRbot@mac1/L-1", NOW - DAY)
    assert ids(classify([row(kind="", shape="")], todo_seen=seen)) == ["L-1"]


def test_seen_rows_are_pruned():
    old = F.record_todo_seen({}, "a@m/L-1", NOW - 61 * DAY)
    assert list(F.record_todo_seen(old, "a@m/L-2", NOW)) == ["a@m/L-2"]


def test_the_audit_shows_todos_by_reason():
    seen = F.record_todo_seen({}, "OKRbot@mac1/L-2", NOW - DAY)
    rows = [row(lid="L-1"), row(lid="L-2"), row(lid="L-3", shape="")] + [row(lid=f"L-{n}") for n in range(4, 10)]
    res = classify(rows, todo_seen=seen)
    a = F.audit(res, now=NOW)
    reasons = {x["id"]: (g, x["why"]) for g, xs in a["groups"].items() for x in xs}
    assert reasons["L-1"] == ("counted", "quick to-do")
    assert reasons["L-2"][0] == "to-do" and reasons["L-2"][1].startswith("quick, answered in a round")
    assert reasons["L-3"][0] == "to-do" and reasons["L-3"][1].startswith("not quick")
    assert sum(1 for g, w in reasons.values() if w.startswith("quick, over the per-agent cap")) == 2
    assert a["errors"] == 0 and a["number"] == 5
    text = F.audit_text(a, OWNER)
    head = next(ln for ln in text.splitlines() if ln.startswith("his to-do, not in his number now (4): "))
    assert head.endswith(": answered 1, not quick 1, over the cap 2")
    assert "OKRbot@mac1 L-2" in text and "OKRbot@mac1 L-3" not in text  # the long not-quick list is counted


def test_refresh_reads_an_answered_or_capped_todo_as_out():
    assert F.refresh_outcome({"sig": "x"}, {"why": "to-do-answered", "sig": "x"}) == "out"
    assert F.refresh_outcome({"sig": "x"}, {"why": "to-do-cap", "sig": "x"}) == "out"


def test_the_purge_prepare_message():
    loops = [{"id": "L-1", "title": "Book the slot"}, {"id": "L-2", "title": "Call the printer"}]
    plain = liveround.prepare_text(OWNER, "OKRbot", loops)
    purge = liveround.prepare_text(OWNER, "OKRbot", loops, purge=True)
    assert liveround.PURGE not in plain and liveround.PURGE in purge
    assert purge.replace(liveround.PURGE, "") == plain
    assert "do it (and when), date it, park it or delete it" in purge
