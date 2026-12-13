""""Briefly" (app/brief.py, 2026-12-03): the wake word for a one-line answer, the note after his
words, the page's copy of it, and the phone's own Push to Talk."""
import json
from pathlib import Path

import pytest

from app import sessions
from app.brief import BRIEF_NOTE, with_note
from app.driving import DRIVING_NOTE
from app.settings import SettingsStore
from app.wake import match_wake

from test_press_wake import native_ptt, roster  # noqa: F401  (fixture)
from test_relay import FakeTmux, _a, _u, collect, make_mgr
from test_wake import TARGETS, client  # noqa: F401  (fixture)

WEB = Path(__file__).resolve().parents[2] / "web"


def test_note_goes_after_his_words_and_only_when_asked():
    assert with_note("I just had two eggs", False) == "I just had two eggs"
    assert with_note("I just had two eggs", True) == f"I just had two eggs\n{BRIEF_NOTE}"
    assert with_note("/compact", True) == "/compact"
    assert with_note("", True) == ""
    once = with_note("hi", True)
    assert with_note(once, True) == once
    assert len(BRIEF_NOTE) < 200 and "\n" not in BRIEF_NOTE and chr(0x2014) not in BRIEF_NOTE


def test_the_page_has_the_same_note():
    """web/wake.js BRIEF_NOTE is what receipts.js strips from his bubbles: exactly the same text."""
    js = (WEB / "wake.js").read_text()
    assert f"export const BRIEF_NOTE = {json.dumps(BRIEF_NOTE)};" in js


@pytest.mark.parametrize("said,want,rest", [
    ("Briefly FitBot, I just had two eggs", "hb", "I just had two eggs"),
    ("briefly, FitBot, what's my step count?", "hb", "what's my step count?"),
    ("Um, briefly operator, what's open?", "op", "what's open?"),
    ("brief lee fit bot log two eggs", "hb", "log two eggs"),
    ("Briefly FitBot", "hb", ""),
])
def test_briefly_wakes_brief(said, want, rest):
    m = match_wake(said, TARGETS, aliases={})
    assert m and m["id"] == want and m["rest"] == rest
    assert m["brief"] is True and m["quiet"] is False and m["word"] == "briefly" and m["via"] == "word"


def test_briefly_without_a_name_is_for_the_session_on_screen():
    m = match_wake("Briefly, what time is it", TARGETS, aliases={})
    assert m and m["id"] is None and m["brief"] is True and m["rest"] == "what time is it"


@pytest.mark.parametrize("said", [
    "Brief me on the build",  # "brief" alone is not the wake word
    "say it briefly, FitBot",
    "I spoke to FitBot briefly",
])
def test_briefly_mid_sentence_or_brief_is_ordinary_text(said):
    m = match_wake(said, TARGETS, aliases={})
    assert not m or not m.get("brief")


# "Quickly" (2026-12-08, Casey: [the owner's words, omitted]): the same
# wake as "Briefly", first word only.
@pytest.mark.parametrize("said,want,rest", [
    ("Quickly FitBot what is next", "hb", "what is next"),
    ("quickly, FitBot, what's my step count?", "hb", "what's my step count?"),
    ("Um, quickly operator, what's open?", "op", "what's open?"),
    ("quick lee fit bot log two eggs", "hb", "log two eggs"),
])
def test_quickly_wakes_brief_like_briefly(said, want, rest):
    m = match_wake(said, TARGETS, aliases={})
    assert m and m["id"] == want and m["rest"] == rest
    assert m["brief"] is True and m["quiet"] is False and m["word"] == "quickly" and m["via"] == "word"


def test_quickly_without_a_name_is_for_the_session_on_screen():
    m = match_wake("Quickly, check the logs", TARGETS, aliases={})
    assert m and m["id"] is None and m["brief"] is True and m["rest"] == "check the logs"


@pytest.mark.parametrize("said", [
    "Quick question for FitBot",  # "quick" alone is not the wake word
    "Can you do this quickly",
    "I need FitBot to answer quickly",
    "the build ran quickly, FitBot says",
    "Let's move quickly on the logs",
])
def test_quickly_mid_sentence_or_quick_is_ordinary_text(said):
    m = match_wake(said, TARGETS, aliases={})
    assert not m or not m.get("brief")


def test_hey_and_quietly_are_not_brief():
    assert not match_wake("Hey FitBot, log two eggs", TARGETS, aliases={}).get("brief")
    assert not match_wake("Quietly FitBot, log two eggs", TARGETS, aliases={}).get("brief")


async def test_relay_types_the_note_for_a_brief_message(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")

    def script(p):
        return [_u(p, promptSource="typed", origin={"kind": "human"}),
                _a("m-" + p[-6:], [{"type": "text", "text": "Got it."}], "end_turn"),
                {"type": "system", "subtype": "turn_duration"}]
    tmux = FakeTmux(jsonl, script, delay=0.01)
    m = make_mgr(tmp_path, tmux)
    q = m.subscribe("relay-1")
    await m.send("relay-1", "status please")
    await collect(q, lambda ev, _: ev["type"] == "turn_end")
    await m.send("relay-1", "I just had two eggs", brief=True)
    await collect(q, lambda ev, _: ev["type"] == "turn_end")
    SettingsStore(m.config_dir / "settings.json").put("global", {"drivingMode": True}, "dev-1")
    await m.send("relay-1", "and a coffee", brief=True)
    await collect(q, lambda ev, _: ev["type"] == "turn_end")
    typed = [x[2] for x in tmux.log if x[0] == "text"]
    assert typed[0] == "status please"
    assert typed[1].startswith("I just had two eggs") and typed[1].endswith(BRIEF_NOTE)  # one line in the terminal
    assert typed[2].startswith("and a coffee") and typed[2].endswith(DRIVING_NOTE) and BRIEF_NOTE in typed[2]  # both notes, his words first
    await m.shutdown()


@pytest.fixture
def send_kw(monkeypatch):
    got = []

    async def capture(self, sid, text, *a, **kw):
        got.append((sid, text, kw))
        return "t"

    monkeypatch.setattr(sessions.SessionManager, "send", capture, raising=False)
    return got


def test_send_endpoint_passes_brief(client, send_kw):  # noqa: F811
    client.post("/api/sessions/s1/send", json={"text": "I just had two eggs", "message_id": "b-1", "brief": True})
    client.post("/api/sessions/s1/send", json={"text": "plain words", "message_id": "b-2"})
    assert send_kw[0][:2] == ("s1", "I just had two eggs") and send_kw[0][2].get("brief") is True
    assert send_kw[1][:2] == ("s1", "plain words") and not send_kw[1][2].get("brief")


def test_native_ptt_briefly_goes_to_that_agent_with_the_note(client, roster, send_kw):  # noqa: F811
    native_ptt(client, "Briefly FitBot, I just had two eggs", "u-b1")
    assert send_kw[-1][:2] == ("hb", "I just had two eggs") and send_kw[-1][2].get("brief") is True
    native_ptt(client, "Briefly, what time is it", "u-b2")  # no name: the agent it talks to
    assert send_kw[-1][:2] == ("s1", "what time is it") and send_kw[-1][2].get("brief") is True
    native_ptt(client, "Hey FitBot, log two eggs", "u-b3")
    assert send_kw[-1][:2] == ("hb", "log two eggs") and not send_kw[-1][2].get("brief")
