"""A pile condenses or it is not a pile (Casey, Dec 6, 2026, 6:17 PM, FitBot, with a screenshot:
"summaries are just really crappy. It seems like it's repeating the same message that it shows
above, and either it should consume it and not display the original message or Don't repeat what
it's already showing.").

The screenshot: a reply bubble (6:11 PM, the midday check-in) and under it a pile bubble listing one
headline per reply from 11:13 AM on ("Logged your usual salmon portion and 2 slices of bacon at
eleven thirteen A em, so you're at 275 kcal." ...). Four defects, the bridge's part of each:
 1. the bubble repeats what is shown (the page: pileview.js consumes what it covers);
 2. headlines are the replies again: at most HEADLINE_WORDS each; under PILE_MIN_WORDS in all no
    pile at all; a summary at most SUMMARY_SHARE of the words it covers;
 3. the bubble showed the spoken form ("eleven thirteen A em"): the receipts keep each sentence's
    written form ("shown") and the pile uses it;
 4. the pile held replies from long before his latest message: nothing before it is in U.
    cd voice/bridge && python -m pytest tests/test_pile_condense_1206.py -q
"""

import asyncio

from app import pilesum
from app.chunker import Spoken, shown_field
from app.pilesum import PileSummarizer, detect, headline, unheard
from app.receipts import ReceiptStore
from test_pilesum import FakeRunner, reply

# FitBot, Dec 6 (ids made up, times and shapes from the screenshot): each log answered a message of
# his sent from the app (origin None, a bridge turn id).
H = 1796572800  # 9:00 AM MST, seconds
LOGS = [
    ("a1131", H + 2 * 3600 + 13 * 60, "Logged your usual salmon portion and 2 slices of bacon at 11:13 AM, so you're at 275 kcal."),
    ("a1114", H + 2 * 3600 + 14 * 60, "Logged 2 string cheese at 11:14 AM, so you're at 435 kcal."),
    ("a0108", H + 4 * 3600 + 8 * 60, "Logged one whipped cream at 1:08 PM."),
    ("a0200", H + 5 * 3600, "Logging 7 oz of gyro."),
    ("a0342", H + 6 * 3600 + 42 * 60, "Logged a Lemon bar at 3:42 PM."),
]
CHECKIN = ("a0611", H + 9 * 3600 + 11 * 60, "Logged 6, 5, 8 as your midday check-in. Your morning was already in as 4, 4, 4, so tell me if you meant to replace that instead.")


def fitbot(tmp_path):
    st = ReceiptStore(tmp_path / "r.json")
    for tid, t0, text in LOGS + [CHECKIN]:
        reply(st, "s", tid, [text], origin=None, t0=t0)
    return st


def test_4_replies_before_his_latest_message_are_not_in_the_pile(tmp_path, monkeypatch):
    # The store keeps unheard replies by their age against the newest one, which is stamped with the
    # clock while it is written: held at that evening, so the test never ages out (it failed from
    # Dec 8, 11:13 AM, 48 h after the first log, and blocked every voice deploy after it).
    import time as _time
    monkeypatch.setattr(_time, "time", lambda: float(H + 10 * 3600))
    u = unheard(fitbot(tmp_path).raw("s"))
    assert [t["turn_id"] for t in u["turns"]] == ["a0611"], "only the answer to his latest message"
    assert u["before"] == 5 and u["cut"] == CHECKIN[1]
    assert detect(fitbot(tmp_path).raw("s")) is None, "one reply: played and shown in full, no bubble"


def test_2_headlines_are_about_eight_words(tmp_path):
    h = headline(LOGS[0][2])
    assert len(h.split()) <= pilesum.HEADLINE_WORDS and h.endswith("...")
    assert headline("Logging 7 oz of gyro.") == "Logging 7 oz of gyro."


def test_2_short_replies_are_never_a_pile(tmp_path):
    # Four short news replies after his message: 30 words in all, under PILE_MIN_WORDS.
    st = ReceiptStore(tmp_path / "r.json")
    reply(st, "s", "his1", ["Got it, logging now."], origin=None, t0=10)
    for i, (tid, _, text) in enumerate(LOGS[2:]):
        reply(st, "s", f"ext-{tid}", [text], t0=11 + i)
    u = unheard(st.raw("s"))
    # "Got it, logging now." is an acknowledgement: never in U since Dec 6, 10:45 PM (pilesum.is_ack).
    assert u["count"] == 3 and u["words"] < pilesum.PILE_MIN_WORDS
    assert detect(st.raw("s")) is None
    ps = PileSummarizer(st, tmp_path, runner=FakeRunner(), agent_name=lambda sid: "FitBot", last_message=lambda sid: "")
    b = ps.brief("s")
    assert b["pile"] is None and all("texts" in t for t in b["turns"]), "no pile: the replies come along to be played in full"


def test_2_the_summary_is_at_most_half_of_what_it_covers(tmp_path):
    st = ReceiptStore(tmp_path / "r.json")
    reply(st, "s", "his1", ["Got it."], origin=None, t0=10)
    for i, (tid, _, text) in enumerate(LOGS):
        reply(st, "s", f"ext-{tid}", [text], t0=11 + i)
    pile = detect(st.raw("s"))
    assert pile and pile["words"] >= pilesum.PILE_MIN_WORDS
    limit = pilesum.summary_limit(pile["words"])
    assert limit <= pile["words"] // 2 and limit <= pilesum.TOTAL_WORDS
    # The model gets the budget, and the rule to condense alike replies into totals.
    assert f"{min(limit, pilesum.SUMMARY_WORDS)} words" in pilesum.system_prompt("Casey", "FitBot", limit)
    assert "totals and the latest state" in pilesum.system_prompt()
    # An answer over the limit is cut at a sentence end; one that cannot fit leaves the headlines.
    long = {"changed": "You logged five foods today. " + " ".join(["Every item went in with its calories and time."] * 4), "needs": ""}
    runner = FakeRunner(answer=long)
    ps = PileSummarizer(st, tmp_path, runner=runner, agent_name=lambda sid: "FitBot", last_message=lambda sid: "", debounce=0.01)
    asyncio.run(ps.check("s"))
    got = ps.state("s")["pile"]
    assert got["state"] == "ready" and len(got["summary"]["text"].split()) <= limit
    st2 = ReceiptStore(tmp_path / "r2.json")
    reply(st2, "s", "his1", ["Got it."], origin=None, t0=10)
    for i, (tid, _, text) in enumerate(LOGS):
        reply(st2, "s", f"ext-{tid}", [text], t0=11 + i)
    ps2 = PileSummarizer(st2, tmp_path / "b", runner=FakeRunner(answer={"changed": " ".join(["word"] * 80) + ".", "needs": ""}),
                         agent_name=lambda sid: "FitBot", last_message=lambda sid: "", debounce=0.01)
    (tmp_path / "b").mkdir(exist_ok=True)
    asyncio.run(ps2.check("s"))
    got2 = ps2.state("s")["pile"]
    assert got2["state"] == "fallback" and got2["reason"] == "too long"


def test_3_the_pile_shows_the_written_form(tmp_path):
    # The chunker's sentence is spoken ("eleven thirteen A em") and carries its written form.
    s = Spoken("Logged it at eleven thirteen A em.", "Logged it at 11:13 AM.")
    assert shown_field(s) == {"shown": "Logged it at 11:13 AM."}
    assert shown_field("Plain.") == {} and shown_field(Spoken("Same.", "Same.")) == {}
    st = ReceiptStore(tmp_path / "r.json")
    st.on_event("s", {"type": "turn_start", "turn_id": "his1", "origin": None})
    st.on_event("s", {"type": "sentence", "turn_id": "his1", "index": 0, "text": str(s), **shown_field(s)})
    st.on_event("s", {"type": "turn_end", "turn_id": "his1"})
    row = st.raw("s")[0]
    assert row["sentences"] == ["Logged it at eleven thirteen A em."], "what is spoken is unchanged"
    assert pilesum.row_text(row) == "Logged it at 11:13 AM."
    t = unheard(st.raw("s"))["turns"][0]
    assert "11:13 AM" in t["headline"] and "A em" not in t["headline"]
    assert t["texts"] == ["Logged it at eleven thirteen A em."], "the phone still plays the spoken sentences"


def test_a_bubble_made_on_the_phone_marks_its_replies_heard(tmp_path):
    # The phone folds replies the bridge's list does not have yet (hash "local-..."); heard to its end,
    # it names them, and only those in U are marked.
    st = ReceiptStore(tmp_path / "r.json")
    reply(st, "s", "his1", ["The scale synced."], origin=None, t0=10)  # not an acknowledgement (those are never in U)
    reply(st, "s", "ext-x", ["One."], t0=11)
    ps = PileSummarizer(st, tmp_path, runner=FakeRunner(), agent_name=lambda sid: "FitBot", last_message=lambda sid: "")
    out = ps.heard("s", "local-his1.ext-x.nope", ["his1", "ext-x", "nope"])
    assert out == {"ok": True, "marked": 2}
    assert unheard(st.raw("s"))["count"] == 0
