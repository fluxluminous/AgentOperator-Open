"""The command wake word: only "Hey Command, ..." is a command. It is never a
"hey <agent>" wake or a near miss, "tell X ..." relays only after it, and a native Push to Talk
recording that starts with it is never typed to an agent."""

import json
import re
from pathlib import Path

import pytest

from app import proxy
from app import settings as st
from app.wake import DEFAULT_COMMAND_WAKE, command_wake_rest

from test_press_wake import ROSTER, post_clip, roster  # noqa: F401  (pytest fixture)
from test_wake import TARGETS, client  # noqa: F401  (pytest fixture)

WEB = Path(__file__).resolve().parents[2] / "web"


@pytest.mark.parametrize("said,rest", [
    ("Hey Command, mute", "mute"),
    ("hey command switch to AtlasBot", "switch to AtlasBot"),
    ("Hey, command. Driving mode on.", "Driving mode on."),
    ("Hay command tell operator the build failed", "tell operator the build failed"),
    ("Hi command, usage", "usage"),
    ("HEY COMMANDS speed up", "speed up"),
    ("Hey command.", ""),
    ("  hey command-mute", "mute"),
])
def test_wake_word_and_its_variants(said, rest):
    assert command_wake_rest(said) == rest


@pytest.mark.parametrize("said", [
    "Command, mute",  # the whole phrase is needed
    "mute",
    "I said hey command earlier",  # only at the very start
    "Hey commander, status",  # no fuzzy match of other words
    "Hey commend me",
    "A command to run the tests",
    "Hey AtlasBot, mute",
    "tell operator the build failed",
])
def test_not_the_wake_word(said):
    assert command_wake_rest(said) is None


def test_the_phrase_is_a_setting():
    assert st.SCHEMA["commandWake"]["default"] == DEFAULT_COMMAND_WAKE
    assert st.check_value("commandWake", "  Okay   Computer ") == "Okay Computer"
    assert command_wake_rest("okay computer, mute", "Okay Computer") == "mute"
    assert command_wake_rest("hey command, mute", "Okay Computer") is None
    assert command_wake_rest("hey command, mute", "") == "mute"  # blank: the default
    page = (WEB / "commands.js").read_text()
    assert f'DEFAULT_COMMAND_WAKE = "{DEFAULT_COMMAND_WAKE}"' in page
    # the variant lists match the page's
    for w, vs in {"hey": ("hey", "hay", "hei", "hi"), "command": ("command", "commands", "comand")}.items():
        assert re.search(w + r": \[" + ", ".join(f'"{v}"' for v in vs) + r"\]", page), w


def test_hey_command_is_never_an_agent_wake(client):
    # "code" is an agent: "hey command" must not wake it, near-miss it or relay to it.
    for mode in ("hands-free", "hold", "dictation"):
        r = post_clip(client, "Hey Command, mute", mode)
        assert r == {"text": "Hey Command, mute", "command": "mute"}, mode
    r = client.post("/api/stt", data={"text": "Hey command", "engine": "apple", "wake": json.dumps(TARGETS),
                                      "purpose": "wake"}).json()
    assert r == {"wake": None, "command": {"text": "Hey command", "relay": None}}


def test_relay_only_after_the_wake_word(client):
    r = post_clip(client, "Hey Command, tell AtlasBot the build failed", "hands-free")
    assert r["relay"]["id"] == "ab" and r["relay"]["note"] == "the build failed"
    r = post_clip(client, "Tell AtlasBot the build failed", "hands-free")
    assert "relay" not in r and r["wake"] is None
    r = post_clip(client, "I want to tell operator about this later", "hold")
    assert "relay" not in r and r["text"] == "I want to tell operator about this later"
    # from Waiting for Hey too
    r = client.post("/api/stt", data={"text": "Hey Command, tell AtlasBot hi", "engine": "parakeet",
                                      "wake": json.dumps(TARGETS), "purpose": "wake"}).json()
    assert r["wake"] is None and r["command"]["relay"]["id"] == "ab"


def test_the_setting_changes_the_bridge(client, monkeypatch, tmp_path):
    from types import SimpleNamespace

    st.SettingsStore(tmp_path / "settings.json").put("global", {"commandWake": "Okay Computer"}, "test")
    req = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(mgr=SimpleNamespace(config_dir=tmp_path))))
    assert proxy.command_wake(req) == "Okay Computer"
    assert proxy.command_wake(SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace()))) == DEFAULT_COMMAND_WAKE
    monkeypatch.setattr(proxy, "command_wake", lambda request: "Okay Computer")
    assert post_clip(client, "Okay computer, mute", "hold")["command"] == "mute"
    assert "command" not in post_clip(client, "Hey Command, mute", "hold")


def test_native_ptt_command_is_never_sent(client, roster):
    monkey = proxy._ptt_commands
    monkey.clear()
    text = post_clip(client, "Hey Command, driving mode on", "ptt", uid="u-c1", wake=None)["text"]
    assert text == "Hey Command, driving mode on"
    n = len(client.sends)
    r = client.post("/api/sessions/s1/send", json={"text": text, "utterance_id": "u-c1", "message_id": "u-c1"})
    assert r.status_code == 422 and r.json()["code"] == "command"
    assert len(client.sends) == n
    # the owner's own Send of the same words later goes through, word for word
    r = client.post("/api/sessions/s1/send", json={"text": text, "utterance_id": "u-c1", "message_id": "u-c1"})
    assert r.status_code == 202 and client.sends[-1][:2] == ("s1", "Hey Command, driving mode on")


def test_native_ptt_plain_tell_goes_to_the_agent_verbatim(client, roster):
    text = post_clip(client, "Please tell operator the poster draft is ready", "ptt", uid="u-c2", wake=None)["text"]
    r = client.post("/api/sessions/s1/send", json={"text": text, "utterance_id": "u-c2", "message_id": "u-c2"})
    assert r.status_code == 202 and client.sends[-1][:2] == ("s1", "Please tell operator the poster draft is ready")
