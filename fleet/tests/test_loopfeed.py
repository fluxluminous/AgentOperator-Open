"""Lightning round loops (fleet/loopfeed.py): which loops waiting on the owner become items,
the line read to him, the exclusions and their reasons, and the answered store's 24 hour rule.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_loopfeed.py -q
"""
import sys
import time
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import loopfeed as F  # noqa: E402

# Local noon, Dec 6, 2026 (the tests' "2026-12-07" is tomorrow: a due date counts as it approaches).
NOW = time.mktime((2026, 12, 6, 12, 0, 0, 0, 0, -1))
H = 3600.0


def row(agent, lid, title="Pick the board finish", machine="redmac", **kw):
    r = {"ref": f"{agent}/{lid}", "machine": machine, "title": title, "waits_on": "Casey",
         "since": "2026-12-01", "closes_when": "he picks matte or gloss"}
    r.update(kw)
    return r


def test_title_line_never_notes():
    line, src = F.item_line(row("DeskBot", "L-3", notes=["2026-12-02 do not read this"]))
    assert (line, src) == ("Pick the board finish. Closes when he picks matte or gloss.", "title")
    assert F.item_line(row("DeskBot", "L-3", closes_when=""))[0] == "Pick the board finish."
    assert F.item_line(row("DeskBot", "L-3", title="Matte or gloss?", closes_when=""))[0] == \
        "Matte or gloss?"


def test_line_source_order_ask_then_question_then_title():
    r = row("DeskBot", "L-3", question="Matte or gloss for the boards?")
    assert F.item_line(r) == ("Matte or gloss for the boards?", "question")
    assert F.item_line(r, "Which finish, matte or gloss?") == ("Which finish, matte or gloss?", "ask")


def test_exclusions_each_under_its_first_reason():
    rows = [row("A", "L-1", deferred=True),
            row("B", "L-1", title="To-do: Clean the shop"),
            row("B", "L-2", kind="to-do"),
            row("D", "L-1", blocked_by="external: Wade (sanding day)"),
            row("E", "L-1", status="closed"),
            row("F", "L-1")]
    res = F.classify(rows, now=NOW)
    assert res["excluded"] == {"deferred": 1, "to-do": 2, "blocked-by": 1, "closed": 1}
    assert [i["ref"] for i in res["items"]] == ["F@redmac/L-1"]
    assert res["by_agent"]["B@redmac"] == {"waiting": 2, "items": 0, "no_question": 0,
                                              "to-do": 2}


def test_a_kind_no_list_has_is_an_item():
    """With no extension, only to-do is a list kind: any other Kind value or title is a loop for
    Lightning round."""
    res = F.classify([row("C", "L-1", kind="errand"), row("C", "L-2", title="Errand: hardware")],
                     now=NOW)
    assert res["excluded"] == {} and len(res["items"]) == 2


def test_dedupe_against_asks_one_item_per_loop():
    rows = [row("OperatorLab", "L-118"), row("OperatorLab", "L-119"),
            row("OperatorLab", "L-120"), row("OperatorLab", "L-121")]
    asks = [
        # in the ask queue now: the round brings it as an ask
        {"id": "A-1", "agent": "OperatorLab", "machine": "redmac", "loop_id": "L-118",
         "state": "open", "text": "Ship it?"},
        # answered 2 hours ago: the agent has his answer (with words: an empty one never holds, Dec 10)
        {"id": "A-2", "agent": "operatorlab", "loop_id": "l119", "state": "answered",
         "answer": {"at": NOW - 2 * H, "words": "Yes, go ahead."}},
        # open but stale (out of the queue): its words are the line
        {"id": "A-3", "agent": "OperatorLab", "loop_id": "L-120", "state": "open",
         "text": "Which Mac gets the new bridge first?", "created": NOW - 5 * H},
        # another Mac's agent of the same name: not this loop
        {"id": "A-4", "agent": "OperatorLab", "machine": "bluemac", "loop_id": "L-121",
         "state": "open", "text": "Elsewhere"},
    ]
    res = F.classify(rows, asks, queued_ids=["A-1"], now=NOW)
    assert res["excluded"] == {"ask": 1, "ask-answered": 1}
    by = {i["id"]: i for i in res["items"]}
    assert by["L-120"]["source"] == "ask" and by["L-120"]["ask_id"] == "A-3"
    assert by["L-120"]["line"] == "Which Mac gets the new bridge first?"
    assert by["L-121"]["source"] == "title"
    assert res["no_question"] == 1
    # an ask answered more than 24 hours ago no longer holds the loop back
    asks[1]["answer"]["at"] = NOW - 25 * H
    assert "ask-answered" not in F.classify(rows, asks, ["A-1"], now=NOW)["excluded"]


def test_answered_store_24_hours_or_until_the_text_changes():
    r = row("DeskBot", "L-3")
    ref, s = F.ref(r), F.sig(r)
    assert ref == "DeskBot@redmac/L-3"
    store = F.record_answer({}, ref, s, NOW)
    assert F.classify([r], answered=store, now=NOW + 23 * H)["excluded"] == {"answered-pending": 1}
    assert F.classify([r], answered=store, now=NOW + 24 * H)["items"]
    changed = dict(r, closes_when="he picks a finish and a date")
    assert F.classify([changed], answered=store, now=NOW + H)["items"]  # rewritten: back at once
    assert F.sig(dict(r, notes=["new note"])) == s  # a note alone is not a change of text
    old = F.record_answer({"x": {"sig": "1", "at": NOW - 8 * 24 * H}}, ref, s, NOW)
    assert set(old) == {ref}  # rows older than a week are dropped


def test_order_due_soonest_then_oldest():
    rows = [row("A", "L-1", since="2026-11-20"), row("B", "L-2", due="2026-12-09"),
            row("C", "L-3", since="2026-11-01"), row("D", "L-4", due="2026-12-07"),
            row("E", "L-5", since="older")]
    assert [i["id"] for i in F.classify(rows, now=NOW)["items"]] == \
        ["L-4", "L-2", "L-3", "L-1", "L-5"]


def test_round_kind_markers():
    assert F.round_kind({"title": "To-do: Clean Siena"}) == "to-do"
    assert F.round_kind({"title": "todo: x"}) == "to-do"
    assert F.round_kind({"title": "FitBot asks for a doctor visit to-do"}) == ""
    assert F.round_kind({"title": "x", "kind": "to-do"}) == "to-do"
    assert F.round_kind({"title": "x", "kind": "errand"}) == ""


def test_report_text_has_the_numbers():
    rows = [row("A", "L-1"), row("A", "L-2", kind="to-do"), row("B", "L-1", deferred=True)]
    t = F.report_text(F.classify(rows, now=NOW), "Casey")
    assert "Loops waiting on Casey: 3" in t and "Would enter Lightning round (mode all): 1" in t
    assert "deferred 1, to-do 1" in t and "A@redmac: 2 / 1 / 1 / to-do 1" in t


def test_order_overdue_due_then_priority_then_oldest():
    # Casey, Dec 6, 9:47 AM: [the owner's words, omitted]
    # No due date: the loop's Priority line, then the oldest.
    rows = [row("A", "L-1", since="2026-11-01"), row("B", "L-2", since="2026-12-01", priority="1"),
            row("C", "L-3", since="2026-11-20", priority="P2"), row("D", "L-4", due="2026-12-09"),
            row("E", "L-5", due="2026-12-01", overdue=True), row("F", "L-6", priority="high",
                                                               since="2026-12-05")]
    items = F.classify(rows, now=NOW)["items"]
    # Dec 10, 2026 (old things get wrapped up): L-1 (no Priority line, normal) and L-3 (P2) are open
    # more than 14 days, so each ranks one step higher, level with L-2 (1) and L-6 (high); then the
    # oldest first. Until Dec 10: L-2, L-6, L-3, L-1 (Priority line, then the oldest).
    assert [i["id"] for i in items] == ["L-5", "L-4", "L-1", "L-3", "L-2", "L-6"]
    assert items[4]["priority"] == "1"
    young = [row("B", "L-2", since="2026-12-01", priority="1"), row("C", "L-3", since="2026-12-02", priority="P2"),
             row("A", "L-1", since="2026-12-03"), row("G", "L-7", since="2026-11-30", priority="low")]
    assert [i["id"] for i in F.classify(young, now=NOW)["items"]] == ["L-2", "L-3", "L-1", "L-7"]
    assert [F.priority_rank(p) for p in ("1", "P3", "High", "low", "", None)] == [1, 3, 1, 3, 99, 99]


def test_modes_all_is_the_default_and_due_keeps_only_dated_loops():
    # Default all since Dec 6, 9:47 AM (was due from 2:08 AM: [the owner's words, omitted]).
    assert F.DEFAULT_MODE == "all"
    assert [F.mode_of(v) for v in (True, False, None, "", "all", "due", "off", "x")] == \
        ["all", "off", "all", "all", "all", "due", "off", "all"]
    res = F.classify([row("A", "L-1", due="2026-12-09"), row("B", "L-2"), row("C", "L-3"),
                      row("D", "L-4", deferred=True)], now=NOW)
    due = F.apply_mode(res, "due")
    assert [i["id"] for i in due["items"]] == ["L-1"] and due["excluded"] == {"deferred": 1, "no-due": 2}
    assert due["no_question"] == 1 and due["mode"] == "due"
    assert len(F.apply_mode(res, "all")["items"]) == 3
    assert F.apply_mode(res, "off")["items"] == []


def test_due_report_lists_exactly_what_would_enter():
    res = F.apply_mode(F.classify([row("DeskBot", "L-47", due="2026-12-07", question="Ship now?"),
                                   row("CoinBot", "L-69", due="2026-12-12"), row("X", "L-1")],
                                  now=NOW), "due")
    t = F.report_text(res, "Casey")
    assert "Would enter Lightning round (mode due): 2" in t
    assert "DeskBot@redmac L-47: Pick the board finish | due 2026-12-07 | has Question" in t
    assert "CoinBot@redmac L-69: Pick the board finish | due 2026-12-12 | no Question" in t
    assert "X@redmac" not in t.split("These would enter")[1]


def test_all_list_every_open_loop_with_question_or_title():
    rows = [row("A", "L-1", deferred=True, deferred_until="2026-12-20"),
            row("B", "L-2", kind="to-do"),
            row("D", "L-1", blocked_by="external: Wade"),
            row("E", "L-1", status="closed"),
            row("F", "L-1", question="Matte or gloss?", due="2026-12-07"),
            row("G", "L-4", since="2026-11-20")]
    res = F.classify(rows, now=NOW)
    every = res["all"]
    # closed is never listed; every other open loop is, whatever keeps it out of the round
    assert [i["ref"] for i in every] == ["F@redmac/L-1", "G@redmac/L-4", "A@redmac/L-1",
                                         "B@redmac/L-2", "D@redmac/L-1"]
    f = every[0]
    assert (f["line"], f["due"], f["why"]) == ("Matte or gloss?", "2026-12-07", "")
    assert every[1]["line"] == "Pick the board finish"  # the title, never Closes when or notes
    a = next(i for i in every if i["agent"] == "A")
    assert (a["why"], a["deferred"]) == ("deferred", "2026-12-20")
    # the round's own items are unchanged
    assert [i["ref"] for i in res["items"]] == ["F@redmac/L-1", "G@redmac/L-4"]


def test_all_list_carries_the_estimate_only_when_the_loop_has_one():
    res = F.classify([row("A", "L-1", estimate_min=15), row("B", "L-2"),
                      row("C", "L-3", estimate_min="soon")], now=NOW)
    by = {i["agent"]: i["estimate_min"] for i in res["all"]}
    assert by == {"A": 15, "B": None, "C": None}


def test_estimate_line_is_parsed_in_minutes_or_none():
    import loops
    text = ("# Open loops: X\n\n## Open\n\n### L-1 One\n- Waits on: Casey\n- Since: 2026-12-01\n"
            "- Closes when: done\n- Estimate: 15 min\n- Status: open\n\n### L-2 Two\n"
            "- Waits on: Casey\n- Since: 2026-12-01\n- Closes when: done\n- Estimate: a while\n"
            "- Status: open\n\n### L-3 Three\n- Waits on: Casey\n- Status: open\n")
    got = {lp["id"]: lp["estimate_min"] for lp in loops.parse(text)["loops"]}
    assert got == {"L-1": 15, "L-2": None, "L-3": None}


# Casey, Dec 6, about 10:20 AM: [the owner's words, omitted]
#
# 
def test_a_due_date_counts_only_as_it_approaches():
    rows = [row("Far", "L-1", due="2027-12-06", since="2026-12-05"),
            row("Old", "L-2", since="2026-10-01"),
            row("Week", "L-3", due="2026-12-13"), row("Late", "L-4", due="2026-12-14"),
            row("Today", "L-5", due="2026-12-06"), row("Over", "L-6", due="2026-12-03"),
            row("Over1", "L-7", due="2026-12-05"), row("Tom", "L-8", due="2026-12-07"),
            row("Prio", "L-9", due="2027-01-30", priority="1")]
    res = F.classify(rows, now=NOW)
    # Dec 10, 2026: Old (open since Oct 1, over 14 days) ranks one step up, level with Prio (1), and
    # comes first as the older; it is marked old (30 days or more). Until Dec 10: Prio, Old, Late, Far.
    assert [i["agent"] for i in res["items"]] == \
        ["Over", "Over1", "Today", "Tom", "Week", "Old", "Prio", "Late", "Far"]
    assert [i["agent"] for i in res["items"] if i.get("old")] == ["Old"]
    assert [i["agent"] for i in res["all"]] == [i["agent"] for i in res["items"]]
    assert [i["agent"] for i in res["items"] if i["overdue"]] == ["Over", "Over1"]
    # The round's "due" mode: only overdue to within the window; a far date is counted as no-due.
    due = F.apply_mode(res, "due", now=NOW)
    assert [i["agent"] for i in due["items"]] == ["Over", "Over1", "Today", "Tom", "Week"]
    assert due["excluded"] == {"no-due": 4}
    # The window is the setting dueSoonDays (default 7).
    assert F.DUE_SOON_DAYS == 7 and F.soon_days_of(None) == 7 and F.soon_days_of("3") == 3
    assert F.soon_days_of(-1) == 7 and F.soon_days_of("x") == 7
    assert len(F.apply_mode(res, "due", soon_days=0, now=NOW)["items"]) == 4  # today, tomorrow stay


def test_due_tiers_flip_at_4_am_local():
    # Dec 7: the loop day starts at 4 AM ("tomorrow" starts in the morning, not at midnight).
    before = time.mktime((2026, 12, 7, 3, 59, 59, 0, 0, -1))
    after = time.mktime((2026, 12, 7, 4, 0, 1, 0, 0, -1))
    assert F.today_of(time.mktime((2026, 12, 7, 0, 0, 1, 0, 0, -1))) == date(2026, 12, 6)
    assert F.today_of(before) == date(2026, 12, 6) and F.today_of(after) == date(2026, 12, 7)
    tier = lambda now: F.DUE_TIERS[F.due_tier("2026-12-07", F.today_of(now))[0]]  # noqa: E731
    assert (tier(before), tier(after)) == ("tomorrow", "today")
    assert tier(time.mktime((2026, 12, 8, 4, 0, 1, 0, 0, -1))) == "overdue"
    # A loop due Dec 15 stays below an old loop with none until it comes within 7 days.
    rows = [row("Far", "L-1", due="2026-12-15"), row("Old", "L-2", since="2026-10-01")]
    assert [i["ref"] for i in F.sort_items(rows, before)] == ["Old/L-2", "Far/L-1"]
    assert [i["ref"] for i in F.sort_items(rows, time.mktime((2026, 12, 8, 9, 0, 0, 0, 0, -1)))] \
        == ["Far/L-1", "Old/L-2"]


def test_unreadable_due_is_no_date_and_flagged_for_the_log():
    assert F.due_tier("2026-02-31", date(2026, 12, 6)) == (F.LATER, None)
    assert F.due_tier("next week", date(2026, 12, 6)) == (F.LATER, None)
    res = F.classify([row("A", "L-1", due_invalid=True), row("B", "L-2", since="2026-10-01")],
                     now=NOW)
    assert [i["agent"] for i in res["all"]] == ["B", "A"]
    assert res["all"][1]["due_invalid"] is True and "due_invalid" not in res["all"][0]


# Casey, Dec 9, 2026, about 1:15 PM (CoinBot L-14 read at a list stop; CoinBot answered his
# "Which iPhone? The test iPhone?" with [the owner's words, omitted]): [the owner's words, omitted]
#
# The loop's latest note rides with each item (never read aloud: the line is unchanged), and
# a question back has one rule here and in the page (voice/web/loopround.js isQuestionBack).
QBACK_CASES = [  # the same table as voice/web/tests/loopcontext_1209.test.mjs
    ("Which iPhone? The test iPhone?", True), ("Which iPhone?", True), ("the test one?  ", True),
    ('he said "which one?"', True), ("(which build?)", True), ("Which iPhone\uff1f", True),
    ("Yes, the test iPhone.", False), ("Which iPhone is fine, either.", False), ("Do it", False),
    ("No.", False), ("What? No, ship it.", False), ("", False),
]


def test_asked_back_is_one_rule():
    for words, want in QBACK_CASES:
        assert F.asked_back(words) is want, words


def test_last_note_is_the_newest_dated_note_trimmed():
    notes = ["2026-11-21 CoinBot: by cable or TestFlight, then 9 device tests.",
             "2026-12-02 CoinBot: re-vet: not a question. Default is cable install.",
             "2026-11-30 CoinBot: an older note written below."]
    assert F.last_note(notes) == "2026-12-02 CoinBot: re-vet: not a question. Default is cable install."
    assert F.last_note(["undated", "2026-12-01 a: x", "2026-12-01 b: later in the file"]) == \
        "2026-12-01 b: later in the file"
    assert F.last_note([]) == "" and F.last_note(None) == ""
    long = F.last_note(["2026-12-09 x: " + "word " * 200])
    assert len(long) == F.NOTE_MAX and long.endswith("...")


def test_items_and_the_list_carry_the_latest_note_never_the_line():
    r = row("coinbot", "L-14", title="Timer location: install on his iPhone",
            question="Could you plug in your iPhone?", last_note="2026-12-02 CoinBot: cable install.")
    res = F.classify([r], now=NOW)
    assert res["items"][0]["note"] == "2026-12-02 CoinBot: cable install."
    assert res["items"][0]["line"] == "Could you plug in your iPhone?"  # notes are never read aloud
    assert res["all"][0]["note"] == "2026-12-02 CoinBot: cable install."
    assert "note" not in F.classify([row("DeskBot", "L-3")], now=NOW)["items"][0]
