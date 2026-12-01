"""App settings on the bridge (app/settings.py): scopes, validation, safety refusals, the
change log, and GET/PUT /api/settings over HTTP."""

import json
import re
from pathlib import Path

import pytest

from app import settings as st
from app.settings import SettingError, SettingsStore

from test_sessions import client  # noqa: F401  (fixture)

WEB = Path(__file__).resolve().parents[2] / "web"


class Clock:
    def __init__(self):
        self.t = 1_000_000.0

    def __call__(self):
        return self.t


def store(tmp_path, clock=None):
    return SettingsStore(tmp_path / "settings.json", now=clock or Clock())


def log_lines(tmp_path):
    return [json.loads(x) for x in (tmp_path / "settings_log.jsonl").read_text().splitlines()]


def test_put_get_and_the_log(tmp_path):
    c = Clock()
    s = store(tmp_path, c)
    out = s.put("global", {"rosterSort": "name", "wakeEndPhrases": ["Send it", " over ", "send it", "That’s all"]},
                "agent:operator")
    assert out["changed"] == ["rosterSort", "wakeEndPhrases"]
    assert out["values"]["wakeEndPhrases"]["value"] == ["send it", "over", "that's all"]
    g = s.get()["scopes"]["global"]
    assert g["rosterSort"] == {"value": "name", "updated": 1_000_000_000, "by": "agent:operator"}
    assert s.get()["schema"]["rosterSort"]["values"][0] == "attention"
    # the same value again: no change, no log line, the stamp stays
    c.t += 5
    assert s.put("global", {"rosterSort": "name"}, "dev-x")["changed"] == []
    assert s.get()["scopes"]["global"]["rosterSort"]["updated"] == 1_000_000_000
    # a change in the same millisecond still moves the stamp forward
    c.t -= 5
    s.put("global", {"rosterSort": "recent"}, "dev-x")
    assert s.get()["scopes"]["global"]["rosterSort"]["updated"] == 1_000_000_001
    # null: back to the app's default, kept as a stamped reset so devices follow it
    s.put("global", {"rosterSort": None}, "agent:operator")
    assert s.get()["scopes"]["global"]["rosterSort"] == {"value": None, "updated": 1_000_000_002, "by": "agent:operator"}
    assert s.put("global", {"rosterSort": None}, "x")["changed"] == []  # already reset
    assert s.put("global", {"showTest": None}, "x")["changed"] == []  # never set: nothing to reset
    lines = log_lines(tmp_path)
    assert [(x["key"], x["old"], x["new"], x["by"]) for x in lines] == [
        ("rosterSort", None, "name", "agent:operator"),
        ("wakeEndPhrases", None, ["send it", "over", "that's all"], "agent:operator"),
        ("rosterSort", "name", "recent", "dev-x"),
        ("rosterSort", "recent", None, "agent:operator")]
    assert all(x["scope"] == "global" and x["ts"] for x in lines)


def test_scopes(tmp_path):
    s = store(tmp_path)
    s.put("device:dev-abc123", {"sttMode": "parakeet", "pauseSec": 2.3}, "agent:op")
    s.put("session:11111111-aaaa-4bbb-8ccc-000000000001", {"readAll": False}, "agent:op")
    sc = s.get()["scopes"]
    assert sc["device:dev-abc123"]["sttMode"]["value"] == "parakeet"
    assert sc["device:dev-abc123"]["pauseSec"]["value"] == 2.5  # the slider's half-second steps
    assert sc["session:11111111-aaaa-4bbb-8ccc-000000000001"]["readAll"]["value"] is False
    assert list(s.get("device:dev-abc123")["scopes"]) == ["device:dev-abc123"]
    for scope, vals, code in [("global", {"sttMode": "mac"}, "wrong_scope"),
                              ("device:x", {"rosterSort": "name"}, "wrong_scope"),
                              ("device:", {"sttMode": "mac"}, "bad_scope"),
                              ("device:../../etc", {"sttMode": "mac"}, "bad_scope"),
                              ("everyone", {"rosterSort": "name"}, "bad_scope"),
                              ("global", {}, "bad_args")]:
        with pytest.raises(SettingError) as e:
            s.put(scope, vals, "agent:op")
        assert e.value.code == code, (scope, vals)


@pytest.mark.parametrize("key,value", [
    ("rosterSort", "random"), ("showTest", "yes"), ("showTest", 1), ("pauseSec", 9), ("pauseSec", "2"),
    ("pauseSec", float("nan")), ("wakeSilenceSec", 1), ("wakeSendPauseSec", True), ("userName", ""),
    ("userName", "a\nb"), ("userName", "x" * 41), ("wakeEndPhrases", []), ("wakeEndPhrases", [" , "]),
    ("wakeEndPhrases", ["x" * 41]), ("wakeEndPhrases", [str(i) for i in range(13)]), ("wakeLeavePhrases", 5),
    ("sttMode", "cloud"), ("lockListenGainDb", 31), ("lockListenGainDb", -1), ("lockListenGainDb", "12")])
def test_bad_values_are_refused_and_nothing_is_written(tmp_path, key, value):
    s = store(tmp_path)
    scope = {"global": "global", "device": "device:d1", "session": "session:s1"}[st.SCHEMA[key]["scope"]]
    with pytest.raises(SettingError) as e:
        s.put(scope, {key: value, **({"rosterSort": "name"} if scope == "global" and key != "rosterSort" else {})}, "a")
    assert e.value.code == "bad_value" and e.value.status == 400
    assert not (tmp_path / "settings.json").exists() and not (tmp_path / "settings_log.jsonl").exists()


@pytest.mark.parametrize("key", ["pairing", "pairDevice", "approvals", "autoApprove", "permissionMode", "bleAllow",
                                 "bluetoothAllowList", "devices", "deviceTrust", "skipPermissions", "authToken",
                                 "grants", "dangerouslySkip"])
def test_safety_keys_are_never_settable(tmp_path, key):
    s = store(tmp_path)
    for scope in ("global", "device:d1", "session:s1"):
        with pytest.raises(SettingError) as e:
            s.put(scope, {key: True}, "agent:op")
        assert e.value.code == "safety" and e.value.status == 403 and "only the owner" in e.value.message


def test_unknown_and_elsewhere_keys(tmp_path):
    s = store(tmp_path)
    with pytest.raises(SettingError) as e:
        s.put("global", {"cuesEnabled": True}, "a")
    assert e.value.code == "unknown_key" and "rosterSort" in e.value.message
    with pytest.raises(SettingError) as e:
        s.put("global", {"voice": "af_heart"}, "a")
    assert e.value.code == "elsewhere" and "set_default_voice" in e.value.message


def test_a_damaged_file_reads_as_empty(tmp_path):
    (tmp_path / "settings.json").write_text("{nope")
    assert store(tmp_path).get()["scopes"] == {}
    (tmp_path / "settings.json").write_text(json.dumps({"global": {"x": 1}, "../evil": {}, "device:ok": []}))
    assert store(tmp_path).get()["scopes"] == {"global": {"x": 1}}


def test_schema_matches_the_page():
    """The keys, choices and defaults the page uses (roster.js, phonestt.js, wake.js)."""
    roster = (WEB / "roster.js").read_text()
    sorts = re.search(r"export const SORTS = \{(.*?)\};", roster, re.S).group(1)
    assert set(re.findall(r"^\s*(\w+):", sorts, re.M)) == set(st.SCHEMA["rosterSort"]["values"])
    modes = re.search(r"export const STT_MODES = (\[.*?\]);", (WEB / "phonestt.js").read_text()).group(1)
    assert json.loads(modes) == st.SCHEMA["sttMode"]["values"]
    wake = (WEB / "wake.js").read_text()
    for key, js in [("wakeEndPhrases", "defaultEndPhrases"), ("wakeLeavePhrases", "defaultLeavePhrases")]:
        got = json.loads(re.search(js + r": (\[.*?\])", wake).group(1).replace("'", "'"))
        assert got == st.SCHEMA[key]["default"], key
    assert f'DEFAULT_USER_NAME = "{st.SCHEMA["userName"]["default"]}"' in wake
    pause = re.search(r"export const WAKE_PAUSE = \{ defaultSec: ([\d.]+), minSec: ([\d.]+), maxSec: ([\d.]+)", wake)
    spec = st.SCHEMA["wakeNamePauseSec"]
    assert pause and [float(x) for x in pause.groups()] == [spec["default"], spec["min"], spec["max"]]
    app = (WEB / "app.js").read_text()
    for key in st.SCHEMA:
        if st.SCHEMA[key]["scope"] == "session":
            assert f"prefs.get(`{key}.${{" in app, key
        elif key not in ("sttMode", "buttonMap") and not st.SCHEMA[key].get("native"):  # native: link.js
            assert f'prefs.get("{key}"' in app, key
    assert 'const KEY = "fleetvoice.buttonMap"' in (WEB / "buttonmap.js").read_text()
    assert 'buttonMap: "device"' in (WEB / "settings.js").read_text()


# --- the Bluetooth button map (checked against voice/web/buttonactions.js) --------------------

SMART_MAP = {"target": "screen", "gapMs": 450, "devices": {"00000000-0000-0000-0000-0000000B0771": {
    "name": "PTT-TEST1", "buttons": {"ptt": {"press": None, "hold": "talk"}, "ch_up": {"press": "cancel", "hold": None},
                                    "ch_down": {"press": "sendQuiet", "hold": None}}}}}


def test_the_catalogue_is_read_from_the_page():
    cat = st.load_button_catalogue()
    assert cat and {"talk", "sendQuiet", "cancel", "toggle", "text", "operator", "next", "micoff"} <= {a["id"] for a in cat["actions"]}
    acts = {a["id"]: a for a in st.SCHEMA["buttonMap"]["actions"]}
    assert acts["talk"]["hold"] is True and acts["talk"]["press"] is False
    assert acts["handsfree"]["locked"] == "no" and "app open" in acts["handsfree"]["note"]
    assert "none" not in acts and "flashlight" not in acts and "current" not in acts  # not a Bluetooth choice
    assert st.load_button_catalogue(Path("/nonexistent/buttonactions.js")) is None


def test_button_map_round_trip_and_refusals(tmp_path):
    s = store(tmp_path)
    v2 = {**SMART_MAP, "pv": 2}  # saved under press defaults version 2: stored as sent
    out = s.put("device:dev-1", {"buttonMap": v2}, "dev-1")
    assert out["changed"] == ["buttonMap"] and out["values"]["buttonMap"]["value"] == v2
    changed = json.loads(json.dumps(SMART_MAP))
    changed["devices"]["00000000-0000-0000-0000-0000000B0771"]["buttons"]["ch_down"] = {"press": "none", "hold": "stop"}
    changed["gapMs"] = 9999
    v = s.put("device:dev-1", {"buttonMap": changed}, "agent:operator")["values"]["buttonMap"]["value"]
    assert v["devices"]["00000000-0000-0000-0000-0000000B0771"]["buttons"]["ch_down"] == {"press": None, "hold": "stop"}
    assert v["gapMs"] == 800
    for bad in ({"press": "talk"}, {"hold": "toggle"}, {"press": "fly"}, {"hold": "flashlight"}, {"press": 3}):
        m = json.loads(json.dumps(SMART_MAP))
        m["devices"]["00000000-0000-0000-0000-0000000B0771"]["buttons"]["ptt"] = bad
        with pytest.raises(SettingError) as e:
            s.put("device:dev-1", {"buttonMap": m}, "agent:operator")
        assert e.value.code == "bad_value" and "cannot go on" in e.value.message, bad
    for bad in ("x", [], {"target": "everyone"}, {"devices": {"../x": {}}}, {"gapMs": "fast"}):
        with pytest.raises(SettingError):
            s.put("device:dev-1", {"buttonMap": bad}, "agent:operator")
    with pytest.raises(SettingError) as e:
        s.put("global", {"buttonMap": SMART_MAP}, "agent:operator")
    assert e.value.code == "wrong_scope"


def test_button_map_press_counts(tmp_path):
    """A talk button's quick presses: double = pinned agent 1 by default (version 2);
    each count may be any press action, one agent, or nothing; a default is not stored."""
    assert st.default_press(2) == "pin1" and st.default_press(3) == "pin2" and st.default_press(10) == "pin9"
    assert st.default_press(11) is None
    acts = {a["id"]: a for a in st.SCHEMA["buttonMap"]["actions"]}
    assert acts["swap"]["press"] is True and acts["swap"]["label"] == "Swap to the previous agent"
    assert st.SCHEMA["buttonMap"]["presses"]["defaults"]["2"] == "pin1"
    s = store(tmp_path)
    m = json.loads(json.dumps(SMART_MAP))
    m["pv"] = 2
    ptt = m["devices"]["00000000-0000-0000-0000-0000000B0771"]["buttons"]["ptt"]
    ptt["presses"] = {"2": "swap", "3": "stop", "4": None, "5": "agent:trail-1", "6": "pin5"}
    v = s.put("device:dev-1", {"buttonMap": m}, "agent:operator")["values"]["buttonMap"]["value"]
    assert v["pv"] == 2
    assert v["devices"]["00000000-0000-0000-0000-0000000B0771"]["buttons"]["ptt"]["presses"] == {
        "2": "swap", "3": "stop", "4": None, "5": "agent:trail-1"}  # 6 = pin5 is the default
    for bad in ({"1": "stop"}, {"11": "stop"}, {"2": "talk"}, {"2": "agent:bad id"}, {"x": "stop"}, ["stop"]):
        m2 = json.loads(json.dumps(SMART_MAP))
        m2["devices"]["00000000-0000-0000-0000-0000000B0771"]["buttons"]["ptt"]["presses"] = bad
        with pytest.raises(SettingError):
            s.put("device:dev-1", {"buttonMap": m2}, "agent:operator")


HIS_MAP = {"target": "screen", "gapMs": 450, "devices": {
    "1A2B3C4D-0000-4000-8000-000000000001": {"name": "PTT-TEST2", "buttons": {
        "ptt": {"press": None, "hold": "talk"}, "ch_up": {"press": "prev", "hold": None}, "ch_down": {"press": "next", "hold": None}}},
    "5E6F7A8B-0000-4000-8000-000000000002": {"name": "PTT-TEST3", "buttons": {"ptt": {"press": None, "hold": "talk"}}}}}


def test_press_defaults_v2_keep_a_map_saved_before(tmp_path):
    """Version 2 of the press defaults: a map saved before (no pv, as an older bridge
    wrote it) keeps double = swap, written out, at startup and as it comes in from a
    page not yet reloaded; a fresh one gets the new defaults; a map already version 2 is left alone."""
    p = tmp_path / "settings.json"
    p.write_text(json.dumps({"device:dev-927f": {"buttonMap": {"value": HIS_MAP, "updated": 1795114156051, "by": "dev-927f"}}}))
    s = st.SettingsStore(p)
    assert s.migrate_press_defaults() == ["device:dev-927f"]
    v = s.value("buttonMap", "device:dev-927f")
    assert v["pv"] == 2
    for did in HIS_MAP["devices"]:
        assert v["devices"][did]["buttons"]["ptt"]["presses"] == {"2": "swap"}
    assert "presses" not in v["devices"]["1A2B3C4D-0000-4000-8000-000000000001"]["buttons"]["ch_up"]
    assert s.migrate_press_defaults() == [], "once"
    # A page not yet reloaded saves its version 1 map: still swap.
    r = s.put("device:dev-2", {"buttonMap": HIS_MAP}, "dev-2")["values"]["buttonMap"]["value"]
    assert r["pv"] == 2 and r["devices"]["5E6F7A8B-0000-4000-8000-000000000002"]["buttons"]["ptt"]["presses"] == {"2": "swap"}
    # Version 1 with "2": "pin1" chosen by hand: pin1 (now the default, not stored).
    m = json.loads(json.dumps(HIS_MAP))
    m["devices"]["5E6F7A8B-0000-4000-8000-000000000002"]["buttons"]["ptt"]["presses"] = {"2": "pin1"}
    r = s.put("device:dev-3", {"buttonMap": m}, "dev-3")["values"]["buttonMap"]["value"]
    assert "presses" not in r["devices"]["5E6F7A8B-0000-4000-8000-000000000002"]["buttons"]["ptt"]
    # A version 2 map (a fresh install, or the owner picked the new default later): nothing added.
    m = json.loads(json.dumps(HIS_MAP))
    m["pv"] = 2
    r = s.put("device:dev-4", {"buttonMap": m}, "dev-4")["values"]["buttonMap"]["value"]
    assert "presses" not in r["devices"]["5E6F7A8B-0000-4000-8000-000000000002"]["buttons"]["ptt"]


def test_button_map_side_keys(tmp_path):
    """Side keys: every count from 2 up is nothing by default (not stored), any press
    action may go there; the speed steps go on a press or a hold."""
    assert st.default_press(2, "side") is None and st.default_press(3, "side") is None
    acts = {a["id"]: a for a in st.SCHEMA["buttonMap"]["actions"]}
    assert acts["speedUp"]["press"] and acts["speedUp"]["hold"] and acts["speedDown"]["hold"]
    s = store(tmp_path)
    m = json.loads(json.dumps(SMART_MAP))
    left = m["devices"]["00000000-0000-0000-0000-0000000B0771"]["buttons"]["ch_up"]
    left["hold"] = "speedDown"
    left["presses"] = {"2": "stop", "3": None, "4": "swap"}
    v = s.put("device:dev-1", {"buttonMap": m}, "agent:operator")["values"]["buttonMap"]["value"]
    got = v["devices"]["00000000-0000-0000-0000-0000000B0771"]["buttons"]["ch_up"]
    assert got["hold"] == "speedDown" and got["presses"] == {"2": "stop", "4": "swap"}  # 3 = nothing is the default


# --- over HTTP -------------------------------------------------------------------------------

def test_http_round_trip(client):  # noqa: F811
    c, m = client
    assert c.get("/api/settings").json()["scopes"] == {}
    r = c.put("/api/settings", json={"scope": "global", "values": {"wakeSilenceSec": 30, "showTest": True},
                                     "by": "agent:operator"})
    assert r.status_code == 200 and r.json()["changed"] == ["wakeSilenceSec", "showTest"]
    got = c.get("/api/settings").json()
    assert got["scopes"]["global"]["wakeSilenceSec"]["value"] == 30 and got["scopes"]["global"]["showTest"]["by"] == "agent:operator"
    assert "Cache-Control" in c.get("/api/settings").headers
    r = c.put("/api/settings", json={"scope": "device:dev-1", "values": {"sttMode": "apple"}, "device": "dev-1"})
    assert r.json()["values"]["sttMode"]["by"] == "dev-1"
    r = c.put("/api/settings", json={"scope": "global", "values": {"bleAllow": ["x"]}, "by": "agent:x"})
    assert r.status_code == 403 and r.json()["code"] == "safety" and r.json()["detail"]
    r = c.put("/api/settings", json={"scope": "global", "values": {"rosterSort": "nope"}})
    assert r.status_code == 400 and r.json()["code"] == "bad_value"
    lines = [json.loads(x) for x in (m.config_dir / "settings_log.jsonl").read_text().splitlines()]
    assert [(x["key"], x["by"]) for x in lines] == [("wakeSilenceSec", "agent:operator"), ("showTest", "agent:operator"),
                                                    ("sttMode", "dev-1")]
    assert (m.config_dir / "settings.json").exists()


def test_the_name_pause_is_a_tidy_tenth():
    """wakeNamePauseSec: the silence after "Hey <name>" before the agent says its name."""
    assert st.check_value("wakeNamePauseSec", 0.74) == 0.7
    assert st.check_value("wakeNamePauseSec", 1) == 1
    with pytest.raises(SettingError):
        st.check_value("wakeNamePauseSec", 0.2)


def test_audio_lock_music_is_gone_and_a_saved_one_comes_up_as_call(tmp_path):
    """Music and musicSolo (the iPhone's own mic) are no longer offered; a device that
    saved one comes up as call, once; call, callSolo and callPlain stay."""
    assert st.SCHEMA["audioLock"]["values"] == ["call", "callPlain", "callSolo"]
    assert "musicSolo" not in st.SCHEMA["audioLock"]["label"] and "music:" not in st.SCHEMA["audioLock"]["label"]
    for bad in ("music", "musicSolo"):
        with pytest.raises(SettingError):
            st.check_value("audioLock", bad)
    p = tmp_path / "settings.json"
    p.write_text(json.dumps({
        "device:a": {"audioLock": {"value": "music", "updated": 1, "by": "a"}},
        "device:b": {"audioLock": {"value": "musicSolo", "updated": 1, "by": "b"}},
        "device:c": {"audioLock": {"value": "callPlain", "updated": 1, "by": "c"}}}))
    s = st.SettingsStore(p)
    assert sorted(s.migrate_audio_lock()) == ["device:a", "device:b"]
    assert s.value("audioLock", "device:a") == "call"
    assert s.value("audioLock", "device:b") == "call"
    assert s.value("audioLock", "device:c") == "callPlain"
    assert s.migrate_audio_lock() == [], "once"


# --- the iPhone shell's own settings (Connection screen, keep awake; link.js applies them) ------

UP = {"switch": True, "enabled": True, "mode": "auto", "state": "direct", "route": "tailscale", "tailscale": True,
      "line": "Tailscale", "macs": [{"id": "m1", "name": "Mac"}], "keepAwake": True, "type": "link", "junk": "x"}


def test_native_report_is_kept_and_taken_as_the_phone_s_values(tmp_path):
    c = Clock()
    s = store(tmp_path, c)
    out = s.report_native("dev-p", UP)
    assert out["pending"] == {} and set(out["changed"]) == {"linkStatus", "linkEnabled", "linkMode", "keepAwake"}
    d = s.get()["scopes"]["device:dev-p"]
    assert d["linkMode"]["value"] == "auto" and d["linkEnabled"]["value"] is True and d["linkMode"]["by"] == "dev-p"
    rep = d["linkStatus"]["value"]
    assert rep["macs"] == [{"id": "m1", "name": "Mac"}] and rep["at"] == 1_000_000_000 and "junk" not in rep and "type" not in rep
    assert not (tmp_path / "settings_log.jsonl").exists()  # the first report is no change of the owner's
    # the owner changes the route on the phone: taken, and logged as theirs
    c.t += 1
    out = s.report_native("dev-p", {**UP, "mode": "tailscale"})
    assert out["changed"] == ["linkStatus", "linkMode"] and s.value("linkMode", "device:dev-p") == "tailscale"
    assert log_lines(tmp_path)[-1]["note"] == "changed on the phone" and log_lines(tmp_path)[-1]["by"] == "dev-p"
    with pytest.raises(SettingError) as e:
        s.report_native("dev-p", {"nothing": 1})
    assert e.value.code == "bad_value"
    with pytest.raises(SettingError):
        s.report_native("../x", UP)


def test_agent_change_is_pending_then_applied(tmp_path):
    c = Clock()
    s = store(tmp_path, c)
    s.report_native("dev-p", UP)
    out = s.put("device:dev-p", {"linkMode": "link"}, "agent:operator")
    e = out["values"]["linkMode"]
    assert e["pending"] is True and e["value"] == "link" and e["by"] == "agent:operator"
    assert log_lines(tmp_path)[-1] == {"ts": 1_000_000.0, "scope": "device:dev-p", "key": "linkMode", "old": "auto",
                                       "new": "link", "by": "agent:operator"}
    # the phone reports before applying: still pending, and the answer says what to apply
    c.t += 1
    assert s.report_native("dev-p", UP)["pending"] == {"linkMode": "link"}
    # applied on the phone
    out = s.report_native("dev-p", {**UP, "mode": "link", "route": "link"})
    e = out["values"]["linkMode"]
    assert out["pending"] == {} and "pending" not in e and e["applied"] and e["by"] == "agent:operator"
    assert "applied on the phone" in log_lines(tmp_path)[-1]["note"]
    # the page's own push of its value is not pending and not checked
    out = s.put("device:dev-p", {"linkMode": "auto"}, "dev-p", from_device=True)
    assert "pending" not in out["values"]["linkMode"]


def test_phone_refusal_reverts_with_the_error(tmp_path):
    c = Clock()
    s = store(tmp_path, c)
    s.report_native("dev-p", UP)
    s.put("device:dev-p", {"keepAwake": False}, "agent:op")
    c.t += 1
    out = s.report_native("dev-p", UP, {"keepAwake": {"ok": False, "error": "This iPhone build cannot set it."}})
    e = out["values"]["keepAwake"]
    assert e["value"] is True and e["error"].startswith("This iPhone") and e["refused"] == {"value": False, "by": "agent:op"}
    assert out["pending"] == {} and "not applied on the phone" in log_lines(tmp_path)[-1]["note"]


def test_unsafe_route_changes_are_refused(tmp_path):
    c = Clock()
    s = store(tmp_path, c)
    # nothing reported yet: no Connection change at all
    with pytest.raises(SettingError) as e:
        s.put("device:dev-p", {"linkMode": "link"}, "agent:op")
    assert e.value.status == 409 and e.value.code == "unsafe" and "not reported" in e.value.message
    assert not (tmp_path / "settings.json").exists()
    # no paired Mac: link only refused, auto is fine
    s.report_native("dev-p", {**UP, "macs": []})
    with pytest.raises(SettingError) as e:
        s.put("device:dev-p", {"linkMode": "link"}, "agent:op")
    assert "paired Mac" in e.value.message
    # paired, but the link is down or the report is stale
    s.report_native("dev-p", {**UP, "state": "down"})
    with pytest.raises(SettingError) as e:
        s.put("device:dev-p", {"linkMode": "link"}, "agent:op")
    assert "no fallback" in e.value.message
    s.report_native("dev-p", UP)
    c.t += st.LINK_FRESH_SEC + 1
    with pytest.raises(SettingError):
        s.put("device:dev-p", {"linkMode": "link"}, "agent:op")
    # fresh and connected: allowed (pending)
    s.report_native("dev-p", UP)
    assert s.put("device:dev-p", {"linkMode": "link"}, "agent:op")["values"]["linkMode"]["pending"]
    # Tailscale not answering: the switch off and Tailscale only are refused, auto stays allowed
    s2 = store(tmp_path / "b", c)
    s2.report_native("dev-p", {**UP, "tailscale": False, "mode": "link", "route": "link"})
    for k, v in (("linkEnabled", False), ("linkMode", "tailscale")):
        with pytest.raises(SettingError) as e:
            s2.put("device:dev-p", {k: v}, "agent:op")
        assert "Tailscale not answering" in e.value.message, k
    assert s2.put("device:dev-p", {"linkMode": "auto"}, "agent:op")["changed"] == ["linkMode"]
    # the switch on while the route is link only follows the link only rule
    s3 = store(tmp_path / "c", c)
    s3.report_native("dev-p", {**UP, "switch": False, "enabled": False, "mode": "link", "state": "off"})
    with pytest.raises(SettingError):
        s3.put("device:dev-p", {"linkEnabled": True}, "agent:op")
    # a build without the shell method does not report keepAwake: refused, not left pending forever
    s4 = store(tmp_path / "d", c)
    s4.report_native("dev-p", {k: v for k, v in UP.items() if k != "keepAwake"})
    with pytest.raises(SettingError) as e:
        s4.put("device:dev-p", {"keepAwake": False}, "agent:op")
    assert "newer iPhone build" in e.value.message


def test_link_status_and_pairing_stay_read_only(tmp_path):
    s = store(tmp_path)
    s.report_native("dev-p", UP)
    for by, dev in (("agent:op", False), ("dev-p", True)):
        with pytest.raises(SettingError) as e:
            s.put("device:dev-p", {"linkStatus": {"macs": []}}, by, from_device=dev)
        assert e.value.status == 403 and e.value.code == "read_only" and "Pairing" in e.value.message
    for k in ("linkPair", "pairedMacs", "linkRemove"):  # not keys at all; the pairing ones are safety gates
        with pytest.raises(SettingError):
            s.put("device:dev-p", {k: []}, "agent:op")
    assert s.get()["scopes"]["device:dev-p"]["linkStatus"]["value"]["macs"] == [{"id": "m1", "name": "Mac"}]


def test_the_refusal_rule_matches_the_page():
    js = (WEB / "link.js").read_text()
    assert "no fallback" in js and "paired Mac" in js and "Tailscale is not answering" in js
    for k in st.NATIVE_KEYS:
        assert f"  {k}: (st) => st?." in js, k


def test_native_http_round_trip(client):  # noqa: F811
    c, m = client
    r = c.put("/api/settings", json={"scope": "device:dev-p", "values": {"linkMode": "link"}, "by": "agent:op"})
    assert r.status_code == 409 and r.json()["code"] == "unsafe"
    r = c.put("/api/settings/native", json={"device": "dev-p", "status": UP})
    assert r.status_code == 200 and r.json()["pending"] == {}
    r = c.put("/api/settings", json={"scope": "device:dev-p", "values": {"linkMode": "link"}, "by": "agent:op"})
    assert r.status_code == 200 and r.json()["values"]["linkMode"]["pending"] is True
    # the page's own push (device, no by) is its truth: not pending
    r = c.put("/api/settings", json={"scope": "device:dev-p", "values": {"keepAwake": False}, "device": "dev-p"})
    assert "pending" not in r.json()["values"]["keepAwake"]
    r = c.put("/api/settings/native", json={"device": "dev-p", "status": {**UP, "mode": "link"}})
    assert r.json()["pending"] == {} and r.json()["values"]["linkMode"]["applied"]
    r = c.put("/api/settings", json={"scope": "device:dev-p", "values": {"linkStatus": {}}, "by": "agent:op"})
    assert r.status_code == 403 and r.json()["code"] == "read_only"
    assert c.put("/api/settings/native", json={"device": "dev-p", "status": {}}).status_code == 400
