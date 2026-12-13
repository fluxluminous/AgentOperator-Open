"""Measured mishearings of a wake word (wake.WAKE_MISHEARD, 2026-12-09).

Casey held his button and said "Silently FitBot, just had salmon"; the phone's Parakeet wrote
[the owner's words, omitted] and, with no literal wake word first, the press sent it whole
to the session he was in (Sketch2CNC). A measured mishearing that is ordinary English counts only
as the very first words AND directly followed by an all but exact agent name; anything else is
his words, whole. The Dec 5 sentence ([the owner's words, omitted], test_press_wake.py) stays refused."""

import json

import pytest

from app.wake import WAKE_MISHEARD, WAKE_WORDS, match_wake, wake_rule

from test_samples import wav
from test_wake import TARGETS, client  # noqa: F401  (pytest fixture)
from test_press_wake import BRONKOS, TONIGHT

PRESS = wake_rule("hold")
PTT = wake_rule("ptt")
OPEN = wake_rule("hands-free")
STANDBY = wake_rule(None)
ARRIVAL = wake_rule("hold", arrival=True)
DEC9 = "I only FitBot just had salmon."  # his 1:42 PM press, as the phone heard it


def test_misheard_forms_belong_to_real_wake_words():
    assert set(WAKE_MISHEARD) <= set(WAKE_WORDS)
    for word, forms in WAKE_MISHEARD.items():
        assert forms and all(f == f.lower().strip() for f in forms)
        assert not set(forms) & set(WAKE_WORDS[word].get("heard") or ())


@pytest.mark.parametrize("rule", [PRESS, PTT, OPEN, STANDBY], ids=["hold", "ptt", "hands-free", "standby"])
def test_dec9_press_is_a_silent_wake_for_fitbot(rule):
    m = match_wake(DEC9, TARGETS, **rule)
    assert m and m["id"] == "hb" and m["rest"] == "just had salmon."
    assert m["word"] == "silently" and m["quiet"] is True and m["via"] == "word" and not m.get("brief")


@pytest.mark.parametrize("said,want,rest", [
    ("I only Fit Bot, just had salmon.", "hb", "just had salmon."),  # the name as two words is exact
    ("I only FitBot", "hb", ""),
    ("I only operator, what's open?", "op", "what's open?"),
    ("I only Sketch to CNC, run it", "v2", "run it"),
])
def test_misheard_word_then_exact_name(said, want, rest):
    for rule in (PRESS, OPEN):
        m = match_wake(said, TARGETS, **rule)
        assert m and m["id"] == want and m["rest"] == rest and m["quiet"] is True, (said, rule, m)


@pytest.mark.parametrize("said", [
    "I only just switched on blocking so it should be fine",  # Dec 8, a real sentence of his
    "I only want the summary",
    "I only had salmon today",
    "Um, I only FitBot log it",  # filler first: no longer the very first words
    "So I only FitBot",
    "I only the operator knows",  # "the" is not a name
    "I only healthy food",  # not all but exact
    "I only help me out",
    "I only grow things",  # partial names and sound-alikes never count after a mishearing
    "I only opera tickets",
    "I told FitBot I only had salmon",  # mid-sentence
    "Why only FitBot?",
])
def test_misheard_word_without_exact_name_is_his_words(said):
    for rule in (PRESS, PTT, OPEN, STANDBY):
        m = match_wake(said, TARGETS, **rule)
        assert not (m and m.get("word") == "silently"), (said, rule, m)
    assert match_wake(said, TARGETS, **PRESS) is None


@pytest.mark.parametrize("said,want,rest", [
    ("L FitBot. I just had steak bites.", "hb", "I just had steak bites."),  # Nov 30, to the operator
    ("L FitBot just had See Read.", "hb", "just had See Read."),  # Nov 22
    ("Elf fit bot. I just had smoked salmon", "hb", "I just had smoked salmon"),  # Nov 16
    ("Pay Sketch to CNC", "v2", ""),
    ("Pay Sketch2CNC, run it", "v2", "run it"),
])
def test_misheard_hey_then_exact_name_is_a_hey_wake(said, want, rest):
    for rule in (PRESS, OPEN, STANDBY):
        m = match_wake(said, TARGETS, **rule)
        assert m and m["id"] == want and m["rest"] == rest and m["via"] == "hey" and not m.get("quiet"), (said, rule, m)


@pytest.mark.parametrize("said", [
    "Pay the invoice for CoinProjects",
    "Pay it to FitBot",
    "Elf on the shelf",
    "L A traffic is bad",
    "I hate antichat.",  # Dec 9: "Hey AntiChat" heard so, but also a sentence he could say
    "A FitBot update is out",  # "A" stays out: Dec 5 press rule, open listening guard
    "El DeskBot had posted the project video",  # Dec 4: unclear what he said
])
def test_unmeasured_or_ordinary_hey_forms_stay_his_words(said):
    assert match_wake(said, TARGETS, **PRESS) is None
    m = match_wake(said, TARGETS, **OPEN)
    assert not m or m.get("via") != "hey" or not m.get("heard"), (said, m)


@pytest.mark.parametrize("said", [
    # Real openings of his from the transcripts (Nov 8 to Dec 9): ordinary sentences that start
    # with a wake word, a mishearing of one, or a goto word. Pressed, they go whole to the session.
    "Show me a list of each pin",
    "Show me the agenda",
    "Show fewer is fine by me",
    "Go to is fine, keep that one.",
    "Quick summary of where we're at",
    "Quick note that the build is green",
    "Quite often when I use swipe left",
    "Quite frequently I have agents that are stuck",
    "A follow up shouldn't go to the operator",
    "A note for operator lab is that",
    "He did tag me examplestudio",
    "Is operator lab back?",
    "I hate antichat.",
    "Hey, I'm getting fraud calls",
])
def test_real_ordinary_openings_go_whole_to_the_open_session(said):
    assert match_wake(said, TARGETS, **PRESS) is None


@pytest.mark.parametrize("said", [TONIGHT, "Hey, bring us the Shopify page", "I only bring us the Shopify page",
                                  "I only, bring those the Shopify page"])
def test_dec5_hole_stays_closed(said):
    assert match_wake(said, BRONKOS, aliases={}, **PRESS) is None


def test_misheard_word_on_an_arrival_needs_the_exact_name():
    assert match_wake("I only OutreacBot, paste it", BRONKOS, aliases={}, **ARRIVAL) is None
    assert match_wake("I only OutreachBot, paste it", BRONKOS, aliases={}, **ARRIVAL)["id"] == "mkt"
    assert match_wake("I only OutreacBot, paste it", BRONKOS, aliases={}, **PRESS)["id"] == "mkt"  # 10/11


def test_real_wake_words_are_unchanged():
    m = match_wake("Silently FitBot, just had salmon", TARGETS, **PRESS)
    assert m["id"] == "hb" and m["rest"] == "just had salmon" and "heard" not in m
    assert match_wake("Silently, check the logs", TARGETS, **PRESS)["id"] is None  # no name: the session on screen
    assert match_wake("Hey FitBot, log it", TARGETS, **PRESS)["via"] == "hey"


def test_why_records_the_misheard_word_and_the_near_prefix():
    why: dict = {}
    match_wake(DEC9, TARGETS, **PRESS, why=why)
    assert why["reason"] == "misheard-word-and-name" and why["heard"] == "i only" and why["name"] == "FitBot"
    why = {}
    assert match_wake("Tell FitBot I ate", TARGETS, **PRESS, why=why) is None
    assert why["reason"] == "no-hey" and why["prefix"] == "tell" and why["name"] == "FitBot"
    why = {}
    assert match_wake("Oh my FitBot just had salmon", TARGETS, **PRESS, why=why) is None
    assert why["prefix"] == "oh my" and why["name"] == "FitBot"
    why = {}
    match_wake("I wrote some code today", TARGETS, **PRESS, why=why)  # "code" is a word: no near miss
    assert "prefix" not in why
    why = {}
    match_wake("Please check the build for me", TARGETS, **PRESS, why=why)
    assert "prefix" not in why and "name" not in why


def post_clip(c, heard, mode, wake=TARGETS):
    c.heard["text"] = heard
    data = {"meta": json.dumps({"uid": "u-mis", "session_id": "s1", "mode": mode}), "wake": json.dumps(wake)}
    return c.post("/api/stt", files={"file": ("speech.wav", wav(1.0, 0.1), "audio/wav")}, data=data).json()


def test_stt_hold_dec9_goes_to_fitbot_quietly_and_logs_the_heard_form(client, caplog):
    import logging

    caplog.set_level(logging.INFO, logger="fleetvoice.wake")
    r = post_clip(client, DEC9, "hold")
    assert r["wake"]["id"] == "hb" and r["wake"]["rest"] == "just had salmon." and r["wake"]["quiet"] is True
    line = [x.getMessage() for x in caplog.records if "wake-decision" in x.getMessage()][-1]
    assert "switch=yes" in line and "reason=misheard-word-and-name" in line and 'heard="i only"' in line
    assert "salmon" not in line  # never his message


def test_stt_hold_near_prefix_is_logged_without_the_message(client, caplog):
    import logging

    caplog.set_level(logging.INFO, logger="fleetvoice.wake")
    r = post_clip(client, "Oh my FitBot just had salmon", "hold")
    assert r["wake"] is None and r["text"] == "Oh my FitBot just had salmon"
    line = [x.getMessage() for x in caplog.records if "wake-decision" in x.getMessage()][-1]
    assert "switch=no" in line and "reason=no-hey" in line and 'prefix="oh my"' in line and "name=FitBot" in line
    assert "salmon" not in line


# 2026-12-09 6:25 PM, Casey: [the owner's words, omitted]
# . All three were in Waiting for Hey; the third reached FitBot as "had three
# slices of bacon.". The misses left no words anywhere (a standby miss logs a count only), so how
# "Silently" was written cannot be read. Since then a standby miss with an exact agent name after
# its first one or two words logs those words (prefix=), as a press does. The first words below are
# stand-ins for the unknown mishearing; the message is his real one.
BACON = "had three slices of bacon."


@pytest.mark.parametrize("said,prefix", [
    (f"Slightly FitBot, {BACON}", "slightly"),
    (f"Silent fit bot {BACON}", "silent"),
    (f"So lately FitBot {BACON}", "so lately"),
    ("Tell FitBot I ate", "tell"),  # his own sentence: logged, never a wake
])
def test_standby_miss_prefix_is_measured_but_never_a_wake(said, prefix):
    from app.wake import miss_prefix

    assert match_wake(said, TARGETS, **STANDBY) is None  # matching is unchanged
    p = miss_prefix(said, TARGETS)
    assert p["prefix"] == prefix and p["name"] == "FitBot" and set(p) == {"prefix", "name", "score"}


@pytest.mark.parametrize("said", ["I wrote some code today", "Please check the build for me", "had three slices of bacon.",
                                  "I think the operator knows", "I only want the summary"])
def test_standby_miss_prefix_needs_an_exact_name_right_after_one_or_two_words(said):
    from app.wake import miss_prefix

    assert miss_prefix(said, TARGETS) == {}


def post_standby(c, heard):
    c.heard["text"] = heard
    meta = {"uid": "u-sb", "session_id": "s1", "mode": "standby"}
    return c.post("/api/stt", files={"file": ("speech.wav", wav(1.2, 0.1), "audio/wav")},
                  data={"purpose": "wake", "wake": json.dumps(TARGETS), "meta": json.dumps(meta)}).json()


def test_stt_standby_miss_logs_the_prefix_once_without_the_message(client, caplog, monkeypatch):
    import logging

    from app import proxy

    monkeypatch.setattr(proxy, "_miss_prefix_seen", {"key": None, "at": -1e9})
    caplog.set_level(logging.INFO, logger="fleetvoice.wake")
    said = f"Slightly FitBot, {BACON}"
    for _ in range(3):  # the early checks of one open clip, then its final check
        body = post_standby(client, said)
        assert body["wake"] is None and "near" not in body
        assert "bacon" not in json.dumps(body) and "lightly" not in json.dumps(body)  # nothing goes back to the page
    lines = [x.getMessage() for x in caplog.records if "wake-decision" in x.getMessage()]
    assert len(lines) == 1, lines
    line = lines[0]
    assert "mode=standby" in line and "switch=no" in line and "reason=no-wake" in line
    assert 'prefix="slightly"' in line and "name=FitBot" in line
    assert "bacon" not in line and "three" not in line  # never his message


def test_stt_standby_ordinary_miss_still_logs_no_words(client, caplog, monkeypatch):
    import logging

    from app import proxy

    monkeypatch.setattr(proxy, "_miss_prefix_seen", {"key": None, "at": -1e9})
    caplog.set_level(logging.INFO, logger="fleetvoice.wake")
    post_standby(client, "I was telling her about the private thing")
    post_standby(client, BACON)
    assert not [x for x in caplog.records if "wake-decision" in x.getMessage()]
    assert "private" not in " ".join(x.getMessage() for x in caplog.records)
