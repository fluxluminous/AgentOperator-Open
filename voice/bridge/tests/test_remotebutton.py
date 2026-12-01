"""Remote buttons (app/remotebutton.py): a Flic press over HTTP runs a button action on the page.

Keys come only from a paired device, are shown once and kept as sha256; a press needs a key,
names a catalogue press action, goes to the pages as "remote_button" for the active device, and
answers with what the page acked."""
import asyncio
import json
import os
import threading
import time

from app import remotebutton
from app.remotebutton import ButtonKeys, RemoteButtons, press_actions

from test_approvals import paired
from test_sessions import client  # noqa: F401  (fixture)


def _key(c, h, name="Flic 1"):
    r = c.post("/api/button/keys", json={"name": name}, headers=h)
    assert r.status_code == 200, r.text
    j = r.json()
    assert j["header"] == f"Button {j['key']}" and j["name"] == name
    return j


def test_press_actions_follow_the_catalogue():
    acts = press_actions()
    assert {"toggle", "send", "sendQuiet", "cancel", "stop", "next", "prev", "pin1", "operator", "repeat"} <= acts
    assert "talk" not in acts and "quiet" not in acts  # hold to talk needs down and up
    assert "none" not in acts and "flashlight" not in acts


def test_keys_store_only_a_hash_and_survive_restart(tmp_path):
    p = tmp_path / "button_keys.json"
    rec, key = ButtonKeys(p).add("Flic", by="dev1")
    assert key not in p.read_text() and oct(os.stat(p).st_mode & 0o777) == "0o600"
    again = ButtonKeys(p)
    assert again.verify(key)["id"] == rec["id"]
    assert again.verify("nope") is None and again.verify(None) is None
    assert again.remove(rec["id"]) and again.verify(key) is None


def test_only_a_paired_device_manages_keys(client):  # noqa: F811
    c, _ = client
    assert c.post("/api/button/keys", json={}).status_code == 401
    assert c.post("/api/button/keys", json={}, headers={"Authorization": "Device fake"}).status_code == 401
    _, h = paired(c)
    k = _key(c, h)
    listed = c.get("/api/button/keys", headers=h).json()
    assert [x["id"] for x in listed["keys"]] == [k["id"]] and "key" not in json.dumps(listed["keys"])
    assert "toggle" in listed["actions"] and "pin3" in listed["targets"]
    # A button key is not a device token: it cannot list devices or manage keys.
    bh = {"Authorization": k["header"]}
    assert c.get("/api/devices", headers={"Authorization": f"Device {k['key']}"}).status_code == 401
    assert c.get("/api/button/keys", headers=bh).status_code == 401
    assert c.delete(f"/api/button/keys/{k['id']}", headers=h).json() == {"removed": k["id"]}
    assert c.get("/api/button/toggle", headers=bh).status_code == 401


def test_press_needs_a_key_and_a_known_action(client):  # noqa: F811
    c, _ = client
    _, h = paired(c)
    k = _key(c, h)
    assert c.get("/api/button/toggle").status_code == 401
    assert c.get("/api/button/toggle", headers={"Authorization": "Button wrong"}).status_code == 401
    r = c.get("/api/button/talk", headers={"Authorization": k["header"]})
    assert r.status_code == 404 and "toggle" in r.json()["actions"]
    r = c.get("/api/button/stop?to=pin1", headers={"Authorization": k["header"]})
    assert r.status_code == 400
    r = c.get("/api/button/toggle?to=everyone", headers={"Authorization": k["header"]})
    assert r.status_code == 400


def test_press_with_no_page_says_so(client):  # noqa: F811
    c, _ = client
    _, h = paired(c)
    k = _key(c, h)
    r = c.get("/api/button/toggle", headers={"Authorization": k["header"]})
    assert r.status_code == 503 and r.json()["acked"] is False


def _fake_page(c, rb, sent, answer):
    """Stands in for the page: takes each broadcast event and acks it from another thread."""
    def broadcast(ev):
        sent.append(ev)
        if answer:
            threading.Thread(target=lambda: (time.sleep(0.05), c.post(f"/api/button/ack/{ev['id']}", json=answer)),
                             daemon=True).start()
        return 1
    rb.broadcast = broadcast


def test_press_reaches_the_active_page_and_returns_its_ack(client):  # noqa: F811
    c, _ = client
    _, h = paired(c)
    k = _key(c, h)
    c.post("/api/device/active", json={"device_id": "dev-phone", "name": "iPhone"})
    sent = []
    _fake_page(c, c.app.state.remote_buttons, sent, {"result": "started"})
    r = c.post("/api/button/toggle?to=pin2", headers={"Authorization": k["header"]})
    assert r.status_code == 200, r.text
    j = r.json()
    assert j["ok"] and j["acked"] and j["result"] == "started" and j["device"] == "iPhone"
    ev = sent[0]
    assert ev["type"] == "remote_button" and ev["action"] == "toggle" and ev["to"] == "pin2"
    assert ev["device"] == "dev-phone" and ev["via"] == "flic" and ev["button"] == "Flic 1"
    assert k["key"] not in json.dumps(ev)


def test_press_unanswered_is_202(client):  # noqa: F811
    c, _ = client
    _, h = paired(c)
    k = _key(c, h)
    rb = c.app.state.remote_buttons
    rb.ack_wait = 0.2
    _fake_page(c, rb, [], None)
    r = c.get("/api/button/cancel", headers={"Authorization": k["header"]})
    assert r.status_code == 202 and r.json()["acked"] is False


def test_rate_limit_and_stale_acks():
    keys = ButtonKeys.__new__(ButtonKeys)
    keys.keys = []
    rb = RemoteButtons(keys, broadcast=lambda ev: 0)
    k = {"id": "k1", "name": "Flic"}

    async def run():
        codes = [(await rb.press(k, "stop", None, "flic"))[0] for _ in range(remotebutton.RATE_PER_S + 2)]
        return codes
    codes = asyncio.run(run())
    assert codes.count(503) == remotebutton.RATE_PER_S and codes[-1] == 429
    assert rb.ack("unknown", {"result": "x"}) is False
