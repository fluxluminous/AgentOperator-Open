"""Wakes in press-started talks (Casey, 2026-11-12): [the owner's words, omitted] at the very start of a held
button, a held mic, or the phone's own Push to Talk is the same wake as in Waiting for Hey; later
in the words it is plain text. Open listening keeps the guarded rule for "A"/"Hang"."""

import json

import pytest

from app import proxy, sessions
from app.wake import match_wake, roster_targets, wake_rule

from test_samples import wav
from test_wake import TARGETS, client  # noqa: F401  (pytest fixture)

PRESS = wake_rule("hold")
OPEN = wake_rule("hands-free")


def test_wake_rule_by_mode():
    assert wake_rule("hold") == wake_rule("cut") == wake_rule("ptt") == {"press": True, "guard": False}
    assert wake_rule("hands-free") == wake_rule(None) == {"press": False, "guard": True}
    assert wake_rule("dictation") == {"press": False, "guard": False}
    assert wake_rule("hold", arrival=True) == {"press": True, "guard": False, "arrival": True}
    assert wake_rule("hands-free", arrival=True) == {"press": False, "guard": True}  # only a press


@pytest.mark.parametrize("said,want,rest", [
    ("Hey FitBot, log two eggs", "hb", "log two eggs"),
    ("Hey operator", "op", ""),
    ("Hi operator, what's open?", "op", "what's open?"),
    ("Hey there operator, what's open", "op", "what's open"),
    ("Quietly FitBot, log it", "hb", "log it"),
])
def test_press_wakes_at_the_very_start(said, want, rest):
    m = match_wake(said, TARGETS, **PRESS)
    assert m and m["id"] == want and m["rest"] == rest, (said, m)


@pytest.mark.parametrize("said", [
    "Um, hey operator, what's open",  # strict start: nothing before the wake
    "So hey FitBot log it",
    "I told him hey operator what is up",  # mid-sentence: plain text
    "Check the logs. Hey operator",
    "Operator, what's open?",  # a name first is what he says to the agent on screen
    "Operator.",  # a bare name
    "FitBot is down",
    "A healthy breakfast",
    "A health check failed",
    # 2026-12-05: a mishearing of "hey" no longer opens a wake in a press (only a literal "hey");
    # until then these were wakes (2026-11-12 13:41, "A operator A operator", his button hold).
    "A operator check the logs",
    "A operator A operator",
    "He operator, what's open?",
])
def test_press_plain_text(said):
    assert match_wake(said, TARGETS, **PRESS) is None


def test_open_listening_guards_a_and_hang():
    assert match_wake("A operator check the logs", TARGETS, **OPEN) is None
    assert match_wake("A FitBot update is out", TARGETS, **OPEN) is None
    assert match_wake("A operator.", TARGETS, **OPEN)["id"] == "op"
    assert match_wake("A FitBot, log it", TARGETS, **OPEN)["rest"] == "log it"
    # inside an open message (dictation): as before 2026-11-12
    assert match_wake("A fit bot just had chips", TARGETS, **wake_rule("dictation"))["rest"] == "just had chips"


def post_clip(c, heard, mode, uid="u-p1", sid="s1", wake=TARGETS):
    c.heard["text"] = heard
    data = {"meta": json.dumps({"uid": uid, "session_id": sid, "mode": mode})}
    if wake is not None:
        data["wake"] = json.dumps(wake)
    return c.post("/api/stt", files={"file": ("speech.wav", wav(1.0, 0.1), "audio/wav")}, data=data).json()


def test_stt_applies_the_press_rule_by_mode(client):
    assert post_clip(client, "Hey operator check the logs", "hold")["wake"]["id"] == "op"
    assert post_clip(client, "Hey operator check the logs", "cut")["wake"]["rest"] == "check the logs"
    assert post_clip(client, "A operator check the logs", "hold")["wake"] is None
    assert post_clip(client, "A operator check the logs", "hands-free")["wake"] is None
    assert post_clip(client, "Operator, what's open?", "hold")["wake"] is None
    assert post_clip(client, "Operator, what's open?", "hands-free")["wake"]["via"] == "name"


def test_phone_text_applies_the_press_rule(client):
    meta = json.dumps({"uid": "u-t", "session_id": "s1", "mode": "hold"})
    r = client.post("/api/stt", data={"text": "Hey operator, hey operator", "engine": "parakeet", "meta": meta,
                                      "wake": json.dumps(TARGETS)}).json()
    assert r["wake"]["id"] == "op" and r["wake"]["rest"] == ""


ROSTER = [
    {"session_id": "s1", "name": "OperatorLab", "attachable": True, "live": True, "cwd": "/x/AgentOperator"},
    {"session_id": "op", "name": "Agent Operator", "attachable": True, "live": True, "cwd": "/u/.agentoperator/operator"},
    {"session_id": "hb", "name": "FitBot", "attachable": True, "live": True, "cwd": "/x/FitBot"},
    {"session_id": "old", "name": "Gone", "attachable": False, "live": False},
]


def test_roster_targets_match_the_page():
    t = roster_targets(ROSTER)
    assert [x["id"] for x in t] == ["op", "s1", "hb"]
    assert t[0]["names"][0] == "operator" and t[0]["label"] == "Operator"
    assert "AgentOperator" in t[1]["names"]


@pytest.fixture
def roster(monkeypatch):
    async def fake(self, archived=False):
        return ROSTER

    monkeypatch.setattr(sessions.SessionManager, "roster", fake)
    monkeypatch.setattr(proxy, "_ptt_wakes", {})


def native_ptt(c, heard, uid, sid="s1"):
    text = post_clip(c, heard, "ptt", uid=uid, sid=sid, wake=None)["text"]
    assert text == heard  # the phone gets its words as they were
    return c.post(f"/api/sessions/{sid}/send", json={"text": text, "utterance_id": uid, "message_id": uid})


def test_native_ptt_wake_sends_the_rest_to_that_agent(client, roster):
    r = native_ptt(client, "Hey FitBot, log two eggs", "u-n1")
    assert r.status_code == 202
    assert client.sends[-1][:2] == ("hb", "log two eggs")


def test_native_ptt_wake_to_the_agent_it_talks_to_strips_the_phrase(client, roster):
    native_ptt(client, "Hey OperatorLab, run the tests", "u-n2")
    assert client.sends[-1][:2] == ("s1", "run the tests")


def test_native_ptt_plain_words_and_bare_wakes_are_unchanged(client, roster):
    native_ptt(client, "I told him hey operator what is up", "u-n3")
    assert client.sends[-1][:2] == ("s1", "I told him hey operator what is up")
    n = len(client.sends)
    native_ptt(client, "Hey operator", "u-n4")  # a bare wake switches since 2026-12-09 (test_bare_wake_locked.py)
    assert len(client.sends) == n


def test_native_ptt_route_only_for_the_same_recording(client, roster):
    post_clip(client, "Hey FitBot, log two eggs", "ptt", uid="u-n5", wake=None)
    client.post("/api/sessions/s1/send", json={"text": "something else", "utterance_id": "u-n5", "message_id": "u-n5"})
    assert client.sends[-1][:2] == ("s1", "something else")
    client.post("/api/sessions/s1/send", json={"text": "Hey FitBot, log two eggs", "utterance_id": "u-other", "message_id": "u-other"})
    assert client.sends[-1][:2] == ("s1", "Hey FitBot, log two eggs")


# ---------- 2026-12-05 11:24 PM: a held sentence taken for "hey, Bronkos" ----------
# Put through to OutreachBot by a live handoff, he held his button and said a 103-character
# sentence. The words were never logged (only lengths: the first 19 characters were taken as
# the wake, 84 sent on), so these are sentences of the same shape: a literal "Hey," then
# ordinary words that score about 0.79 for "Bronkos (Gold Mac)" on the open-listening scale
# (a partial name or the consonant sound-alike), then his request.
BRONKOS = [
    {"id": "mkt", "names": ["OutreachBot", "outreach"], "label": "OutreachBot", "machine": "redmac"},
    {"id": "br", "names": ["Bronkos (Gold Mac)", "Bronkos"], "label": "Bronkos (Gold Mac)", "machine": "goldmac"},  # name, folder
    *TARGETS,
]
TONIGHT = "Hey, bring those the Shopify page to the front of the of the screen so I can properly copy the token?"


def test_the_1124_sentence_scored_079_on_the_old_scale():
    m = match_wake(TONIGHT, BRONKOS, aliases={}, **OPEN)  # hands-free keeps that scale
    assert m and m["id"] == "br" and m["score"] == 0.79


@pytest.mark.parametrize("said", [
    TONIGHT,
    "Hey, bring us the Shopify page",  # "bring us" is 0.95 for Bronkos by sound alone
    "Hey, bring calls the Shopify page",
    "Hey, branch this, the Shopify page",
])
def test_press_never_switches_on_ordinary_words(said):
    why: dict = {}
    assert match_wake(said, BRONKOS, aliases={}, **PRESS, why=why) is None
    assert why["reason"] in ("name-not-exact", "no-name") and why["need"] == 0.9


def test_refused_press_wake_says_why_for_the_log():
    why: dict = {}
    match_wake(TONIGHT, BRONKOS, aliases={}, **PRESS, why=why)
    assert why["reason"] == "name-not-exact" and why["fuzzy_name"] == "Bronkos (Gold Mac)" and why["fuzzy"] == 0.79
    assert why["score"] < 0.9


@pytest.mark.parametrize("said,want,rest", [
    ("Hey Bronkos, bring the Shopify page to the front", "br", "bring the Shopify page to the front"),
    ("Hey Bronkos Gold Mac, bring it up", "br", "bring it up"),
    ("Hey OutreachBot, paste it", "mkt", "paste it"),
    ("Hey outreach, paste it", "mkt", "paste it"),  # a nickname, exactly
    ("Hey Sketch to CNC, run it", "v2", "run it"),  # number words spell the name
])
def test_press_exact_names_and_nicknames_still_switch(said, want, rest):
    m = match_wake(said, BRONKOS, aliases={}, **PRESS)
    assert m and m["id"] == want and m["rest"] == rest, (said, m)


def test_press_one_letter_off_a_long_name_still_switches_but_not_a_short_one():
    assert match_wake("Hey OutreacBot, paste it", BRONKOS, aliases={}, **PRESS)["id"] == "mkt"  # 10/11
    assert match_wake("Hey Bronko, bring it", BRONKOS, aliases={}, **PRESS) is None  # 6/7 = 0.86


def test_press_name_without_its_machine_suffix_is_exact():
    only = [{"id": "br", "names": ["Bronkos (Gold Mac)"], "label": "Bronkos (Gold Mac)"}]
    assert match_wake("Hey Bronkos, bring it", only, aliases={}, **PRESS)["id"] == "br"


ARRIVAL = wake_rule("hold", arrival=True)


def test_arrival_needs_the_exact_name():
    assert match_wake("Hey OutreacBot, paste it", BRONKOS, aliases={}, **ARRIVAL) is None
    assert match_wake("Hey Bronkos, bring it", BRONKOS, aliases={}, **ARRIVAL)["id"] == "br"
    assert match_wake(TONIGHT, BRONKOS, aliases={}, **ARRIVAL) is None


def test_press_near_miss_is_by_spelling():
    from app.wake import near_wake

    assert near_wake("Bring us.", BRONKOS, aliases={}) is not None  # open listening: as before
    assert near_wake("Bring us.", BRONKOS, aliases={}, press=True) is None
    assert near_wake("Hey, Bronko.", BRONKOS, aliases={}, press=True)["best"]["id"] == "br"
    assert not (near_wake("Hey, Bronko.", BRONKOS, aliases={}, press=True, arrival=True) or {}).get("candidates")


def test_open_listening_keeps_its_scale():
    # Hands-free and standby are unchanged: tonight's standby wakes at 0.76 and 0.85 (FitBot
    # food logs, 5:12 and 5:14 PM) were real.
    assert match_wake("Hey, bring us the Shopify page", BRONKOS, aliases={}, **OPEN)["id"] == "br"
    assert match_wake("A operator.", TARGETS, **OPEN)["id"] == "op"


def test_stt_hold_sends_the_whole_sentence_when_no_switch(client, caplog):
    import logging

    caplog.set_level(logging.INFO, logger="fleetvoice.wake")
    r = post_clip(client, TONIGHT, "hold", wake=BRONKOS)
    assert r["wake"] is None and r["text"] == TONIGHT and "near" not in r
    line = [x.getMessage() for x in caplog.records if "wake-decision" in x.getMessage()][-1]
    assert "switch=no" in line and "reason=name-not-exact" in line and "fuzzy=Bronkos (Gold Mac) 0.79" in line
    assert "Shopify" not in line  # never the words


def test_stt_hold_exact_wake_sends_the_rest_to_the_agent(client, caplog):
    import logging

    caplog.set_level(logging.INFO, logger="fleetvoice.wake")
    r = post_clip(client, "Hey Bronkos, bring the Shopify page up", "hold", wake=BRONKOS)
    assert r["wake"]["id"] == "br" and r["wake"]["rest"] == "bring the Shopify page up"
    assert any("switch=yes" in x.getMessage() and "reason=exact" in x.getMessage() for x in caplog.records)


def test_stt_arrival_from_the_page_or_a_live_handoff(client, monkeypatch):
    def clip(heard, meta):
        client.heard["text"] = heard
        return client.post("/api/stt", files={"file": ("speech.wav", wav(1.0, 0.1), "audio/wav")},
                           data={"meta": json.dumps(meta), "wake": json.dumps(BRONKOS)}).json()

    base = {"uid": "u-a", "session_id": "mkt", "mode": "hold"}
    assert clip("Hey OutreacBot, paste it", base)["wake"]["id"] == "mkt"
    assert clip("Hey OutreacBot, paste it", {**base, "arrival": "rapid"})["wake"] is None

    from app import livehandoff

    class Book:
        def current(self):
            return {"id": "h1", "to": {"session_id": "mkt"}}

    monkeypatch.setattr(livehandoff, "book_for", lambda app: Book())
    assert clip("Hey OutreacBot, paste it", base)["wake"] is None
    assert clip("Hey Bronkos, bring it", base)["wake"]["id"] == "br"  # exact: he meant it
    assert clip("Hey OutreacBot, paste it", {**base, "session_id": "other"})["wake"]["id"] == "mkt"
