"""Acknowledgements are never unheard (Casey, Dec 6, 2026, about 10:45 PM: [the owner's words, omitted]
). His log: a stop at 10:30 PM
said a skipped [ack] answer again because the bridge's unheard set (U) held it. pilesum.is_ack, the
page's replykind.js roundAck test.
    cd voice/bridge && python -m pytest tests/test_ackround_1206.py -q
"""

from app import pilesum
from app.pilesum import in_unheard, is_ack, unheard

ACK24 = ["Got it, I have noted your answer on the loop and will carry it forward with the rest of the plan.",
         "Nothing else is needed from you."]


def row(tid, sentences, declared=None, origin=None, t0=100.0):
    return {"turn_id": tid, "sentences": sentences, "declared": declared, "origin": origin, "ended": True,
            "t0": t0, "heard": []}


def test_a_declared_ack_of_any_length_is_never_in_u():
    assert is_ack(row("a3104350bb42", ACK24, "ack"))
    assert not in_unheard(row("a3104350bb42", ACK24, "ack"))


def test_an_unmarked_or_short_news_reply_that_only_confirms_is_not_in_u():
    assert not in_unheard(row("t1", ["Got it, will do."]))
    assert not in_unheard(row("t2", ["Noted, thanks."], "news"))


def test_when_unsure_it_stays_in_u():
    for s, d in ((["Got it, should I deploy now?"], None), (["Got it, deployed 3 files."], None),
                 (["The build is live."], None), (["Got it."], "needs"),
                 (["Noted, the build is green and I pushed it."], None),
                 (["Understood, I will keep the plan as it is and tell the team about it tomorrow."], "news")):
        assert in_unheard(row("t", s, d)), s


def test_u_of_a_session_leaves_the_ack_out_and_keeps_the_news():
    u = unheard([row("ext-n", ["The deploy finished and the site is live on the new domain now."], "news", "agent", 100.0),
                 row("d063615f89d4", ACK24, "ack", None, 90.0)])
    assert [t["turn_id"] for t in u["turns"]] == ["ext-n"]
    assert pilesum.CONFIRM_NEWS_WORDS == 12
