"""F-054, Dec 8: his own spoken order clears with no card (Casey)
Injected clock, fake
verifier records; the real owner-quote check is covered in its own tests."""

import json
import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import selfclear  # noqa: E402
from test_self_clear import OP, OTHER, SID, fl, log, me, opr  # noqa: E402,F401

NOW = 1_800_000_000.0


def handoff(fl):
    p = fl._s["folder"] / "HANDOFF.md"
    p.write_text("# Handoff\nStatus: PENDING\nStart: NOW\nWritten: x\n## Next action\nGo on.\n")
    os.utime(p, (NOW - 60, NOW - 60))


@pytest.fixture()
def said(fl, monkeypatch):
    """said[sid] = [(his whole turn, at, grade[, the reply it answered])]: what the fake
    verifier finds."""
    rec = {}

    def check(who, quote, now=None, path=None, in_reply_to="", keep_whole=False, window_s=None,
              tail_bytes=None, with_reply=False):
        q = " ".join(str(quote).casefold().split())
        for row in reversed(rec.get((who or {}).get("session_id"), [])):
            text, at, grade = row[:3]
            if q and q in " ".join(text.casefold().split()) and now - (window_s or 1800) <= at <= now:
                out = {"status": grade, "quote": quote, "said_at": at, "why": "" if grade == "confirmed" else "x",
                       "why_text": "" if grade == "confirmed" else "only typed at the Mac"}
                if keep_whole and grade == "confirmed":
                    out["whole_text"] = text
                if keep_whole and with_reply and grade != "not_found":
                    out["turn_text"] = text
                if with_reply and len(row) > 3:
                    out["answered"] = row[3]
                return out
        return {"status": "not_found", "quote": quote, "why": "not_found"}
    monkeypatch.setattr(fl, "_owner_quote_check", check)
    monkeypatch.setattr(fl, "_bridge_config_dir", lambda: fl.FLEET_DIR / "nobridge")
    monkeypatch.setattr(fl, "OWNER_RELAYS", fl.FLEET_DIR / "owner-relays.jsonl")
    monkeypatch.setattr(fl, "SELF_CLEAR_SPOKEN", fl.FLEET_DIR / "self-clear-spoken.json")
    handoff(fl)
    return rec


def other_who():
    return {"trust": "verified", "session_id": OTHER, "name": "Other", "machine": "testmac"}


def ask(fl, quote, now=NOW):
    return fl._self_clear_request(me(), "big", now=now, owner_quote=quote)


# ------------------------------------------------------------------ the matcher

@pytest.mark.parametrize("text,hits", [
    ("Clear your context.", {"generic"}),
    ("Go ahead and clear your context now.", {"generic"}),
    ("I would want to clear Bot's context. You have permission to clear it.", {"self"}),
    ("Reset Bot.", {"self"}),
    ("Wipe the memory, please.", {"generic"}),
    ("Start a fresh session.", {"generic"}),
    ("Clear Other's context.", {"other"}),
    ("Clear the context of Other.", {"other"}),
    ("Make the session list clear and short.", set()),
    ("It is clear the session ended.", set()),
    ("Don't clear your context.", set()),
    ("I do not want you to clear your context.", set()),
    ("Should we clear your context?", set()),
    ("Clear the button text.", set()),
    ("clear", set()),
])
def test_clear_order_matcher(text, hits):
    assert selfclear.clear_order(text, ["Bot"], ["Other"])["hits"] == hits


def test_matcher_knows_spoken_nicknames():
    assert selfclear.clear_order("Clear temp bot.", ["TempBot"], [])["hits"] == {"self"}


def test_placed_sentence_keeps_words_left_out_of_the_quote():
    whole = "Hi. I would not want to clear your context. Thanks."
    s = selfclear.placed_sentence("clear your context", whole)
    assert "not" in s and selfclear.clear_order(s)["hits"] == set()
    assert selfclear.placed_sentence("something else", whole) == ""


# ------------------------------------------------------------------ own session

def test_confirmed_own_quote_clears_without_a_card(fl, said):
    said[SID] = [("Okay. Clear your context now.", NOW - 120, "confirmed")]
    out = ask(fl, "Clear your context now")
    assert out["state"] == "approved" and out["owner_quote"]["counted"] is True
    assert fl._json_file(fl.SELF_CLEAR)["Bot"]["permission"] == "spoken"
    assert out["message"].startswith("queued, will clear when idle (Casey's own words to you said yes to it, "
                                     "checked in this session; no card). End your turn now.")
    assert ("ask", "Bot") not in fl._s["spawned"]  # no card, no operator note
    row = next(r for r in log(fl) if r["event"] == "spoken_check")
    assert row["path"] == "own" and row["grade"] == "confirmed" and row["ok"] is True
    assert "Okay" not in json.dumps(log(fl))  # never his whole turn in the log


def test_a_transcript_grade_is_enough_for_a_clear(fl, said):
    """Dec 17: a clear is not a send, a spend or a deletion (the transcript is kept)."""
    said[SID] = [("Clear your context now.", NOW - 120, "found_in_transcript")]
    out = ask(fl, "Clear your context now")
    assert out["state"] == "approved" and out["owner_quote"]["grade"] == "found_in_transcript"


@pytest.mark.parametrize("grade", ["not_found"])
def test_a_lower_grade_falls_back_to_the_card(fl, said, grade):
    said[SID] = [("Clear your context now.", NOW - 120, grade)]
    out = ask(fl, "Clear your context now")
    assert out["state"] == "asking" and ("ask", "Bot") in fl._s["spawned"]
    assert out["owner_quote"]["counted"] is False and "card" in out["message"]
    assert "owner_quote = his exact words" in out["message"] and "Never ask him again" in out["message"]
    assert next(r for r in log(fl) if r["event"] == "spoken_check")["ok"] is False


def test_an_old_quote_falls_back(fl, said):
    said[SID] = [("Clear your context now.", NOW - 3600, "confirmed")]  # within 2 hours: counts
    assert ask(fl, "Clear your context now")["state"] == "approved"
    fl._self_clear_edit(lambda d: d.clear())
    said[SID] = [("Clear your context now, please.", NOW - 3 * 3600, "confirmed")]
    assert ask(fl, "Clear your context now, please")["state"] == "asking"


def test_an_unrelated_sentence_with_clear_falls_back(fl, said):
    said[SID] = [("Make the session list clear and short.", NOW - 60, "confirmed")]
    out = ask(fl, "Make the session list clear and short")
    assert out["state"] == "asking" and "do not order a clear" in out["owner_quote"]["why"]


def test_a_quote_cut_around_a_negation_falls_back(fl, said):
    said[SID] = [("I would not clear your context yet.", NOW - 60, "confirmed")]
    assert ask(fl, "clear your context")["state"] == "asking"


def test_words_naming_another_agent_do_not_clear_this_one(fl, said):
    said[SID] = [("Clear Other's context.", NOW - 60, "confirmed")]
    out = ask(fl, "Clear Other's context")
    assert out["state"] == "asking" and "another agent" in out["owner_quote"]["why"]


def test_a_reused_quote_falls_back(fl, said):
    said[SID] = [("Clear your context now.", NOW - 120, "confirmed")]
    assert ask(fl, "Clear your context now")["state"] == "approved"
    fl._self_clear_edit(lambda d: d.clear())  # that clear is over
    handoff(fl)
    out = ask(fl, "Clear your context now", now=NOW + 60)
    assert out["state"] == "asking" and "already used" in out["owner_quote"]["why"]


# ------------------------------------------------------------------ relayed by another agent

def test_relayed_confirmed_quote_naming_the_agent_clears(fl, said):
    said[OTHER] = [("I would want to clear Bot's context. You have permission to clear it.",
                    NOW - 300, "confirmed")]
    fl._owner_relay_note(SID, other_who(), {"status": "confirmed", "quote": "clear Bot's context",
                                            "said_at": NOW - 300}, now=NOW)
    out = ask(fl, "clear Bot's context")
    assert out["state"] == "approved" and out["owner_quote"]["path"] == "relay"
    row = next(r for r in log(fl) if r["event"] == "spoken_check")
    assert row["path"] == "relay" and row["from"] == "Other" and row["ok"] is True


def test_relay_without_his_name_needs_a_sole_addressee(fl, said):
    said[OTHER] = [("Clear your context.", NOW - 300, "confirmed")]
    check = {"status": "confirmed", "quote": "Clear your context.", "said_at": NOW - 300}
    fl._owner_relay_note(SID, other_who(), check, now=NOW)
    fl._owner_relay_note(OP, other_who(), check, now=NOW)  # the same words sent to two sessions
    out = ask(fl, "Clear your context.")
    assert out["state"] == "asking" and "more than one session" in out["owner_quote"]["why"]


def test_relay_to_this_agent_alone_clears(fl, said):
    said[OTHER] = [("Clear your context.", NOW - 300, "confirmed")]
    fl._owner_relay_note(SID, other_who(), {"status": "confirmed", "quote": "Clear your context.",
                                            "said_at": NOW - 300}, now=NOW)
    assert ask(fl, "Clear your context.")["state"] == "approved"


def test_an_agent_cannot_forge_the_relay_record(fl, said, monkeypatch):
    # 1. a relay row whose words the sender's own transcript does not confirm: the card
    fl._owner_relay_note(SID, other_who(), {"status": "confirmed", "quote": "clear Bot's context"}, now=NOW)
    assert ask(fl, "clear Bot's context")["state"] == "asking"
    # 2. a sender the fleet did not verify itself (a claimed or remote one) writes no record
    for who in ({"trust": "unverified", "claimed": "Other"},
                {"trust": "remote", "session_id": OTHER, "name": "Other"}):
        fl._owner_relay_note(SID, who, {"status": "confirmed", "quote": "x y z"})
    rows = [json.loads(x) for x in fl.OWNER_RELAYS.read_text().splitlines()]
    assert len(rows) == 1
    # 3. fleet.py msg with a carried check (what a forged --owner-check-json looks like) records nothing
    monkeypatch.setattr(fl, "_arriving_sender", lambda label, carried="": {
        "trust": "remote", "session_id": OTHER, "name": "Other", "machine": "x"})
    monkeypatch.setattr(fl, "_message_wake", lambda *a, **k: {"status": "not_requested"})
    fl.cmd_msg([SID, "clear yourself", "Other", "--no-wake", "--owner-check-json",
                json.dumps({"status": "confirmed", "quote": "clear your context", "said_at": NOW})])
    assert len(fl.OWNER_RELAYS.read_text().splitlines()) == 1
    # 4. words Casey said to another session reach this one only through a fleet relay record
    fl._self_clear_edit(lambda d: d.clear())
    said[OTHER] = [("Clear your context.", NOW - 60, "confirmed")]
    assert ask(fl, "Clear your context.")["state"] == "asking"


def test_cli_msg_from_a_verified_sender_writes_the_relay_record(fl, said, monkeypatch, capsys):
    said[OTHER] = [("Please clear Bot's context.", NOW - 60, "confirmed")]
    monkeypatch.setattr(fl.time, "time", lambda: NOW)  # cmd_msg stamps its record with the clock
    monkeypatch.setattr(fl, "_arriving_sender", lambda label, carried="": other_who())
    monkeypatch.setattr(fl, "_message_wake", lambda *a, **k: {"status": "not_requested"})
    monkeypatch.setattr(fl, "_turn_origin", lambda sid: "human")
    real = fl._owner_quote_check
    monkeypatch.setattr(fl, "_owner_quote_check", lambda who, q, now=None, **k: real(who, q, now=NOW, **k))
    fl.cmd_msg([SID, "Casey wants you cleared", "Other", "--no-wake", "--owner-quote", "clear Bot's context"])
    row = json.loads(fl.OWNER_RELAYS.read_text().splitlines()[-1])
    assert row["to"] == SID and row["from_sid"] == OTHER and row["status"] == "confirmed"
    assert ask(fl, "clear Bot's context")["state"] == "approved"


# ------------------------------------------------------------------ unchanged paths

def test_operator_voice_answer_still_works_after_a_refused_quote(fl, said, monkeypatch):
    rid = ask(fl, "clear your context")["id"]  # nothing he said: the card
    assert fl._json_file(fl.SELF_CLEAR)["Bot"]["state"] == "asking"
    out = fl._self_clear_answer(rid, "", True, opr(fl, monkeypatch))
    assert out["ok"] and out["decision"] == "allow"


def test_all_other_refusals_still_come_first(fl, said):
    said[SID] = [("Clear your context now.", NOW - 120, "confirmed")]
    fl._s["tokens"] = 50_000
    out = ask(fl, "Clear your context now")
    assert out["ok"] is False and "too small" in out["why"]


def test_request_clear_tool_lists_owner_quote():
    src = (Path(__file__).resolve().parents[1] / "fleet.py").read_text()
    assert 'def request_clear(reason: str = "", owner_quote: str = "")' in src


# ------------------------------------------------------------------ his yes to an open request
# Dec 17, 2026: he told CoinBot by voice, twice, about its open
# request and nothing was approved. His confirmed words in his own turn now approve it.

def open_request(fl, monkeypatch, origin="human"):
    monkeypatch.setattr(fl, "_turn_origin", lambda sid: origin)
    out = ask(fl, "")
    assert out["state"] == "asking"
    return out["id"]


@pytest.mark.parametrize("words", ["Approve your clear request.", "Yes, go ahead and clear your context.",
                                   "I approve the clear."])
def test_his_own_words_approve_the_open_request(fl, said, monkeypatch, words):
    rid = open_request(fl, monkeypatch)
    said[SID] = [(words, NOW + 60, "confirmed")]
    out = ask(fl, words, now=NOW + 120)
    assert out["ok"] and out["state"] == "approved" and out["id"] == rid
    r = fl._json_file(fl.SELF_CLEAR)["Bot"]
    assert r["state"] == "approved" or r["voice"]["decision"] == "allow"
    assert any(x["event"] == "spoken_approve" and x["ok"] for x in log(fl))


def test_a_plain_yes_to_its_clear_question_approves(fl, said, monkeypatch):
    open_request(fl, monkeypatch)
    said[SID] = [("Yes.", NOW + 60, "confirmed")]
    real = fl._owner_quote_check

    def check(*a, **k):
        out = real(*a, **k)
        return dict(out, answered="My clear request is waiting on the card. Shall I clear?")
    monkeypatch.setattr(fl, "_owner_quote_check", check)
    assert ask(fl, "Yes.", now=NOW + 120)["state"] == "approved"


@pytest.mark.parametrize("words", ["I think so.", "Yes.", "Approve the invoice for Bill.",
                                   "Don't approve your clear request.", "Should you approve your clear request?",
                                   "Clear Other's context."])
def test_hedged_or_unrelated_words_approve_nothing(fl, said, monkeypatch, words):
    open_request(fl, monkeypatch)
    said[SID] = [(words, NOW + 60, "confirmed")]
    out = ask(fl, words, now=NOW + 120)
    assert out["ok"] is False and out["state"] == "asking" and out["owner_quote"]["counted"] is False
    r = fl._json_file(fl.SELF_CLEAR)["Bot"]
    assert r["state"] == "asking" and "voice" not in r


def test_words_not_his_or_from_another_turn_approve_nothing(fl, said, monkeypatch):
    open_request(fl, monkeypatch)
    said[SID] = [("Approve your clear request.", NOW + 60, "not_found")]
    assert ask(fl, "Approve your clear request.", now=NOW + 120)["state"] == "asking"
    # (Dec 17) his yes up to 2 minutes before the call counts (the agent asks in a reply, then calls)
    said[SID] = [("Approve your clear request.", NOW - 300, "confirmed")]  # well before the request
    out = ask(fl, "Approve your clear request.", now=NOW + 120)
    assert out["state"] == "asking" and "before this request" in out["owner_quote"]["why"]
    said[OTHER] = [("Approve your clear request.", NOW + 60, "confirmed")]  # his words to another agent
    said[SID] = []
    assert ask(fl, "Approve your clear request.", now=NOW + 120)["state"] == "asking"
    assert "voice" not in fl._json_file(fl.SELF_CLEAR)["Bot"]


def test_his_yes_counts_when_the_agent_calls_in_a_later_turn(fl, said, monkeypatch):
    """Dec 17: the agent asked, he said yes, and the call came in a turn the fleet started."""
    open_request(fl, monkeypatch, origin="fleet")
    said[SID] = [("Approve your clear request.", NOW + 60, "confirmed")]
    assert ask(fl, "Approve your clear request.", now=NOW + 120)["state"] == "approved"


def test_one_turn_of_his_approves_one_request(fl, said, monkeypatch):
    open_request(fl, monkeypatch)
    said[SID] = [("Approve your clear request.", NOW + 60, "confirmed")]
    assert ask(fl, "Approve your clear request.", now=NOW + 120)["state"] == "approved"
    fl._self_clear_edit(lambda d: d.clear())
    open_request(fl, monkeypatch)
    fl._self_clear_edit(lambda d: d["Bot"].update(requested=NOW))
    out = ask(fl, "Approve your clear request.", now=NOW + 130)
    assert out["state"] == "asking" and "already used" in out["owner_quote"]["why"]


# ------------------------------------------------------------------ his yes to its own question
# Dec 17, 2026 (F-054): ProChat asked him whether to clear; he said
# and got the card ("clear it" names no context). TheExaminer got "can you prepare to clear
# your context?" and the card ("a question"). RETRO_CORE asked in a reply.

PROCHAT = ("Handoff rewritten and pushed, and I asked Casey through the fleet (A-750) whether to clear "
             "this long session.")
CORE = "My session has grown large. My handoff is written and pushed, so may I be cleared?"


@pytest.mark.parametrize("words,asked", [
    ("Yeah, go ahead and clear it.", PROCHAT),
    ("Yes.", CORE),
    ("yeah", CORE),
    ("Go ahead.", CORE),
    ("Sure, do it.", CORE),
])
def test_a_yes_to_its_own_clear_question_clears_without_a_card(fl, said, words, asked):
    said[SID] = [(words, NOW - 600, "confirmed", asked)]
    out = ask(fl, words)
    assert out["state"] == "approved" and out["owner_quote"]["counted"] is True
    assert ("ask", "Bot") not in fl._s["spawned"]


def test_a_polite_request_is_an_order():
    words = "can you prepare to clear your context? And then let's switch you over to a design role."
    assert selfclear.clear_order(words, ["Bot"], ["Other"])["hits"] == {"generic"}
    assert selfclear.clear_order("Why would we clear your context?", ["Bot"], [])["hits"] == set()


@pytest.mark.parametrize("words,asked", [
    ("Yes.", "Is that clear?"),
    ("Yes.", "May I clear? Should I also push the docs?"),
    ("Yes.", "Shall I push the branch?"),
    ("No, not yet.", CORE),
    ("Yes, but first push the branch.", CORE),
    ("I think so.", CORE),
    ("Yeah, clear Other.", CORE),
    ("Yes, and while you are at it rewrite the docs for the tablet page and then send the summary to the team.", CORE),
])
def test_a_yes_to_something_else_or_not_plain_goes_to_the_card(fl, said, words, asked):
    said[SID] = [(words, NOW - 600, "confirmed", asked)]
    out = ask(fl, words)
    assert out["state"] == "asking" and out["owner_quote"]["counted"] is False


def test_a_yes_older_than_two_hours_goes_to_the_card(fl, said):
    said[SID] = [("Yes.", NOW - 3 * 3600, "confirmed", CORE)]
    assert ask(fl, "Yes.")["state"] == "asking"


def _transcript(tmp, rows):
    import datetime
    p = tmp / "t.jsonl"
    with p.open("w") as f:
        for kind, text, at in rows:
            ts = datetime.datetime.fromtimestamp(at, datetime.timezone.utc).isoformat().replace("+00:00", "Z")
            if kind == "him":
                f.write(json.dumps({"type": "user", "timestamp": ts, "message": {"content": text}}) + "\n")
            else:
                f.write(json.dumps({"type": "assistant", "timestamp": ts,
                                    "message": {"content": [{"type": "text", "text": text}]}}) + "\n")
    return p


def test_the_fleet_finds_his_yes_when_the_agent_passes_no_quote(fl, said, monkeypatch):
    p = _transcript(fl._s["folder"], [("bot", CORE, NOW - 700), ("him", "Yeah, go ahead.", NOW - 600)])
    monkeypatch.setattr(fl, "_session_jsonl", lambda sid: p)
    monkeypatch.setattr(fl, "_fleet_typed_digests", lambda sid: set())
    said[SID] = [("Yeah, go ahead.", NOW - 600, "confirmed", CORE)]
    out = ask(fl, "")
    assert out["state"] == "approved" and out["owner_quote"]["found_by_fleet"] is True
    assert any(r["event"] == "found_yes" for r in log(fl))


def test_a_later_wait_or_no_stops_the_search(fl, said, monkeypatch):
    p = _transcript(fl._s["folder"], [("bot", CORE, NOW - 700), ("him", "Yes.", NOW - 600),
                                      ("bot", "Clearing now.", NOW - 590), ("him", "Wait, not yet.", NOW - 500)])
    monkeypatch.setattr(fl, "_session_jsonl", lambda sid: p)
    monkeypatch.setattr(fl, "_fleet_typed_digests", lambda sid: set())
    assert fl._self_clear_find_yes(me(), SID, "Bot", NOW) == ""
    p = _transcript(fl._s["folder"], [("bot", "Shall I push it?", NOW - 700), ("him", "Yes.", NOW - 600)])
    assert fl._self_clear_find_yes(me(), SID, "Bot", NOW) == ""
    out = ask(fl, "")
    assert out["state"] == "asking" and "owner_quote = his exact words" in out["message"]


def test_the_tool_and_the_standard_tell_agents_to_pass_his_yes():
    src = (Path(__file__).resolve().parents[1] / "fleet.py").read_text()
    assert "pass his whole reply as owner_quote, even a one-word yes" in src
    import handoff
    assert "owner_quote" in handoff.block("Casey") and "request_clear" in handoff.block("Casey")


# ------------------------------------------------------------------ Dec 19: "You may clear."

DRIVING = ("[Driving mode: he is driving and hears your reply aloud. Answer in at most two short "
           "sentences, no lists, tables, code or links unless he asks.]")


@pytest.mark.parametrize("text,hits", [
    ("You may clear.", {"you"}),
    ("Yes, you can clear now.", {"you"}),
    ("Go ahead and clear.", {"you"}),
    ("Feel free to clear.", {"you"}),
    ("You may not clear.", set()),
    ("Can I clear?", set()),
    ("I can clear.", set()),
    ("You may clear?", set()),
    ("You may clear the button text.", set()),
])
def test_a_bare_permission_to_clear_is_an_order(text, hits):
    assert selfclear.clear_order(text, ["Bot"], ["Other"])["hits"] == hits


def test_the_apps_driving_note_is_not_his_words():
    whole = "You may clear. " + DRIVING
    assert selfclear.yes_to_clear(whole, "Here is where I am.", ["Bot"])["ok"]
    assert selfclear.approve_open_request(whole, "", ["Bot"])["ok"]
    assert "driving" not in selfclear._fold(whole)
    assert selfclear._fold("Clear [the] list") == "clear [the] list"  # plain brackets stay


def test_you_may_clear_with_the_driving_note_clears_without_a_card(fl, said):
    """TheCurator, Dec 19, 2026, 3:55 AM: he said while driving, the agent
    passed it as owner_quote, the fleet confirmed it, and the card came anyway."""
    said[SID] = [("You may clear. " + DRIVING, NOW - 60, "confirmed")]
    out = ask(fl, "You may clear.")
    assert out["state"] == "approved" and out["owner_quote"]["counted"] is True
    assert ("ask", "Bot") not in fl._s["spawned"]


def test_you_may_clear_approves_the_open_request(fl, said, monkeypatch):
    rid = open_request(fl, monkeypatch)
    said[SID] = [("You may clear. " + DRIVING, NOW + 60, "confirmed")]
    out = ask(fl, "You may clear. " + DRIVING, now=NOW + 120)
    assert out["ok"] and out["state"] == "approved" and out["id"] == rid


def test_you_may_clear_not_confirmed_still_goes_to_the_card(fl, said):
    said[SID] = [("You may clear.", NOW - 60, "not_found")]
    out = ask(fl, "You may clear.")
    assert out["state"] == "asking" and out["owner_quote"]["counted"] is False


def test_the_tool_tells_the_agent_to_pass_his_words_first():
    import inspect
    src = inspect.getsource(fleet_module())
    i = src.index("def request_clear(reason")
    doc = src[i:i + 900]
    assert "ALWAYS pass owner_quote" in doc and "You may clear." in doc


def fleet_module():
    import fleet
    return fleet
