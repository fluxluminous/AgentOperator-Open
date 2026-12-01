"""Text transcribed on the phone: /api/stt with text + engine and no file runs the
same wake, near-wake and relay matching, never calls the voice service, and keeps no sample."""

import json

import pytest

from app import proxy
from app.wake import match_wake, phone_hey

from test_wake import TARGETS, client  # noqa: F401  (pytest fixture)
from app.namefix import correct_names


def post_text(c, text, engine="parakeet", **data):
    form = {"text": text, "engine": engine}
    form.update({k: (json.dumps(v) if isinstance(v, (list, dict)) else v) for k, v in data.items()})
    return c.post("/api/stt", data=form)


@pytest.fixture
def no_voice(monkeypatch):
    calls = []

    async def boom(*a, **kw):
        calls.append(a)
        raise AssertionError("the voice service must not be called for phone text")

    monkeypatch.setattr(proxy, "_transcribe_now", boom)
    return calls


def test_plain_text_comes_back_unchanged(client, no_voice):
    r = post_text(client, "Just a normal message", wake=TARGETS).json()
    assert r == {"text": "Just a normal message", "wake": None}
    r = post_text(client, "  Just a normal message ").json()
    assert r == {"text": "Just a normal message"}
    assert no_voice == []


def test_wake_on_phone_text(client, no_voice):
    meta = {"uid": "u-p1", "session_id": "s1", "mode": "hands-free"}
    r = post_text(client, "Hey AtlasBot, add the new arrivals", wake=TARGETS, meta=meta).json()
    assert r["text"] == "Hey AtlasBot, add the new arrivals"
    assert r["wake"]["id"] == "ab" and r["wake"]["rest"] == "add the new arrivals"
    assert client.stored == []  # no audio, no sample


def test_standby_wake_on_phone_text(client, no_voice):
    r = post_text(client, "Hey operator, what's open?", purpose="wake", wake=TARGETS).json()
    assert set(r) == {"wake", "trace"} and r["wake"]["id"] == "op"
    r = post_text(client, "I was telling Robin about the private thing", purpose="wake", wake=TARGETS).json()
    assert r["wake"] is None and "w3" not in r["trace"] and "private" not in json.dumps(r)


def test_near_and_relay_on_phone_text(client, no_voice):
    r = post_text(client, "eh mabel pan", wake=TARGETS).json()
    assert r["wake"] is None and r["near"]["best"]["id"] == "mp" and r["near"]["text"] == "eh mabel pan"
    # "tell X ..." is a relay only after the command wake word
    r = post_text(client, "Tell AtlasBot the build failed", wake=TARGETS).json()
    assert r["wake"] is None and "relay" not in r and r["text"] == "Tell AtlasBot the build failed"
    r = post_text(client, "Hey Command, tell AtlasBot the build failed", wake=TARGETS).json()
    assert r["relay"]["id"] == "ab" and r["relay"]["note"] == "the build failed"
    assert r["command"] == "tell AtlasBot the build failed" and "wake" not in r


def test_partial_text_is_echoed(client, no_voice):
    assert post_text(client, "half a sente", purpose="partial").json() == {"text": "half a sente"}


def test_neither_file_nor_text_is_an_error(client):
    assert client.post("/api/stt", data={"engine": "apple"}).status_code == 400


def test_audio_path_unchanged(client):
    from test_samples import wav

    client.heard["text"] = "Hey AtlasBot, add the new arrivals"
    r = client.post("/api/stt", files={"file": ("speech.wav", wav(1.0, 0.1), "audio/wav")},
                    data={"wake": json.dumps(TARGETS), "meta": json.dumps({"uid": "u-a", "session_id": "s1"})}).json()
    assert r["wake"]["id"] == "ab"
    assert len(client.stored) == 1  # the Mac path still keeps its sample


# Apple's recognizer can write "Hey" as "K", "Pay", "Play" or "They".
@pytest.mark.parametrize("said,want,rest", [
    ("K AtlasBot, add the new arrivals.", "ab", "add the new arrivals."),
    ("Pay AtlasBot, add the new arrivals.", "ab", "add the new arrivals."),
    ("Play operator, what's open?", "op", "what's open?"),
    ("They, WriterBot draft three posts", "wb", "draft three posts"),
    ("Kay MabelPantry", "mp", ""),
    # The phone's Apple transcriber: "I" and "Our" for "Hey" ("atlas but" is AtlasBot).
    ("I atlas but just finished the report", "ab", "just finished the report"),
    ("Our AtlasBot just finished the report", "ab", "just finished the report"),
    ("I operator, what's open?", "op", "what's open?"),
])
def test_apple_misheard_hey_wakes(client, no_voice, said, want, rest):
    r = post_text(client, said, engine="apple", wake=TARGETS).json()
    assert r["text"] == correct_names(said, TARGETS)[0]  # only misheard agent names are respelled (namefix)
    assert r["wake"] and r["wake"]["id"] == want and r["wake"]["rest"] == rest


@pytest.mark.parametrize("said", [
    "Play the news from this morning",
    "They said the build is fine",
    "Pace the oven schedule tomorrow",
    "They help with the shelf labels",
    "I help with the shelf labels",
    "I think the writing numbers are fine",
    "Our maple tarts this month were fine",
    "I operate the build myself",
    "Our trail map is fine",
])
def test_apple_ordinary_sentences_stay_text(client, no_voice, said):
    r = post_text(client, said, engine="apple", wake=TARGETS).json()
    assert r["text"] == said and r["wake"] is None and "near" not in r


# Parakeet (on the phone, and the Mac's model) can write "Hey" as "A" and "Hang". After them
# the name must end the wake (end, a written break, or the wake again).
@pytest.mark.parametrize("said,want,rest", [
    ("A operator A operator", "op", ""),  # a cut-off hold
    ("Hang operator.", "op", ""),
    ("A operator.", "op", ""),
    ("A AtlasBot, add the new arrivals.", "ab", "add the new arrivals."),
    ("A AtlasBot. A AtlasBot. Add the new arrivals.", "ab", "Add the new arrivals."),
])
def test_parakeet_misheard_hey_wakes(client, no_voice, said, want, rest):
    r = post_text(client, said, engine="parakeet", wake=TARGETS).json()
    assert r["text"] == said
    assert r["wake"] and r["wake"]["id"] == want and r["wake"]["rest"] == rest


@pytest.mark.parametrize("said", [
    "A AtlasBot update is out",
    "A operator check would help",
    "A atlas bot is down",
    "A mabel bot report came in",
    "Hang on operator",
    "Hang on, operator is busy",
    "Hang in there",
])
def test_parakeet_ordinary_sentences_stay_text(client, no_voice, said):
    r = post_text(client, said, engine="parakeet", wake=TARGETS).json()
    assert r["text"] == correct_names(said, TARGETS)[0] and r["wake"] is None and "near" not in r


def test_phone_hey_only_for_apple():
    assert phone_hey("Play operator, hi", "apple") == "he operator, hi"
    assert phone_hey("Play operator, hi", "parakeet") == "Play operator, hi"
    assert phone_hey("Play operator, hi", None) == "Play operator, hi"
    assert phone_hey("Player one", "apple") == "Player one"
    assert phone_hey("", "apple") == ""
    # "I" and "Our" are strict: a mark the matcher holds to an all but exact name.
    assert phone_hey("I atlas but, hi", "apple") == "heyish atlas but, hi"
    assert phone_hey("Our", "apple") == "Our"  # one word: nothing after it to be a name
    assert phone_hey("Our AtlasBot just finished", "apple") == "heyish AtlasBot just finished"
    assert phone_hey("I'm fine", "apple") == "I'm fine"
    assert phone_hey("I atlas but", "parakeet") == "I atlas but"
    assert match_wake("I atlas but just finished the report", TARGETS) is None  # the Mac path: unchanged
    # Parakeet on the phone is the Mac's model: "Play operator" is not a wake there.
    assert match_wake("Play operator, what's open?", TARGETS) is None
