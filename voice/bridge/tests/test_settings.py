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
    assert s.get()["schema"]["rosterSort"]["values"][0] == "mine"  # Recent, the default since Dec 17 (V-180)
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
def test_safety_keys_are_never_settable(tmp_path, key, monkeypatch):
    monkeypatch.setitem(st.site.SITE, "owner_name", "Casey")  # the refusal names this install's owner
    s = store(tmp_path)
    for scope in ("global", "device:d1", "session:s1"):
        with pytest.raises(SettingError) as e:
            s.put(scope, {key: True}, "agent:op")
        assert e.value.code == "safety" and e.value.status == 403 and "only Casey changes it" in e.value.message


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
    assert f'DEFAULT_USER_NAME = "{st.NEUTRAL_USER_NAME}"' in wake
    assert st.SCHEMA["userName"]["default"] in (st.OWNER_NAME, st.NEUTRAL_USER_NAME)
    pause = re.search(r"export const WAKE_PAUSE = \{ defaultSec: ([\d.]+), minSec: ([\d.]+), maxSec: ([\d.]+)", wake)
    spec = st.SCHEMA["wakeNamePauseSec"]
    assert pause and [float(x) for x in pause.groups()] == [spec["default"], spec["min"], spec["max"]]
    app = (WEB / "app.js").read_text()
    for key in st.SCHEMA:
        if st.SCHEMA[key]["scope"] == "session":
            assert f"prefs.get(`{key}.${{" in app, key
        elif key == "backOnlineSay":  # read through catchup.js backOnlineSayOn, same default
            catchup = (WEB / "catchup.js").read_text()
            assert 'prefs.get("backOnlineSay", BACK_ONLINE_SAY_DEFAULT)' in catchup and "backOnlineSayOn(prefs)" in app
            assert f"BACK_ONLINE_SAY_DEFAULT = {json.dumps(st.SCHEMA[key]['default'])}" in catchup
        elif key == "developerMode":  # read through devmode.js devModeOn, same default
            devmode = (WEB / "devmode.js").read_text()
            assert "prefs?.get?.(SETTING, false) === true" in devmode and "devModeOn(prefs)" in app
            assert st.SCHEMA[key]["default"] is False
        elif key == "demoTouches":  # read through demotouch.js DEMO_PREF, same default
            assert 'DEMO_PREF = "demoTouches"' in (WEB / "demotouch.js").read_text()
            assert "prefs.get(DEMO_PREF, false) === true" in app and st.SCHEMA[key]["default"] is False
        elif key in ("blockCard", "blockCardSkip"):  # the block cards (Dec 18): read through blockcard.js SETTING / SKIP_SETTING
            block = (WEB / "blockcard.js").read_text()
            if key == "blockCard":
                assert 'SETTING = "blockCard"' in block and "prefs.get(BLOCK_CARD_SETTING, true) !== false" in app
                assert st.SCHEMA[key]["default"] is True
            else:
                assert 'SKIP_SETTING = "blockCardSkip"' in block and "prefs.get(BLOCK_SKIP_SETTING, BLOCK_SKIP_DEFAULT)" in app
                assert f"SKIP_DEFAULT = {json.dumps(st.SCHEMA[key]['default'])}" in block
        elif key.startswith("flow") and key != "flowDefault":  # Flow's tuning (Dec 17): flow.js tuning, through app.js flowTune
            assert f"{key}:" in (WEB / "flow.js").read_text() and "flowTuning((k) => prefs.get(k))" in app, key
        elif key == "viewReturnSec":  # its slider left Settings (Dec 12): read by viewfollow.js RETURN_KEY
            assert 'RETURN_KEY = "viewReturnSec"' in (WEB / "viewfollow.js").read_text()
        elif key == "shareSeenStateWithAgents":  # its switch left Settings (Dec 12): read by the bridge
            assert 'SHARE_KEY = "shareSeenStateWithAgents"' in (WEB.parent / "bridge" / "app" / "receipts.py").read_text()
        elif key == "bleLabDevice":  # the pinned lab phone (B-070): read by the bridge, set by blelab.js
            assert 'value("bleLabDevice")' in (WEB.parent / "bridge" / "app" / "main.py").read_text()
            assert '"bleLabDevice"' in (WEB / "blelab.js").read_text()
        elif key in ("grokVoiceIn", "grokVoiceOut"):  # Grok voice pipe devices (F-182): read by the bridge only
            assert f'"{key}"' in (WEB.parent / "bridge" / "app" / "grokpipe.py").read_text(), key
        elif key in ("grokFleetView", "grokPrivateAgents"):  # Grok fleet view (F-183): read by fleet/grokview.py only
            assert f'"{key}"' in (WEB.parents[1] / "fleet" / "grokview.py").read_text(), key
        elif st.SCHEMA[key].get("retired"):  # no effect any more (roundListWeave, Dec 9): never read
            assert f'prefs.get("{key}"' not in app, key
        elif st.SCHEMA[key].get("bridge"):  # read by the bridge only (longAckIsNews, Dec 10: quietmode.py)
            assert f'"{key}"' in (WEB.parent / "bridge" / "app" / "quietmode.py").read_text(), key
        elif st.SCHEMA[key].get("fleet"):  # read by the fleet only (somedayReview, Dec 12: reviewlists.py)
            fleet_src = "".join((WEB.parents[1] / "fleet" / n).read_text() for n in ("reviewlists.py", "fleet.py"))
            assert f'"{key}"' in fleet_src, key
        elif key not in ("sttMode", "buttonMap") and not st.SCHEMA[key].get("native"):  # native: link.js
            assert f'prefs.get("{key}"' in app, key
    assert 'const KEY = "fleetvoice.buttonMap"' in (WEB / "buttonmap.js").read_text()
    assert 'buttonMap: "device"' in (WEB / "settings.js").read_text()


def test_notice_order_matches_the_page():
    """noticeOrder (Casey, Dec 6, 11:30 PM; Dec 17: line by default), the page's choices and default."""
    js = (WEB / "noticeorder.js").read_text()
    spec = st.SCHEMA["noticeOrder"]
    assert spec["scope"] == "global" and spec["default"] == "line"
    assert json.loads(re.search(r"export const ORDERS = (\[.*?\]);", js).group(1)) == spec["values"]
    assert f'export const ORDER_DEFAULT = "{spec["default"]}"' in js
    assert 'noticeOrder: "global"' in (WEB / "settings.js").read_text()
    assert st.check_value("noticeOrder", "priority") == "priority"
    with pytest.raises(SettingError):
        st.check_value("noticeOrder", "newest")


# --- the Bluetooth button map (checked against voice/web/buttonactions.js) --------------------

SMART_MAP = {"target": "screen", "gapMs": 450, "devices": {"00000000-0000-0000-0000-0000000B0771": {
    "name": "PTT-M1A2B", "buttons": {"ptt": {"press": None, "hold": "talk"}, "ch_up": {"press": "cancel", "hold": None},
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
    """A talk button's quick presses (2026-11-19): double = the next agent by default (Dec 17);
    each count may be any press action, one agent, or nothing; a default is not stored."""
    assert st.default_press(2) == "nextUrgent" and st.default_press(3) == "pin2" and st.default_press(10) == "pin9"
    assert st.default_press(11) is None
    acts = {a["id"]: a for a in st.SCHEMA["buttonMap"]["actions"]}
    assert acts["swap"]["press"] is True and acts["swap"]["label"] == "Swap to the previous agent"
    assert st.SCHEMA["buttonMap"]["presses"]["defaults"]["2"] == "nextUrgent"
    s = store(tmp_path)
    m = json.loads(json.dumps(SMART_MAP))
    m["pv"] = 2
    ptt = m["devices"]["00000000-0000-0000-0000-0000000B0771"]["buttons"]["ptt"]
    ptt["presses"] = {"2": "swap", "3": "stop", "4": None, "5": "agent:flow-1", "6": "pin5"}
    v = s.put("device:dev-1", {"buttonMap": m}, "agent:operator")["values"]["buttonMap"]["value"]
    assert v["pv"] == 2
    assert v["devices"]["00000000-0000-0000-0000-0000000B0771"]["buttons"]["ptt"]["presses"] == {
        "2": "swap", "3": "stop", "4": None, "5": "agent:flow-1"}  # 6 = pin5 is the default
    for bad in ({"1": "talk"}, {"11": "stop"}, {"2": "talk"}, {"2": "agent:bad id"}, {"x": "stop"}, ["stop"]):
        m2 = json.loads(json.dumps(SMART_MAP))
        m2["devices"]["00000000-0000-0000-0000-0000000B0771"]["buttons"]["ptt"]["presses"] = bad
        with pytest.raises(SettingError):
            s.put("device:dev-1", {"buttonMap": m2}, "agent:operator")


def test_talk_button_single_press_is_settable(tmp_path):
    """B-022 (Casey, Dec 5): a talk
    button's "1" is stored as chosen (Nothing included); "default" is the built-in rule (not
    stored); a side button has no "1" count (its single press is its press slot)."""
    s = store(tmp_path)
    did = "00000000-0000-0000-0000-0000000B0771"

    def put(presses, key="ptt"):
        m = json.loads(json.dumps(SMART_MAP))
        m["pv"] = 2
        m["devices"][did]["buttons"][key]["presses"] = presses
        return s.put("device:dev-1", {"buttonMap": m}, "agent:operator")["values"]["buttonMap"]["value"]["devices"][did]["buttons"][key]

    assert put({"1": "swap"})["presses"] == {"1": "swap"}
    assert put({"1": None})["presses"] == {"1": None}  # Nothing: kept (the default is not Nothing)
    assert put({"1": "agent:flow-1", "2": "stop"})["presses"] == {"1": "agent:flow-1", "2": "stop"}
    assert "presses" not in put({"1": "default"})
    side = next(k for k, b in SMART_MAP["devices"][did]["buttons"].items() if b.get("hold") not in st.TALK_HOLDS)
    with pytest.raises(SettingError):
        put({"1": "stop"}, key=side)


HIS_MAP = {"target": "screen", "gapMs": 450, "devices": {
    "B4FAFAE4-0000-238F-F7B1-5F2C96C5C2AF": {"name": "PTT-MA28", "buttons": {
        "ptt": {"press": None, "hold": "talk"}, "ch_up": {"press": "prev", "hold": None}, "ch_down": {"press": "next", "hold": None}}},
    "C1DF4286-0000-7B3F-E4BC-2E7EE1412EE1": {"name": "PTT-Z", "buttons": {"ptt": {"press": None, "hold": "talk"}}}}}


def test_press_defaults_v2_keep_a_map_saved_before(tmp_path):
    """Version 2 of the press defaults (2026-11-19 evening): a map saved before (no pv, his own
    from the live bridge) keeps double = swap, written out, at startup and as it comes in from a
    page not yet reloaded; a fresh one gets the new defaults; a map already version 2 is left alone."""
    p = tmp_path / "settings.json"
    p.write_text(json.dumps({"device:dev-927f": {"buttonMap": {"value": HIS_MAP, "updated": 1795114156051, "by": "dev-927f"}}}))
    s = st.SettingsStore(p)
    assert s.migrate_press_defaults() == ["device:dev-927f"]
    v = s.value("buttonMap", "device:dev-927f")
    assert v["pv"] == 2
    for did in HIS_MAP["devices"]:
        assert v["devices"][did]["buttons"]["ptt"]["presses"] == {"2": "swap"}
    assert "presses" not in v["devices"]["B4FAFAE4-0000-238F-F7B1-5F2C96C5C2AF"]["buttons"]["ch_up"]
    assert s.migrate_press_defaults() == [], "once"
    # A page not yet reloaded saves its version 1 map: still swap.
    r = s.put("device:dev-2", {"buttonMap": HIS_MAP}, "dev-2")["values"]["buttonMap"]["value"]
    assert r["pv"] == 2 and r["devices"]["C1DF4286-0000-7B3F-E4BC-2E7EE1412EE1"]["buttons"]["ptt"]["presses"] == {"2": "swap"}
    # Version 1 with "2": "pin1" chosen by hand: pin1, kept (the default is the next agent, Dec 17).
    m = json.loads(json.dumps(HIS_MAP))
    m["devices"]["C1DF4286-0000-7B3F-E4BC-2E7EE1412EE1"]["buttons"]["ptt"]["presses"] = {"2": "pin1"}
    r = s.put("device:dev-3", {"buttonMap": m}, "dev-3")["values"]["buttonMap"]["value"]
    assert r["devices"]["C1DF4286-0000-7B3F-E4BC-2E7EE1412EE1"]["buttons"]["ptt"]["presses"] == {"2": "pin1"}
    # A version 2 map (a fresh install, or he picked the new default later): nothing added.
    m = json.loads(json.dumps(HIS_MAP))
    m["pv"] = 2
    r = s.put("device:dev-4", {"buttonMap": m}, "dev-4")["values"]["buttonMap"]["value"]
    assert "presses" not in r["devices"]["C1DF4286-0000-7B3F-E4BC-2E7EE1412EE1"]["buttons"]["ptt"]


def test_button_map_side_keys(tmp_path):
    """Side keys (2026-11-19): every count from 2 up is nothing by default (not stored), any press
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
    first = c.get("/api/settings").json()["scopes"]  # a new install: only its Developer mode decision, off
    assert first == {"global": {"developerMode": {**first["global"]["developerMode"], "value": False, "by": "migration:developer-mode"}}}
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
    assert [(x["key"], x["by"]) for x in lines] == [("developerMode", "migration:developer-mode"), ("wakeSilenceSec", "agent:operator"), ("showTest", "agent:operator"),
                                                    ("sttMode", "dev-1")]
    assert (m.config_dir / "settings.json").exists()


def test_every_number_setting_takes_an_int_a_float_and_refuses_a_bool():
    """Dec 8: a whole step (cuesDb step 1) made round() return an int and int.is_integer() does not
    exist before Python 3.12, so check_value raised and PUT /api/settings answered 500."""
    nums = {k: s for k, s in st.SCHEMA.items() if s["type"] == "number"}
    assert any(isinstance(s.get("step"), int) for s in nums.values())  # the case that broke
    for k, s in nums.items():
        for v in (s["min"], s["max"], s["default"], float(s["min"]), float(s["default"])):
            got = st.check_value(k, v)
            assert got == pytest.approx(v, abs=(s.get("step") or 0) / 2 + 1e-9), (k, v, got)
            assert isinstance(got, int) == (isinstance(v, int) and float(got).is_integer()), (k, v, got)
        for bad in (True, False):
            with pytest.raises(SettingError):
                st.check_value(k, bad)


def test_the_phone_s_device_settings_save(client):  # noqa: F811
    """The phone's own request (web/api.js putSettings, settings.js plan): one PUT per scope with
    every local value the bridge lacks, ints as JSON numbers. On Dec 8 this answered 500."""
    c, m = client
    dev = "dev-927fc226b1bf21a1bfeb9f6f"
    values = {"cuesOn": True, "cuesDb": -24, "listenSound": True, "thinkListenDb": 0,
              "thinkListenNoise": False, "linkLostSec": 10, "pauseSec": 2.5, "slipWindowSec": 0.5,
              "talkMuted": False}
    r = c.put("/api/settings", json={"scope": f"device:{dev}", "values": values, "device": dev})
    assert r.status_code == 200, r.text
    got = c.get("/api/settings").json()["scopes"][f"device:{dev}"]
    assert {k: got[k]["value"] for k in values} == values
    assert type(got["cuesDb"]["value"]) is int and type(got["pauseSec"]["value"]) is float
    r = c.put("/api/settings", json={"scope": f"device:{dev}", "values": {"thinkListenDb": 3.0}, "device": dev})
    assert r.status_code == 200 and c.get("/api/settings").json()["scopes"][f"device:{dev}"]["thinkListenDb"]["value"] == 3


def test_the_name_pause_is_a_tidy_tenth():
    """wakeNamePauseSec (2026-11-12): the silence after "Hey <name>" before the agent says its name."""
    assert st.check_value("wakeNamePauseSec", 0.74) == 0.7
    assert st.check_value("wakeNamePauseSec", 1) == 1
    with pytest.raises(SettingError):
        st.check_value("wakeNamePauseSec", 0.2)


def test_audio_lock_music_is_gone_and_a_saved_one_comes_up_as_call(tmp_path):
    """2026-11-21: music and musicSolo (the iPhone's own mic) are no longer offered; a device that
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


def test_double_press_next_is_off_by_default():
    """
    (his Nov 30 choice, B-053): off for a device that never set it."""
    assert st.SCHEMA["doublePressNext"]["default"] is False
    assert st.SettingsStore(Path("/nonexistent/settings.json")).value("doublePressNext", "device:new") in (False, None)


def test_back_online_is_off_by_default_and_a_saved_on_goes_off_once(tmp_path):
    """
    Off by default; a device saved on before goes off once; on again later stays."""
    assert st.SCHEMA["backOnlineSay"]["default"] is False
    p = tmp_path / "settings.json"
    before, after = st.BACK_ONLINE_OFF_AT - 1000, st.BACK_ONLINE_OFF_AT + 1000
    p.write_text(json.dumps({
        "device:a": {"backOnlineSay": {"value": True, "updated": before, "by": "a"}},
        "device:b": {"backOnlineSay": {"value": False, "updated": before, "by": "b"}},
        "device:c": {"backOnlineSay": {"value": True, "updated": after, "by": "c"}}}))
    s = st.SettingsStore(p, log_path=tmp_path / "log.jsonl")
    assert s.migrate_back_online_off() == ["device:a"]
    assert s.value("backOnlineSay", "device:a") is False
    assert s.value("backOnlineSay", "device:b") is False
    assert s.value("backOnlineSay", "device:c") is True  # turned on after the change: kept
    assert s.migrate_back_online_off() == [], "once"
    assert "migration:back-online-off" in (tmp_path / "log.jsonl").read_text()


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
    assert not (tmp_path / "settings_log.jsonl").exists()  # the first report is no change of his
    # he changes the route on the phone: taken, and logged as his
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


def test_pause_for_nav_setting():
    """2026-12-01: the pause for navigation directions (iPhone NavPause.swift), global, hidden,
    driving by default; driving, always and off only."""
    spec = st.SCHEMA["pauseForNav"]
    assert spec["scope"] == "global" and spec["default"] == "driving"
    assert spec["values"] == ["driving", "always", "off"]
    for v in ("driving", "always", "off"):
        assert st.check_value("pauseForNav", v) == v
    with pytest.raises(SettingError):
        st.check_value("pauseForNav", "sometimes")


def test_thinking_and_listening_volume_round_trip(tmp_path):
    """The loops' own volume and the noisy-place switch (2026-12-08): per device, defaults as
    before (0 dB, off), stepped and bounded like the page's slider (web/loopvolume.js)."""
    s = store(tmp_path)
    assert st.SCHEMA["thinkListenDb"]["scope"] == "device" and st.SCHEMA["thinkListenNoise"]["scope"] == "device"
    assert s.value("thinkListenDb", "device:d1") == 0 and s.value("thinkListenNoise", "device:d1") is False
    out = s.put("device:d1", {"thinkListenDb": 4.4, "thinkListenNoise": True}, "agent:operator")["values"]
    assert out["thinkListenDb"]["value"] == 4 and out["thinkListenNoise"]["value"] is True
    assert s.value("thinkListenDb", "device:d1") == 4 and s.value("thinkListenDb", "device:d2") == 0
    for bad in (-31, 13, "loud"):
        with pytest.raises(SettingError):
            s.put("device:d1", {"thinkListenDb": bad}, "agent:operator")
    with pytest.raises(SettingError):
        s.put("global", {"thinkListenDb": 0}, "agent:operator")
    page = (WEB / "loopvolume.js").read_text()
    assert re.search(r"minDb: -30, maxDb: 12, step: 1, defaultDb: 0", page)
    assert 'thinkListenDb: "device"' in (WEB / "settings.js").read_text()
    assert 'thinkListenNoise: "device"' in (WEB / "settings.js").read_text()


def test_developer_mode_is_off_for_a_new_install_and_written_once(tmp_path):
    """
    A fresh install (no settings, no devices) comes up off, and the decision is kept."""
    assert st.SCHEMA["developerMode"] == {**st.SCHEMA["developerMode"], "scope": "global", "type": "bool", "default": False}
    p = tmp_path / "settings.json"
    s = st.SettingsStore(p, log_path=tmp_path / "log.jsonl")
    assert s.migrate_developer_mode() is False
    assert s.value("developerMode") is False
    s.put("global", {"userName": "Sam"}, "dev-a")  # a setting saved later does not make it "existing"
    assert s.migrate_developer_mode() is None, "once"
    assert s.value("developerMode") is False
    assert "migration:developer-mode" in (tmp_path / "log.jsonl").read_text()


def test_developer_mode_is_on_for_an_install_that_existed(tmp_path):
    """Every install from before this change comes up on, so nothing its owner uses disappears:
    by its settings file, or by a paired device when it has no settings yet. His own choice stands."""
    p = tmp_path / "settings.json"
    p.write_text(json.dumps({"device:a": {"pressSounds": {"value": True, "updated": 5, "by": "a"}}}))
    s = st.SettingsStore(p, log_path=tmp_path / "log.jsonl")
    assert s.migrate_developer_mode() is True
    assert s.value("developerMode") is True
    s.put("global", {"developerMode": False}, "dev-a")
    assert s.migrate_developer_mode() is None
    assert s.value("developerMode") is False, "turning it off later stays off"
    q = tmp_path / "b"
    q.mkdir()
    (q / "devices.json").write_text(json.dumps([{"id": "dev-1"}]))
    s2 = st.SettingsStore(q / "settings.json", log_path=q / "log.jsonl")
    assert s2.migrate_developer_mode() is True, "a paired device with no settings file yet"
    r = tmp_path / "c"
    r.mkdir()
    (r / "devices.json").write_text("[]")
    assert st.SettingsStore(r / "settings.json", log_path=r / "log.jsonl").migrate_developer_mode() is False


def test_developer_mode_is_synced_by_the_page():
    assert "developerMode: \"global\"" in (WEB / "settings.js").read_text()


def test_round_pick_values():
    """The selected agents' Lightning round (Dec 8, H-048): roundPick holds the saved selection."""
    assert st.SCHEMA["roundPick"]["default"] == "first"
    assert st.check_value("roundPick", "only:deskbot@redmac|cnc@greenmac") == "only:deskbot@redmac|cnc@greenmac"
    assert st.check_value("roundPick", "only:") == "only:"
    assert st.check_value("rapidAgent", "pick") == "pick"
    with pytest.raises(SettingError):
        st.check_value("roundPick", "x" * 2001)


def test_scrub_hold_matches_the_page():
    """scrubHoldMs (Casey, 2026-12-10 about 4:00 PM)
    per device, 0 to 600 ms in steps of 50, default 250, the same as web/scrubhold.js
    and the Settings slider; an agent can set it, out of range is refused."""
    spec = st.SCHEMA["scrubHoldMs"]
    assert (spec["scope"], spec["type"], spec["min"], spec["max"], spec["step"], spec["default"]) == ("device", "number", 0, 600, 50, 250)
    js = (WEB / "scrubhold.js").read_text()
    for name, key in [("ARM_MS", "default"), ("HOLD_MIN_MS", "min"), ("HOLD_MAX_MS", "max"), ("HOLD_STEP_MS", "step")]:
        assert re.search(rf"export const {name} = {spec[key]};", js), name
    html = (WEB / "index.html").read_text()
    assert 'id="scrubHoldRange" type="range" min="0" max="600" step="50" value="250"' in html
    assert 'scrubHoldMs: "device"' in (WEB / "settings.js").read_text()
    assert st.check_value("scrubHoldMs", 0) == 0 and st.check_value("scrubHoldMs", 600) == 600
    for bad in (-50, 650, True, "fast"):
        with pytest.raises(SettingError):
            st.check_value("scrubHoldMs", bad)


def test_scrub_buzz_matches_the_page():
    """scrubBuzz (Casey, 2026-12-10)
    per device, light, medium, strong, default strong, as web/scrubhold.js and
    the Settings menu."""
    spec = st.SCHEMA["scrubBuzz"]
    assert (spec["scope"], spec["type"], spec["values"], spec["default"]) == ("device", "enum", ["light", "medium", "strong"], "strong")
    js = (WEB / "scrubhold.js").read_text()
    assert 'export const SCRUB_BUZZ_LEVELS = ["light", "medium", "strong"];' in js
    assert 'export const SCRUB_BUZZ_DEFAULT = "strong";' in js
    html = (WEB / "index.html").read_text()
    menu = re.search(r'<select id="scrubBuzzSel">(.*?)</select>', html).group(1)
    assert sorted(re.findall(r'value="(\w+)"', menu)) == sorted(spec["values"])
    assert 'scrubBuzz: "device"' in (WEB / "settings.js").read_text()
    assert st.check_value("scrubBuzz", "strong") == "strong"
    with pytest.raises(SettingError):
        st.check_value("scrubBuzz", "loud")


def test_demo_mode_is_a_per_device_setting_an_agent_can_set(client):  # noqa: F811
    """Dec 16, 3:35 PM: an agent could not turn demo mode on for his demo (a pref on the device only).
    Now demoTouches is a device setting: set_app_setting(key="demoTouches", value=true, device=...)."""
    assert st.SCHEMA["demoTouches"]["scope"] == "device" and st.SCHEMA["demoTouches"]["default"] is False
    with pytest.raises(SettingError):
        st.check_value("demoTouches", "yes")
    c, m = client
    dev = "dev-demo"
    r = c.put("/api/settings", json={"scope": f"device:{dev}", "values": {"demoTouches": True}, "device": dev})
    assert r.status_code == 200, r.text
    assert c.get("/api/settings").json()["scopes"][f"device:{dev}"]["demoTouches"]["value"] is True


def test_move_back_matches_the_page():
    """moveBackSec (Casey, Dec 18, 2026): moveback.js reads it with the same default, 0 turns it off."""
    js = (WEB / "moveback.js").read_text()
    spec = st.SCHEMA["moveBackSec"]
    assert spec["scope"] == "global" and spec["min"] == 0
    assert f"BACK_DEFAULT_SEC = {spec['default']};" in js
    assert f"BACK_MAX_SEC = {spec['max']};" in js
    assert 'BACK_SETTING = "moveBackSec"' in js
    assert 'moveBackSec: "global"' in (WEB / "settings.js").read_text()
