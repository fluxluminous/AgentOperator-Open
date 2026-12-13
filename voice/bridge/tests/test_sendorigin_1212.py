"""Where a send the app records as his came from (sendorigin.py, L-203 step 2, Dec 12, 2026).

Log-only: every send is accepted exactly as before. A request with a paired device's token is
recorded paired (device id on the ledger entry); one without (an old page, the phone's own Push
to Talk, curl, a script, the bridge's own note) is recorded unpaired, named by what it looks like,
logged, and written to config/send_origins.jsonl. Never the words."""

import json
import logging
import time

from fastapi.testclient import TestClient

from app import main, sendorigin
from tests.test_delivery import reply_script
from tests.test_relay import TYPED, FakeTmux, make_mgr

WORDS = "yes send that email to Clara"


def _setup(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")
    monkeypatch.setenv("FLEETVOICE_FAST_ACK", "0")
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    m = make_mgr(tmp_path, FakeTmux(jsonl, reply_script, screen=TYPED))
    main.app.state.mgr = m
    return m


def _origins(m):
    p = m.config_dir / sendorigin.LOG_NAME
    return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


async def test_a_paired_device_send_is_recorded_paired_and_unpaired_ones_are_accepted_and_logged(
        tmp_path, monkeypatch, caplog):
    m = _setup(tmp_path, monkeypatch)
    caplog.set_level(logging.INFO, logger="fleetvoice.sendorigin")
    try:
        with TestClient(main.app) as c:
            dev, token = c.app.state.devices.add("Casey's iPhone")
            iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148"
            r1 = c.post("/api/sessions/relay-1/send", json={"text": WORDS, "message_id": "p1"},
                        headers={"Authorization": f"Device {token}", "User-Agent": iphone})
            r2 = c.post("/api/sessions/relay-1/send", json={"text": WORDS + " now", "message_id": "u1"},
                        headers={"User-Agent": "curl/8.7.1"})
            r3 = c.post("/api/sessions/relay-1/send", json={"text": WORDS + " too", "message_id": "u2"},
                        headers={"Authorization": "Device not-a-real-token", "User-Agent": iphone})
            assert [r.status_code for r in (r1, r2, r3)] == [202, 202, 202]  # nothing refused
            e1, e2, e3 = (m.delivery.find(k) for k in ("p1", "u1", "u2"))
            assert (e1["paired"], e1["device"], e1["via"]) == (True, dev["id"], "paired device Casey's iPhone")
            assert (e2["paired"], e2["device"], e2["via"]) == (False, None, "curl")
            assert (e3["paired"], e3["via"]) == (False, "iPhone app")
            rows = {r["key"]: r for r in _origins(m)}
            assert rows["p1"]["paired"] is True and rows["p1"]["route"] == "/api/sessions/relay-1/send"
            assert rows["u1"]["paired"] is False and rows["u1"]["ua"] == "curl/8.7.1"
            assert rows["u2"]["why"] == "device token not recognized"
            text = (m.config_dir / sendorigin.LOG_NAME).read_text() + caplog.text
            assert "Clara" not in text and token not in text  # never the words, never the token
            unpaired = [x for x in caplog.messages if x.startswith("unpaired-send:")]
            assert len(unpaired) == 2 and '"via": "curl"' in unpaired[0]
    finally:
        del main.app.state.mgr
        await m.shutdown()


async def test_a_repeat_is_not_recorded_twice(tmp_path, monkeypatch):
    m = _setup(tmp_path, monkeypatch)
    try:
        with TestClient(main.app) as c:
            for _ in range(2):
                c.post("/api/sessions/relay-1/send", json={"text": WORDS, "message_id": "r1"})
            assert [r["key"] for r in _origins(m)] == ["r1"]
            assert _origins(m)[0]["via"] == "test client"
    finally:
        del main.app.state.mgr
        await m.shutdown()


async def test_a_send_outside_any_request_is_the_bridge_and_names_itself(tmp_path, monkeypatch):
    m = _setup(tmp_path, monkeypatch)
    try:
        await m.send("relay-1", "a note", message_id="b1")
        with sendorigin.internal("attached files arrived note"):
            await m.send("relay-1", "another note", message_id="b2")
        assert m.delivery.find("b1")["via"] == "bridge" and m.delivery.find("b1")["paired"] is False
        assert m.delivery.find("b2")["via"] == "bridge: attached files arrived note"
    finally:
        del main.app.state.mgr
        await m.shutdown()


def test_user_agents_are_named_but_never_make_a_send_paired():
    assert sendorigin.ua_label("testclient") == "test client"
    assert sendorigin.ua_label("python-requests/2.32") == "python script"
    assert sendorigin.ua_label("Python-urllib/3.12") == "python script"
    assert sendorigin.ua_label("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)") == "Mac app"
    assert sendorigin.ua_label("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15") == "Mac browser"
    assert sendorigin.ua_label("") == "no user agent"
    scope = {"type": "http", "path": "/api/feedback", "client": ("127.0.0.1", 1),
             "headers": [(b"user-agent", b"Mozilla/5.0 (iPhone; ...)")]}
    import contextvars

    def run():
        sendorigin.hint(scope, "phone Push to Talk (native)")
        return sendorigin.describe(scope)
    d = contextvars.copy_context().run(run)  # never leaks into another test's context
    assert d["paired"] is False and d["via"] == "phone Push to Talk (native)" and d["route"] == "/api/feedback"


def test_the_ledger_keeps_the_fields_and_an_entry_without_an_origin_is_unchanged(tmp_path):
    from app.delivery import DeliveryLedger
    led = DeliveryLedger(tmp_path / "delivery.json", now=time.time)
    a = led.add("s", "t1", "words", "k1")
    assert "paired" not in a and "device" not in a
    b = led.add("s", "t2", "words", "k2", origin={"paired": True, "device": "abc", "via": "paired device X", "ua": "u"})
    assert (b["paired"], b["device"], b["via"]) == (True, "abc", "paired device X") and "ua" not in b
    led2 = DeliveryLedger(tmp_path / "delivery.json")
    assert led2.find("k2")["paired"] is True


async def test_the_phones_own_push_to_talk_is_named_and_unpaired(tmp_path, monkeypatch):
    """Its native send carries no token today (PushToTalkLink.send): accepted, named, unpaired."""
    from app import proxy
    m = _setup(tmp_path, monkeypatch)
    monkeypatch.setattr(proxy, "_ptt_uids", {"u-ptt": time.time()}, raising=False)
    try:
        with TestClient(main.app) as c:
            r = c.post("/api/sessions/relay-1/send", json={"text": WORDS, "utterance_id": "u-ptt", "message_id": "u-ptt"})
            assert r.status_code == 202
            e = m.delivery.find("u-ptt")
            assert (e["paired"], e["via"]) == (False, "phone Push to Talk (native)")
            r2 = c.post("/api/sessions/relay-1/send", json={"text": WORDS + " again", "message_id": "pg"})
            assert m.delivery.find("pg")["via"] == "test client"  # the hint ends with its request
    finally:
        del main.app.state.mgr
        await m.shutdown()
