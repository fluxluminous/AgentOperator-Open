"""The Lightning round's re-ask gates (Dec 12, 2026; app/roundgates.py, app/liveround.py).

The owner's complaint: an agent asked him the very same question several times. The fixtures model
the cases of one afternoon (round-repeats audit), reworded with made-up subjects:
- ZestStuff's opening readied 2:39:44 PM; he settled it with that agent live by 2:53:49 PM; it was said
  at 3:19 PM in the next round (gate 1).
- CoinBot's supplier opening said at 5:36 PM, answered 5:37:33 PM, registered again word for word (gate 2).
- An opening that repeats the agent's own last reply (gate 3).
The fleet run is a stub: no session, inbox or ssh is touched.
"""
import datetime
import json

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import livehandoff as H
from app import liveround as R
from app import roundgates as G

from test_liveround import Clock, book, events, stop


def at(hh, mm, ss=0):
    return datetime.datetime(2026, 12, 12, hh, mm, ss).timestamp()


FLEX_OPENING = ("Have you made the Google sign-in client for zeststuff.com yet? If so, I'll open the two boxes "
                "for its I D and secret.")
FLEX_REWORDED = ("Have you made the Google sign-in client for zeststuff.com yet? The steps are in my chat. If it's "
                 "done, I'll open the two boxes for its I D and secret.")
SUPPLIER = ("When you are next at a Mac: in ShopBooks, open Suppliers, press Add a supplier under the Mill "
            "Street connection and sign in to the mill's portal, keeping the four flour accounts and the rye "
            "order ticked. Can you do that tonight?")
CHASE_ANSWER = "Can I do it from my phone instead?"
STALL = ("On the market stall: from now on, should stall takings that never reach the till get their own "
         "rows in the books, added only after you mark each one a sale, or is having the stall names and "
         "notes on the till rows enough?")
ANTI_REPLY = ("Your request came through and I unlocked fifteen minutes of the reading app. Open the reading "
              "app in FocusKeeper and give it a few minutes: does the home page show Your shelf with Tom's picks?")


def gev(tmp_path):
    p = tmp_path / "round-gates.jsonl"
    return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


def answered_once(b, c, sid, agent, opening, answer, when):
    """He was brought to opening and answered it at when."""
    b.start([stop(sid, agent, ids=("L-70",))], fresh=not b.on())
    c.t = when - 90
    code, out = b.ready({"session_id": sid}, opening, "L-70")
    assert code == 200, out
    c.t = when - 60
    assert b.landed(sid, out["n"])
    c.t = when
    b.heard(sid, when)  # his answer is his message to it
    assert b.answered(sid, out["n"], answer)
    return out["n"]


# ---------------------------------------------------------------- gate 1: freshness
def test_flex_opening_older_than_his_message_is_never_presented(tmp_path):
    c = Clock(at(14, 39, 0))
    b = book(tmp_path, c)
    b.start([stop("flex", "ZestStuff", ids=("L-13",))], fresh=True)
    c.t = at(14, 39, 44)
    assert b.ready({"session_id": "flex"}, FLEX_OPENING, "L-13")[0] == 200
    assert b.view()["agents"][0]["status"] == "ready"
    # He made the client live with ZestStuff, 2:41 to 2:53 PM: his messages to that agent.
    c.t = at(14, 53, 49)
    b.heard("flex", at(14, 53, 49))
    a = b.view()["agents"][0]
    assert a["status"] == "stale" and "opening" not in a  # never offered to the page
    assert b.landed("flex", 1) is None  # nor can it be presented
    rows = [r for r in events(tmp_path) if r["event"] == "round-stale"]
    assert rows and rows[0]["agent"] == "ZestStuff" and rows[0]["why"] == "older than his message"
    assert gev(tmp_path)[-1]["event"] == "held-stale" and gev(tmp_path)[-1]["opening"].startswith("Have you made")
    # The next start (3:05 PM refill) asks it to prepare again, unless it is in a turn.
    c.t = at(15, 5)
    assert b.start([stop("flex", "ZestStuff", ids=("L-13",))], busy=lambda sid: True) == []
    assert b.view()["agents"][0]["status"] == "stale"
    assert [s["agent"] for s in b.start([stop("flex", "ZestStuff", ids=("L-13",))], busy=lambda sid: False)] == ["ZestStuff"]
    assert b.view()["agents"][0]["status"] == "asked"


def test_an_opening_from_an_earlier_round_is_never_presented_in_a_new_one(tmp_path):
    c = Clock(at(14, 39))
    b = book(tmp_path, c)
    b.start([stop("flex", "ZestStuff", ids=("L-13",))], fresh=True)
    assert b.ready({"session_id": "flex"}, FLEX_OPENING, "L-13")[0] == 200
    b.end("off")
    c.t = at(15, 5)  # the next round (within KEEP_S, the book's own keep)
    b.round = dict(b.round, on=True, id="next")  # a round on whose cycle never asked it (a restart's book)
    a = b.view()["agents"][0]
    assert a["status"] == "stale"
    assert next(r for r in gev(tmp_path) if r["event"] == "held-stale")["why"] == "earlier round"


def test_an_opening_given_after_his_message_is_fresh(tmp_path):
    c = Clock(at(17, 0))
    b = book(tmp_path, c)
    b.start([stop("s1", "CoinBot")], fresh=True)
    b.heard("s1", at(17, 0))
    c.t = at(17, 1)
    assert b.ready({"session_id": "s1"}, STALL, "L-1")[0] == 200
    assert b.view()["agents"][0]["status"] == "ready"


def test_http_send_hook_marks_it_stale(tmp_path, monkeypatch):
    monkeypatch.setattr(R, "LOG_PATH", tmp_path / "rounds.jsonl")
    monkeypatch.setattr(H, "LOG_PATH", None)

    class M:
        config_dir = str(tmp_path)
        _last_rows = []

        def broadcast_all(self, ev):
            pass
    app = FastAPI()
    app.include_router(R.router)
    app.state.mgr = M()

    async def preparer(targets, rid):
        return {"ok": True}
    app.state.round_preparer = preparer

    async def no_synth(*a, **k):
        return None
    monkeypatch.setattr(H, "_presynth", no_synth)
    c = TestClient(app)
    c.post("/api/round/start", json={"stops": [stop("flex", "ZestStuff")], "fresh": True})
    assert c.post("/api/round/ready", json={"caller": {"session_id": "flex"}, "opening": FLEX_OPENING}).status_code == 200
    R.heard(app, "flex")  # main.py send after his message
    assert c.get("/api/round").json()["agents"][0]["status"] == "stale"
    txt = c.get("/api/round/gates").json()["text"]
    assert "held-stale" in txt and "ZestStuff" in txt


# ---------------------------------------------------------------- gate 2: no repeat of an answered opening
def test_coinbot_chase_repeat_is_refused_with_his_answer_quoted(tmp_path):
    c = Clock(at(17, 35))
    b = book(tmp_path, c)
    answered_once(b, c, "pb", "CoinBot", SUPPLIER, CHASE_ANSWER, at(17, 37, 33))
    c.t = at(17, 42, 7)
    code, out = b.ready({"session_id": "pb"}, SUPPLIER, "L-70", user="Casey")
    assert code == 409 and out["code"] == "repeat_answered"
    assert CHASE_ANSWER in out["detail"] and "5:37 PM today" in out["detail"] and "Casey" in out["detail"]
    assert out["answer"] == CHASE_ANSWER and out["similar"] == 1.0
    a = b.view()["agents"][0]
    assert a["status"] != "ready" and "opening" not in a  # refused: not ready, he is not taken to it
    r = gev(tmp_path)[-1]
    assert r["event"] == "refused" and r["code"] == "repeat_answered" and r["agent"] == "CoinBot"
    assert r["answer"] == CHASE_ANSWER


def test_a_reworded_repeat_is_refused_too(tmp_path):
    # ZestStuff 2:39 / 3:05 PM: the same question with one sentence added (0.83).
    c = Clock(at(14, 30))
    b = book(tmp_path, c)
    answered_once(b, c, "flex", "ZestStuff", FLEX_OPENING, "Not yet.", at(14, 40))
    c.t = at(15, 5)
    code, out = b.ready({"session_id": "flex"}, FLEX_REWORDED, "L-13")
    assert code == 409 and out["code"] == "repeat_answered" and G.SAME_AGENT <= out["similar"] < 1


def test_a_genuinely_different_follow_up_is_accepted(tmp_path):
    c = Clock(at(17, 35))
    b = book(tmp_path, c)
    answered_once(b, c, "pb", "CoinBot", SUPPLIER, "Yes, from my phone.", at(17, 37, 33))
    c.t = at(17, 40)
    code, out = b.ready({"session_id": "pb"}, STALL, "L-71")
    assert code == 200 and "warning" not in out
    assert b.view()["agents"][0]["status"] == "ready"


def test_new_because_after_two_refusals_lets_it_through_and_is_said_first(tmp_path):
    c = Clock(at(17, 35))
    b = book(tmp_path, c)
    answered_once(b, c, "pb", "CoinBot", SUPPLIER, CHASE_ANSWER, at(17, 37, 33))
    c.t = at(17, 42)
    because = "The phone app now has the Banking page too"
    code, out = b.ready({"session_id": "pb"}, SUPPLIER, "L-70", new_because=because)  # too soon: still refused
    assert code == 409 and "new_because" not in out["detail"]
    assert gev(tmp_path)[-1]["ignored_new_because"] is True
    code, out = b.ready({"session_id": "pb"}, SUPPLIER, "L-70")
    assert code == 409 and "new_because" in out["detail"]  # the second refusal names the way out
    code, out = b.ready({"session_id": "pb"}, SUPPLIER, "L-70", new_because=because)
    assert code == 200 and out["opening"] == because + ". " + SUPPLIER
    r = gev(tmp_path)[-1]
    assert r["event"] == "new-because" and r["added"] is True and r["new_because"] == because



def test_a_long_new_because_lets_it_through_but_is_not_said(tmp_path):
    c = Clock(at(17, 35))
    b = book(tmp_path, c)
    answered_once(b, c, "pb", "CoinBot", SUPPLIER, CHASE_ANSWER, at(17, 37, 33))
    c.t = at(17, 42)
    for _ in range(2):
        b.ready({"session_id": "pb"}, SUPPLIER, "L-70")
    code, out = b.ready({"session_id": "pb"}, SUPPLIER, "L-70", new_because="word " * 60)
    assert code == 200 and out["opening"] == SUPPLIER and gev(tmp_path)[-1]["added"] is False


def test_his_answer_resets_the_refusal_count(tmp_path):
    c = Clock(at(17, 35))
    b = book(tmp_path, c)
    answered_once(b, c, "pb", "CoinBot", SUPPLIER, CHASE_ANSWER, at(17, 37, 33))
    for _ in range(2):
        b.ready({"session_id": "pb"}, SUPPLIER, "L-70")
    assert b.agents["pb"]["refusals"] == 2
    code, out = b.ready({"session_id": "pb"}, STALL, "L-71")
    assert code == 200
    assert b.landed("pb", out["n"]) and b.answered("pb", out["n"], "Names and notes are enough.")
    assert b.agents["pb"]["refusals"] == 0


# ---------------------------------------------------------------- gate 3: no repeat of its own reply
def test_an_opening_equal_to_its_last_reply_is_refused(tmp_path):
    c = Clock(at(17, 40))
    b = book(tmp_path, c)
    b.start([stop("anti", "AntiChat", ids=("L-29",))], fresh=True)
    c.t = at(17, 42, 21)
    b.gates.reply("anti", "[news]\n" + ANTI_REPLY)
    c.t = at(17, 49)
    code, out = b.ready({"session_id": "anti"}, ANTI_REPLY, "L-29")
    assert code == 409 and out["code"] == "repeat_reply" and "5:42 PM today" in out["detail"]
    assert b.view()["agents"][0]["status"] != "ready"
    assert gev(tmp_path)[-1]["code"] == "repeat_reply"


def test_an_opening_held_inside_a_longer_reply_is_refused(tmp_path):
    c = Clock(at(17, 0))
    b = book(tmp_path, c)
    b.start([stop("pb", "CoinBot")], fresh=True)
    b.gates.reply("pb", "Checking which phone red mac sees now. Red mac sees two phones. " + STALL)
    code, out = b.ready({"session_id": "pb"}, STALL)
    assert code == 409 and out["code"] == "repeat_reply"


def test_quiet_replies_and_replies_before_his_last_message_are_not_compared(tmp_path):
    c = Clock(at(17, 0))
    b = book(tmp_path, c)
    b.start([stop("pb", "CoinBot")], fresh=True)
    b.gates.reply("pb", "[quiet]\n" + STALL)  # its prepare reply: not to him
    assert b.ready({"session_id": "pb"}, STALL)[0] == 200
    (tmp_path / "x").mkdir()
    b2 = book(tmp_path / "x", Clock(at(17, 0)))
    b2.start([stop("pb", "CoinBot")], fresh=True)
    b2.gates.reply("pb", STALL)
    b2.clock.t = at(17, 2)
    b2.gates.reply("pb", "Done, both saved.")
    b2.heard("pb", at(17, 1))  # his message came between: the newer reply is the one since
    assert b2.gates.recent_replies("pb") == [{"t": at(17, 2), "text": "Done, both saved."}]
    b2.clock.t = at(17, 3)
    assert b2.ready({"session_id": "pb"}, STALL)[0] == 200


def test_reply_tap_keeps_finished_replies_only(tmp_path, monkeypatch):
    class App:
        class state:
            pass
    app = App()

    class M:
        config_dir = str(tmp_path)
    app.state.mgr = M()
    monkeypatch.setattr(R, "LOG_PATH", tmp_path / "rounds.jsonl")
    t = R.tap(app)
    t("s1", {"type": "turn_end", "turn_id": "abc", "text": "A reply."})
    t("s1", {"type": "turn_end", "turn_id": "handoff-round-1", "text": "An opening."})
    t("s1", {"type": "text", "turn_id": "abc", "text": "partial"})
    assert [r["text"] for r in R.book_for(app).gates.replies["s1"]] == ["A reply."]


# ---------------------------------------------------------------- gate 4: cross-agent warning
def test_another_agents_answered_question_warns_but_keeps(tmp_path):
    c = Clock(at(17, 0))
    b = book(tmp_path, c)
    q = "Do you want to accept Clara Hale's offer of a tech drop-in with Hugo and Wade?"
    answered_once(b, c, "rec", "DeskBot", q, "I already answered her myself.", at(17, 10))
    c.t = at(17, 55)
    b.start([stop("tm", "The Taskmaster", ids=("L-39",))])
    code, out = b.ready({"session_id": "tm"}, q, "L-39")
    assert code == 200 and "DeskBot" in out["warning"] and "I already answered her myself." in out["warning"]
    r = gev(tmp_path)[-1]
    assert r["event"] == "cross-warning" and r["other"] == "DeskBot"
    # A day later: no warning.
    c.t = at(17, 55) + G.CROSS_S + 60
    b.start([stop("tm", "The Taskmaster", ids=("L-39",))], again=True)
    assert "warning" not in b.ready({"session_id": "tm"}, q + " Yes or no?", "L-39")[1]


# ---------------------------------------------------------------- thresholds on the real pairs
def test_thresholds_on_the_audits_real_pairs():
    assert G.similarity(SUPPLIER, SUPPLIER) == 1.0
    assert G.similarity(FLEX_OPENING, FLEX_REWORDED) >= G.SAME_AGENT
    # different questions of one agent that afternoon: well under
    a = ("The reading app shelf is approved at fifty lookups a day. Switch on Topic mode for the reading app in "
         "FocusKeeper's settings, open the reading app and give it a few minutes.")
    b = "Reading app topic mode is switched on. " + ANTI_REPLY.split(". ", 1)[1]
    assert G.similarity(a, b) < 0.6
    assert G.similarity(SUPPLIER, STALL) < 0.3
    # ZestStuff's reworded restatement of its 5:30 PM reply is not caught (words alone cannot tell it)
    reply = ("Great, your Google sign-in works, so the setup is done. Last step for Nora: in your admin panel, "
             "make an invite for the health page with her email, then copy the link it shows.")
    op = ("Your sign-in works. Last step: will you make Nora's account link for the health page in your Flex "
          "Stuff admin panel?")
    assert max(G.similarity(op, reply), G.inside(op, reply)) < G.OWN_REPLY


def test_reader_lists_todays_rows(tmp_path):
    c = Clock(at(17, 35))
    b = book(tmp_path, c)
    answered_once(b, c, "pb", "CoinBot", SUPPLIER, CHASE_ANSWER, at(17, 37, 33))
    c.t = at(17, 42)
    b.ready({"session_id": "pb"}, SUPPLIER, "L-70")
    rows = G.read_log("2026-12-12", tmp_path / "round-gates.jsonl")
    assert [r["event"] for r in rows] == ["refused"]
    assert "repeat_answered" in G.report(rows) and "CoinBot" in G.report(rows)


# ---------------------------------------------------------------- a draft he already heard is not spoken again
# Opening
# n 5 at 6:54 PM read his KAT reply back as a draft; the app heard "Standard"; n 6 at 6:55 PM rightly asked
# again (a send needs his clear yes) and the same draft was read to him a second time.
KAT_DRAFT = ("Excellent! I had heard about the party, but had not received the invite until now. I will see you "
             "there with bells and whistles.")
KAT_5 = ("Your reply to KAT, as you said it. Shall DeskBot send KAT exactly this?\n```copy\n" + KAT_DRAFT
         + "\n```")
KAT_6 = ('I heard "Standard" on your reply to KAT, which may be the app mishearing "Send it". To be sure: say "yes, '
         'send KAT that message" and DeskBot sends it as written.\n```copy\n' + KAT_DRAFT + "\n```")


def kat_book(tmp_path, his_reply=True, heard_idx=()):
    c = Clock(at(18, 52, 55))
    b = book(tmp_path, c)
    b.gates.spoken = lambda turn, now: set(heard_idx) if turn == "handoff-round-r-0cab603e-5" else set()
    b.start([stop("tm", "The Taskmaster", ids=("L-112",))], fresh=True)
    if his_reply:  # his answer to n 4: the reply he dictated, with the app note
        c.t = at(18, 53, 40)
        b.heard("tm", c.t, "Excellent! I had heard about the party, but had not received the invite until now. I will "
                           "see you there with bells and whistles. Send that to her.")
    c.t = at(18, 54, 15)
    code, out = b.ready({"session_id": "tm"}, KAT_5, "L-112")
    assert code == 200
    c.t = at(18, 54, 23)
    assert b.landed("tm", out["n"])
    b.gates.presented("tm", "handoff-round-r-0cab603e-5", KAT_5, out["say"])
    c.t = at(18, 54, 33)
    b.heard("tm", c.t, "Standard.")
    assert b.answered("tm", out["n"], "Standard.")
    c.t = at(18, 54, 35)
    return b, c


def test_kat_re_ask_is_accepted_question_spoken_draft_shown_not_respoken(tmp_path):
    b, c = kat_book(tmp_path)
    code, out = b.ready({"session_id": "tm"}, KAT_6, "L-112")
    assert code == 200, out  # gate 2 does not refuse it: it says what was heard, the question differs
    assert out["opening"] == KAT_6  # shown whole, the draft included
    assert out["say"] == R.speech_of(KAT_6.split("\n```")[0])  # only the question part is spoken
    assert not any("bells" in x for x in out["say"])
    r = [x for x in gev(tmp_path) if x["event"] == "draft-not-respoken"][-1]
    assert r["agent"] == "The Taskmaster" and r["why"].startswith("his own words at 6:53 PM")


def test_a_draft_heard_to_its_end_is_not_respoken(tmp_path):
    b, c = kat_book(tmp_path, his_reply=False, heard_idx=(0, 1, 2, 3, 4))
    code, out = b.ready({"session_id": "tm"}, KAT_6, "L-112")
    assert code == 200 and not any("bells" in x for x in out["say"])
    assert gev(tmp_path)[-1]["why"].startswith("heard to the end at 6:54 PM")


def test_a_draft_cut_before_its_end_is_spoken_again(tmp_path):
    # the real 6:54 PM log: he pressed during sentence 1, so sentences 2 to 4 (the draft) were dropped
    b, c = kat_book(tmp_path, his_reply=False, heard_idx=(0,))
    code, out = b.ready({"session_id": "tm"}, KAT_6, "L-112")
    assert code == 200 and any("bells" in x for x in out["say"])


def test_a_changed_draft_is_spoken_in_full(tmp_path):
    b, c = kat_book(tmp_path, heard_idx=(0, 1, 2, 3, 4))
    changed = KAT_6.replace("bells and whistles", "bells on")
    code, out = b.ready({"session_id": "tm"}, changed, "L-112")
    assert code == 200 and any("bells on" in x for x in out["say"])


def test_a_draft_heard_over_30_minutes_ago_is_spoken_again(tmp_path):
    b, c = kat_book(tmp_path, heard_idx=(0, 1, 2, 3, 4))
    c.t = at(18, 54, 23) + G.DRAFT_HEARD_S + 60
    b.start([stop("tm", "The Taskmaster", ids=("L-112",))], again=True)
    code, out = b.ready({"session_id": "tm"}, KAT_6, "L-112")
    assert code == 200 and any("bells" in x for x in out["say"])


def test_the_gates_compare_the_question_not_the_draft(tmp_path):
    # the same question with the same draft again after his answer is still a repeat
    b, c = kat_book(tmp_path)
    code, out = b.ready({"session_id": "tm"}, KAT_5, "L-112")
    assert code == 409 and out["code"] == "repeat_answered" and "Standard." in out["detail"]


def test_presented_record_reads_the_spoken_log_turn(tmp_path, monkeypatch):
    from app import spokenlog
    monkeypatch.setenv("FLEETVOICE_SPOKEN_DIR", str(tmp_path))
    now = at(18, 55)
    rows = [{"stage": "finished", "turn": "handoff-round-r-x-5", "index": i} for i in (0, 2, 3)]
    spokenlog.append(rows, now=now)
    assert G.finished_in_spoken_log("handoff-round-r-x-5", now) == {0, 2, 3}
    assert G.finished_in_spoken_log("handoff-round-r-x-6", now) == set()


# ---------------------------------------------------------------- gate 5: the last answered opening never comes back
# Casey, Dec 15, 6:35 PM (H-064): TideOS's question was heard three times; he had answered it with a question of
# his own, and each new opening restated the answer and the whole question again.
FLOW_1 = ("The three simulator pull requests are up and green. May I open the three simulator pull requests now, "
          "or wait for your feedback first?")
FLOW_AGAIN = ("They change the simulator layout and fix the two start-up crashes you saw on Monday. May I open the "
              "three simulator pull requests now, or wait for your feedback first?")
FLOW_SHORT = ("They change the simulator layout and fix the two start-up crashes you saw on Monday. Still open: now, "
              "or wait?")


def test_tideos_full_re_ask_after_his_question_is_refused(tmp_path):
    c = Clock(at(18, 0))
    b = book(tmp_path, c)
    answered_once(b, c, "fo", "TideOS", FLOW_1, "What do they change?", at(18, 6))
    c.t = at(18, 7)
    code, out = b.ready({"session_id": "fo"}, FLOW_AGAIN, "L-70", user="Casey")
    assert code == 409 and out["code"] == "repeat_last", out
    assert "What do they change?" in out["detail"] and "Still open" in out["detail"]


def test_tideos_answer_plus_short_re_ask_is_one_piece_and_kept(tmp_path):
    c = Clock(at(18, 0))
    b = book(tmp_path, c)
    answered_once(b, c, "fo", "TideOS", FLOW_1, "What do they change?", at(18, 6))
    c.t = at(18, 7)
    code, out = b.ready({"session_id": "fo"}, FLOW_SHORT, "L-70")
    assert code == 200, out


def test_a_different_next_question_and_an_old_last_opening_pass_gate_5(tmp_path):
    c = Clock(at(17, 35))
    b = book(tmp_path, c)
    answered_once(b, c, "pb", "CoinBot", SUPPLIER, "Yes, from my phone.", at(17, 37, 33))
    c.t = at(17, 40)
    assert G.GateMemory.check(b.gates, "CoinBot", "pb", STALL) is None
    c.t = at(18, 30)  # past LAST_S: gate 5 no longer looks at it
    assert b.gates._last_opening("CoinBot", SUPPLIER, c.t) is None
    assert b.gates._last_opening("CoinBot", SUPPLIER, at(17, 50))["code"] == "repeat_last"
