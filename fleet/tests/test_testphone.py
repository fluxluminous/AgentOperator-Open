"""testphone: the shared test iPhone's lease and device guard, with devicectl mocked.

Nothing here runs devicectl or touches a real phone: testphone.run is replaced by a fake that
answers from canned JSON and records every argv.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_testphone.py -q
"""
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import testphone as T  # noqa: E402

TEST = {"name": "SparePhone", "identifier": "0325E646-0000-53D1-FB71-2B3E77979F8D",
        "udid": "00000000-0078ACEEA82B0078", "model": "iPhone13,4"}
# A made-up owner phone: the product has none of its own (an extension gives the real ones).
OWNER = {"name": "OwnerPhone16", "identifier": "00000000-0000-4000-8000-000000000016",
         "udid": "00000000-000000000000AB16"}
T.OWNER_PHONES[:] = [OWNER]


def _dev(d):
    return {"identifier": d["identifier"], "deviceProperties": {"name": d["name"]},
            "hardwareProperties": {"udid": d["udid"], "productType": "iPhone"},
            "connectionProperties": {"pairingState": "paired"}}


class FakeCtl:
    def __init__(self, devices=None):
        self.devices = devices if devices is not None else [_dev(OWNER), _dev(TEST)]
        self.calls = []
        self.results = {}  # first devicectl words -> result dict
        self.fail = {}     # substring of the joined args -> stderr of a failed call

    def __call__(self, argv, timeout):
        assert argv[:2] == ["xcrun", "devicectl"]
        args = argv[2:]
        out = args[args.index("--json-output") + 1]
        self.calls.append(args[:args.index("--json-output")])
        joined = " ".join(args[:args.index("--json-output")])
        for k, err in self.fail.items():
            if k in joined:
                Path(out).write_text(json.dumps({"info": {"outcome": "failed"}}))
                return 1, "", err
        if args[:2] == ["list", "devices"]:
            res = {"devices": self.devices}
        else:
            key = " ".join(a for a in args[:3])
            res = self.results.get(key, {})
        Path(out).write_text(json.dumps({"info": {"outcome": "success"}, "result": res}))
        return 0, "", ""

    def device_calls(self):
        return [c for c in self.calls if c[:1] == ["device"]]


@pytest.fixture
def phone(tmp_path, monkeypatch):
    monkeypatch.setattr(T, "CONFIG", tmp_path / "test-phone.json")
    monkeypatch.setattr(T, "LEASE", tmp_path / "test-phone-lease.json")
    monkeypatch.setattr(T, "LOCK", tmp_path / "locks" / "test-phone.lock")
    T.CONFIG.write_text(json.dumps(TEST))
    fake = FakeCtl()
    monkeypatch.setattr(T, "run", fake)
    clock = {"t": 1_000_000.0}
    monkeypatch.setattr(T, "_now", lambda: clock["t"])
    fake.clock = clock
    return fake


def test_claim_status_release(phone):
    assert T.status()["lease"] == {"held": False}
    r = T.claim("DemoBot", "install build 12", 30)
    assert r["ok"] and not r["renewed"] and r["lease"]["holder"] == "DemoBot"
    s = T.status()["lease"]
    assert s["held"] and s["purpose"] == "install build 12" and s["expires_in_min"] == 30
    phone.clock["t"] += 600
    assert T.status()["lease"]["age_min"] == 10
    assert not T.release("FitBot")["ok"]
    assert T.release("demobot")["ok"]  # names match ignoring case
    assert T.status()["lease"] == {"held": False}


def test_second_agent_refused_until_expiry(phone):
    assert T.claim("DemoBot", "a", 30)["ok"]
    r = T.claim("AntiChat", "b", 30)
    assert not r["ok"] and "DemoBot" in r["error"] and r["lease"]["holder"] == "DemoBot"
    phone.clock["t"] += 31 * 60  # the holder died: the claim lapses by itself
    assert T.status()["lease"]["expired"]
    assert T.claim("AntiChat", "b", 30)["ok"]
    assert T.status()["lease"]["holder"] == "AntiChat"


def test_renew_keeps_since_and_caps_minutes(phone):
    T.claim("DemoBot", "a", 10)
    since = T.status()["lease"]["since"]
    phone.clock["t"] += 300
    r = T.claim("DemoBot", "", 999)
    assert r["renewed"] and r["lease"]["since"] == since and r["lease"]["purpose"] == "a"
    assert r["lease"]["expires_in_min"] == T.MAX_MINUTES


def test_actions_refused_without_claim(phone):
    for action, kw in [("install", {"app_path": "/tmp/X.app"}), ("launch", {"bundle_id": "a.b"}),
                       ("terminate", {"bundle_id": "a.b"}), ("uninstall", {"bundle_id": "a.b"}),
                       ("copy_from", {"bundle_id": "a.b", "source": "x", "destination": "/tmp/x"}),
                       ("crashes", {"destination": "/tmp/x"})]:
        r = T.act(action, "DemoBot", **kw)
        assert not r["ok"] and "claim" in r["error"], action
    T.claim("FitBot", "x")
    r = T.act("launch", "DemoBot", bundle_id="a.b")
    assert not r["ok"] and "FitBot" in r["error"]
    assert phone.calls == []  # nothing reached devicectl


def test_launch_targets_only_the_test_phone(phone):
    T.claim("DemoBot", "x")
    phone.results["device process launch"] = {"process": {"processIdentifier": 42}}
    r = T.act("launch", "DemoBot", bundle_id="com.example.app", args=["-flag", "1"],
              env={"K": "V"})
    assert r["ok"] and r["pid"] == 42 and r["phone"] == "SparePhone"
    (c,) = phone.device_calls()
    assert c[c.index("--device") + 1] == TEST["identifier"] and c.count("--device") == 1
    assert c[-3:] == ["com.example.app", "-flag", "1"] and '{"K": "V"}' in c


def test_install_and_copy(phone, tmp_path):
    T.claim("DemoBot", "x")
    app = tmp_path / "My.app"
    app.mkdir()
    phone.results["device install app"] = {"installedApplications": [{"bundleID": "com.x"}]}
    r = T.act("install", "DemoBot", app_path=str(app))
    assert r["ok"] and r["installed"] == "com.x"
    assert not T.act("install", "DemoBot", app_path="rel/My.app")["ok"]
    assert not T.act("install", "DemoBot", app_path=str(tmp_path / "nope.app"))["ok"]
    dest = tmp_path / "out"
    r = T.act("copy_from", "DemoBot", bundle_id="com.x", source="Documents/log.txt",
              destination=str(dest))
    assert r["ok"] and dest.is_dir()
    c = phone.device_calls()[-1]
    assert c[:3] == ["device", "copy", "from"] and "appDataContainer" in c
    assert c[c.index("--device") + 1] == TEST["identifier"]


def test_terminate_finds_pids_of_the_app(phone):
    T.claim("DemoBot", "x")
    url = "file:///private/var/containers/Bundle/Application/U/My.app/"
    phone.results["device info apps"] = {"apps": [{"bundleIdentifier": "com.x", "url": url}]}
    phone.results["device info processes"] = {"runningProcesses": [
        {"executable": url + "My", "processIdentifier": 7},
        {"executable": "file:///usr/libexec/logd", "processIdentifier": 33}]}
    r = T.act("terminate", "DemoBot", bundle_id="com.x")
    assert r["ok"] and [d["pid"] for d in r["terminated"]] == [7]
    assert phone.device_calls()[-1][-2:] == ["--pid", "7"]


def test_terminate_counts_an_already_exited_extension_as_done(phone):
    # Seen live on SparePhone (2026-12-01): the app (pid 716) and its Live Activity extension
    # (pid 717, under App.app/PlugIns) both matched; killing the app took the extension with
    # it, so terminating 717 answered "No such process". That is success, not a failure.
    T.claim("OperatorLab", "x")
    url = "file:///private/var/containers/Bundle/Application/U/App.app/"
    phone.results["device info apps"] = {"apps": [{"bundleIdentifier": "com.x", "url": url}]}
    phone.results["device info processes"] = {"runningProcesses": [
        {"executable": url + "App", "processIdentifier": 716},
        {"executable": url + "PlugIns/Live.appex/Live", "processIdentifier": 717}]}
    phone.fail["--pid 717"] = ("ERROR: The operation couldn’t be completed. No such process "
                              "(NSPOSIXErrorDomain error 3 (0x03))")
    r = T.act("terminate", "OperatorLab", bundle_id="com.x")
    assert r["ok"], r
    assert [(d["pid"], d["ok"], d.get("note")) for d in r["terminated"]] == \
        [(716, True, None), (717, True, "had already exited")]
    phone.fail["--pid 716"] = "ERROR: Some other failure"
    r = T.act("terminate", "OperatorLab", bundle_id="com.x")
    assert not r["ok"] and "other failure" in r["terminated"][0]["error"]


# ------------------------------------------------------------------ the owner's phone

def test_config_pointing_at_owner_phone_is_refused(phone):
    T.claim("DemoBot", "x")
    for cfg in (dict(OWNER), {"identifier": OWNER["identifier"], "name": "Test"},
                {"identifier": "X", "name": "ownerphone16"},
                {"identifier": "X", "udid": OWNER["udid"].lower()}):
        T.CONFIG.write_text(json.dumps(cfg))
        r = T.act("launch", "DemoBot", bundle_id="a.b")
        assert not r["ok"] and "forbidden" in r["error"], cfg
    assert phone.device_calls() == []


def test_live_device_renamed_or_mismatched_is_refused(phone):
    T.claim("DemoBot", "x")
    # the configured identifier now reports the owner's phone name
    phone.devices = [_dev(dict(TEST, name="OwnerPhone16"))]
    r = T.act("launch", "DemoBot", bundle_id="a.b")
    assert not r["ok"] and "forbidden" in r["error"]
    # a different UDID under the same identifier
    phone.devices = [_dev(dict(TEST, udid="00008101-OTHER"))]
    assert "udid" in T.act("launch", "DemoBot", bundle_id="a.b")["error"]
    # the test phone is not plugged in: never fall back to another device
    phone.devices = [_dev(OWNER)]
    assert "not paired" in T.act("launch", "DemoBot", bundle_id="a.b")["error"]
    assert phone.device_calls() == []


def test_config_forbidden_list_adds_to_the_floor(phone):
    T.claim("DemoBot", "x")
    T.CONFIG.write_text(json.dumps(dict(TEST, forbidden=[{"name": "SparePhone"}])))
    assert "forbidden" in T.act("launch", "DemoBot", bundle_id="a.b")["error"]
    T.CONFIG.write_text(json.dumps(dict(TEST, forbidden=[])))  # cannot remove the owner's phone
    assert T._is_forbidden({"name": "OwnerPhone16"}, T._forbidden(T.load_config()))


def test_app_arguments_cannot_name_a_device(phone):
    T.claim("DemoBot", "x")
    for bad in (["--device", OWNER["identifier"]], ["-d", "x"], ["--device=x"],
                [OWNER["identifier"]], ["OwnerPhone16"]):
        r = T.act("launch", "DemoBot", bundle_id="a.b", args=bad)
        assert not r["ok"] and "refused" in r["error"], bad
    assert not T.act("launch", "DemoBot", bundle_id="--device")["ok"]  # bundle id shape
    assert phone.device_calls() == []


def test_no_configuration_refuses(phone):
    T.CONFIG.unlink()
    T.claim("DemoBot", "x")
    r = T.act("info", "DemoBot")
    assert not r["ok"] and "no test phone configured" in r["error"]
    assert phone.calls == []


def test_unknown_action(phone):
    assert "unknown action" in T.act("reboot", "DemoBot")["error"]


def test_fleet_wiring(phone, monkeypatch):
    import fleet
    monkeypatch.setattr(fleet, "_log_message", lambda row: None)
    v = {"trust": "verified", "name": "DemoBot", "session_id": "s1"}
    r = fleet._test_phone_local("claim", v, purpose="p")
    assert r["ok"] and r["lease"]["holder"] == "DemoBot"
    # an unverified caller cannot act as the holder unless it names itself with --as
    u = {"trust": "unverified", "claimed": "DemoBot"}
    assert fleet._test_phone_holder(u) == "" and fleet._test_phone_holder(u, "X") == "X"
    assert not fleet._test_phone_local("launch", u, bundle_id="a.b")["ok"]
