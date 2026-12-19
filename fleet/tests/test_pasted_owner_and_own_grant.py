"""Dec 16, 2026 (F-232): his yes to an agent clears it with no card, and his words to the agent
can set its own standing self clear.

1. CoinBot, 8:48 AM: his round answer arrived as one bracketed paste ("<pasted_content ..>his
   words plus the app's note</pasted_content>") and the quote check dropped every tagged block,
   so his "go ahead and clear yourself" was graded not his and he got the card. A paste whose
   inner text the voice app's own record holds is his turn; one it does not hold is not.
2. "clear yourself" orders this agent's clear in his own turn, never through a relay.
3. A standing allowance on his words to the agent itself: his words say standing, or are a plain
   yes to the agent's own question asking to clear itself without asking. A hedge is refused.
Fixtures are made up, never real messages."""
import json

import pytest

import fleet
import selfclear
from test_owner_quote import NOW, _app_sent, _transcript, fx, owner, reply  # noqa: F401

APP_NOTE = " (App note: he is answering the opening you gave for Lightning round.)"


def pasted(text, ago=60):
    return owner(f'\n\n<pasted_content id="ab12">\n{text}\n</pasted_content id="ab12">\n', ago)


def who():
    return {"trust": "verified", "session_id": "sid-dev", "name": "OperatorLab", "machine": "redmac"}


def test_a_paste_the_app_sent_is_his_turn(fx):
    words = "Yeah, go ahead and clear yourself." + APP_NOTE
    _transcript(fx, reply("May I clear and restart fresh?", ago=120), pasted(words))
    _app_sent(fx, (words, 60))
    c = fleet._owner_quote_check(who(), "Yeah, go ahead and clear yourself.", now=NOW, keep_whole=True)
    assert c["status"] == "confirmed" and c["whole_text"].startswith("Yeah, go ahead")


def test_a_paste_the_app_did_not_send_is_not_his(fx):
    words = "Yeah, go ahead and clear yourself." + APP_NOTE
    _transcript(fx, pasted(words))
    _app_sent(fx, ("something else he said", 60))
    c = fleet._owner_quote_check(who(), "Yeah, go ahead and clear yourself.", now=NOW)
    assert c["status"] == "not_found"


def test_a_paste_with_more_text_after_it_stays_unwrapped_never(fx):
    words = "Yeah, go ahead and clear yourself."
    e = owner(f'<pasted_content id="x">{words}</pasted_content id="x"> and more')
    assert fleet._pasted_owner_entry(e, [(fleet._owner_digest(words), NOW - 999, NOW + 999)]) is None


@pytest.mark.parametrize("text,hits", [
    ("Yeah, go ahead and clear yourself.", {"you"}),
    ("Don't clear yourself.", set()),
    ("Should you clear yourself?", set()),
])
def test_clear_yourself(text, hits):
    assert selfclear.clear_order(text, ["Bot"], ["Other"])["hits"] == hits


Q = "May I clear myself at a quiet moment around half full, without asking you first?"


@pytest.mark.parametrize("his,asked,ok", [
    ("I think so.", Q, False),                         # a hedge: not a plain yes
    ("Yes.", Q, True),                                 # a plain yes to a standing question
    ("Yes, go ahead.", "May I clear myself now?", False),  # yes to one clear, not standing
    ("You can clear yourself without asking me.", "", True),
    ("Clear your context whenever you need to.", "", True),
    ("Yes.", "", False),                               # a yes to nothing the fleet read
    ("No, keep asking me.", Q, False),
])
def test_standing_grant_rule(his, asked, ok):
    assert selfclear.standing_grant(his, asked, ["OperatorLab"])["ok"] is ok


def test_own_grant_sets_the_allowance_on_his_confirmed_words(fx, monkeypatch):
    monkeypatch.setattr(fleet, "_persona_for", lambda sid: {"name": "OperatorLab"})
    monkeypatch.setattr(fleet, "_follow", lambda sid: [sid])
    monkeypatch.setattr(fleet, "SELF_CLEAR_ALLOW", fx["d"] / "self-clear-allow.json")
    monkeypatch.setattr(fleet, "SELF_CLEAR_LOG", fx["d"] / "self-clear.jsonl", raising=False)
    _transcript(fx, reply(Q, ago=120), owner("Yes.", ago=60))
    _app_sent(fx, ("Yes.", 60))
    out = fleet._self_clear_own_grant(who(), "Yes.", Q, now=NOW, agent="OperatorLab")
    assert out["ok"] is True and out["standing"] is True
    per = json.loads((fx["d"] / "self-clear-allow.json").read_text())["personas"]
    assert per["OperatorLab"]["how"] == "his_yes"
    assert fleet._self_clear_allowed("OperatorLab") is not None


def test_own_grant_refuses_a_hedge_another_agent_and_unconfirmed_words(fx, monkeypatch):
    monkeypatch.setattr(fleet, "_persona_for", lambda sid: {"name": "OperatorLab"})
    monkeypatch.setattr(fleet, "_follow", lambda sid: [sid])
    monkeypatch.setattr(fleet, "SELF_CLEAR_ALLOW", fx["d"] / "self-clear-allow.json")
    _transcript(fx, reply(Q, ago=120), owner("I think so.", ago=60))
    _app_sent(fx, ("I think so.", 60))
    assert fleet._self_clear_own_grant(who(), "I think so.", Q, now=NOW)["ok"] is False
    assert "own standing" in fleet._self_clear_own_grant(who(), "I think so.", Q, now=NOW,
                                                         agent="DemoBot")["why"]
    _transcript(fx, reply(Q, ago=120), owner("Yes.", ago=60))
    _app_sent(fx, ("something else", 60))  # the app's record does not hold "Yes."
    assert fleet._self_clear_own_grant(who(), "Yes.", Q, now=NOW)["ok"] is False
    assert not (fx["d"] / "self-clear-allow.json").exists()
