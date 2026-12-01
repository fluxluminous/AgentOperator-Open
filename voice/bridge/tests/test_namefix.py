"""Agent names: misheard names spelled right in dictated text (app/namefix.py), and the wake
matcher's spoken forms, "Be" for "hey", and its "Which one?" for two close agents (app/wake.py).
Variants are the kind of outputs a transcriber gives for agent names."""

import pytest

from app.namefix import correct_names
from app.wake import match_wake, near_wake, spoken_forms

TARGETS = [
    {"id": "op", "names": ["operator", "Agent Operator"], "label": "Operator"},
    {"id": "dev", "names": ["DevBot", "AgentOperator"], "label": "DevBot"},
    {"id": "ab", "names": ["AtlasBot", "atlasbot"], "label": "AtlasBot"},
    {"id": "mp", "names": ["MabelPantry", "mabelbot"], "label": "MabelPantry"},
    {"id": "bh", "names": ["BakeHQ"], "label": "BakeHQ"},
    {"id": "bh2", "names": ["BakeHQ"], "label": "BakeHQ", "machine": "other"},
    {"id": "tide", "names": ["TIDE KIT", "TideKit", "Tidebot"], "label": "TIDE KIT"},
    {"id": "mail", "names": ["MailBot"], "label": "MailBot"},
    {"id": "oc", "names": ["OverCast", "Castbot"], "label": "OverCast"},
    {"id": "db", "names": ["DesignBot", "Design-Bot"], "label": "DesignBot"},
    {"id": "code", "names": ["code"], "label": "code"},
]


@pytest.mark.parametrize("said,want", [
    ("Be atlus bod.", "ab"),           # "Be" for "hey", ended by a written break
    ("Hey atlus bod.", "ab"),
    ("Bay operator.", "op"),
    ("Hey bake aitch cue", "bh"),      # a capital run said letter by letter
    ("Hey mail bought", "mail"),
    ("Hey dev bot", "dev"),
    ("Hey cast bought", "oc"),
])
def test_wake_variants(said, want):
    m = match_wake(said, TARGETS, aliases={})
    assert m and m["id"] == want, (said, m)


@pytest.mark.parametrize("said", [
    "Be sure to include the tests", "Be careful with that", "Bay area traffic is bad",
    "Be at last count", "Holy smoke.", "Hey Siri.",
])
def test_be_and_bay_stay_ordinary_text(said):
    assert match_wake(said, TARGETS, aliases={}) is None


def test_two_close_agents_ask_instead_of_guessing():
    # A wake that is equally close to two agents asks "Which one?" instead of guessing.
    two = [{"id": "a", "names": ["GoatBot"], "label": "GoatBot"}, {"id": "b", "names": ["CoatBot"], "label": "CoatBot"}]
    assert match_wake("Hey oat bat", two, aliases={}) is None
    n = near_wake("Hey oat bat", two, aliases={})
    assert [c["id"] for c in n["candidates"]] == ["a", "b"]


def test_same_name_on_two_macs_is_one_candidate():
    n = near_wake("Hey bake", TARGETS, aliases={})
    assert [c["id"] for c in n["candidates"]] == ["bh"]  # one BakeHQ, not one per Mac
    assert match_wake("Hey BakeHQ", TARGETS, aliases={})["id"] == "bh"


def test_spoken_forms_are_generic():
    assert spoken_forms("BakeHQ") == ["bake aitch cue"]
    assert spoken_forms("AtlasBot") == []
    assert spoken_forms("DesignBot") == []


@pytest.mark.parametrize("said,want", [
    ("ask the atlas bought about the shelf list", "ask the AtlasBot about the shelf list"),
    ("tell atlus bod to log the results", "tell AtlasBot to log the results"),
    ("the mable bought said no", "the MabelBot said no"),
    ("please ask mail bought", "please ask MailBot"),
    ("send it to bake HQ", "send it to BakeHQ"),
    ("tell over cast to post", "tell OverCast to post"),
    ("design Bot is done", "DesignBot is done"),
    ("atlas bot. Atlas but", "AtlasBot. AtlasBot"),
    ("the atlasbots are up, mabel bot's too", "the AtlasBots are up, MabelBot's too"),
    ("atlasbot I think", "AtlasBot I think"),
    ("Hey dev bot, check", "Hey DevBot, check"),
])
def test_dictated_names_are_spelled_right(said, want):
    assert correct_names(said, TARGETS, aliases={})[0] == want


@pytest.mark.parametrize("said", [
    "the code is broken", "an atlas page", "help me with this", "over cast posted",
    "I need a writer", "the agent operator is fine", "I said bake, spot the bug", "AtlasBot is down",
    "the operator is busy", "maple syrup is up", "tide is good today", "Comes back later",
    # ordinary words close to a name ("button" is a mishearing of "bot"): never fixed
    "hold the button", "held the button down", "the pause button", "tide maps are great",
])
def test_ordinary_text_is_left_alone(said):
    assert correct_names(said, TARGETS, aliases={}) == (said, [])


def test_two_close_agents_are_left_as_heard():
    two = [{"id": "a", "names": ["GoatBot"], "label": "GoatBot"}, {"id": "b", "names": ["CoatBot"], "label": "CoatBot"}]
    assert correct_names("ask row bat", two, aliases={})[1] == []


def test_user_aliases_spell_their_own_name():
    fixed, ch = correct_names("I think Atlus is down", TARGETS, aliases={"atlasbot": ["atlus"]})
    assert fixed == "I think AtlasBot is down" and ch[0]["name"] == "AtlasBot"
    # an alias that is an ordinary word is used only in an addressing context
    al = {"operator": ["agent"]}
    assert correct_names("the agent is fine", TARGETS, aliases=al)[0] == "the agent is fine"
