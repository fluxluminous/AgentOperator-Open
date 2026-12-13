"""An answered loop is never read to him again with the same question (Dec 8, 2026; Casey, of
AntiChat: [the owner's words, omitted]
; Dec 7: canned questions make him "nervous"; the Beth notes: [the owner's words, omitted]
).

Until today a loop_confirm alone (a new Confirmed line, the Question line unchanged) handed the
answered loop back with the very question he had answered. Now the answered store keeps the
question's mark (qsig) and holds the loop while the Question line is the one he answered; the Dec 7
rule still holds on top (a rewritten question alone does not bring it back). It comes back only
with a new question and a new confirmation, and loop_confirm tells the agent he already answered.
Dec 10, 2026: the hold is for the question he answered, so a new Question line alone ends it.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_answered_question_hold_1208.py -q
"""
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import loopfeed as F  # noqa: E402
from test_loop_freshness import fl  # noqa: E402,F401  the fixture: TideOS's loops on "testmac"
from test_loop_answers_stick import ME, rows, offered, fresh_items  # noqa: E402
from test_loop_answers_stick import bridge_command_line  # noqa: E402,F401  no ssh in the test shell

Q40 = "Is the newsletter copy good to go?"


def answered(fl, now):
    item = next(i for i in F.classify(rows(fl), [], [], {}, now)["items"] if i["id"] == "L-40")
    assert item["qsig"] == F.qsig({"question": Q40})
    return F.record_answer({}, item["ref"], item["sig"], now, item["confirmed"], item["qsig"])


def test_a_confirmation_alone_never_brings_the_same_question_back(fl):
    now = time.time()  # the fixture writes its loops as of today (as test_loop_answers_stick)
    store = answered(fl, now)
    assert offered(fl, store, now + 60) == []
    assert fl._loop_confirm_local("L-40", "rechecked; still waits on him", ME)["ok"]
    res = F.classify(rows(fl), [], [], store, now + 120)
    assert fresh_items(res) == [] and res["excluded"].get("answered-pending") == 1  # before: handed back


def test_a_new_question_and_a_confirmation_bring_it_back_with_the_new_question(fl):
    now = time.time()
    store = answered(fl, now)
    p = fl._flow / "OPEN_LOOPS.md"
    new = "Should the newsletter go out Friday with the March dates?"
    p.write_text(p.read_text().replace(Q40, new))
    # Dec 10, 2026: the hold is for the question he answered, so a new Question line alone ends it
    # (until Dec 10 a rewrite alone stayed held until a new Confirmed line too).
    items = fresh_items(F.classify(rows(fl), [], [], store, now + 60))
    assert [i["id"] for i in items] == ["L-40"] and items[0]["line"] == new
    assert fl._loop_confirm_local("L-40", "his answer in my notes; a new question", ME)["ok"]
    items = fresh_items(F.classify(rows(fl), [], [], store, now + 120))
    assert [i["id"] for i in items] == ["L-40"] and items[0]["line"] == new


def test_rows_stored_before_keep_the_dec_7_rule():
    r = {"ref": "DeskBot/L-3", "machine": "redmac", "title": "Pick", "waits_on": "Casey",
         "question": "Which finish?"}
    ref, s, q = F.ref(r), F.sig(r), F.qsig(r)
    old = F.record_answer({}, ref, s, 1000.0, "c1")
    assert "q" not in old[ref]
    assert not F.answered_pending(old, ref, s, 2000.0, "c2", q)  # no q stored: the confirmation decides
    new = F.record_answer({}, ref, s, 1000.0, "c1", q)
    assert F.answered_pending(new, ref, s, 2000.0, "c2", q)  # same question: held
    assert not F.answered_pending(new, ref, "s2", 2000.0, "c2", F.qsig({"question": "Which color?"}))
    # Dec 10: another question ends the hold, whatever the confirmation (until Dec 10: held)
    assert not F.answered_pending(new, ref, "s2", 2000.0, "c1", F.qsig({"question": "Which color?"}))
    assert not F.answered_pending(new, ref, s, 1000.0 + F.ANSWER_HOLD_S, "c1", q)  # the day is over
    assert F.answered_pending(new, ref, s, 2000.0, "c2", None) is False  # no mark known: as before


def test_loop_confirm_says_he_already_answered_and_what_he_said(fl):
    at = time.time() - 60
    assert fl._loop_answer_note("TideOS", "L-40", "Yes, it is good to go.", "testmac", str(at))["ok"]
    note = next(x for x in (fl._flow / "OPEN_LOOPS.md").read_text().splitlines() if "Lightning round" in x)
    assert "a new Question line and loop_confirm bring it back" in note
    r = fl._loop_confirm_local("L-40", "rechecked", ME)
    assert r["ok"] and "Yes, it is good to go." in r["answered"]
    assert r["answered"].startswith("Casey's answer in Lightning round")
    assert "already answered" in r["note"] and "new" in r["note"] and "—" not in r["note"]
    # A loop with no answer of his: the result as before.
    assert "answered" not in fl._loop_confirm_local("L-41", "rechecked", ME)


def test_an_old_answer_note_is_not_reported(fl):
    lp = {"notes": ["2026-12-01 lightning-round: Casey's answer in Lightning round, 9:00 PM: \"yes\""]}
    now = time.mktime((2026, 12, 8, 2, 0, 0, 0, 0, -1))  # pinned: Dec 8, 2026, 2:00 AM
    assert fl._answered_note(lp, now) == ""
    lp["notes"].append("2026-12-08 lightning-round: Casey's answer in Lightning round, 1:59 AM: \"I have\"")
    assert fl._answered_note(lp, now) == "Casey's answer in Lightning round, 1:59 AM: \"I have\""
    assert fl._answered_note(None, now) == ""
