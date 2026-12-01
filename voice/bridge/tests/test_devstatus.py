"""Which app build each device runs (app/devstatus.py): kept per device, survives a restart,
only known fields, marks the active device."""

from app import main
from app.devstatus import DeviceStatusBook

from test_sessions import client  # noqa: F401  (fixture)


class Clock:
    def __init__(self):
        self.t = 1_800_000_000.0

    def __call__(self):
        return self.t


REPORT = {"device_id": "dev-phone", "name": "iPhone", "shell": "ios", "native_build": 2611111755,
          "bundle_version": "1.0", "os_version": "iOS 18.5", "web_version": "abc123",
          "features": {"voice_core": True, "bg_voice": True, "ptt_on": None}, "ota_latest": 2611111900,
          "update_pending": True}


def test_keeps_last_report_and_survives_restart(tmp_path):
    clock = Clock()
    path = tmp_path / "device_status.json"
    b = DeviceStatusBook(path, active_device=lambda: {"id": "dev-phone"}, now=clock)
    assert b.hello({**REPORT, "native_build": 1})["ok"]
    assert b.hello(REPORT)["ok"]
    clock.t += 10
    b.hello({"device_id": "dev-mac", "name": "Mac", "shell": "browser"})
    clock.t += 80
    again = DeviceStatusBook(path, active_device=lambda: {"id": "dev-phone"}, now=clock)
    out = again.status()
    assert [d["device_id"] for d in out] == ["dev-mac", "dev-phone"]  # newest first
    phone = next(d for d in out if d["device_id"] == "dev-phone")
    assert phone["native_build"] == 2611111755
    assert phone["update_pending"] is True and phone["active"] is True
    assert phone["seconds_ago"] == 90
    assert phone["last_seen"].startswith("2027-01-15T")
    assert phone["features"]["voice_core"] is True and phone["features"]["ptt_on"] is None
    assert phone["features"]["ble_lab"] is None
    mac = next(d for d in out if d["device_id"] == "dev-mac")
    assert mac["active"] is False and mac["native_build"] is None


def test_drops_unknown_fields_and_needs_an_id(tmp_path):
    b = DeviceStatusBook(tmp_path / "s.json")
    assert not b.hello({"name": "x"})["ok"]
    b.hello({**REPORT, "transcript": "secret words", "device_id": "dev/../x"})
    (d,) = b.status()
    assert "transcript" not in d and d["device_id"] == "dev..x"


def test_http_round_trip(client):  # noqa: F811
    c, _ = client
    c.post("/api/device/active", json={"device_id": "dev-phone", "name": "iPhone"})
    r = c.post("/api/device/hello", json={**REPORT, "extra": "dropped"})
    assert r.status_code == 200 and r.json()["ok"]
    devs = c.get("/api/devices/status").json()["devices"]
    assert devs[0]["device_id"] == "dev-phone" and devs[0]["active"] is True
    assert devs[0]["web_version"] == "abc123" and "extra" not in devs[0]
    assert (main.app.state.mgr.config_dir / "device_status.json").exists()
