"""Loops on the owner that his number never showed (Dec 10, 2026). His rulings that day: the bolt's
number reflects what truly needs him, age never hides a loop, "the issue of not actually seeing all of
the truly open rounds is definitely important", and the operator stays out of the round.

Three holes, each closed here (fleet/loopfeed.py), plus the audit that names why every hidden loop is
hidden:
1. Blocked by: hidden only while the block is real (owner, ended deferral, lifted gate or loop,
   confirmed or dated, else a daily recheck to its agent and a bounded hold).
2. The answered hold: only an answer with words, not a question back or a request for context, to
   the loop's current question.
3. The audit (fleet.py loops audit): every open loop on the owner grouped by why it is or is not in
   his number; a hidden loop with no valid reason is an error; the operator's own loops need a home.

Neutral names only (owner Sam; agents builder, planner, operator).
Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_hidden_loops_1210.py -q
"""
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import loopfeed as F  # noqa: E402

NOW = time.mktime((2026, 12, 10, 14, 0, 0, 0, 0, -1))  # Dec 10, 2026, 2 PM local
H = 3600.0
OWNER = "Sam"


def row(agent="builder", lid="L-1", touched="2026-12-09", confirmed="", **kw):
    r = {"ref": f"{agent}/{lid}", "machine": "mac1", "title": "Print the kit", "waits_on": OWNER,
         "since": "2026-12-01", "closes_when": "he says go", "question": "Shall I print the kit now?",
         "fresh": {"touched": touched, "confirmed": confirmed, "parked": False, "parked_on": "",
                   "covered_by": None}}
    r.update(kw)
    return r


def classify(rows, asks=(), **kw):
    return F.classify(rows, list(asks), [], {}, NOW, owner=OWNER, **kw)


def ids(res):
    return [i["id"] for i in res["items"]]


# ---- 1. Blocked by

def test_blocked_by_the_owner_is_waiting_on_him():
    for raw in (OWNER, f"{OWNER} (a dialog on the desk Mac)", "owner", "the owner"):
        res = classify([row(blocked_by=raw)])
        assert ids(res) == ["L-1"], raw
        assert res["items"][0]["blocked_note"]["reason"] == "blocked-owner"
        h = [x for x in res["held"] if x["reason"] == "blocked-owner"]
        assert h and h[0]["shown"] is True
        assert "names Sam" in F.nudge_text(h, OWNER) and "Remove the Blocked by line" in F.nudge_text(h, OWNER)
    # the roll-up's own reading says so too (a row from a Mac that knows the owner's name)
    assert ids(classify([row(blocked_by="Alex", blocked_kind="owner")])) == ["L-1"]


def test_a_real_block_hides_with_its_date():
    res = classify([row(blocked_by="planner (the parts list)", touched="2026-12-09")])
    assert res["items"] == [] and res["excluded"] == {"blocked-by": 1}
    assert res["all"][0]["blocked"]["touched"] == "2026-12-09"
    assert res["held"] == []  # fresh: nothing to ask
    res = classify([row(blocked_by="external: the courier", touched="2026-11-20", confirmed="2026-12-08")])
    assert res["excluded"] == {"blocked-by": 1} and res["all"][0]["blocked"]["confirmed"] == "2026-12-08"


def test_a_stale_block_is_rechecked_daily_and_bounded():
    r = row(blocked_by="planner (the parts list)", touched="2026-12-02")
    res = classify([r])
    assert res["items"] == [] and res["excluded"] == {"blocked-by": 1}
    h = res["held"][0]
    assert h["reason"] == "blocked" and not h.get("shown") and h["touched"] == "2026-12-02"
    text = F.nudge_text([h], OWNER)
    assert "Is the blocker still real?" in text and "loop_confirm" in text and "remove the Blocked by" in text
    assert "If only Sam can tell" in text
    assert F.gate_counts(res)["blocked"] == {"blocked": 1}
    # asked past the bound and not fixed: offered with its stored line
    res = classify([r], released={"builder@mac1/L-1|blocked"})
    assert ids(res) == ["L-1"] and res["items"][0]["hold_released"] == "blocked"
    assert res["released"] == [{"ref": "builder@mac1/L-1", "reason": "blocked"}]


def test_an_ended_deferral_brings_a_blocked_loop_back_unless_confirmed_since():
    r = row(blocked_by="external: the panel delivery", touched="2026-12-06", deferral_ended=True,
            deferred_until="2026-12-07")
    res = classify([r])
    assert ids(res) == ["L-1"] and res["items"][0]["blocked_note"]["reason"] == "blocked-ended"
    h = next(x for x in res["held"] if x["reason"] == "blocked-ended")
    assert "has passed" in F.held_line(h, OWNER) and h["shown"] is True
    r["fresh"]["confirmed"] = "2026-12-08"  # the agent confirmed the block after the date
    res = classify([r])
    assert res["items"] == [] and res["excluded"] == {"blocked-by": 1}


def test_a_lifted_block_is_an_item_and_its_agent_is_told():
    r = row(blocked_lifted={"by": "gate", "gate": "domes arrive", "state": "opened"})
    res = classify([r])
    assert ids(res) == ["L-1"] and res["held"][0]["reason"] == "blocked-lifted"
    assert "domes arrive" in F.held_line(res["held"][0], OWNER) and "opened" in F.held_line(res["held"][0], OWNER)


def test_a_block_with_no_freshness_facts_stays_hidden_and_the_audit_calls_it_an_error():
    r = row(blocked_by="planner")
    r.pop("fresh")
    res = classify([r])
    assert res["excluded"] == {"blocked-by": 1}
    a = F.audit(res, now=NOW)
    assert a["errors"] == 1 and "no date" in a["groups"]["error"][0]["why"]


def test_blocker_kind_and_gate_names():
    assert F.blocker_gate("gate: boards arrive") == "boards arrive"
    assert F.blocker_gate("gate boards arrive (the shop)") == "boards arrive"
    assert F.blocker_gate("G-4") == "G-4"
    assert F.blocker_gate("planner (the gate code)") == ""
    assert F.blocker_kind({"blocked_by": "L-6"}) == "loop"
    assert F.blocker_kind({"blocked_by": "planner/L-6"}) == "loop"
    assert F.blocker_kind({"blocked_by": "external: courier"}) == "external"
    assert F.blocker_kind({"blocked_by": "planner (parts)"}) == "agent"
    assert F.blocker_kind({"blocked_by": "Sam (dialog)"}, "Sam") == "owner"


# ---- 2. The answered hold

def ask(words, text="Shall I print the kit now?", at=NOW - 2 * H, aid="A-1"):
    return {"id": aid, "agent": "builder", "machine": "mac1", "loop_id": "L-1", "state": "answered",
            "text": text, "answer": {"at": at, "words": words, "by": "relay"}}


def test_only_an_answer_to_the_current_question_holds_the_loop():
    r = row()
    held = classify([r], [ask("Yes, print it.")])
    assert held["excluded"] == {"ask-answered": 1}
    h = held["all"][0]["answer_hold"]
    assert h["ask_id"] == "A-1" and h["until"] == NOW - 2 * H + F.ANSWER_HOLD_S
    for words in ("", "   ", "How do I turn that on?", "I need more context", "What are you referring to"):
        assert ids(classify([r], [ask(words)])) == ["L-1"], words
    # an answer to another question of the same loop (the agent has since asked something else)
    assert ids(classify([r], [ask("The work account.", text="Which account should count as you?")])) == ["L-1"]
    # the same question in other words still holds
    assert classify([r], [ask("Yes.", text="Shall I print the kit now, before Friday?")])["excluded"] == \
        {"ask-answered": 1}
    # a loop with no Question line: the ask was its question
    r2 = row(question="")
    assert classify([r2], [ask("Yes.", text="Anything")])["excluded"] == {"ask-answered": 1}


def test_question_backs_and_context_requests():
    for t in ("Which one?", "what do you mean", "I need more context.", "Can you give me more context",
              "What are you talking about", "I don't know what you're asking"):
        assert F.asked_back(t), t
        assert not F.holds_as_answer(t), t
    for t in ("Yes.", "Matte, and add more context to the label once the parts arrive next week please",
              "Go ahead"):
        assert not F.asked_back(t), t
    assert not F.holds_as_answer("") and F.holds_as_answer("Go ahead")


def test_a_new_question_ends_the_round_answer_hold():
    r = row()
    store = F.record_answer({}, F.ref(r), F.sig(r), NOW - H, F.confirmed_mark(r), F.qsig(r))
    assert classify_with(store, r)["excluded"] == {"answered-pending": 1}
    r2 = row(question="Shall I print the kit in black instead?")
    assert ids(classify_with(store, r2)) == ["L-1"]


def classify_with(store, r):
    return F.classify([r], [], [], store, NOW, owner=OWNER)


# ---- 3. The audit

def test_audit_names_why_each_loop_is_or_is_not_in_the_number():
    rows = [
        row("builder", "L-1"),                                                   # counted
        row("builder", "L-2", deferred=True, deferred_until="2026-12-11"),       # deferred
        row("builder", "L-3", kind="to-do"),                                     # to-do
        row("planner", "L-4", blocked_by="builder (the frame)", touched="2026-12-09"),  # blocked
        row("planner", "L-5", context="shop"),                                   # not where he is
        row("planner", "L-6"),                                                   # his Later
        row("operator", "L-7"),                                                  # needs a home
        row("planner", "L-8", deferred=True, gate="domes arrive", gate_state="closed",
            gate_check_back="Fri 9:00 AM"),                                      # gate
        row("builder", "L-9", blocked_by=OWNER),                                 # counted, line wrong
    ]
    res = classify(rows, [ask("Yes.", aid="A-9") | {"loop_id": "L-1", "agent": "planner"}])
    later = {"planner@mac1/L-6": {"until": NOW + 3 * H}}
    a = F.audit(res, now=NOW, later=later, contexts=["voice", "screen"], operator="operator",
                someday_rows=[{"ref": "planner@mac1/L-10", "agent": "planner", "machine": "mac1",
                               "id": "L-10", "title": "Someday thing"}])
    g = {k: [x["id"] for x in v] for k, v in a["groups"].items()}
    assert g == {"counted": ["L-1", "L-9"], "deferred": ["L-2"], "to-do": ["L-3"], "blocked": ["L-4"],
                 "context": ["L-5"], "later": ["L-6"], "operator": ["L-7"], "gate": ["L-8"],
                 "someday": ["L-10"]}
    assert a["number"] == 2 and a["agents"] == 1 and a["errors"] == 0
    why = {x["id"]: x["why"] for v in a["groups"].values() for x in v}
    assert why["L-2"] == "until 2026-12-11" and "2026-12-09" in why["L-4"]
    assert "gate domes arrive" in why["L-8"] and "Fri 9:00 AM" in why["L-8"]
    assert "hand it to the agent" in why["L-7"] and why["L-9"].startswith("its Blocked by line is wrong")
    text = F.audit_text(a, OWNER)
    assert text.startswith("Loops in Sam's number now: 2 (from 1 agents)")
    assert "operator's own: needs a home (1):" in text and "ERRORS" not in text
    assert "—" not in text


def test_audit_counts_an_answered_hold_with_its_time_and_flags_one_without():
    res = classify([row()], [ask("Yes.")])
    a = F.audit(res, now=NOW)
    assert list(a["groups"]) == ["answered"] and "held until" in a["groups"]["answered"][0]["why"]
    bad = {"all": [dict(res["all"][0], answer_hold={})]}
    assert F.audit(bad, now=NOW)["errors"] == 1


# ---- fleet.py: a Blocked by line naming a fleet gate

def test_a_blocked_by_gate_is_held_while_closed_and_lifted_once_opened(monkeypatch):
    import fleet
    gates = [{"id": "G-3", "name": "domes arrive", "key": "domes arrive", "words": ["dome", "arriv"],
              "state": "closed", "check_back": 0, "created": 1.0}]
    r = row(blocked_by="gate: domes arrive")
    out = fleet._gate_hold_rows([r], gates)
    assert out[0]["deferred"] is True and out[0]["gate_state"] == "closed"
    assert F.classify(out, [], [], {}, NOW, owner=OWNER)["excluded"] == {"deferred": 1}
    gates[0]["state"] = "opened"
    out = fleet._gate_hold_rows([row(blocked_by="G-3")], gates)
    assert "blocked_by" not in out[0] and out[0]["blocked_lifted"]["state"] == "opened"
    res = F.classify(out, [], [], {}, NOW, owner=OWNER)
    assert ids(res) == ["L-1"] and res["held"][0]["reason"] == "blocked-lifted"
    # a gate the fleet cannot find: the line stays a Blocked by (rechecked by its agent)
    assert fleet._gate_hold_rows([row(blocked_by="gate: unknown thing")], [])[0]["blocked_by"]


def test_round_still_counts_a_loop_blocked_by_the_owner(tmp_path, monkeypatch):
    import fleet
    f = tmp_path / "builder"
    f.mkdir()
    (f / "OPEN_LOOPS.md").write_text(
        "# Open loops\n\n## Open\n\n"
        "### L-1 On him\n- Waits on: Sam\n- Blocked by: Sam (a dialog on the desk Mac)\n- Since: 2026-12-01\n"
        "- Closes when: x\n- Status: open\n\n"
        "### L-2 Really blocked\n- Waits on: Sam\n- Blocked by: planner (the frame)\n- Since: 2026-12-01\n"
        "- Closes when: x\n- Status: open\n")
    monkeypatch.setattr(fleet, "_personas", lambda: {"s-b": {"name": "builder", "cwd": str(f)}})
    monkeypatch.setattr(fleet, "_owner_name_known", lambda: "Sam")
    monkeypatch.setattr(fleet, "_gates_snapshot", lambda: [])
    got = fleet._round_still({"trust": "verified", "name": "builder"})
    assert [x["id"] for x in got] == ["L-1"]
