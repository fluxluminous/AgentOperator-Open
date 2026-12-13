"""The ask ledger's pure decisions (asks.py): normalizing, matching, the 4-word floor,
deferrals read from the owner's words, the gate, ready() and closing by prompt.

Why (the owner, 2026-12-02): agents kept asking him things he had already answered or done.
Nothing here touches a file, a session or a phone."""
import datetime as dt

import pytest

import asks
import fleet

T0 = dt.datetime(2026, 12, 2, 15, 0).timestamp()  # a Wednesday, 3:00 PM local
C = asks.cfg({})
C_ON = asks.cfg({"auto_loops": "on"})  # unanswered asks become loops (off by default)


def rec(text, sid="s1", state="open", **kw):
    return asks.new_record(kw.pop("id", "A-1"), sid, text, kw.pop("created", T0), state=state, **kw)


@pytest.mark.parametrize("text", [
    "Ok to pay $11 for the board (5m)?", "pick FABCO or CUTWay... ", "waiting 3 hours: push it?",
    "", "Should I MERGE it, yes?"])
def test_norm_equals_fleet_ask_norm(text):
    assert asks.norm(text) == fleet._ask_norm(text)


def test_distinctive_words_drop_stop_words_and_keep_numbers():
    assert asks.words("Should I push the LED fix to main?") == {"push", "led", "fix", "main"}
    assert "$11" in asks.words("ok to pay $11?")


def test_match_needs_four_distinctive_words_on_both_sides():
    a, b = rec("Ok to deploy?"), rec("ok to deploy now?")
    assert asks.match(a, b) == ""  # short asks never count as duplicates
    a = rec("Should I push the LED fix to main and deploy?")
    b = rec("Push the LED fix to main and deploy it?")
    assert asks.match(a, b) == "duplicate"


def test_match_same_session_or_loop_only_other_sessions_are_similar_at_most():
    a = rec("Should I push the LED fix to main and deploy?")
    b = rec("Should I push the LED fix to main and deploy?", sid="s2")
    assert asks.match(a, b) == "similar"
    b = rec("Should I order the walnut frame from the usual shop?", sid="s1")
    assert asks.match(a, b) == ""
    a2 = rec("Order the walnut frame from the usual shop now?", sid="x", loop_id="L-7", agent="art")
    b2 = rec("Order the walnut frame from the usual shop?", sid="y", loop_id="L-7", agent="art")
    assert asks.match(a2, b2) == "duplicate"


def test_same_is_identity_for_rewording_and_truncation():
    assert asks.same("pick FABCO or CUTWay for the board?", "pick FABCO or CUTWay for the...")
    assert not asks.same("pick FABCO or CUTWay?", "the push to main needs a grant")


def _local(ts):
    return dt.datetime.fromtimestamp(ts)


@pytest.mark.parametrize("words,state,expect", [
    ("not now", "deferred", ("Dec 3", 9)),
    ("later, I'm driving", "deferred", ("Dec 3", 9)),
    ("tomorrow", "deferred", ("Dec 3", 9)),
    ("tonight", "deferred", ("Dec 2", 20)),
    ("next week", "deferred", "capped"),           # next Monday is past the 3-day cap
    ("remind me friday", "deferred", ("Dec 4", 9)),
    ("park it until 2026-12-20", "deferred", ("Dec 20", 9)),  # an explicit date is not capped
    ("no rush", "someday", None),
    ("whenever", "someday", None),
    ("yes, later add tests", None, None),          # a decision word wins
    ("go ahead and do it", None, None),
    ("use the walnut one", None, None),
])
def test_deferral_table(words, state, expect):
    d = asks.deferral(words, T0)
    if state is None:
        assert d == {}
        return
    assert d["state"] == state
    if expect is None:
        assert d["until"] is None
    elif expect == "capped":
        assert d["until"] == T0 + 3 * 86400
    else:
        t = _local(d["until"])
        assert (t.strftime("%b ") + str(t.day), t.hour) == expect


def test_close_by_prompt_keeps_his_first_words_after_the_ask():
    r = rec("Should I push the LED fix to main?", created=T0)
    said = [{"ts": T0 - 50, "text": "earlier words"}, {"ts": T0 + 60, "text": "yes push it"},
            {"ts": T0 + 90, "text": "and then deploy"}]
    upd = asks.close_by_prompt(r, T0 + 90, said, "sketch2cnc", T0 + 100)
    assert upd["state"] == "answered" and upd["answer"]["words"] == "yes push it"
    assert upd["answer"]["by"] == "prompt" and upd["answer"]["where"] == "sketch2cnc"


def test_close_by_prompt_without_words_is_a_relay_and_needs_a_later_prompt():
    r = rec("Should I push the LED fix to main?", created=T0)
    assert asks.close_by_prompt(r, T0 - 1, [], "x", T0 + 5) == {}
    upd = asks.close_by_prompt(r, T0 + 30, [None], "x", T0 + 40)
    assert upd["answer"]["by"] == "relay" and upd["answer"]["words"] == ""
    r["reopened"] = T0 + 100  # a re-opened ask counts only prompts after it re-opened
    assert asks.close_by_prompt(r, T0 + 50, [], "x", T0 + 200) == {}


def test_close_by_prompt_reads_a_deferral():
    r = rec("Should I order the walnut frame now?", created=T0)
    upd = asks.close_by_prompt(r, T0 + 10, [{"ts": T0 + 10, "text": "not now"}], "art", T0 + 20)
    assert upd["state"] == "deferred" and upd["deferred_until"] > T0


def _ledger(*records):
    return {"next": 10, "asks": {r["id"]: r for r in records}}


def test_gate_verdicts():
    answered = rec("Should I push the LED fix to main and deploy?", id="A-1", state="answered",
                   answer={"words": "yes", "at": T0 + 60, "by": "prompt", "where": "s2c"})
    led = _ledger(answered)
    again = rec("Push the LED fix to main and deploy now?", id="", created=T0 + 600)
    v, why, m = asks.gate(again, led, T0 + 700, C)
    assert v == "answered" and m["id"] == "A-1" and "'yes'" in why and "s2c" in why
    again["reopen_reason"] = "Re-asking because the fix changed: push the LED fix to main?"
    assert asks.gate(again, led, T0 + 700, C)[0] == "reopen"
    other = rec("Which walnut frame should I order today?", id="", created=T0 + 600)
    assert asks.gate(other, led, T0 + 700, C)[0] == "new"
    old = rec("Push the LED fix to main and deploy now?", id="", created=T0 + 15 * 86400)
    assert asks.gate(old, led, T0 + 15 * 86400, C)[0] == "new"  # past keep_days
    opened = rec("pick FABCO or CUTWay for the board?", id="A-2")
    v, _, m = asks.gate(rec("pick FABCO or CUTWay for the board", id=""), _ledger(opened), T0, C)
    assert v == "open" and m["id"] == "A-2"


def test_gate_a_hard_answer_is_not_reopened_by_a_reason():
    hard = rec("Should I push the LED fix to main and deploy?", id="A-1", state="answered",
               answer={"words": "no", "at": T0 + 60, "by": "voice", "where": "operator"})
    again = rec("Push the LED fix to main and deploy now?", id="", created=T0 + 600,
                reopen_reason="Re-asking because it changed")
    assert asks.gate(again, _ledger(hard), T0 + 700, C)[0] == "answered"


def test_reask_reason_marker():
    assert asks.reask_reason("Re-asking because the size changed: which size should I order?")
    assert asks.reask_reason("I am asking again: which size?")
    assert asks.reask_reason("Which size should I order?") == ""


def test_ready_and_expire():
    r = rec("Should I push the LED fix to main?", verified_at=T0)
    assert asks.ready(r, T0 + 29 * 60, C) and not asks.ready(r, T0 + 31 * 60, C)
    assert not asks.ready(dict(r, verified_at=None), T0, C)
    d = dict(r, state="deferred", deferred_until=T0 + 100)
    assert not asks.expire(d, T0 + 99) and asks.expire(d, T0 + 100)


def test_next_id_is_never_reused_and_prune_archives_old_records():
    led = _ledger(rec("x", id="A-10"))
    assert asks.next_id(led) == "A-11" and asks.next_id(led) == "A-12"
    led["asks"]["A-10"].update(state="answered", closed=T0)
    gone = asks.prune(led, T0 + 15 * 86400, C)
    assert [g["id"] for g in gone] == ["A-10"] and led["asks"] == {}
    assert asks.next_id(led) == "A-13"


def test_dead_reason_and_dropped_note_text():
    r = rec("pick FABCO?", id="A-4", state="answered",
            answer={"words": "FABCO", "at": T0, "by": "prompt", "where": "ZestFX"})
    note = asks.dropped_note("A-4", asks.dead_reason(r))
    assert note.startswith("(fleet: dropped A-4, already answered by the owner at Dec 2, 3:00 PM")
    assert "in ZestFX: 'FABCO'" in note and "—" not in note
    assert asks.dead_reason(rec("x")) == "" and asks.dead_reason({}) == ""


def test_cfg_garbage_keeps_defaults():
    c = asks.cfg({"mode": "loud", "fresh_min": "x", "min_words": -1, "keep_days": 7})
    assert c["mode"] == "on" and c["fresh_min"] == 30 and c["min_words"] == 4
    assert c["keep_days"] == 7 and asks.cfg({"mode": "log"})["mode"] == "log"


# ------------------------------------------------------------------ Job 2: the front door

@pytest.mark.parametrize("text", [
    "Claude Code login successful", "Login successful.", "claude login was successful",
    "Authentication successful", "Sign-in complete"])
def test_status_notices_are_not_asks(text):
    assert asks.not_an_ask(text)


@pytest.mark.parametrize("text", [
    "Claude needs your permission to use Bash", "Was the login successful?",
    "Should I check whether the login successful page loads?", "login failed, can you sign in",
    "needs you", ""])
def test_real_asks_and_prompts_are_not_status_notices(text):
    assert not asks.status_notice(text)


# The 13 asks the fleet detected during the Lightning round of Dec 6 to 7 (asks.jsonl,
# "recorded" with source "detected", 10:30 PM to 12:12 AM). Casey, Dec 7: [the owner's words, omitted]
# . The 8 questions stay
# asks; the 5 statements are not asks, so they never become "Unanswered" loops.
NIGHT_QUESTIONS = [
    "Do you want that?",                                                              # A-144
    "Should the bolt show questions left instead of agents?",                         # A-146
    "Should I look into showing those on your phone so you can tap the answer yourself?",  # A-148
    "Will you check out that cart, or would you rather I back-order the original board at "
    "Seeed instead?",                                                                 # A-150
    "Which caption, as written or edited?",                                           # A-151
    "Do you mean Tuesday, or should it move to Monday?",                              # A-152
    "May I install it?",                                                              # A-154
    "What would you like me to find?",                                                # A-155
]
NIGHT_STATEMENTS = [
    "I'll send you the video and the caption to approve before anything is scheduled.",  # A-147
    "Tomorrow I'll remind you of both things at once, since both need you at a computer: the "
    "signed-in check of the editor, and the Cloudflare login.",                       # A-149
    "The reworded dialog rule is drafted in the handoff for Casey to approve.",       # A-153
    "Close the private window without logging out, then approve the new-login alert on your "
    "phone.",                                                                         # A-156
    "Five drafts are open, and the team covers them in Thursday's session.",       # A-157
]


@pytest.mark.parametrize("text", NIGHT_QUESTIONS)
def test_the_nights_real_questions_are_still_asks(text):
    assert asks.a_question(text) and not asks.not_an_ask(text)
    # a loop still needs min_words distinctive words, as before ([the owner's words, omitted] is too bare)
    assert asks.needs_loop(rec(text), LATER, C_ON) is (len(asks.words(text)) >= C_ON["min_words"])


@pytest.mark.parametrize("text", NIGHT_STATEMENTS)
def test_the_nights_statements_are_not_asks_and_never_loops(text):
    assert not asks.a_question(text) and asks.not_an_ask(text)
    assert not asks.needs_loop(rec(text), LATER, C_ON)
    assert asks.needs_loop(rec(text, source="ask_owner"), LATER, C_ON)  # ask_owner: untouched


@pytest.mark.parametrize("text", [
    "Claude needs your permission to use Bash", "needs you",
    "choose zeststuff.com home page option A, B, or C", "plug both Mosaics into bluemac by USB",
    "Nora's GitHub username (or OK to try their email) to add them",
    'You asked "can we ship tonight?" and it shipped at 9 PM.',  # his words, not a question to him
    "[needs you] Done, it is live.",
    "The build is done and the reason the cache was stale is in the log...",
])
def test_statements_quotes_and_notices_are_not_asks(text):
    assert asks.not_an_ask(text)


@pytest.mark.parametrize("text", [
    'Are "Updating, one moment" before and "Updated" after the right words?',
    'Is she the chat called "Amaris"?',
    "[needs you] Re-asking because the fleet matched it to another answer: shall I go on?",
    "Built it. Should I order the 40 boards tonight? I can wait until Monday.",
    # cut short by the fleet, question mark lost: the sentence it was cut in asks
    "Do you want me to draft short descriptions for the seven uploader firmwares that have no...",
    "Still open: for the big one's grains, do you want the quick per-piece strength setting now...",
    "Still open: can both Mosaics (the big Zillij and the mini) be plugged into bluemac by USB at...",
    "Which Cloudflare domain or hostname should TeamClip's permanent address use (for example edit.yourd",
    "login failed, can you sign in",  # no closing stop: cut short, and it asks
])
def test_questions_with_quotes_markers_or_cut_short_are_asks(text):
    assert not asks.not_an_ask(text)


def test_checked_list_takes_a_list_or_a_sentence_and_drops_empty_words():
    assert asks.checked_list(["memory", " OPEN_LOOPS.md L-7 ", ""]) == ["memory", "OPEN_LOOPS.md L-7"]
    assert asks.checked_list("memory; HANDOFF.md\nlogs") == ["memory", "HANDOFF.md", "logs"]
    assert asks.checked_list("memory, notes and the handoff") == ["memory, notes and the handoff"]
    assert asks.checked_list("none") == [] and asks.checked_list(["n/a", "-"]) == []
    assert asks.checked_list(None) == [] and asks.checked_list("") == []


def test_same_persona_matches_across_a_clear():
    a = rec("Should I push the LED fix to main and deploy?", sid="old", agent="sketch2cnc",
            machine="redmac", persona=True, state="answered")
    b = rec("Push the LED fix to main and deploy now?", sid="new", agent="Sketch2CNC",
            machine="redmac", persona=True)
    assert asks.match(a, b) == "duplicate"
    assert asks.match(a, dict(b, persona=False)) != "duplicate"  # a title is not enough
    assert asks.match(a, dict(b, machine="bluemac")) != "duplicate"


def test_queue_is_checked_fresh_open_undeduped_and_hard_first():
    led = _ledger(
        rec("Which walnut frame should I order for the gallery?", id="A-1", sid="s1",
            created=T0, verified_at=T0 + 600, checked=["memory"]),
        rec("Order which walnut frame for the gallery piece?", id="A-2", sid="s1",
            created=T0 + 60, verified_at=T0 + 600, checked=["memory"]),  # a duplicate of A-1
        rec("Should I pay $11 for the board?", id="A-3", sid="s2", created=T0 + 120,
            verified_at=T0 + 600),                                          # not checked
        rec("Should I push the LED fix to main?", id="A-4", sid="s3", created=T0 + 180,
            verified_at=T0 - 3600, checked=["logs"]),                      # stale
        rec("Join the test board to the shop Wi-Fi", id="A-5", sid="s4", created=T0 + 240,
            verified_at=T0 + 600, kind="hard_block", source="hard_block", priority=3),
        rec("Which color for the case?", id="A-6", sid="s5", created=T0 + 300,
            verified_at=T0 + 600, checked=["notes"], deferred_until=T0 + 9999),
        rec("Pick the font for the label?", id="A-7", sid="s6", created=T0 + 360,
            verified_at=T0 + 600, checked=["notes"], state="answered"))
    rows = asks.queue(led, T0 + 900, C)
    assert [r["id"] for r in rows] == ["A-5", "A-1"]
    pub = asks.public(rows[0], T0 + 900)
    assert pub["hard_block"] and pub["verified"].startswith("the fleet: the hard block is still open")
    pub = asks.public(rows[1], T0 + 900)
    assert pub["checked"] == ["memory"] and pub["verified"] == "checked by the asking agent 5 minutes ago"
    assert pub["since"] == "Dec 2, 3:00 PM"


def test_hook_text_names_the_next_ask_or_is_empty():
    assert asks.hook_text([], T0) == ""
    r = rec("Which walnut frame should I order?", id="A-9", agent="ArtBot", verified_at=T0,
            checked=["OPEN_LOOPS.md L-7"])
    t = asks.hook_text([r], T0 + 240)
    assert t.startswith("[operator queue] 1 ask checked and fresh waits on the owner. Next: A-9")
    assert "ArtBot" in t and "4 minutes ago" in t and "L-7" in t and "owner_answered" in t
    assert "—" not in t


def test_defer_until_date_words_condition_or_his_words():
    ts, cond, explicit = asks.defer_until("2026-12-20", "later", T0, C)
    assert _local(ts).day == 20 and cond == "" and explicit
    ts, cond, _ = asks.defer_until("friday", "", T0, C)
    assert _local(ts).day == 4 and _local(ts).hour == 9
    ts, cond, explicit = asks.defer_until("after the board arrives", "not now", T0, C)
    assert ts is None and cond == "after the board arrives" and explicit
    ts, cond, explicit = asks.defer_until("", "next week", T0, C)
    assert ts == T0 + 3 * 86400 and not explicit  # read from his words: capped


def test_prior_quotes_his_words_and_when():
    r = rec("pick FABCO?", id="A-4", state="deferred", deferred_until=T0 + 86400,
            answer={"words": "after the trip", "at": T0, "by": "voice", "where": "operator"})
    p = asks.prior(r)
    assert p["his_words"] == "after the trip" and p["at"] == "Dec 2, 3:00 PM"
    assert p["recorded"] == "from his own words" and p["until"] == "Dec 3, 3:00 PM"


# ---------------------------------------------------------------- unanswered asks become loops (A19)
# Casey, Dec 5, 6:46 PM: [the owner's words, omitted].

Q = "Ship the 40 boards now or wait for the new stencil?"
LATER = T0 + 121 * 60


@pytest.mark.parametrize("kw, now, want", [
    ({}, LATER, True),                                                     # open, 2 hours on
    ({}, T0 + 119 * 60, False),                                            # not yet 2 hours
    ({"state": "withdrawn", "wait_ended": T0 + 60}, LATER, True),          # agent moved on, never answered
    ({"state": "withdrawn", "wait_ended": T0, "dup_of": "A-0"}, LATER, False),  # a repeat
    ({"state": "answered", "answer": {"words": "now", "at": T0}}, LATER, False),
    ({"state": "deferred", "deferred_until": LATER + 9}, LATER, False),
    ({"loop_id": "L-7"}, LATER, False),                                    # it has a loop
    ({"auto_loop": {"loop": "L-12"}}, LATER, False),                       # done already
    ({"auto_loop_tried": LATER - 60}, LATER, False),                       # failed a minute ago
    ({"auto_loop_tried": LATER - 7 * 3600}, LATER, True),                  # tried again later
    ({"kind": "hard_block", "source": "hard_block"}, LATER, False),
    ({"source": "self_clear", "ref": {"self_clear": "r1"}}, LATER, False),
    ({"source": "ask_owner"}, LATER, True),
])
def test_needs_loop_table(kw, now, want):
    state = kw.pop("state", "open")
    assert asks.needs_loop(rec(Q, state=state, **kw), now, C_ON) is want


def test_a_bare_go_ahead_question_or_a_status_notice_is_not_a_loop():
    assert not asks.needs_loop(rec("Shall I go on?"), LATER, C_ON)
    assert not asks.needs_loop(rec("Claude Code login successful"), LATER, C_ON)
    assert not asks.needs_loop(rec(Q), LATER, asks.cfg({"auto_loops": "off"}))


def test_auto_loops_are_off_unless_owner_turns_them_on():
    """Merge safety review, 2026-12-06: nothing writes into another agent's OPEN_LOOPS.md until
    he says yes, so the default (no config, or a config without the key) is off."""
    assert C["auto_loops"] == "off" and asks.DEFAULTS["auto_loops"] == "off"
    assert not asks.needs_loop(rec(Q), LATER, C) and not asks.needs_loop(rec(Q), LATER)
    assert asks.needs_loop(rec(Q), LATER, C_ON)


def test_the_loop_lines_say_what_and_since_when():
    f = dict(asks.loop_fields(rec(Q, id="A-41"), "Casey", "2026-12-06"))
    assert f["Waits on"] == "Casey" and f["Question"] == Q and f["Status"] == "open"
    assert f["Closes when"] == "he answers it (fleet ask A-41)" and f["Since"] == "2026-12-02"
    assert f["Notes"][0].startswith("2026-12-06 fleet: added by the fleet, because he has not "
                                    "answered this since Dec 2, 3:00 PM (A-41).")
    assert asks.loop_title("x " * 80).startswith("Unanswered: x x") and len(asks.loop_title("x " * 80)) <= 82
