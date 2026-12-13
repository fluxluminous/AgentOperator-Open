"""How a fleet tool finds the voice bridge from any Mac (_ble_url, _ble, _ble_relay,
cmd_bridge_call). 2026-11-30: TideOS on bluemac could not hand Casey back, because the
bridge was found only through a per-Mac ble_url that bluemac never had. Now: a URL when the Mac
knows one (ble_url, local on the hub, site.json, approvals_url), else an ssh relay to the
bridge's Mac (operator.json + hosts.json), and the relay too when a direct call never left
this Mac."""

import json
import socket
import sys
import urllib.error
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402


@pytest.fixture
def mac(monkeypatch):
    """A non-hub Mac (bluemac) whose operator is redmac; config, site and hosts per test."""
    st = {"me": "bluemac", "op": {"machine": "redmac"}, "cfg": {}, "site": {},
          "hosts": {"redmac": {"ssh": "redmac@redmac"}}, "remote": [], "remote_out": None,
          "urlopen": None, "opened": []}
    monkeypatch.delenv("FLEET_BLE_URL", raising=False)
    monkeypatch.setattr(fleet, "_this_machine", lambda: st["me"])
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: st["op"])
    monkeypatch.setattr(fleet, "_fleet_config", lambda: st["cfg"])
    monkeypatch.setattr(fleet, "_hosts", lambda: st["hosts"])
    real_json_file = fleet._json_file
    monkeypatch.setattr(fleet, "_json_file", lambda p: st["site"] if str(p).endswith("site.json") else real_json_file(p))

    def remote(entry, args, timeout=30, cached=True):
        st["remote"].append((entry, args, timeout))
        return st["remote_out"]
    monkeypatch.setattr(fleet, "_remote", remote)

    def urlopen(req, timeout):
        st["opened"].append((req.get_method(), req.full_url, dict(req.header_items())))
        return st["urlopen"](req)
    monkeypatch.setattr(fleet, "_urlopen", urlopen)
    return st


class _Resp:
    def __init__(self, obj):
        self.b = json.dumps(obj).encode()

    def read(self):
        return self.b

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def _raise(e):
    def f(_req):
        raise e
    return f


# ---------------------------------------------------------------- the URL, by what the Mac knows

def test_url_order(mac, monkeypatch):
    assert fleet._ble_url() == ""  # bluemac on 2026-11-30: nothing at all
    mac["cfg"] = {"approvals_url": "https://hub.example:8444/"}
    assert fleet._ble_url() == "https://hub.example:8444"  # the same bridge the approvals use
    mac["site"] = {"bridge_url": "https://site.example:8444"}
    assert fleet._ble_url() == "https://site.example:8444"
    mac["cfg"]["ble_url"] = "http://explicit:1"
    assert fleet._ble_url() == "http://explicit:1"
    monkeypatch.setenv("FLEET_BLE_URL", "http://env:2/")
    assert fleet._ble_url() == "http://env:2"


def test_url_on_the_hub_is_local(mac):
    mac["me"] = "redmac"
    mac["cfg"] = {"approvals_url": "https://hub.example:8444"}
    assert fleet._ble_url() == "http://127.0.0.1:8010"


def test_approvals_off_is_no_url(mac):
    mac["cfg"] = {"approvals_url": "off"}
    assert fleet._ble_url() == ""


# ---------------------------------------------------------------- the relay

def test_no_url_relays_to_the_hub(mac):
    mac["remote_out"] = {"relayed": True, "machine": "redmac", "answer": {"ok": True, "returned": True}}
    out = fleet._ble("POST", "/api/handoff/back", {"summary": "done"}, 40)
    assert out == {"ok": True, "returned": True}
    entry, args, timeout = mac["remote"][0]
    assert entry["ssh"] == "redmac@redmac"
    assert args[:3] == ["bridge-call", "POST", "/api/handoff/back"]
    assert json.loads(args[3]) == {"summary": "done"}
    assert args[4:] == ["--timeout", "40"] and timeout == 60
    assert not mac["opened"]


def test_relay_keeps_a_list_answer(mac):
    mac["remote_out"] = {"relayed": True, "answer": [{"session_id": "a"}]}
    assert fleet._ble("GET", "/api/sessions", None, 45) == [{"session_id": "a"}]
    assert mac["remote"][0][1][3] == ""  # no body


def test_relay_failure_says_what_to_do(mac):
    mac["remote_out"] = {"error": "could not reach redmac@redmac just now (timed out)", "offline": True}
    out = fleet._ble("GET", "/api/handoff")
    assert out["ok"] is False and out["code"] == "bridge_unreachable"
    assert "redmac" in out["message"] and "ssh redmac@redmac true" in out["message"]
    assert "ble_url" not in out["message"]


def test_no_hub_known_is_one_plain_sentence(mac):
    mac["op"] = {}
    out = fleet._ble("GET", "/api/handoff")
    assert out["code"] == "no_bridge" and "operator sync" in out["message"]
    assert "ble_url" not in out["message"] and not mac["remote"]


def test_hub_missing_from_hosts(mac):
    mac["hosts"] = {}
    out = fleet._ble("GET", "/api/handoff")
    assert out["code"] == "no_bridge" and "hosts add" in out["message"] and "redmac" in out["message"]


def test_the_hub_never_relays_to_itself(mac):
    mac["me"] = "redmac"
    mac["urlopen"] = _raise(urllib.error.URLError(ConnectionRefusedError(61, "refused")))
    out = fleet._ble("GET", "/api/handoff")
    assert out["code"] == "bridge_down" and not mac["remote"]


# ---------------------------------------------------------------- direct first, relay when it never left

def test_direct_when_a_url_is_known(mac):
    mac["cfg"] = {"approvals_url": "https://hub.example:8444"}
    mac["urlopen"] = lambda req: _Resp({"ok": True, "on": True})
    assert fleet._ble("GET", "/api/handoff") == {"ok": True, "on": True}
    assert mac["opened"][0][1] == "https://hub.example:8444/api/handoff" and not mac["remote"]


@pytest.mark.parametrize("reason", [
    ConnectionRefusedError(61, "Connection refused"),
    OSError(65, "No route to host"),  # what macOS local network privacy looks like
    socket.gaierror(8, "nodename nor servname provided"),
    socket.timeout("timed out"),
])
def test_unsent_post_falls_back_to_the_relay(mac, reason):
    mac["cfg"] = {"approvals_url": "https://hub.example:8444"}
    mac["urlopen"] = _raise(urllib.error.URLError(reason))
    mac["remote_out"] = {"relayed": True, "answer": {"ok": True, "returned": True}}
    assert fleet._ble("POST", "/api/handoff/back", {"summary": "s"}) == {"ok": True, "returned": True}
    assert mac["remote"]


def test_a_post_that_may_have_landed_is_not_sent_twice(mac):
    mac["cfg"] = {"approvals_url": "https://hub.example:8444"}
    mac["urlopen"] = _raise(TimeoutError("read timed out"))  # raised raw: the request was sent
    out = fleet._ble("POST", "/api/handoff", {"to": {}})
    assert out["code"] == "bridge_down" and not mac["remote"]
    assert "awake" in out["message"]


def test_a_get_may_always_be_relayed(mac):
    mac["cfg"] = {"approvals_url": "https://hub.example:8444"}
    mac["urlopen"] = _raise(TimeoutError("read timed out"))
    mac["remote_out"] = {"relayed": True, "answer": {"ok": True}}
    assert fleet._ble("GET", "/api/handoff") == {"ok": True}


def test_http_refusals_are_answers_not_relayed(mac):
    import io
    mac["cfg"] = {"approvals_url": "https://hub.example:8444"}
    mac["urlopen"] = _raise(urllib.error.HTTPError("u", 409, "Conflict", {}, io.BytesIO(b'{"code":"stay","detail":"x"}')))
    assert fleet._ble("POST", "/api/handoff/back", {})["code"] == "stay" and not mac["remote"]


def test_auth_headers_are_never_relayed(mac):
    out = fleet._ble("GET", "/api/sessions/x/screen", None, 30, headers={"Authorization": "Agent k"})
    assert out["code"] == "no_bridge" and not mac["remote"]
    mac["cfg"] = {"approvals_url": "https://hub.example:8444"}
    mac["urlopen"] = _raise(urllib.error.URLError(ConnectionRefusedError(61, "refused")))
    assert fleet._ble("GET", "/x", None, 30, headers={"Authorization": "Agent k"})["code"] == "bridge_down"
    assert not mac["remote"]


# ---------------------------------------------------------------- the hub side

def test_bridge_call_runs_locally_and_wraps(mac, monkeypatch, capsys):
    seen = []
    monkeypatch.setattr(fleet, "_ble", lambda m, p, b=None, t=30, headers=None, relay=True:
                        seen.append((m, p, b, t, relay)) or [{"session_id": "a"}])
    fleet.cmd_bridge_call(["post", "/api/handoff/ready", '{"opening":"hi"}', "--timeout", "12"])
    out = json.loads(capsys.readouterr().out)
    assert out["relayed"] is True and out["answer"] == [{"session_id": "a"}]
    assert seen == [("POST", "/api/handoff/ready", {"opening": "hi"}, 12.0, False)]


def test_bridge_call_rejects_junk(mac):
    with pytest.raises(SystemExit):
        fleet.cmd_bridge_call(["FETCH", "/x"])
    with pytest.raises(SystemExit):
        fleet.cmd_bridge_call(["GET", "http://elsewhere/x"])
    with pytest.raises(SystemExit):
        fleet.cmd_bridge_call(["POST", "/x", "{not json"])


def test_relay_round_trip(mac, monkeypatch, capsys):
    """bluemac's _ble -> ssh -> redmac's bridge-call -> its local bridge, end to end with the
    ssh hop replaced by an in-process call of the hub's CLI."""
    def remote(entry, args, timeout=30, cached=True):
        mac["me"] = "redmac"  # now running on the hub
        try:
            fleet.cmd_bridge_call(args[1:])
        finally:
            mac["me"] = "bluemac"
        return json.loads(capsys.readouterr().out)
    monkeypatch.setattr(fleet, "_remote", remote)
    mac["urlopen"] = lambda req: _Resp({"ok": True, "url": req.full_url, "body": json.loads(req.data or b"null")})
    out = fleet._ble("POST", "/api/handoff/back", {"summary": "s"})
    assert out == {"ok": True, "url": "http://127.0.0.1:8010/api/handoff/back", "body": {"summary": "s"}}
