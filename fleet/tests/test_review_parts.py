"""Weekly review parts (Dec 8, 2026): agents ask to be included in the owner's weekly review, he
accepts or denies through the ask ledger, and the review runs each accepted part with the existing
live handoff. Every clock is pinned; every test runs on temp files with recorders for messages and
a fake session roster: nothing reaches a session, a phone or another Mac."""
import json
from datetime import datetime

import pytest

import fleet
import reviewparts as RP

T0 = datetime(2026, 12, 10, 10, 0).timestamp()      # Thursday, 10:00 AM local
FRI = datetime(2026, 12, 11, 14, 0).timestamp()     # Friday, 2:00 PM local
OPERATOR = {"trust": "verified", "session_id": "OP", "name": "operator", "machine": "redmac"}
A1 = {"trust": "verified", "session_id": "s1", "name": "LedgerBot", "machine": "redmac"}
A2 = {"trust": "verified", "session_id": "s2", "name": "GardenBot", "machine": "redmac"}
A3 = {"trust": "verified", "session_id": "s3", "name": "SleepyBot", "machine": "redmac"}


@pytest.fixture
def P(tmp_path, monkeypatch):
    monkeypatch.delenv("FLEET_CLARIFY_FILTER", raising=False)
    monkeypatch.delenv("FLEET_WEEKLY_REVIEW", raising=False)
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "INBOX_DIR", tmp_path / "inbox")
    monkeypatch.setattr(fleet, "MESSAGES_LOG", tmp_path / "messages.jsonl")
    monkeypatch.setattr(fleet, "LOOP_NOTE_LOCKS", tmp_path / "locks")
    monkeypatch.setattr(fleet, "LOOP_GATE_LOG", tmp_path / "loop-gate.jsonl")
    monkeypatch.setattr(fleet, "CLOSED_BY_AGENTS", tmp_path / "closed-by-agents.jsonl")
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: {"machine": "redmac", "persona": "operator"})
    monkeypatch.setattr(fleet, "_this_machine", lambda: "redmac")
    monkeypatch.setattr(fleet, "_operator_sid", lambda: "OP")
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: True)
    monkeypatch.setattr(fleet, "_ble_hub", lambda: (None, None))
    monkeypatch.setattr(fleet, "_owner_name_known", lambda: "the owner")
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {})
    monkeypatch.setattr(fleet, "_auto_wake", lambda sid, reason="", driven="": {"status": "woken"})
    monkeypatch.setattr(fleet, "_message_wake", lambda sid, sender, wake=None, driven="": {"status": "woken"})
    monkeypatch.setattr(fleet, "_sender_is_operator",
                        lambda s, mode="local": (s or {}).get("session_id") == "OP")

    class O:
        pass
    o = O()
    o.told, o.agent_told = [], []
    o.rows = [{"session_id": s["session_id"], "name": s["name"], "machine": "redmac", "live": True,
               "pane": "%1"} for s in (A1, A2)]
    o.rows.append({"session_id": "s3", "name": "SleepyBot", "machine": "redmac", "live": False})
    o.quote = {"status": "confirmed"}
    monkeypatch.setattr(fleet, "_asks_tell_agent", lambda sid, machine, text, wake: o.agent_told.append(text))
    monkeypatch.setattr(fleet, "_PARTS_IO", {
        "roster": lambda: o.rows,
        "tell": lambda agent, machine, text, wake=True, kind="": o.told.append((agent, text, wake, kind)) or {"ok": True},
        "quote_check": lambda who, said, now=None: dict(o.quote),
    })
    o.asks = lambda: json.loads((tmp_path / "asks.json").read_text())["asks"]
    o.parts = lambda: fleet._review_parts_local(now=FRI)["parts"]

    def join(who=A1, title="Weekly money check", what="Where the money stands this week",
             n=10, order=5, changed="", now=T0):
        return fleet._review_join_local(dict(who), title, what, n, order, changed, now=now)
    o.join = join

    def answer(rid, words, now=T0 + 600):
        return fleet._owner_answered_local(dict(OPERATOR), rid, words, "answered", "", now=now,
                                           check={"status": "confirmed"})
    o.answer = answer
    return o


def _no_dash(t):
    assert "—" not in t and "–" not in t


def test_request_creates_one_ask_and_no_duplicate(P):
    r = P.join()
    assert r["ok"] and r["part"]["state"] == "requested" and r["ask_id"]
    asks = P.asks()
    assert len(asks) == 1
    a = asks[r["ask_id"]]
    assert a["text"] == ("LedgerBot would like a part in your weekly review: Weekly money check, about "
                         "10 minutes. Where the money stands this week. Include it?")
    assert a["context"] == "voice" and a["shape"] == "quick" and a["did"] and a["proposes"]
    again = P.join(now=T0 + 60)
    assert again["ok"] and again["ask_id"] == r["ask_id"] and len(P.asks()) == 1
    assert len(P.parts()) == 1
    for t in (a["text"], a["did"], a["proposes"]):
        _no_dash(t)


def test_bad_request_is_refused_before_any_ask(P):
    assert P.join(title="")["ok"] is False
    assert P.join(n=0)["ok"] is False
    assert P.join(n=90)["ok"] is False
    assert fleet._review_join_local({"trust": "unverified"}, "x y", "z", 5)["refused"] == "no_session"
    assert not (fleet.FLEET_DIR / "asks.json").exists()


def test_yes_accepts_with_his_words(P):
    r = P.join()
    P.answer(r["ask_id"], "Yes, include it")
    p = P.parts()[0]
    assert p["state"] == "accepted" and p["decided"]["words"] == "Yes, include it"
    assert p["decided"]["how"] == "answer"
    assert P.join(now=T0 + 900)["note"].startswith("already accepted")
    assert len(P.asks()) == 1


def test_no_denies_and_is_not_asked_again(P):
    r = P.join()
    P.answer(r["ask_id"], "No thanks, I do not need that")
    assert P.parts()[0]["state"] == "denied"
    again = P.join(now=T0 + 3600)
    assert again["ok"] is False and again["refused"] == "denied"
    assert "No thanks" in again["why"]
    assert len(P.asks()) == 1


def test_unclear_answer_stays_requested(P):
    r = P.join()
    P.answer(r["ask_id"], "Hmm, maybe, what would it cover")
    p = P.parts()[0]
    assert p["state"] == "requested" and p["why"] == "his answer was not a clear yes or no"


def test_unconfirmed_words_do_not_decide(P):
    r = P.join()
    fleet._owner_answered_local(dict(OPERATOR), r["ask_id"], "yes", "answered", "", now=T0 + 600,
                                check={"status": "not_found"})
    p = P.parts()[0]
    assert p["state"] == "requested" and "confirm" in p["why"]


def test_relayed_yes_not_settled_is_raised_at_the_review_and_the_operator_resumes_it(P, monkeypatch):
    """CoinBot P-1 / A-237 (Dec 15): a relayed yes graded not found left the part requested,
    never raised again and refused by resume, so he would have had to answer twice."""
    r = P.join()
    fleet._owner_answered_local(dict(OPERATOR), r["ask_id"], "Yes to the agenda.", "answered", "",
                                now=T0 + 600, check={"status": "not_found"})
    p = P.parts()[0]
    assert p["state"] == "requested" and p["heard"] == "Yes to the agenda."
    monkeypatch.setattr(fleet, "_closed_by_agents", lambda *a, **k: {})
    monkeypatch.setattr(fleet, "_importance_corrections", lambda *a, **k: {})
    text = fleet._weekly_summary("2026-12-11", {"asked": {}, "reports": {}, "macs": {}}, "", now=FRI)
    _no_dash(text)
    assert "could not settle" in text and "Weekly money check" in text
    assert '"Yes to the agenda."' in text and 'to="resume"' in text
    # an agent without his confirmed words still cannot
    P.quote["status"] = "not_found"
    assert fleet._review_change_local(dict(A2), "P-1", "resume", "Yes to the agenda.",
                                      now=FRI)["refused"] == "not_confirmed"
    out = fleet._review_change_local(dict(OPERATOR), "P-1", "resume", "Yes to the agenda.", now=FRI)
    assert out["ok"] and out["part"]["state"] == "accepted"
    assert "why" not in out["part"] and "heard" not in out["part"]
    assert out["part"]["decided"]["how"] == "operator"
    assert P.told[-1][0] == "LedgerBot" and "accepted" in P.told[-1][1]
    assert len(P.asks()) == 1          # nothing asked again
    text = fleet._weekly_summary("2026-12-11", {"asked": {}, "reports": {}, "macs": {}}, "", now=FRI + 60)
    assert "could not settle" not in text and "1. Weekly money check" in text
    # a withdrawn part still does not resume
    fleet._review_change_local(dict(A1), "P-1", "withdraw", now=FRI + 120)
    assert fleet._review_change_local(dict(OPERATOR), "P-1", "resume", "yes",
                                      now=FRI + 180)["refused"] == "bad_state"


def test_verdict_is_conservative():
    assert RP.verdict("Yes please") == "yes"
    assert RP.verdict("Sure, why not") == "yes"
    assert RP.verdict("Nope") == "no"
    assert RP.verdict("Don't add it") == "no"
    for w in ("Yes, but later", "maybe", "not now", "yes and no", "I know", "", "what is it"):
        assert RP.verdict(w) == "", w


def test_accepted_parts_in_the_summary_and_spoken_in_order(P, monkeypatch):
    a = P.join(A1, "Weekly money check", "Where the money stands", 10, order=7)
    b = P.join(A2, "Garden plan", "What to plant", 5, order=2)
    c = P.join(A3, "Sleep log", "How he slept", 5, order=1)
    P.answer(a["ask_id"], "Yes")
    P.answer(b["ask_id"], "Yes, add it")
    P.answer(c["ask_id"], "No")
    monkeypatch.setattr(fleet, "_closed_by_agents", lambda *a, **k: {})
    monkeypatch.setattr(fleet, "_importance_corrections", lambda *a, **k: {})
    text = fleet._weekly_summary("2026-12-11", {"asked": {"X@redmac": {"at": FRI}},
                                                "reports": {}, "macs": {}}, "waited", now=FRI)
    _no_dash(text)
    assert "Parts after the loops review, in order:" in text
    i, j = text.index("1. Garden plan (GardenBot@redmac, about 5 minutes"), \
        text.index("2. Weekly money check (LedgerBot@redmac, about 10 minutes")
    assert i < j and "Sleep log" not in text and "weekly_review_next_part()" in text
    assert j < text.index("At a natural moment") and text.rstrip().endswith("[quiet].")
    plain = fleet._weekly_mod().operator_text("2026-12-11", fleet._weekly_mod().merge({}), {}, {})
    assert "Parts after" not in plain
    # spoken lists them, the agents' report too
    doc = {"weeks": {"2026-12-11": {"asked": {}, "macs": {}, "reports": {}, "summary": {"sent_at": FRI}}}}
    (fleet.FLEET_DIR / "weekly-review-reports.json").write_text(json.dumps(doc))
    s = fleet._weekly_spoken(dict(OPERATOR), now=FRI + 60)
    assert [p["title"] for p in s["parts"]] == ["Garden plan", "Weekly money check"]
    assert "weekly_review_next_part()" in s["next"]
    rep = fleet._weekly_report_local(dict(A1), {k: 0 for k in fleet._weekly_mod().COUNTS}, now=FRI)
    assert [p["title"] for p in rep["parts"]] == ["Garden plan", "Weekly money check"]


def test_next_part_runs_in_order_skips_unreachable_and_briefs(P):
    ids = {}
    for who, title, order in ((A3, "Sleep log", 1), (A1, "Weekly money check", 3), (A2, "Garden plan", 4)):
        r = P.join(who, title, "One line", 5, order=order)
        P.answer(r["ask_id"], "Yes")
        ids[title] = r["part"]["id"]
    assert fleet._review_next_local(dict(A1), now=FRI)["refused"] == "not_operator"
    n = fleet._review_next_local(dict(OPERATOR), now=FRI)
    assert n["ok"] and n["part"]["title"] == "Weekly money check"
    assert n["skipped"] == [{"id": ids["Sleep log"], "title": "Sleep log", "agent": "SleepyBot",
                             "why": "not reachable: its session is not running"}]
    h = n["hand_to"]
    assert h["agent"] == "LedgerBot" and h["reason"] == "offered" and h["next_agent"] == "GardenBot"
    assert h["topic"] == "your weekly review part: Weekly money check, about 5 minutes"
    assert "hand_prepare" in n["say"]
    briefed = [t[0] for t in P.told]
    assert briefed == ["LedgerBot", "GardenBot"] and all(t[2] is False for t in P.told)
    assert "[weekly review part]" in P.told[0][1] and "about 5 minutes" in P.told[0][1]
    _no_dash(P.told[0][1])
    # asked again before it is finished: the same part, no second brief
    again = fleet._review_next_local(dict(OPERATOR), now=FRI + 30)
    assert again["part"]["id"] == n["part"]["id"] and len(P.told) == 2 and again["skipped"] == []
    # done: the next one was prepared ahead, so no hand_prepare line
    n2 = fleet._review_next_local(dict(OPERATOR), finished=n["part"]["id"], now=FRI + 600)
    assert n2["part"]["title"] == "Garden plan" and "hand_prepare" not in n2["say"]
    assert "next_agent" not in n2["hand_to"] and len(P.told) == 2
    end = fleet._review_next_local(dict(OPERATOR), finished=n2["part"]["id"], outcome="skip", now=FRI + 900)
    assert end["done"] is True
    turns = json.loads((fleet.FLEET_DIR / RP.FILE).read_text())["turns"]["2026-12-11"]
    assert turns[ids["Garden plan"]]["state"] == "skipped" and turns[ids["Weekly money check"]]["state"] == "done"


def test_next_part_without_a_roster_does_not_block(P):
    r = P.join()
    P.answer(r["ask_id"], "Yes")
    fleet._PARTS_IO["roster"] = lambda: {"code": "down"}
    out = fleet._review_next_local(dict(OPERATOR), now=FRI)
    assert out["ok"] is False and "session list" in out["why"]
    P.rows[:] = []
    fleet._PARTS_IO["roster"] = lambda: P.rows
    out = fleet._review_next_local(dict(OPERATOR), now=FRI + 60)
    assert out["done"] is True and out["skipped"][0]["why"].startswith("not reachable")


def test_withdraw_own_part_only(P):
    r = P.join()
    P.answer(r["ask_id"], "Yes")
    assert fleet._review_change_local(dict(A2), "P-1", "withdraw", now=FRI)["refused"] == "not_yours"
    out = fleet._review_change_local(dict(A1), "money check", "withdraw", now=FRI)
    assert out["ok"] and out["part"]["state"] == "withdrawn"
    assert fleet._review_next_local(dict(OPERATOR), now=FRI)["done"] is True


def test_pause_remove_resume_by_operator_or_his_confirmed_words(P):
    r = P.join()
    P.answer(r["ask_id"], "Yes")
    assert fleet._review_change_local(dict(A2), "money", "pause", now=FRI)["refused"] == "no_words"
    P.quote["status"] = "not_found"
    assert fleet._review_change_local(dict(A2), "money", "pause", "pause the money part",
                                      now=FRI)["refused"] == "not_confirmed"
    out = fleet._review_change_local(dict(OPERATOR), "the money part", "pause", "pause the money part", now=FRI)
    assert out["ok"] and out["part"]["state"] == "paused"
    assert P.told[-1][0] == "LedgerBot" and "paused" in P.told[-1][1]
    assert P.join(now=FRI + 60)["refused"] == "paused"
    assert fleet._review_next_local(dict(OPERATOR), now=FRI)["done"] is True
    P.quote["status"] = "confirmed"
    out = fleet._review_change_local(dict(A2), "P-1", "resume", "bring the money part back", now=FRI + 120)
    assert out["part"]["state"] == "accepted" and out["part"]["decided"]["how"] == "owner_words"
    out = fleet._review_change_local(dict(A2), "money", "remove", "drop the money part", now=FRI + 180)
    assert out["part"]["state"] == "denied"
    assert P.join(now=FRI + 240)["refused"] == "denied"
    assert fleet._review_change_local(dict(OPERATOR), "nothing like it", "pause", "x y z",
                                      now=FRI)["refused"] == "unknown_part"


def test_texts_have_no_dashes_and_name_no_one():
    p = {"id": "P-1", "title": "T", "estimate_min": 5, "agent": "A", "machine": "m"}
    for t in [RP.brief_text(p), RP.ASK_TEXT, RP.ASK_DID, RP.ASK_PROPOSES] + RP.operator_lines([p]):
        _no_dash(t)
        assert "Casey" not in t
