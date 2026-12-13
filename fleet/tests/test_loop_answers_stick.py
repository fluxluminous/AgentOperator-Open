"""His answer holds the loop until the agent hands it back (Dec 7, 2026; Casey: [the owner's words, omitted]

).

The night's failure: FitBot L-20 and sketch2cnc L-63 were answered in Lightning round, the agent
rewrote the Question line, the new text released the 24 hour hold and the loop came straight back.
Now an answered loop stays out whatever its text until the agent stamps a new Confirmed line
(loop_confirm), and his words go into the loop as a dated note (fleet.py loop-answer).

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_loop_answers_stick.py -q
"""
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import loopfeed as F  # noqa: E402
from test_loop_freshness import fl  # noqa: E402,F401  the fixture: TideOS's loops on "testmac"

ME = {"trust": "verified", "session_id": "flow-sid", "name": "TideOS", "machine": "testmac"}


@pytest.fixture(autouse=True)
def bridge_command_line(monkeypatch):
    """These tests are the voice bridge's own command line on this Mac. A shell that reached the Mac
    over ssh carries SSH_CONNECTION, and _arriving_sender then (rightly) refuses to write his answers
    from an unregistered ssh caller; drop it so the tests mean the same thing in a local shell and
    over ssh. The ssh refusal itself is tested in test_an_unregistered_ssh_caller_cannot_write_his_answers."""
    for k in ("SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"):
        monkeypatch.delenv(k, raising=False)


def rows(fl):
    return fl._loops_rollup_local("owner", "", None, "all")["loops"]


def fresh_items(res):
    """The items that are not only stale: since Dec 10, 2026 the fixture's stale L-41 is offered too
    (age never hides a loop; recheck), which is not what these tests are about."""
    return [i for i in res["items"] if not i.get("recheck")]


def offered(fl, store, now):
    return [i["id"] for i in fresh_items(F.classify(rows(fl), [], [], store, now))]


def test_a_rewritten_question_stays_held_until_the_agent_confirms(fl):
    now = time.time()
    item = next(i for i in F.classify(rows(fl), [], [], {}, now)["items"] if i["id"] == "L-40")
    store = F.record_answer({}, item["ref"], item["sig"], now, item["confirmed"])
    assert offered(fl, store, now + 60) == []
    p = fl._flow / "OPEN_LOOPS.md"
    p.write_text(p.read_text().replace("Is the newsletter copy good to go?",
                                       "Is the new newsletter copy (with the March dates) good to go?"))
    res = F.classify(rows(fl), [], [], store, now + 120)
    assert fresh_items(res) == [] and res["excluded"].get("answered-pending") == 1  # rewritten: still held
    assert fl._loop_confirm_local("L-40", "his answer in my notes; a new question", ME)["ok"]
    assert offered(fl, store, now + 180) == ["L-40"]  # handed back
    assert offered(fl, store, now + 25 * 3600) == ["L-40"]


def test_a_confirmation_made_before_his_answer_does_not_release_it(fl):
    now = time.time()
    assert fl._loop_confirm_local("L-40", "my notes", ME)["ok"]
    item = next(i for i in F.classify(rows(fl), [], [], {}, now)["items"] if i["id"] == "L-40")
    assert item["confirmed"].startswith(time.strftime("%Y-%m-%d"))
    store = F.record_answer({}, item["ref"], item["sig"], now, item["confirmed"])
    assert offered(fl, store, now + 60) == []
    assert fl._loop_confirm_local("L-40", "his answer, then a new question", ME)["ok"]
    assert offered(fl, store, now + 120) == ["L-40"]


def test_a_row_stored_before_the_change_is_held_by_its_text_as_before():
    r = {"ref": "DeskBot/L-3", "machine": "redmac", "title": "Pick", "waits_on": "Casey"}
    ref, s = F.ref(r), F.sig(r)
    store = {ref: {"sig": s, "at": 1000.0}}
    assert F.answered_pending(store, ref, s, 2000.0, "")
    assert not F.answered_pending(store, ref, "other", 2000.0, "")
    held = F.record_answer({}, ref, s, 1000.0, "")
    assert held[ref]["conf"] == "" and F.answered_pending(held, ref, "other", 2000.0, "")
    assert not F.answered_pending(held, ref, "other", 2000.0, "2026-12-07 (by A; checked: x)")
    assert F.answered_pending(held, ref, "other", 2000.0, None) is False  # no mark known: text decides


def test_his_answer_is_written_into_the_loop_verbatim_marked_as_his(fl, monkeypatch):
    at = time.mktime((2026, 12, 7, 23, 7, 0, 0, 0, -1))
    r = fl._loop_answer_note("TideOS", "L-40", "Yes,  ship it\nafter Friday.", "testmac", str(at))
    assert r["ok"], r
    text = (fl._flow / "OPEN_LOOPS.md").read_text()
    line = next(x for x in text.splitlines() if "Lightning round" in x)
    assert line.startswith(f"  - {time.strftime('%Y-%m-%d')} lightning-round: ")
    assert "Casey's answer in Lightning round, 11:07 PM: \"Yes, ship it after Friday.\"" in line
    assert "loop_confirm" in line
    # long words are cut to fit one note
    assert fl._loop_answer_note("TideOS", "L-41", "word " * 300, "", str(at))["ok"]
    long = next(x for x in (fl._flow / "OPEN_LOOPS.md").read_text().splitlines()
                if "Lightning round" in x and "word word" in x)
    assert len(long.split(": ", 1)[1]) <= 500 and "...\"" in long


def test_only_the_bridge_writes_his_answers(fl, monkeypatch):
    monkeypatch.setattr(fl, "_arriving_sender", lambda label, carried="": dict(ME))
    r = fl._loop_answer_note("TideOS", "L-40", "yes")
    assert not r["ok"] and "only the voice bridge" in r["error"]
    assert "Lightning round" not in (fl._flow / "OPEN_LOOPS.md").read_text()


def test_an_unregistered_ssh_caller_cannot_write_his_answers(fl, monkeypatch):
    monkeypatch.setenv("SSH_CONNECTION", "192.0.2.7 50000 192.0.2.1 22")
    r = fl._loop_answer_note("TideOS", "L-40", "yes")
    assert not r["ok"] and "only the voice bridge" in r["error"]
    assert "Lightning round" not in (fl._flow / "OPEN_LOOPS.md").read_text()


def test_a_loop_on_another_mac_is_noted_there(fl, monkeypatch):
    sent = []
    monkeypatch.setattr(fl, "_hosts", lambda: {"bluemac": {"ssh": "bluemac"}})
    monkeypatch.setattr(fl, "_remote", lambda entry, args, timeout=30: sent.append(args) or {"ok": True})
    assert fl._loop_answer_note("ZestFX", "L-58", "I'm not at the shop", "bluemac", "1000")["ok"]
    assert sent[0][:4] == ["loop-answer", "ZestFX", "L-58", "I'm not at the shop"]
    assert sent[0][4:6] == ["--at", "1000"] and sent[0][6] == "--from-json"
    assert not fl._loop_answer_note("X", "L-1", "y", "nomac")["ok"]


def test_the_roll_up_carries_the_confirmed_line(fl):
    assert fl._loop_confirm_local("L-40", "my notes", ME)["ok"]
    row = next(r for r in rows(fl) if r["ref"].endswith("/L-40"))
    assert row["confirmed_raw"].endswith("(by TideOS; checked: my notes)")
    assert F.confirmed_mark(row) == row["confirmed_raw"]
    assert F.confirmed_mark({"fresh": {"confirmed": "2026-12-01"}}) == "2026-12-01"
    assert F.confirmed_mark({}) == ""
