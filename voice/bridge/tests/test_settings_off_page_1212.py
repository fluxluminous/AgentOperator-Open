"""Settings rows that left the Settings page on Dec 12, 2026, with their settings kept (the owner:
"Yeah, go ahead and delete the switch, but keep the setting something that you can control." and
[the owner's words, omitted]). For each key: still in the bridge SCHEMA with the
same default, still synced by the page (settings.js SYNCED), still read by the code that honours
it, no longer a row in index.html, and settable over PUT /api/settings the way set_app_setting
does it (by "agent:<sender>").
    cd voice/bridge && python -m pytest tests/test_settings_off_page_1212.py -q
"""

import re
from pathlib import Path

import pytest

from app import settings as st

from test_sessions import client  # noqa: F401  (fixture)

WEB = Path(__file__).resolve().parents[2] / "web"
BRIDGE = Path(__file__).resolve().parents[1] / "app"

# key: (scope, default, an allowed non-default value, the row's old control id, (file, text that honours it))
OFF_PAGE = {
    "backOnlineSay": ("device", False, True, "backOnlineToggle", ("web", "catchup.js", 'prefs.get("backOnlineSay", BACK_ONLINE_SAY_DEFAULT)')),
    "wakeSilenceSec": ("global", 20, 30, "wakeSilence", ("web", "app.js", 'prefs.get("wakeSilenceSec", WAKE_CONFIG.defaultSilenceSec)')),
    "wakeNamePauseSec": ("global", 1.0, 1.5, "wakeNamePause", ("web", "app.js", 'prefs.get("wakeNamePauseSec", WAKE_PAUSE.defaultSec)')),
    "viewReturnSec": ("global", 20, 30, "viewReturnRange", ("web", "viewfollow.js", 'RETURN_KEY = "viewReturnSec"')),
    "linkLostSec": ("device", 10, 20, "linkLost", ("web", "app.js", 'prefs.get("linkLostSec", 10)')),
    "speechThreshold": ("device", 0.6, 0.7, "sensRange", ("web", "app.js", 'threshold: prefs.get("speechThreshold", 0.6)')),
    "minSpeechMs": ("device", 400, 500, "minSpeechRange", ("web", "app.js", 'minSpeechMs: prefs.get("minSpeechMs", 400)')),
    "interruptOnSpeak": ("device", False, True, "interruptToggle", ("web", "app.js", 'interruptOnSpeak: prefs.get("interruptOnSpeak", false)')),
    "shareSeenStateWithAgents": ("global", False, True, "seenStateToggle", ("bridge", "receipts.py", 'SHARE_KEY = "shareSeenStateWithAgents"')),
}


def read(where, name):
    return ((WEB if where == "web" else BRIDGE) / name).read_text()


@pytest.mark.parametrize("key", sorted(OFF_PAGE))
def test_kept_in_the_schema_and_synced(key):
    scope, default, _, _, _ = OFF_PAGE[key]
    assert key in st.SCHEMA and st.SCHEMA[key]["scope"] == scope and st.SCHEMA[key]["default"] == default
    synced = read("web", "settings.js")
    assert re.search(rf"^\s*{key}: \"{scope}\",", synced, re.M), key
    assert not st.SCHEMA[key].get("readonly") and not st.SCHEMA[key].get("retired")


@pytest.mark.parametrize("key", sorted(OFF_PAGE))
def test_still_honoured_and_off_the_page(key):
    _, _, _, row_id, (where, name, text) = OFF_PAGE[key]
    assert text in read(where, name), (key, name)
    assert f'id="{row_id}"' not in read("web", "index.html"), row_id
    assert f'$("{row_id}")' not in read("web", "app.js"), row_id


def test_settable_by_an_agent(client):  # noqa: F811  (set_app_setting's PUT, fleet/apptools.py)
    c, _ = client
    for scope_kind in ("global", "device"):
        vals = {k: v[2] for k, v in OFF_PAGE.items() if v[0] == scope_kind}
        scope = "global" if scope_kind == "global" else "device:dev-test"
        r = c.put("/api/settings", json={"scope": scope, "values": vals, "by": "agent:operator"})
        assert r.status_code == 200, r.text
        got = c.get("/api/settings").json()["scopes"][scope]
        for k, v in vals.items():
            assert got[k]["value"] == v and got[k]["by"] == "agent:operator", k


def test_the_hands_free_button_is_in_the_session_menu_only():
    app = read("web", "app.js")
    assert "sheet.appendChild(handsFreeGroup(() => closeControls()));" in app
    assert "handsFreeSettings" not in app and 'id="handsFreeSettings"' not in read("web", "index.html")


def test_the_someday_row_is_wired():
    html = read("web", "index.html")
    row = re.search(r'<select id="somedayReviewSel">(.*?)</select>', html, re.S).group(1)
    assert re.findall(r'value="(\w+)"', row) == st.SCHEMA["somedayReview"]["values"]
    assert 'prefs.set("somedayReview"' in read("web", "app.js")
