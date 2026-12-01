"""Wakes in press-started talks: "Hey <agent>" at the very start of a held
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


@pytest.mark.parametrize("said,want,rest", [
    ("Hey AtlasBot, count the rye loaves", "ab", "count the rye loaves"),
    ("Hey operator", "op", ""),
    ("A operator A operator", "op", ""),  # a real button hold (Parakeet)
    ("A operator check the logs", "op", "check the logs"),  # a press is deliberate: no break needed
    ("Hang operator.", "op", ""),
    ("He operator, what's open?", "op", "what's open?"),
    ("Quietly AtlasBot, file it", "ab", "file it"),
])
def test_press_wakes_at_the_very_start(said, want, rest):
    m = match_wake(said, TARGETS, **PRESS)
    assert m and m["id"] == want and m["rest"] == rest, (said, m)


@pytest.mark.parametrize("said", [
    "Um, hey operator, what's open",  # strict start: nothing before the wake
    "So hey AtlasBot file it",
    "I told him hey operator what is up",  # mid-sentence: plain text
    "Check the logs. Hey operator",
    "Operator, what's open?",  # a name first is what the owner says to the agent on screen
    "Operator.",  # a bare name
    "AtlasBot is down",
    "A hard copy is fine",
    "At last the build passed.",
])
def test_press_plain_text(said):
    assert match_wake(said, TARGETS, **PRESS) is None


def test_open_listening_guards_a_and_hang():
    assert match_wake("A operator check the logs", TARGETS, **OPEN) is None
    assert match_wake("A AtlasBot update is out", TARGETS, **OPEN) is None
    assert match_wake("A operator.", TARGETS, **OPEN)["id"] == "op"
    assert match_wake("A AtlasBot, file it", TARGETS, **OPEN)["rest"] == "file it"
    # inside an open message (dictation): no guard
    assert match_wake("A atlas bot just shelved the returns", TARGETS, **wake_rule("dictation"))["rest"] == "just shelved the returns"


def post_clip(c, heard, mode, uid="u-p1", sid="s1", wake=TARGETS):
    c.heard["text"] = heard
    data = {"meta": json.dumps({"uid": uid, "session_id": sid, "mode": mode})}
    if wake is not None:
        data["wake"] = json.dumps(wake)
    return c.post("/api/stt", files={"file": ("speech.wav", wav(1.0, 0.1), "audio/wav")}, data=data).json()


def test_stt_applies_the_press_rule_by_mode(client):
    assert post_clip(client, "A operator check the logs", "hold")["wake"]["id"] == "op"
    assert post_clip(client, "A operator check the logs", "cut")["wake"]["rest"] == "check the logs"
    assert post_clip(client, "A operator check the logs", "hands-free")["wake"] is None
    assert post_clip(client, "Operator, what's open?", "hold")["wake"] is None
    assert post_clip(client, "Operator, what's open?", "hands-free")["wake"]["via"] == "name"


def test_phone_text_applies_the_press_rule(client):
    meta = json.dumps({"uid": "u-t", "session_id": "s1", "mode": "hold"})
    r = client.post("/api/stt", data={"text": "A operator A operator", "engine": "parakeet", "meta": meta,
                                      "wake": json.dumps(TARGETS)}).json()
    assert r["wake"]["id"] == "op" and r["wake"]["rest"] == ""


ROSTER = [
    {"session_id": "s1", "name": "DevBot", "attachable": True, "live": True, "cwd": "/x/AgentOperator"},
    {"session_id": "op", "name": "Agent Operator", "attachable": True, "live": True, "cwd": "/u/.agentoperator/operator"},
    {"session_id": "ab", "name": "AtlasBot", "attachable": True, "live": True, "cwd": "/x/AtlasBot"},
    {"session_id": "old", "name": "Gone", "attachable": False, "live": False},
]


def test_roster_targets_match_the_page():
    t = roster_targets(ROSTER)
    assert [x["id"] for x in t] == ["op", "s1", "ab"]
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
    r = native_ptt(client, "Hey AtlasBot, count the rye loaves", "u-n1")
    assert r.status_code == 202
    assert client.sends[-1][:2] == ("ab", "count the rye loaves")


def test_native_ptt_wake_to_the_agent_it_talks_to_strips_the_phrase(client, roster):
    native_ptt(client, "Hey DevBot, run the tests", "u-n2")
    assert client.sends[-1][:2] == ("s1", "run the tests")


def test_native_ptt_plain_words_and_bare_wakes_are_unchanged(client, roster):
    native_ptt(client, "I told him hey operator what is up", "u-n3")
    assert client.sends[-1][:2] == ("s1", "I told him hey operator what is up")
    native_ptt(client, "Hey operator", "u-n4")  # a bare wake: the phone's own agent choice (phone build)
    assert client.sends[-1][:2] == ("s1", "Hey operator")


def test_native_ptt_route_only_for_the_same_recording(client, roster):
    post_clip(client, "Hey AtlasBot, count the rye loaves", "ptt", uid="u-n5", wake=None)
    client.post("/api/sessions/s1/send", json={"text": "something else", "utterance_id": "u-n5", "message_id": "u-n5"})
    assert client.sends[-1][:2] == ("s1", "something else")
    client.post("/api/sessions/s1/send", json={"text": "Hey AtlasBot, count the rye loaves", "utterance_id": "u-other", "message_id": "u-other"})
    assert client.sends[-1][:2] == ("s1", "Hey AtlasBot, count the rye loaves")
