"""Dec 6, 2026: a pile's summary must cover every reply he never heard, and a late message says
when he said it.

B, CoinBot (dc83b964), Lightning round, 2:20:08 PM: [the owner's words, omitted]
. The pile the
bridge found had 6 turns (client.log pile-summary kinds {"answer": 1, "quiet": 5}): b3682a4f1437 and
five quiet replies. Four spoken background results (2:50, 2:59, 3:02, 3:07 AM, never heard) and four
quiet ones (6:00 to 6:06 AM) were not in it: receipts.json held only nine rows for the session, the
newest five of "the rest" (receipts._trim), so the pile never saw them. Ids as the bridge kept them;
the eight trimmed turns' own ext- ids were lost with their rows, so they are named here by time.

A, OperatorLab (56e90419), 2:22:23.8 and 2:23:12.5 PM: two messages waited on his phone and reached
the session at 2:24:57 and 2:24:58 (client.log delivery ms 153653 and 105577), after later messages
he sent through the Claude app. The session must be told when he said them (latenote.py).
    cd voice/bridge && python -m pytest tests/test_lostmsg_pile_1206.py -q
"""

import time

from app import latenote, pilesum
from app.receipts import KEEP_UNHEARD, ReceiptStore


import pytest as _pytest


@_pytest.fixture(autouse=True)
def _short_replies_pile(monkeypatch):
    """These fixtures use short replies; the word floor (PILE_MIN_WORDS, Dec 6, 6:17 PM)
    and the summary share (SUMMARY_SHARE) are tested with their real values in test_pile_condense_1206.py."""
    monkeypatch.setattr(pilesum, "PILE_MIN_WORDS", 0)
    monkeypatch.setattr(pilesum, "SUMMARY_SHARE", 100)


SID = "dc83b964-0000-cdec-bc90-9e8f354abdad"


def _his(rs, tid, n, heard=()):
    rs.on_event(SID, {"type": "turn_start", "turn_id": tid})
    for i in range(n):
        rs.on_event(SID, {"type": "sentence", "turn_id": tid, "index": i, "text": f"Line {i} of {tid}."})
    rs.on_event(SID, {"type": "turn_end", "turn_id": tid})
    if heard:
        rs.report(SID, tid, heard=list(heard))


def _spoken(rs, tid, origin, n):
    rs.on_event(SID, {"type": "turn_start", "turn_id": tid, "origin": origin, "external": True})
    for i in range(n):
        rs.on_event(SID, {"type": "sentence", "turn_id": tid, "index": i, "text": f"Result {i} of {tid}."})
    rs.on_event(SID, {"type": "turn_end", "turn_id": tid})


def _quiet(rs, tid, origin):
    rs.on_event(SID, {"type": "turn_start", "turn_id": tid, "origin": origin, "quiet": True, "external": True})
    rs.on_event(SID, {"type": "quiet_sentence", "turn_id": tid, "index": 0, "text": f"Quiet {tid}.", "quiet": True})
    rs.on_event(SID, {"type": "turn_end", "turn_id": tid, "quiet": True})


RESULTS = ["ext-r0250", "ext-r0259", "ext-r0302", "ext-r0307"]  # 2:50 to 3:07 AM, origin "result", never heard
EARLY_QUIET = ["ext-q0600", "ext-q0603", "ext-q0604", "ext-q0606"]  # 6:00 to 6:06 AM
KEPT_QUIET = ["ext-2f34181974", "ext-2a9ecf613e", "ext-5f22365b09", "ext-4d18fe3f9a", "ext-e3434859d1"]


def _coinbot(tmp_path):
    rs = ReceiptStore(tmp_path / "receipts.json")
    _his(rs, "7e91e13ace5e", 8, heard=[0, 1, 2, 3, 4])  # 2:06 AM
    _his(rs, "4aaaa041c32d", 3, heard=[0, 1, 2])  # 2:08 AM
    _his(rs, "c4dedff7daef", 4, heard=[0, 1, 2, 3])  # 2:10 AM
    _his(rs, "b3682a4f1437", 2)  # 2:47 AM, the answer to his 2:47 AM message: not heard by 2:20 PM
    for tid, n in zip(RESULTS, [1, 2, 2, 2]):
        _spoken(rs, tid, "result", n)
    for tid, origin in zip(EARLY_QUIET, ["agent", "routine", "routine", "routine"]):
        _quiet(rs, tid, origin)
    for tid, origin in zip(KEPT_QUIET, ["routine", "routine", "routine", "agent", "routine"]):
        _quiet(rs, tid, origin)
    return rs


def test_coinbot_pile_covers_every_unheard_reply(tmp_path):
    rs = _coinbot(tmp_path)
    ids = [r["turn_id"] for r in rs.raw(SID)]
    for tid in RESULTS + EARLY_QUIET:
        assert tid in ids, f"{tid} (never heard) was trimmed out of the receipts"
    pile = pilesum.detect(rs.raw(SID))
    got = [t["turn_id"] for t in pile["turns"]]
    # Before the fix: 6 turns, {"answer": 1, "quiet": 5}, as logged at 2:20:08 PM.
    assert set(RESULTS) <= set(got), "the four spoken results stood after the summary, one by one"
    assert "b3682a4f1437" in got
    # The summary overhaul (Dec 6 evening): quiet replies are never in the unheard set. The partly
    # heard 7e91e13ace5e (2:06 AM, 5 of 8 sentences) came before his 2:47 AM message: history since
    # Dec 6, 6:12 PM (nothing before his latest message is in it); heard to the end stays out.
    assert not (set(EARLY_QUIET) | set(KEPT_QUIET)) & set(got)
    assert "7e91e13ace5e" not in got
    assert got[0] == "b3682a4f1437", "the answer to his latest message leads"
    assert pile["kinds"] == {"answer": 1, "reply": 4}
    assert not {"4aaaa041c32d", "c4dedff7daef"} & set(got), "heard to the end stays out"


def test_heard_replies_are_still_trimmed_and_unheard_ones_are_capped(tmp_path):
    rs = ReceiptStore(tmp_path / "receipts.json")
    for i in range(12):
        _spoken(rs, f"ext-h{i}", "routine", 1)
        rs.report(SID, f"ext-h{i}", heard=[0])
    assert len(rs.raw(SID)) == 5, "heard routine replies: the newest five, as before"
    for i in range(KEEP_UNHEARD + 10):
        _spoken(rs, f"ext-u{i}", "result", 1)
    kept = [r["turn_id"] for r in rs.raw(SID) if r["turn_id"].startswith("ext-u")]
    assert len(kept) == KEEP_UNHEARD and kept[-1] == f"ext-u{KEEP_UNHEARD + 9}"


def test_old_unheard_replies_age_out(tmp_path):
    rs = ReceiptStore(tmp_path / "receipts.json")
    _spoken(rs, "ext-old", "result", 1)
    rs.raw  # noqa: B018
    rs.data[SID][0]["t0"] = rs.data[SID][0]["ts"] = time.time() - 49 * 3600
    for i in range(6):
        _spoken(rs, f"ext-n{i}", "routine", 1)
        rs.report(SID, f"ext-n{i}", heard=[0])
    assert "ext-old" not in [r["turn_id"] for r in rs.raw(SID)]


# -- A: the late note ------------------------------------------------------------------------

SAID_1 = 1796592143800  # 2:22:23.8 PM MST, his first message (delivered 2:24:57.5, ms 153653)
SAID_2 = 1796592192500  # 2:23:12.5 PM MST, his second (delivered 2:24:58.1, ms 105577)


def test_late_messages_say_when_he_said_them():
    n1 = latenote.note_for(SAID_1, now=1796592297.488)
    n2 = latenote.note_for(SAID_2, now=1796592298.127)
    assert n1 and n1.startswith("[Sent at ") and n1.endswith(", arrived 3 min late]")
    assert n2 and n2.endswith(", arrived 2 min late]")
    assert latenote.NOTE_RE.search("words\n" + n1)
    out = latenote.with_note("Please look at it.", SAID_1, now=1796592297.488)
    assert out.startswith("Please look at it.\n[Sent at ")
    assert latenote.with_note(out, SAID_1, now=1796592297.488) == out, "never a second note"


def test_on_time_or_odd_times_get_no_note():
    now = 1796592297.488
    assert latenote.note_for(None, now) is None
    assert latenote.note_for(now * 1000 - 20000, now) is None, "20 s: not late"
    assert latenote.note_for(now * 1000 + 600000, now) is None, "a phone clock far ahead"
    assert latenote.with_note("/compact", SAID_1, now) == "/compact"
