"""A bare wake on a press the phone sends itself (locked or in the background) switches him.

Casey, 2026-12-09: [the owner's words, omitted]
The phone records and sends such a press to the agent it was set to; the bridge
(proxy.ptt_bare_wake) sends nothing, queues the switch for his phone's page (appswitch wake
"phone"), sends his next presses from the phone to the new agent until the page has applied it
(proxy.ptt_redirect), and the page adopts it when it comes back, also after more than 60 s.
A switch he makes by hand on the page afterwards wins. Words after the name work as before.
"""
import logging

import pytest

from app import appswitch, proxy

from test_press_wake import native_ptt, post_clip, roster  # noqa: F401  (fixture)
from test_wake import client  # noqa: F401  (fixture)

PHONE = "dev-phone"


@pytest.fixture
def phone(client, roster, monkeypatch):  # noqa: F811
    monkeypatch.setattr(proxy, "_ptt_uids", {}, raising=False)
    monkeypatch.setattr(proxy, "_ptt_bare_done", {}, raising=False)
    client.app.state.switches.pending.clear()
    # His phone's page shows s1 (OperatorLab); the phone's own Push to Talk talks to s1 too.
    client.post("/api/handoff/view", json={"device": PHONE, "session_id": "s1", "kind": "phone"})
    return client


def pending(c):
    return c.get(f"/api/switch/pending?device={PHONE}").json()["command"]


def test_bare_wake_switches_and_sends_nothing(phone, caplog):
    caplog.set_level(logging.INFO, logger="fleetvoice.wake")
    r = native_ptt(phone, "Hey FitBot", "u-b1")
    assert r.status_code == 202
    body = r.json()
    assert phone.sends == []  # nothing to any agent
    assert body["turn_id"].startswith("wake-") and body["state"] == "delivered"
    assert body["wake_switch"]["to"] == "hb" and body["wake_switch"]["result"] == "queued"
    cmd = pending(phone)
    assert cmd["session_id"] == "hb" and cmd["wake"] == "phone" and cmd["from"] == "s1" and cmd["by"] == "wake"
    assert cmd["device"] == PHONE and cmd["said_at"] > 0
    assert any("reason=bare-hey" in m and "from=s1" in m and "to=hb" in m and "away=phone" in m for m in caplog.messages)


@pytest.mark.parametrize("said", ["Go to FitBot", "Show FitBot.", "go to FitBot please"])
def test_bare_goto_switches_too(phone, said):
    r = native_ptt(phone, said, "u-g-" + said[:6])
    assert phone.sends == [] and r.json()["wake_switch"]["to"] == "hb"
    assert pending(phone)["goto"] in ("go to", "show")


def test_next_phone_press_goes_to_the_new_agent(phone):
    native_ptt(phone, "Hey FitBot", "u-b2")
    native_ptt(phone, "log two eggs", "u-b3")  # the phone still sends it to s1
    assert phone.sends[-1][:2] == ("hb", "log two eggs")
    native_ptt(phone, "and a coffee", "u-b4")
    assert phone.sends[-1][:2] == ("hb", "and a coffee")


def test_page_sends_are_not_redirected(phone):
    native_ptt(phone, "Hey FitBot", "u-b5")
    # The page's own message for s1 (typed, or its own hold): where the page says.
    phone.post("/api/sessions/s1/send", json={"text": "typed here", "message_id": "m-page"})
    assert phone.sends[-1][:2] == ("s1", "typed here")


def test_page_adopts_after_more_than_60_s(phone):
    book = phone.app.state.switches
    native_ptt(phone, "Hey FitBot", "u-b6")
    rec = book.pending[PHONE]
    rec["born"] -= 3600  # an hour locked: an agent's switch would have expired after 60 s
    cmd = pending(phone)
    assert cmd and cmd["session_id"] == "hb" and cmd["ttl_ms"] > 0
    native_ptt(phone, "still locked", "u-b7")
    assert phone.sends[-1][:2] == ("hb", "still locked")
    # The page comes back: it claims, switches (and then sets the phone's agent to hb itself).
    assert phone.post(f"/api/switch/claim/{cmd['id']}", json={"device": PHONE}).json()["ok"] is True
    assert pending(phone) is None
    native_ptt(phone, "opened now", "u-b8", sid="hb")
    assert phone.sends[-1][:2] == ("hb", "opened now")


def test_wake_switch_expires_only_after_a_day(phone):
    native_ptt(phone, "Hey FitBot", "u-b9")
    phone.app.state.switches.pending[PHONE]["born"] -= appswitch.WAKE_TTL_S + 1
    assert pending(phone) is None
    native_ptt(phone, "after a day", "u-b10")
    assert phone.sends[-1][:2] == ("s1", "after a day")


def test_manual_switch_on_the_page_wins(phone):
    native_ptt(phone, "Hey FitBot", "u-b11")
    # The page reports the old agent first (it came to the front): the switch still waits.
    phone.post("/api/handoff/view", json={"device": PHONE, "session_id": "s1", "kind": "phone"})
    assert pending(phone)["session_id"] == "hb"
    # He taps the Agent Operator row by hand before the claim: his own switch wins.
    phone.post("/api/handoff/view", json={"device": PHONE, "session_id": "op", "kind": "phone"})
    assert pending(phone) is None
    native_ptt(phone, "for the operator", "u-b12", sid="op")
    assert phone.sends[-1][:2] == ("op", "for the operator")
    # Another device's page changing never ends it.
    native_ptt(phone, "Hey FitBot", "u-b13", sid="op")
    phone.post("/api/handoff/view", json={"device": "dev-mac", "session_id": "s1", "kind": "mac"})
    assert pending(phone)["session_id"] == "hb"


def test_words_after_the_name_behave_as_before(phone):
    r = native_ptt(phone, "Hey FitBot, log two eggs", "u-b14")
    assert r.status_code == 202 and phone.sends[-1][:2] == ("hb", "log two eggs")
    assert pending(phone) is None  # no switch, as before
    # With a bare wake waiting, a named agent still gets its words.
    native_ptt(phone, "Go to FitBot", "u-b15")
    native_ptt(phone, "Hey operator, what's open", "u-b16")
    assert phone.sends[-1][:2] == ("op", "what's open")
    assert pending(phone)["session_id"] == "hb"


def test_non_matching_speech_untouched(phone):
    for i, said in enumerate(["I told him hey operator what is up", "Show FitBot the logs",
                              "go to the store", "Quietly FitBot", "FitBot"]):
        native_ptt(phone, said, f"u-n{i}")
        assert phone.sends[-1][:2] == ("s1", said), said
    assert pending(phone) is None


def test_bare_wake_back_to_the_phone_agent_drops_the_switch(phone):
    native_ptt(phone, "Hey FitBot", "u-b17")
    r = native_ptt(phone, "Hey OperatorLab", "u-b18")
    assert r.json()["wake_switch"]["result"] == "back" and pending(phone) is None
    assert phone.sends == []
    native_ptt(phone, "back here", "u-b19")
    assert phone.sends[-1][:2] == ("s1", "back here")


def test_bare_wake_for_the_agent_he_is_on_sends_nothing(phone):
    r = native_ptt(phone, "Hey OperatorLab", "u-b20")
    assert r.json()["wake_switch"]["result"] == "same" and phone.sends == [] and pending(phone) is None


def test_chained_wakes_keep_the_phone_agent_as_from(phone):
    native_ptt(phone, "Hey FitBot", "u-b21")
    native_ptt(phone, "Go to operator", "u-b22")
    cmd = pending(phone)
    assert cmd["session_id"] == "op" and cmd["from"] == "s1"
    native_ptt(phone, "hello", "u-b23")
    assert phone.sends[-1][:2] == ("op", "hello")


def test_page_reposting_the_same_recording_sends_nothing(phone):
    first = native_ptt(phone, "Hey FitBot", "u-b24").json()
    # The page later shows the app's sent items and posts them again under the same id.
    again = phone.post("/api/sessions/s1/send", json={"text": "Hey FitBot", "utterance_id": "u-b24", "message_id": "u-b24"})
    assert again.status_code == 202 and again.json()["duplicate"] is True and again.json()["turn_id"] == first["turn_id"]
    assert phone.sends == []


def test_reply_await_for_the_wake_turn_is_silent():
    from app.pttpush import MuteStore, ReplyPush

    hub = ReplyPush(mgr=None, devices=None, tokens=None, sender=None, mutes=MuteStore(None))
    hub.silence("wake-abc123", "bare wake switch")
    assert hub.silenced("wake-abc123")
    hub.wait_for("dev", None, "s1", "wake-abc123", "OperatorLab", poll=True)
    assert "wake-abc123" not in hub.awaits
    assert hub.reply_for("dev", "wake-abc123")["skip"] == "bare wake switch"
    assert not hub.silenced("real-turn")


def test_old_comment_is_gone():
    import inspect

    assert "needs the phone build" not in inspect.getsource(proxy.ptt_wake_route)
