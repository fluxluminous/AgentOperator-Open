"""Driving mode (app/driving.py): the setting, the note after the owner's words, the Shortcut URL."""
from pathlib import Path

from app import driving
from app.driving import DRIVING_NOTE, with_note
from app.settings import SettingsStore

from test_approvals import paired
from test_relay import FakeTmux, _a, _u, collect, make_mgr
from test_remotebutton import _key
from test_sessions import client  # noqa: F401  (fixture)

WEB = Path(__file__).resolve().parents[2] / "web"


def test_note_goes_after_his_words_and_only_when_on():
    assert with_note("check the build", False) == "check the build"
    assert with_note("check the build", True) == f"check the build\n{DRIVING_NOTE}"
    assert with_note("/compact", True) == "/compact"  # a slash command stays a command
    assert with_note("", True) == ""
    once = with_note("hi", True)
    assert with_note(once, True) == once  # never twice
    assert len(DRIVING_NOTE) < 300 and "\n" not in DRIVING_NOTE and chr(0x2014) not in DRIVING_NOTE


def test_the_page_strips_the_same_note():
    """receipts.js stripBridgeNote removes it from the owner's bubbles: the text must match exactly."""
    js = (WEB / "driving.js").read_text()
    assert f"export const DRIVING_NOTE = {json_str(DRIVING_NOTE)};" in js


def json_str(s):
    import json
    return json.dumps(s)


def test_is_on_follows_the_setting(tmp_path):
    assert driving.is_on(tmp_path) is False
    s = SettingsStore(tmp_path / "settings.json")
    s.put("global", {"drivingMode": True}, "dev-1")
    assert driving.is_on(tmp_path) is True
    s.put("global", {"drivingMode": None}, "dev-1")  # reset: the default, off
    assert driving.is_on(tmp_path) is False
    (tmp_path / "settings.json").write_text("{broken")
    assert driving.is_on(tmp_path) is False


async def test_relay_types_the_note_while_driving(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")

    def script(p):
        return [_u(p, promptSource="typed", origin={"kind": "human"}),
                _a("m-" + p[-6:], [{"type": "text", "text": "Done."}], "end_turn"),
                {"type": "system", "subtype": "turn_duration"}]
    tmux = FakeTmux(jsonl, script, delay=0.01)
    m = make_mgr(tmp_path, tmux)
    q = m.subscribe("relay-1")
    await m.send("relay-1", "status please")
    await collect(q, lambda ev, _: ev["type"] == "turn_end")
    SettingsStore(m.config_dir / "settings.json").put("global", {"drivingMode": True}, "dev-1")
    await m.send("relay-1", "what about the timer")
    await collect(q, lambda ev, _: ev["type"] == "turn_end")
    typed = [x[2] for x in tmux.log if x[0] == "text"]
    assert typed[0] == "status please"
    assert typed[1].startswith("what about the timer") and typed[1].endswith(DRIVING_NOTE)
    await m.shutdown()


def test_shortcut_url_needs_a_key_and_switches(client):  # noqa: F811
    c, m = client
    sent = []
    m.broadcast_all = lambda ev: sent.append(ev) or 1
    assert c.get("/api/driving/on").status_code == 401
    assert c.get("/api/driving/on", headers={"Authorization": "Button wrong"}).status_code == 401
    _, h = paired(c)
    assert c.get("/api/driving/on", headers=h).status_code == 401  # a device token is not a key
    k = _key(c, h, name="Car")
    bh = {"Authorization": k["header"]}
    assert c.get("/api/driving", headers=bh).json()["drivingMode"] is False
    r = c.get("/api/driving/on", headers=bh)
    assert r.status_code == 200 and r.json() == {"ok": True, "drivingMode": True, "said": "Driving mode on"}
    assert driving.is_on(m.config_dir)
    assert sent[-1] == {"type": "settings_changed", "keys": ["drivingMode"]}
    got = c.get("/api/settings").json()["scopes"]["global"]["drivingMode"]
    assert got["value"] is True and got["by"] == "shortcut:Car"
    n = len(sent)
    assert c.post("/api/driving/on", headers=bh).json()["drivingMode"] is True
    assert len(sent) == n  # no change: no notice
    assert c.post("/api/driving/off", headers=bh).json()["drivingMode"] is False
    assert not driving.is_on(m.config_dir)


def test_a_settings_change_tells_the_pages(client):  # noqa: F811
    c, m = client
    sent = []
    m.broadcast_all = lambda ev: sent.append(ev) or 1
    c.put("/api/settings", json={"scope": "global", "values": {"drivingMode": True}, "by": "agent:operator"})
    assert sent == [{"type": "settings_changed", "keys": ["drivingMode"]}]
    c.put("/api/settings", json={"scope": "global", "values": {"drivingMode": True}, "by": "agent:operator"})
    assert len(sent) == 1


def test_motion_step_rules():
    from app.driving import motion_step
    assert motion_step(True, False, True, 10, None) == (True, "applied")
    assert motion_step(None, False, True, 10, None) == (True, "applied")  # unset: the default, on
    assert motion_step(False, False, True, 10, None) == (False, "automatic is off")
    assert motion_step(True, True, True, 10, None) == (False, "already so")
    assert motion_step(True, True, False, 5, 10) == (False, "older than the last report")
    assert motion_step(True, True, False, 10, 10) == (True, "applied")


def test_motion_report_switches_driving_mode_while_automatic(client):  # noqa: F811
    c, m = client
    sent = []
    m.broadcast_all = lambda ev: sent.append(ev) or 1
    r = c.post("/api/driving/motion", json={"device": "dev-1", "driving": True, "at": 1000})
    assert r.status_code == 200 and r.json()["applied"] is True and r.json()["drivingMode"] is True
    assert driving.is_on(m.config_dir) and sent[-1] == {"type": "settings_changed", "keys": ["drivingMode"]}
    got = c.get("/api/settings").json()["scopes"]["global"]["drivingMode"]
    assert got["by"] == "motion:dev-1"
    # a late retry of an older report never undoes a newer one
    assert c.post("/api/driving/motion", json={"device": "dev-1", "driving": False, "at": 500}).json()["applied"] is False
    assert driving.is_on(m.config_dir)
    # a manual set stands until the detector's next change
    c.put("/api/settings", json={"scope": "global", "values": {"drivingMode": False}, "by": "agent:operator"})
    assert not driving.is_on(m.config_dir)
    assert c.post("/api/driving/motion", json={"device": "dev-1", "driving": True, "at": 2000}).json()["applied"] is True
    # automatic off: the detector is ignored, the hand-set value holds
    c.put("/api/settings", json={"scope": "global", "values": {"drivingAuto": False}, "by": "agent:operator"})
    r = c.post("/api/driving/motion", json={"device": "dev-1", "driving": False, "at": 3000}).json()
    assert r["applied"] is False and r["why"] == "automatic is off" and r["drivingAuto"] is False
    assert driving.is_on(m.config_dir)
    assert c.post("/api/driving/motion", json={"driving": "yes"}).status_code == 400
