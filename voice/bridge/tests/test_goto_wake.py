"""Switch-only wake phrases (Casey, 2026-12-09: [the owner's words, omitted]
; [the owner's words, omitted]): "Go to <agent>" and
"Show <agent>" as the whole utterance are a wake with via "goto"; anything more is ordinary speech."""

import json
import re
from pathlib import Path

import pytest

from app.wake import GOTO_WORDS, match_wake, near_wake, phone_hey, wake_rule

from test_samples import wav
from test_wake import TARGETS, client, post_wake  # noqa: F401  (pytest fixture)

PRESS = wake_rule("hold")
OPEN = wake_rule("hands-free")
RULES = [pytest.param(OPEN, id="open"), pytest.param(PRESS, id="press"), pytest.param({}, id="standby")]


@pytest.mark.parametrize("rule", RULES)
@pytest.mark.parametrize("said,want,word", [
    ("Go to FitBot", "hb", "go to"),
    ("Go to FitBot.", "hb", "go to"),
    ("Show FitBot", "hb", "show"),
    ("show fit bot please", "hb", "show"),
    ("Go to operator, thanks.", "op", "go to"),
    ("goto fitbot", "hb", "go to"),
    ("Go to sprout bots", "gb", "go to"),
    ("Show OKR bot", "aims", "show"),
])
def test_goto_switches_only(said, want, word, rule):
    m = match_wake(said, TARGETS, **rule)
    assert m and m["id"] == want and m["via"] == "goto" and m["goto"] is True, (said, m)
    assert m["rest"] == "" and m["word"] == word


@pytest.mark.parametrize("rule", RULES)
@pytest.mark.parametrize("said", [
    "Show FitBot the logs",  # more than the name: ordinary speech
    "Go to FitBot and log my walk",
    "go to the store",
    "show me the logs",
    "Show the build",
    "Go to sleep",
    "Showing FitBot",
    "Go to standby",  # a leave phrase, never a name
    "go to stand by",
    "I want to go to FitBot later",  # not the start of the utterance
])
def test_goto_is_ordinary_speech_otherwise(said, rule):
    m = match_wake(said, TARGETS, **rule)
    assert not (m and m.get("goto")), (said, m)
    assert not (m and m.get("id")), (said, m)


def test_go_to_standby_still_leaves_even_with_an_agent_named_like_it():
    targets = TARGETS + [{"id": "sb", "names": ["Standby"], "label": "Standby", "machine": "redmac"}]
    for said in ("Go to standby", "go to standby.", "Go to stand by"):
        for rule in (OPEN, PRESS, {}):
            m = match_wake(said, targets, **rule)
            assert not (m and m.get("goto")), (said, rule, m)
        n = near_wake(said, targets)
        assert not (n and n.get("goto")), (said, n)


def test_goto_open_listening_tolerates_mishearings_like_hey():
    # As after "hey" (V-003, S-016): partial names and sound-alikes in open listening.
    for said, want in (("Go to fit bot", "hb"), ("Show fit bot", "hb"), ("Um, go to operator.", "op")):
        m = match_wake(said, TARGETS, **OPEN)
        assert m and m["id"] == want and m["via"] == "goto", (said, m)


def test_goto_press_needs_the_name_by_spelling_like_hey():
    # A press (B-033): no filler before it, the name all but exact; an arrival needs it exact.
    assert match_wake("Um, go to operator.", TARGETS, **PRESS) is None
    assert match_wake("Go to FitBot", TARGETS, **wake_rule("hold", arrival=True))["id"] == "hb"
    hey, go = match_wake("Hey operater", TARGETS, **PRESS), match_wake("Go to operater", TARGETS, **PRESS)
    assert bool(hey) == bool(go)  # the same name rule as "Hey" on a press


def test_goto_near_miss_carries_goto_and_never_a_hey_near():
    n = near_wake("Um, go to operator.", TARGETS, press=True)
    assert n and n["goto"] == "go to" and n["best"]["id"] == "op" and n["prefix"] is False
    for said in ("go to the store", "show me the logs", "Go to sleep"):
        assert near_wake(said, TARGETS) is None, said
        assert near_wake(said, TARGETS, press=True) is None, said


def test_other_wake_words_are_unchanged():
    assert match_wake("Hey FitBot", TARGETS, **OPEN)["via"] == "hey"
    q = match_wake("Quietly FitBot, go to the logs", TARGETS, **OPEN)
    assert q["via"] == "word" and q["quiet"] and q["rest"] == "go to the logs"
    b = match_wake("Briefly, show FitBot", TARGETS, **OPEN)
    assert b["via"] == "word" and b.get("brief") and not b.get("goto")
    # "Play FitBot" on the phone is a misheard "Hey" (PHONE_HEY), not a goto.
    assert match_wake(phone_hey("Play FitBot", "apple"), TARGETS, **OPEN)["via"] == "hey"


def test_hey_command_go_to_is_a_command_not_a_goto(client):
    client.heard["text"] = "Hey Command, go to FitBot"
    r = post_wake(client).json()
    assert r["wake"] is None and r["command"]["text"] == "Hey Command, go to FitBot"


def test_goto_from_waiting_for_hey_and_hands_free(client):
    client.heard["text"] = "Show FitBot"
    r = post_wake(client).json()
    assert r["wake"]["id"] == "hb" and r["wake"]["goto"] is True and r["wake"]["rest"] == ""
    client.heard["text"] = "Go to FitBot."
    meta = {"uid": "u-hf-goto", "session_id": "s1", "mode": "hands-free"}
    r = client.post("/api/stt", files={"file": ("speech.wav", wav(1.0, 0.1), "audio/wav")},
                    data={"meta": json.dumps(meta), "wake": json.dumps(TARGETS)}).json()
    assert r["wake"]["via"] == "goto" and r["wake"]["id"] == "hb" and client.sends == []


def test_goto_words_match_the_page():
    """The page's GOTO_WORDS (web/wake.js) is the same words."""
    js = (Path(__file__).resolve().parents[2] / "web" / "wake.js").read_text()
    line = re.search(r"^export const GOTO_WORDS = (\[.*\]);$", js, re.M)
    assert line, "web/wake.js: GOTO_WORDS must stay one line of JSON"
    assert json.loads(line.group(1)) == list(GOTO_WORDS)
