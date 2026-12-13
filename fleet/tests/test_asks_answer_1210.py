"""Only his answer closes an ask (asks.answers_ask, Dec 10, 2026).

At 2:45 PM the ledger closed The Surveyor's open ask A-387 ("should the older one still play?")
with his next message in that session, [the owner's words, omitted]
, a question back about something else, and then refused the agent's repeat as "already
answered". The rule now is the loops' rule of the same day (loopfeed.holds_as_answer): words, not a
question back or a request for context, and plausibly about the ask. Neutral names only."""
import datetime as dt

import asks
import loopfeed

T0 = dt.datetime(2026, 12, 10, 14, 33).timestamp()
ASK = "One question from it: when an older reply repeats the newer answer, should the older one still play?"


def rec(text=ASK, **kw):
    return asks.new_record(kw.pop("id", "A-1"), "s-b", text, kw.pop("created", T0), state="open", **kw)


def test_a_question_back_never_answers():
    for said in ["A banner at the top says you are waiting on me, and tapping it "
                 "shows nothing new. "
                 "What was that about?",
                 "Which one?", "I need more context", "what are you referring to",
                 "Is this something you have seen? \"",
                 ""]:
        assert asks.answers_ask(ASK, said) is False, said


def test_a_direct_answer_does():
    for said in ["Yes", "skip it", "keep both", "No, only if it adds something", "Not now, later",
                 "Skip the older one whenever the newer reply already says the same thing, "
                 "it wastes my time to hear it twice."]:
        assert asks.answers_ask(ASK, said) is True, said


def test_a_long_message_on_another_topic_does_not():
    said = ("The duplicate questions in the round from two agents about the same thing need a "
            "guard, please add it to tomorrow's build and tell the operator.")
    assert asks.answers_ask(ASK, said) is False


def test_the_same_question_back_rule_as_the_loops():
    for said in ["What do you mean.", "Print now?", "yes", "remind me what this is", "go ahead"]:
        assert asks.asked_back(said) == loopfeed.asked_back(said), said
    assert asks.CONTEXT_ASK_WORDS == loopfeed.CONTEXT_ASK_WORDS
    assert asks._CONTEXT_ASK.pattern == loopfeed._CONTEXT_ASK.pattern


def test_close_by_prompt_skips_a_question_back_and_takes_his_answer():
    back = {"ts": T0 + 600, "text": "I clicked the red banner and saw nothing new. What was that about?"}
    r = rec()
    assert asks.close_by_prompt(r, T0 + 600, [back], "builder", T0 + 700) == {}
    assert asks.not_answered_by(r, [back]) == back
    ans = {"ts": T0 + 900, "text": "skip the older one"}
    upd = asks.close_by_prompt(r, T0 + 900, [back, ans], "builder", T0 + 950)
    assert upd["state"] == "answered" and upd["answer"]["words"] == "skip the older one"
    assert asks.not_answered_by(r, [back, ans]) is None


def test_no_words_at_all_is_still_the_relay_close():
    """His words came through a relayed message (not captured): kept as before, without words, so
    an answer he gave through the operator is not asked again."""
    upd = asks.close_by_prompt(rec(), T0 + 60, [None], "builder", T0 + 70)
    assert upd["state"] == "answered" and upd["answer"]["by"] == "relay"
    assert asks.not_answered_by(rec(), [None]) is None


def test_a_repeat_while_open_is_the_open_ask_not_a_refusal():
    led = {"asks": {"A-1": rec()}}
    again = rec("The question itself: when an older reply repeats the newer answer, should the "
                "older one still play, or be skipped?", id="")
    verdict, _, m = asks.gate(again, led, T0 + 900)
    assert verdict == "open" and m["id"] == "A-1"
