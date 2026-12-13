"""Numbers, times, versions and names spelled for speech (app/spoken.py, 2026-11-18).

The cases live in web/tests/spoken-cases.json, which web/tests/spoken.test.mjs loads too, so
the bridge (live replies) and the page (replays) cannot drift apart.
"""

import json
from pathlib import Path

import pytest

from app import spoken
from app.chunker import SentenceChunker, clean_for_speech

VOICE = Path(__file__).resolve().parents[2]
CASES = json.loads((VOICE / "web" / "tests" / "spoken-cases.json").read_text())


# The test dictionary (web/tests/spoken-lexicon.txt), never the household's own voice/pronounce.txt.
LEX = (VOICE / "web" / "tests" / "spoken-lexicon.txt").read_text()


@pytest.fixture(autouse=True)
def _test_dictionary(monkeypatch):
    saved = spoken.LEXICON_TEXT
    monkeypatch.setattr(spoken, "LEXICON_TEXT", LEX)
    spoken.set_lexicon(LEX)
    yield
    spoken.set_lexicon(saved)


def test_shared_cases_say_what_the_fixture_says():
    bad = [(c["in"], clean_for_speech(c["in"]), c["say"]) for c in CASES if clean_for_speech(c["in"]) != c["say"]]
    assert not bad, "\n".join(f"{i!r}\n  got  {g!r}\n  want {w!r}" for i, g, w in bad)


def test_fixture_covers_what_must_survive():
    kept = [c["in"] for c in CASES if c["in"] == c["say"]]
    for t in ["In 2026 there were 3 files.", "Call 155-123-4567 today.", "Ticket 123456 is open.",
              "Use main and lockCueMode.", "Ask Claude, Fable or Opus.", "It runs 24/7."]:
        assert t in kept


def test_spelling_twice_changes_nothing_more():
    for c in CASES:
        assert spoken.spell_for_speech(c["say"]) == c["say"], c["say"]


def test_the_six_examples():
    s = clean_for_speech
    assert s("macOS 15.8.3") == "mac O S fifteen point eight point three"
    assert s("12:27 PM") == "twelve twenty seven P M"
    assert s("ESP32-H2") == "E S P thirty two H two"
    assert s("TideKit") == "tide kit"
    assert s("workmac/studiomac/travelmac") == "work mac, studio mac, travel mac"
    assert s("$599") == "five hundred ninety nine dollars"


def test_number_words():
    w = spoken.number_words
    assert [w(0), w(13), w(40), w(42), w(100), w(599), w(1299), w(10000), w(1500000)] == [
        "zero", "thirteen", "forty", "forty two", "one hundred", "five hundred ninety nine",
        "one thousand two hundred ninety nine", "ten thousand", "one million five hundred thousand"]
    y = spoken.year_words
    assert [y(2026), y(2005), y(1905), y(1900), y(2000)] == [
        "twenty twenty six", "two thousand five", "nineteen oh five", "nineteen hundred", "two thousand"]
    assert [spoken.ordinal_words(n) for n in (1, 2, 3, 12, 18, 20, 21, 30)] == [
        "first", "second", "third", "twelfth", "eighteenth", "twentieth", "twenty first", "thirtieth"]


def test_dictionary_file_seeds_and_case_rules():
    words = dict(spoken.parse_lexicon(LEX))
    for w in ["TideKit", "OS", "macOS", "iPadOS", "Tomas", "Gnocchi", "Kokoro", "Xcode", "GitHub", "DevBot",
              "spareMac", "kitchenmac", "launchd", "securityd", "Quinoa", "Zorvia", "ID", "tmux", "TIDE KIT",
              "TrailCam", "workmac", "studiomac", "travelmac", "TestFlight", "PineBuds", "PineTime", "J-Link",
              "AirPods", "ssh", "nRF"]:
        assert w in words, w
    s = spoken.spell_for_speech
    assert s("github and Tmux") == "git hub and tee mux"  # lowercase, capital first letter
    assert s("an id, Id, ID") == "an id, Id, I D"  # all caps matches only as written
    assert s("Tomas's TideKit-based app") == "toe mahss's tide kit-based app"
    assert s("workmac.local and studiomac.tail-example.ts.net") == "workmac.local and studiomac.tail-example.ts.net"


def test_a_new_word_is_one_line(tmp_path):
    f = tmp_path / "pronounce.txt"
    f.write_text("# header\nZorbix = zor bix  # a comment\n")
    saved = spoken.LEXICON_TEXT
    try:
        spoken.load_lexicon(f)
        assert spoken.spell_for_speech("Zorbix and Ines") == "zor bix and Ines"
    finally:
        spoken.set_lexicon(saved)


def test_live_sentences_are_spelled_and_shown_text_is_not_touched():
    c = SentenceChunker()
    out = c.feed("Shipped macOS 15.8.3 at 12:27 PM. TideKit is on workmac/studiomac/travelmac.\n") + c.flush()
    assert out == ["Shipped mac O S fifteen point eight point three at twelve twenty seven P M.",
                   "tide kit is on work mac, studio mac, travel mac."]


def test_pronounce_route_serves_the_dictionary():
    import asyncio

    from app.proxy import pronounce
    r = asyncio.run(pronounce())
    assert b"TideKit = tide kit" in r.body


# -- session and machine names (Casey, 2026-11-22: [the owner's words, omitted]) ----
NAMES = ["travelmac", "studiomac", "workmac", "kitchenmac", "sparemac", "spareMac", "BAKERY-WORKMAC",
         "tidekit-travelmac", "DevBot", "FitBot", "OKRbot", "CoinBot", "ProShop",
         "AntiFog", "Sketch-to-CNC", "robot", "photos", "voice"]


def test_names_are_said_as_their_words():
    say = spoken.name_spoken
    assert say("FitBot") == "Fit Bot"
    assert say("OKRbot") == "O K R bot"
    assert say("CoinBot") == "Coin Bot"
    assert say("ProShop") == "Pro Shop"
    assert say("AntiFog") == "Anti Fog"
    assert say("Sketch-to-CNC") == "Sketch to C N C"
    assert say("BAKERY-WORKMAC") == "Bakery work mac"
    assert say("tidekit-travelmac") == "tide kit travel mac"
    assert say("sparemac") == "spare mac"
    assert say("chatbot") == "chat bot"
    assert say("cheapmac") == "cheap Mac"
    assert say("agent_dev") == "agent dev"


def test_ordinary_words_and_odd_names_are_left_alone():
    say = spoken.name_spoken
    # "os" is split off only as written "OS" (TideOS), and a stem under three letters never is.
    for w in ["robot", "photos", "chaos", "stomach", "voice", "fleet", "Operator", "Fit Bot"]:
        assert say(w) == w, w
    assert say("claude-opus-5-5") == "claude-opus-5-5"  # digits: the number rules say those


def test_explicit_dictionary_entry_wins_over_the_rule():
    say = spoken.name_spoken
    assert say("kitchenmac") == "kitchen mac"  # the dictionary's own answer beats the rule
    assert say("DevBot") == "dev bot"
    assert say("travelmac") == "travel mac"


def test_known_names_are_spelled_in_every_reply_and_both_outputs():
    try:
        spoken.set_names(NAMES)
        s = spoken.spell_for_speech
        assert s("FitBot and OKRbot are on BAKERY-WORKMAC.") == (
            "Fit Bot and O K R bot are on Bakery work mac.")
        assert s("Ask fitbot on Sketch-to-CNC.") == "Ask Fit Bot on Sketch to C N C."
        assert s("The robot photos stomach chatbot.") == "The robot photos stomach chatbot."  # not names
        assert s("fitbot.py and FitBot.") == "fitbot.py and Fit Bot."  # a file name stays
        g = spoken.spell_for_g2p
        assert g("CoinBot on travelmac.") == "Coin Bot on travel mac."  # the phone's phonemes too
        assert s(s("FitBot on travelmac")) == s("FitBot on travelmac")
        # The dictionary the Mac's warmup reads stays the file's own entries.
        assert "FitBot" not in spoken.g2p_entries()
    finally:
        spoken.set_names([])
    assert spoken.spell_for_speech("FitBot") == "FitBot"


def test_shown_text_keeps_the_names():
    try:
        spoken.set_names(["FitBot", "travelmac"])
        c = SentenceChunker()
        out = c.feed("FitBot is on travelmac.\n") + c.flush()
        assert out == ["Fit Bot is on travel mac."]
        assert out[0].plain == "FitBot is on travelmac."  # what the screen and misaki's input start from
    finally:
        spoken.set_names([])


def test_pronounce_route_adds_the_known_names():
    import asyncio

    from app.proxy import pronounce
    try:
        spoken.set_names(["FitBot"])
        body = asyncio.run(pronounce()).body.decode()
        assert "TideKit = tide kit" in body and "FitBot = Fit Bot" in body
    finally:
        spoken.set_names([])


def test_tts_route_says_names_too(monkeypatch):
    import asyncio

    from app import proxy
    got = {}

    async def fake_synth(text, voice, speed, request, **kw):  # kw: the spoken log's said, path and words (Dec 10)
        got["text"] = text
        return "ok"

    monkeypatch.setattr(proxy, "synth", fake_synth)
    try:
        spoken.set_names(["FitBot"])
        asyncio.run(proxy.tts(proxy.TTSRequest(text="FitBot."), None))
        assert got["text"] == "Fit Bot."
    finally:
        spoken.set_names([])
