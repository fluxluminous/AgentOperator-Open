"""Push to Talk replies on a locked phone (app/pttpush.py), Apple mocked (a fake sender).

The phone registers its push token, says it awaits the reply to a Lock Screen message, and
when that turn ends with the phone away exactly one push goes out (no words in it). Nothing
for turns it did not await, agent or routine turns, a phone back in front or still pinging,
or without a key; a dead token is forgotten; the reply route serves only its own phone.
"""

import asyncio
import json
import os
import stat

import pytest

from app import apns, pttpush

from test_sessions import client  # noqa: F401  (fixture)

TOKEN = "cd" * 32
BUNDLE = "com.example.agentoperator"


class FakeSender:
    def __init__(self, configured=True, results=None):
        self.configured = configured
        self.results = list(results or [])
        self.sent = []

    async def status(self):
        return {"configured": self.configured, "why": "ok" if self.configured else "not configured: no APNs key",
                "transport": "fake"}

    async def send_ptt(self, token, environment, bundle_id, payload):
        self.sent.append({"token": token, "env": environment, "bundle": bundle_id, "payload": payload})
        return self.results.pop(0) if self.results else apns.PushResult(True, 200, "ok", "A", attempts=1)

    async def close(self):
        pass


def paired(c, name="iPhone"):
    dev, token = c.app.state.devices.add(name)
    return dev, {"Authorization": f"Device {token}"}


def setup(c, sender=None, presence=None, grace=0.2):
    hub = c.app.state.ptt
    hub.sender = sender or FakeSender()
    hub.grace = grace
    if presence is not None:
        hub.presence = presence
    return hub


def register(c, auth, **kw):
    body = {"token": TOKEN, "environment": "production", "bundle": BUNDLE, **kw}
    return c.post("/api/ptt/token", json=body, headers=auth)


def await_(c, auth, turn="turn000001", sid="sess-a", name="Pip"):
    return c.post("/api/ptt/await", json={"session_id": sid, "turn_id": turn, "name": name}, headers=auth)


def reply(c, m, turn="turn000001", sid="sess-a", sentences=("Done.", "It works."), origin=None, end=True):
    start = {"type": "turn_start", "turn_id": turn, **({"origin": origin} if origin else {})}
    c.portal.call(m.broadcast, sid, start)
    for i, s in enumerate(sentences):
        c.portal.call(m.broadcast, sid, {"type": "sentence", "turn_id": turn, "index": i, "text": s})
    if end:
        c.portal.call(m.broadcast, sid, {"type": "turn_end", "turn_id": turn, "text": " ".join(sentences),
                                         "session_id": sid})


def settle(c, s=0.05):
    c.portal.call(asyncio.sleep, s)


# -- token route -------------------------------------------------------------------------------

def test_token_needs_a_paired_device_and_is_stored_0600(client):  # noqa: F811
    c, m = client
    setup(c)
    assert register(c, {}).status_code == 401
    assert register(c, {"Authorization": "Device nope"}).status_code == 401
    dev, auth = paired(c)
    r = register(c, auth, channel="0F0E0D0C-0B0A-0908-0706-050403020100")
    assert r.status_code == 200 and r.json() == {"ok": True, "changed": True, "push": True}
    path = m.config_dir / "ptt_tokens.json"
    assert stat.S_IMODE(os.stat(path).st_mode) == 0o600
    rec = json.loads(path.read_text())[dev["id"]]
    assert rec["token"] == TOKEN and rec["environment"] == "production" and rec["bundle"] == BUNDLE
    assert register(c, auth).json()["changed"] is True  # channel dropped: changed
    assert register(c, auth).json()["changed"] is False
    assert c.delete("/api/ptt/token", headers=auth).json() == {"ok": True, "removed": True}
    assert dev["id"] not in json.loads(path.read_text())


def test_token_validation(client):  # noqa: F811
    c, m = client
    setup(c)
    _, auth = paired(c)
    assert register(c, auth, token="not hex!").status_code == 400
    assert register(c, auth, token="ab").status_code == 400
    assert register(c, auth, environment="staging").status_code == 400
    assert register(c, auth, bundle="com.someone.else").status_code == 400
    assert register(c, auth, channel="nope").status_code == 400
    assert register(c, auth, token=TOKEN.upper(), environment="Development").status_code == 200


def test_token_never_logged(client, caplog):  # noqa: F811
    c, m = client
    setup(c)
    _, auth = paired(c)
    caplog.set_level("DEBUG")
    register(c, auth)
    assert TOKEN not in caplog.text and pttpush.fingerprint(TOKEN) in caplog.text


# -- the push ------------------------------------------------------------------------------------

def test_reply_ready_and_phone_away_one_push_without_words(client):  # noqa: F811
    c, m = client
    hub = setup(c)
    dev, auth = paired(c)
    register(c, auth)
    assert await_(c, auth).json() == {"push": True}
    assert await_(c, auth).json() == {"push": True}  # the phone retried: still one push
    reply(c, m)
    settle(c)
    (p,) = hub.sender.sent
    assert p["token"] == TOKEN and p["env"] == "production" and p["bundle"] == BUNDLE
    assert p["payload"] == {"aps": {}, "activeSpeaker": "Pip", "sid": "sess-a", "turn": "turn000001"}
    # a second turn_end for the same turn (follower and relay both end it): nothing more
    c.portal.call(m.broadcast, "sess-a", {"type": "turn_end", "turn_id": "turn000001", "text": "x"})
    settle(c)
    assert len(hub.sender.sent) == 1
    # the reply route: the bridge's own sentences, the session's voice
    r = c.get("/api/ptt/reply/turn000001", headers=auth)
    assert r.status_code == 200
    j = r.json()
    assert [s["text"] for s in j["sentences"]] == ["Done.", "It works."] and j["session_id"] == "sess-a"
    assert "voice" in j and j["name"] == "Pip"


def test_talkback_muted_no_push_no_words_and_no_watcher(client):  # noqa: F811
    """Casey, 2026-11-17: replies spoken with talk-back muted. A muted phone gets no push; the
    await still says push (its own watcher would speak); unmuted, pushes come again."""
    c, m = client
    hub = setup(c)
    dev, auth = paired(c)
    register(c, auth)
    assert c.post("/api/ptt/talkback", json={"muted": True}).status_code == 401
    r = c.post("/api/ptt/talkback", json={"muted": True}, headers=auth)
    assert r.status_code == 200 and r.json() == {"ok": True, "muted": True, "changed": True}
    assert json.loads((m.config_dir / "ptt_talkback.json").read_text())[dev["id"]]["muted"] is True
    assert await_(c, auth).json() == {"push": True}
    reply(c, m)
    settle(c)
    assert hub.sender.sent == []
    assert c.get("/api/ptt/reply/turn000001", headers=auth).status_code == 404
    assert hub.recent[-1]["why"] == "talk-back muted"
    assert c.get("/api/ptt/status", headers=auth).json()["muted"] is True
    # unmuted: the next reply is pushed
    assert c.post("/api/ptt/talkback", json={"muted": False}, headers=auth).json()["changed"] is True
    await_(c, auth, turn="turn000002")
    reply(c, m, turn="turn000002")
    settle(c)
    assert len(hub.sender.sent) == 1


def test_talkback_muted_while_the_reply_is_made(client):  # noqa: F811
    """Muted after the await: no push; muted after the push went out: the reply has no words."""
    c, m = client
    hub = setup(c)
    _, auth = paired(c)
    register(c, auth)
    await_(c, auth)
    reply(c, m, end=False)
    c.post("/api/ptt/talkback", json={"muted": True}, headers=auth)
    c.portal.call(m.broadcast, "sess-a", {"type": "turn_end", "turn_id": "turn000001", "text": "Done. It works.",
                                          "session_id": "sess-a"})
    settle(c)
    assert hub.sender.sent == []
    c.post("/api/ptt/talkback", json={"muted": False}, headers=auth)
    await_(c, auth, turn="turn000003")
    reply(c, m, turn="turn000003")
    settle(c)
    assert len(hub.sender.sent) == 1
    c.post("/api/ptt/talkback", json={"muted": True}, headers=auth)
    j = c.get("/api/ptt/reply/turn000003", headers=auth).json()
    assert j["sentences"] == [] and j["text"] == "" and j["muted"] is True


def test_talkback_store_survives_a_restart(tmp_path):
    s = pttpush.MuteStore(tmp_path / "ptt_talkback.json")
    assert s.set("dev1", True) is True and s.set("dev1", True) is False
    assert pttpush.MuteStore(tmp_path / "ptt_talkback.json").muted("dev1") is True
    assert pttpush.MuteStore(tmp_path / "missing.json").muted("dev1") is False
    assert pttpush.MuteStore(None).muted(None) is False


def test_reply_route_only_for_its_own_phone(client):  # noqa: F811
    c, m = client
    setup(c)
    _, auth = paired(c, "iPhone")
    _, other = paired(c, "iPad")
    register(c, auth)
    await_(c, auth)
    reply(c, m)
    settle(c)
    assert c.get("/api/ptt/reply/turn000001", headers=other).status_code == 404
    assert c.get("/api/ptt/reply/turn000001").status_code == 401
    assert c.get("/api/ptt/reply/turn000999", headers=auth).status_code == 404


def test_no_push_for_turns_not_awaited_or_not_his(client):  # noqa: F811
    c, m = client
    hub = setup(c)
    _, auth = paired(c)
    register(c, auth)
    reply(c, m, turn="auto-abc123")          # a background turn nobody awaited
    reply(c, m, turn="turn000002")           # typed at the Mac
    await_(c, auth, turn="turn000003")
    reply(c, m, turn="turn000003", origin="agent")  # another agent's message
    await_(c, auth, turn="turn000004")
    reply(c, m, turn="turn000004", sentences=())    # nothing to say
    settle(c)
    assert hub.sender.sent == []
    assert {r["why"] for r in hub.recent} == {"not his turn", "nothing to say"}


def test_quiet_reply_is_never_pushed_and_attention_is(client):  # noqa: F811
    """quietmode.py: a quiet reply (even one he awaited, marked [quiet]) is never spoken on the
    locked phone; an [attention] reply in a turn he did not start is treated as his."""
    c, m = client
    hub = setup(c)
    _, auth = paired(c)
    register(c, auth)
    await_(c, auth, turn="turn000005")
    c.portal.call(m.broadcast, "sess-a", {"type": "turn_start", "turn_id": "turn000005"})
    c.portal.call(m.broadcast, "sess-a", {"type": "quiet_sentence", "turn_id": "turn000005", "index": 0,
                                          "text": "Logged.", "quiet": True})
    c.portal.call(m.broadcast, "sess-a", {"type": "turn_end", "turn_id": "turn000005", "text": "Logged.",
                                          "session_id": "sess-a", "quiet": True})
    settle(c)
    assert hub.sender.sent == [] and [r["why"] for r in hub.recent] == ["quiet reply"]
    await_(c, auth, turn="turn000006")
    c.portal.call(m.broadcast, "sess-a", {"type": "turn_start", "turn_id": "turn000006", "origin": "agent",
                                          "attention": True})
    reply(c, m, turn="turn000006", origin="agent")
    settle(c, 0.4)
    assert "not his turn" not in {r.get("why") for r in hub.recent}


def test_declared_ack_is_never_pushed(client):  # noqa: F811
    """web/acksilent.js (Dec 6, 2026; Casey: [the owner's words, omitted]): a declared [ack] is shown, never
    spoken, also on the locked phone; behind a headline the turn_end carries it. A guessed
    (unlabeled) short reply to his own Lock Screen message is his answer and still pushed."""
    c, m = client
    hub = setup(c)
    _, auth = paired(c)
    register(c, auth)
    await_(c, auth, turn="turn000007")
    c.portal.call(m.broadcast, "sess-a", {"type": "turn_start", "turn_id": "turn000007"})
    c.portal.call(m.broadcast, "sess-a", {"type": "sentence", "turn_id": "turn000007", "index": 0, "text": "On it."})
    c.portal.call(m.broadcast, "sess-a", {"type": "sentence", "turn_id": "turn000007", "index": 1, "text": "Got it.",
                                          "declared": "ack"})
    c.portal.call(m.broadcast, "sess-a", {"type": "turn_end", "turn_id": "turn000007", "text": "On it.\n\nGot it.",
                                          "session_id": "sess-a", "declared": "ack"})
    settle(c)
    assert hub.sender.sent == [] and [r["why"] for r in hub.recent] == ["ack reply"]
    await_(c, auth, turn="turn000008")
    reply(c, m, turn="turn000008", sentences=("Yes, it is deployed.",))
    settle(c, 0.4)
    assert "ack reply" not in {r.get("why") for r in hub.recent if r.get("turn") == "turn000008"}
    assert len(hub.sender.sent) == 1


def test_phone_back_in_front_gets_no_push(client):  # noqa: F811
    c, m = client
    hub = setup(c)
    _, auth = paired(c)
    register(c, auth)
    await_(c, auth)
    assert c.delete("/api/ptt/await", headers=auth).json() == {"ok": True, "cancelled": 1}
    reply(c, m)
    settle(c)
    assert hub.sender.sent == []


def test_phone_still_pinging_after_the_reply_gets_no_push(client):  # noqa: F811
    c, m = client
    t = {"last": None}
    hub = setup(c, presence=lambda ip, sids=None: t["last"], grace=0.2)
    _, auth = paired(c)
    register(c, auth)
    await_(c, auth)
    t["last"] = hub.clock()  # the page pinged just now
    reply(c, m)
    settle(c, 0.05)
    t["last"] = hub.clock() + 0.01  # and again after the reply was ready: it is alive
    settle(c, 0.3)
    assert hub.sender.sent == [] and hub.recent[-1]["why"] == "phone connected"


def test_page_that_froze_gets_the_push_after_the_grace(client):  # noqa: F811
    c, m = client
    t = {"last": None}
    hub = setup(c, presence=lambda ip, sids=None: t["last"], grace=0.4)
    _, auth = paired(c)
    register(c, auth)
    await_(c, auth)
    t["last"] = hub.clock() - 0.05  # pinged just before the reply, then nothing (frozen)
    reply(c, m)
    settle(c, 0.05)
    assert hub.sender.sent == []  # waiting out the grace
    settle(c, 0.5)
    assert len(hub.sender.sent) == 1


def test_stale_socket_does_not_count_as_connected(client):  # noqa: F811
    c, m = client
    hub = setup(c, presence=lambda ip, sids=None: hub.clock() - 120, grace=5)
    _, auth = paired(c)
    register(c, auth)
    await_(c, auth)
    reply(c, m)
    settle(c)
    assert len(hub.sender.sent) == 1  # at once, no grace wait


def test_quick_reply_before_the_await_still_pushed(client):  # noqa: F811
    c, m = client
    hub = setup(c)
    _, auth = paired(c)
    register(c, auth)
    reply(c, m, turn="turnquick1")
    await_(c, auth, turn="turnquick1")
    settle(c)
    assert len(hub.sender.sent) == 1


def test_without_a_key_nothing_is_recorded_and_send_works_as_before(client):  # noqa: F811
    c, m = client
    hub = setup(c, sender=FakeSender(configured=False))
    _, auth = paired(c)
    assert register(c, auth).json()["push"] is False
    r = await_(c, auth)
    assert r.json()["push"] is False and r.json()["why"].startswith("not configured")
    assert hub.awaits == {}
    reply(c, m)
    settle(c)
    assert hub.sender.sent == []


def test_real_sender_without_key_reports_not_configured(client):  # noqa: F811
    c, m = client  # the wired sender; conftest makes the Keychain read come back empty
    _, auth = paired(c)
    assert register(c, auth).json()["push"] is False
    s = c.get("/api/ptt/status", headers=auth).json()
    assert s["configured"] is False and "not configured" in s["why"] and s["token"] is True


def test_no_token_yet_means_no_push(client):  # noqa: F811
    c, m = client
    setup(c)
    _, auth = paired(c)
    assert await_(c, auth).json() == {"push": False, "why": "no push token from this phone yet"}


def test_dead_token_is_forgotten(client):  # noqa: F811
    c, m = client
    dead = apns.PushResult(False, 410, "Unregistered", drop_token=True, attempts=1)
    hub = setup(c, sender=FakeSender(results=[dead]))
    dev, auth = paired(c)
    register(c, auth)
    await_(c, auth)
    reply(c, m)
    settle(c)
    assert len(hub.sender.sent) == 1 and hub.tokens.get(dev["id"]) is None
    assert hub.pushed["turn000001"]["state"] == "failed"
    r = hub.recent[-1]
    assert r["dropped_token"] and r["reason"] == "Unregistered" and TOKEN not in json.dumps(list(hub.recent))


def test_revoked_device_gets_nothing(client):  # noqa: F811
    c, m = client
    hub = setup(c)
    dev, auth = paired(c)
    register(c, auth)
    await_(c, auth)
    c.app.state.devices.revoke(dev["id"])
    reply(c, m)
    settle(c)
    assert hub.sender.sent == [] and hub.tokens.get(dev["id"]) is None


def test_bad_ids_refused(client):  # noqa: F811
    c, m = client
    setup(c)
    _, auth = paired(c)
    register(c, auth)
    assert await_(c, auth, turn="../x").status_code == 400
    assert await_(c, auth, sid="a b").status_code == 400


def test_status_route(client):  # noqa: F811
    c, m = client
    setup(c)
    assert c.get("/api/ptt/status").status_code == 200  # local
    _, auth = paired(c)
    register(c, auth)
    s = c.get("/api/ptt/status", headers=auth).json()
    assert s["configured"] is True and s["token"] is True and s["environment"] == "production"
    assert TOKEN not in json.dumps(s)


def test_presence_from_client_registry(tmp_path):
    from app.clients import ClientRegistry
    reg = ClientRegistry(tmp_path / "clients.json")
    last = pttpush.presence_from(reg)
    assert last("100.1.1.1") is None
    reg.connect("100.1.1.1", "web")
    reg.clients[reg.key("100.1.1.1", "web")]["lastSeen"] = 50.0
    reg.connect("100.1.1.1", "native")
    reg.clients[reg.key("100.1.1.1", "native")]["lastSeen"] = 70.0
    reg.connect("100.2.2.2", "mac")
    assert last("100.1.1.1") == 70.0
    reg.disconnect("100.1.1.1", "native")
    assert last("100.1.1.1") == 50.0
    reg.disconnect("100.1.1.1", "web")
    assert last("100.1.1.1") is None


def test_presence_per_session(tmp_path):
    """Streams are counted per session: only one on the reply's own session speaks it."""
    from app.clients import ClientRegistry
    reg = ClientRegistry(tmp_path / "clients.json")
    last = pttpush.presence_from(reg)
    reg.connect("100.1.1.1", "web", "sess-dev")
    assert last("100.1.1.1", {"sess-op"}) is None and last("100.1.1.1", {"sess-dev"}) is not None
    assert last("100.1.1.1") is not None  # no sids: any stream (as before)
    reg.connect("100.1.1.1", "native", "sess-op")
    reg.streams[("100.1.1.1", "sess-op")]["lastSeen"] = 42.0
    assert last("100.1.1.1", {"sess-op"}) == 42.0
    reg.touch("100.1.1.1", "native", "sess-op")
    assert last("100.1.1.1", {"sess-op"}) > 42.0
    reg.disconnect("100.1.1.1", "native", "sess-op")
    assert last("100.1.1.1", {"sess-op"}) is None and ("100.1.1.1", "sess-op") not in reg.streams
    reg.disconnect("100.1.1.1", "web", "sess-gone")  # never connected: nothing happens
    assert ("100.1.1.1", "sess-gone") not in reg.streams


def test_cli_status_without_key(tmp_path, capsys):
    rc = pttpush._cli(["status", "--config", str(tmp_path)])
    out = capsys.readouterr().out
    assert rc == 1 and "configured: False" in out and "phones with a token: none" in out


def test_cli_test_does_not_send_without_yes(tmp_path, capsys, monkeypatch):
    pttpush.TokenStore(tmp_path / "ptt_tokens.json").set("dev1", TOKEN, "production", BUNDLE, None)
    called = []

    async def never(*a, **kw):
        called.append(1)
    monkeypatch.setattr(apns.ApnsSender, "send_ptt", never)
    rc = pttpush._cli(["test", "--config", str(tmp_path)])
    out = capsys.readouterr().out
    assert rc == 0 and "add --yes" in out and called == [] and TOKEN not in out


# -- the always-on mic: the phone polls for the reply (no push, no Push to Talk session) -------

def await_poll(c, auth, turn="turn000001", sid="sess-a", name="Pip"):
    return c.post("/api/ptt/await", json={"session_id": sid, "turn_id": turn, "name": name, "deliver": "poll"}, headers=auth)


def test_poll_await_never_pushes_and_serves_the_reply_when_ready(client):  # noqa: F811
    """2026-11-19: with the always-on mic the app keeps running; a push would make iOS activate a
    Push to Talk session whose end stops that mic. The phone polls: 404 until the turn ended and
    the checks ran, then the sentences. Works with no APNs key and no token."""
    c, m = client
    hub = setup(c, sender=FakeSender(configured=False))
    _, auth = paired(c)
    assert await_poll(c, auth).json() == {"push": False, "poll": True}
    assert c.get("/api/ptt/reply/turn000001", headers=auth).status_code == 404  # not ended yet
    reply(c, m, end=False)
    assert c.get("/api/ptt/reply/turn000001", headers=auth).status_code == 404  # still talking
    c.portal.call(m.broadcast, "sess-a", {"type": "turn_end", "turn_id": "turn000001", "text": "Done. It works.",
                                          "session_id": "sess-a"})
    settle(c)
    assert hub.sender.sent == []
    r = c.get("/api/ptt/reply/turn000001", headers=auth)
    assert r.status_code == 200 and [s["text"] for s in r.json()["sentences"]] == ["Done.", "It works."]
    assert hub.recent[-1]["outcome"] == "ready"


def test_poll_await_skips_say_why(client):  # noqa: F811
    """The page alive (pinging), muted, or nothing to say: the poll gets {skip} and stops."""
    c, m = client
    t = {"last": None}
    hub = setup(c, presence=lambda ip, sids=None: t["last"], grace=0.2)
    _, auth = paired(c)
    await_poll(c, auth)
    t["last"] = hub.clock()
    reply(c, m)
    settle(c, 0.05)
    t["last"] = hub.clock() + 0.01
    settle(c, 0.3)
    j = c.get("/api/ptt/reply/turn000001", headers=auth).json()
    assert j["skip"] == "phone connected" and j["sentences"] == [] and hub.sender.sent == []
    t["last"] = None
    await_poll(c, auth, turn="turn000002")
    reply(c, m, turn="turn000002", sentences=())
    settle(c)
    assert c.get("/api/ptt/reply/turn000002", headers=auth).json()["skip"] == "nothing to say"
    c.post("/api/ptt/talkback", json={"muted": True}, headers=auth)
    await_poll(c, auth, turn="turn000003")
    assert c.get("/api/ptt/reply/turn000003", headers=auth).json()["skip"] == "talk-back muted"


def test_push_await_unchanged_by_the_poll_field(client):  # noqa: F811
    c, m = client
    hub = setup(c)
    _, auth = paired(c)
    register(c, auth)
    r = c.post("/api/ptt/await", json={"session_id": "sess-a", "turn_id": "turn000001", "name": "Pip", "deliver": "push"},
               headers=auth)
    assert r.json() == {"push": True}
    reply(c, m)
    settle(c)
    assert len(hub.sender.sent) == 1


def test_poll_reply_for_another_session_is_served_with_the_page_alive_elsewhere(client, tmp_path):  # noqa: F811
    """2026-11-22, 11:03 PM: from another app (Safari, full screen) he picked Operator with the
    button and talked; the page, alive in the background, stayed on Operator Lab. The reply was
    skipped as "phone connected" and nobody spoke it. A stream on another session no longer
    counts; one on the reply's own session still does."""
    from app.clients import ClientRegistry
    c, m = client
    reg = ClientRegistry(tmp_path / "clients.json")
    hub = setup(c, presence=pttpush.presence_from(reg), grace=0.2)
    _, auth = paired(c)
    reg.connect("testclient", "web", "sess-dev")  # the page, on another agent, pinging
    await_poll(c, auth, sid="sess-op")
    reply(c, m, sid="sess-op")
    settle(c, 0.05)
    reg.touch("testclient", "web", "sess-dev")
    settle(c, 0.3)
    r = c.get("/api/ptt/reply/turn000001", headers=auth)
    assert r.status_code == 200 and "skip" not in r.json()
    assert [s["text"] for s in r.json()["sentences"]] == ["Done.", "It works."]
    reg.connect("testclient", "native", "sess-op")  # now a stream on the reply's own session
    await_poll(c, auth, turn="turn000002", sid="sess-op")
    reply(c, m, turn="turn000002", sid="sess-op")
    settle(c, 0.05)
    reg.touch("testclient", "native", "sess-op")
    settle(c, 0.3)
    assert c.get("/api/ptt/reply/turn000002", headers=auth).json()["skip"] == "phone connected"
