"""Agent names: misheard names spelled right in dictated text (app/namefix.py), and the wake
matcher's spoken forms, "Be" for "hey", and its "Which one?" for two close agents (app/wake.py).
Variants are real transcriber outputs from client.log and session transcripts (2026-11-25/26)."""

import pytest

from app.namefix import correct_names
from app.wake import match_wake, near_wake, spoken_forms

TARGETS = [
    {"id": "op", "names": ["operator", "Agent Operator"], "label": "Operator"},
    {"id": "dev", "names": ["OperatorLab", "AgentOperator"], "label": "OperatorLab"},
    {"id": "hb", "names": ["FitBot", "fitbot"], "label": "FitBot"},
    {"id": "pp", "names": ["CoinProjects", "coinbot"], "label": "CoinProjects"},
    {"id": "fx", "names": ["FlexFX"], "label": "FlexFX"},
    {"id": "fx2", "names": ["FlexFX"], "label": "FlexFX", "machine": "other"},
    {"id": "flow", "names": ["FLICK OS", "FlickOS", "Flickbot", "Flikbot"], "label": "FLICK OS"},  # made up
    {"id": "plan", "names": ["PlannerBot"], "label": "PlannerBot"},
    {"id": "soc", "names": ["AntiChat", "ProChat"], "label": "AntiChat"},
    {"id": "v2", "names": ["Sketch2CNC", "Sketch-to-CNC"], "label": "Sketch2CNC"},
    {"id": "code", "names": ["code"], "label": "code"},
]


@pytest.mark.parametrize("said,want", [
    ("Be fit bot.", "hb"),
    ("Bay operator.", "op"),
    ("Hey flex ef ex", "fx"),          # a capital run said letter by letter
    ("Hey planer bot", "plan"),
    ("Hey operator lab", "dev"),
    ("Hey pro chat", "soc"),
])
def test_wake_variants(said, want):
    m = match_wake(said, TARGETS, aliases={})
    assert m and m["id"] == want, (said, m)


@pytest.mark.parametrize("said", [
    "Be sure to include the tests", "Be careful with that", "Bay area traffic is bad",
    "Be health conscious", "Holy shit.", "Hey Siri.",
])
def test_be_and_bay_stay_ordinary_text(said):
    assert match_wake(said, TARGETS, aliases={}) is None


def test_two_close_agents_ask_instead_of_guessing():
    # client.log 11-25 18:15: a "flex" wake went to ZestFX, then to TIDE OS (0.76 each).
    assert match_wake("Hey flex bot", TARGETS, aliases={}) is None
    n = near_wake("Hey flex bot", TARGETS, aliases={})
    assert [c["id"] for c in n["candidates"]] == ["fx", "flow"]  # one FlexFX, not one per Mac


def test_same_name_on_two_macs_is_one_candidate():
    n = near_wake("Hey flex", TARGETS, aliases={})
    assert [c["id"] for c in n["candidates"]] == ["fx"]
    assert match_wake("Hey FlexFX", TARGETS, aliases={})["id"] == "fx"


def test_spoken_forms_are_generic():
    assert spoken_forms("FlexFX") == ["flex ef ex"]
    assert spoken_forms("FitBot") == []
    assert spoken_forms("Photo2PDF") == ["photo 2 pee dee ef"]  # made up: digits and a capital run


@pytest.mark.parametrize("said,want", [
    ("please ask planer bot", "please ask PlannerBot"),
    ("pass it to flex FX", "pass it to FlexFX"),
    ("tell anti chat to post", "tell AntiChat to post"),
    ("Sketch to CNC is done", "Sketch2CNC is done"),
    ("the fitbots are up, coin bot's too", "the FitBots are up, CoinBot's too"),
    ("fitbot I think", "FitBot I think"),
    ("Hey operator lab, check", "Hey OperatorLab, check"),
])
def test_dictated_names_are_spelled_right(said, want):
    assert correct_names(said, TARGETS, aliases={})[0] == want


@pytest.mark.parametrize("said", [
    "the code is broken", "a healthy breakfast", "help me with this", "anti chat posted",
    "I need growth", "the agent operator is fine", "I said flex, spot the bug", "FitBot is down",
    "the operator is busy", "profit margins are up", "flow is good today", "Comes back later",
    # wrong fixes seen while measuring on real messages (2026-11-26), now refused
    "hold the button", "held the button down", "the pause button", "flow toys are great",
])
def test_ordinary_text_is_left_alone(said):
    assert correct_names(said, TARGETS, aliases={}) == (said, [])


def test_two_close_agents_are_left_as_heard():
    two = [{"id": "a", "names": ["BrowBot"], "label": "BrowBot"}, {"id": "b", "names": ["GlowBot"], "label": "GlowBot"}]
    assert correct_names("ask crow bot", two, aliases={})[1] == []


def test_user_aliases_spell_their_own_name():
    fixed, ch = correct_names("I think Wellspot is down", TARGETS, aliases={"fitbot": ["wellspot"]})
    assert fixed == "I think FitBot is down" and ch[0]["name"] == "FitBot"
    # an alias that is an ordinary word is used only in an addressing context
    al = {"operator": ["agent"]}
    assert correct_names("the agent is fine", TARGETS, aliases=al)[0] == "the agent is fine"
