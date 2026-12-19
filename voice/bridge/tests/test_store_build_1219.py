"""Store-only switches in voice/ios/scripts/patch-native.py (App Store prep, 2026-12-19).

patch-native.py runs in a copy of the iOS tree, once as his own build and once with AO_STORE_BUILD=1.
His build must come out exactly as before; the store build drops Push to Talk, its entitlements,
the test switches and iPad, defaults keep-awake off and names Claude in the location strings.
"""

import json
import os
import plistlib
import shutil
import subprocess
import sys
from pathlib import Path

IOS = Path(__file__).resolve().parents[2] / "ios"
FILES = [
    "scripts/patch-native.py",
    "capacitor.config.json",
    "native/App/App/Info.plist",
    "native/App/App/App.entitlements",
    "native/App/App.xcodeproj/project.pbxproj",
    "watch/Info.plist",
]


def _run(tmp: Path, store: bool, site: dict | None = None) -> Path:
    ios = tmp / ("store" if store else "own") / "voice" / "ios"
    for f in FILES:
        (ios / f).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(IOS / f, ios / f)
    if site is not None:
        (ios.parent / "config").mkdir(parents=True, exist_ok=True)
        (ios.parent / "config" / "site.json").write_text(json.dumps(site))
    env = {k: v for k, v in os.environ.items() if k not in ("AO_STORE_BUILD", "AO_NO_BRIDGE_URL")}
    if store:
        env["AO_STORE_BUILD"] = "1"
    subprocess.run([sys.executable, "-I", str(ios / "scripts/patch-native.py"), "--no-icon"],
                   env=env, check=True, capture_output=True)
    return ios


def _plist(p: Path) -> dict:
    return plistlib.loads(p.read_bytes())


def _settings(ios: Path) -> list:
    return _plist(ios / "native/App/App/Settings.bundle/Root.plist")["PreferenceSpecifiers"]


def test_own_build_keeps_push_to_talk_keep_awake_and_ipad(tmp_path):
    ios = _run(tmp_path, store=False)
    info = _plist(ios / "native/App/App/Info.plist")
    assert info["UIBackgroundModes"] == ["audio", "push-to-talk", "bluetooth-central"]
    assert "AOStoreBuild" not in info
    assert "tells only your own Mac" in info["NSLocationAlwaysAndWhenInUseUsageDescription"]
    assert (ios / "native/App/App/App.entitlements").read_bytes() == (IOS / "native/App/App/App.entitlements").read_bytes()
    ent = _plist(ios / "native/App/App/App.entitlements")
    assert ent == {"aps-environment": "development", "com.apple.developer.push-to-talk": True}
    assert "AOStoreBuild" not in _plist(ios / "watch/Info.plist")
    keys = {s.get("Key"): s for s in _settings(ios)}
    assert keys["keep_awake"]["DefaultValue"] is True
    assert "lock_probe" in keys and keys["outside_capture"]["Values"] == ["always", "ptt"]
    pbx = (ios / "native/App/App.xcodeproj/project.pbxproj").read_text()
    assert 'TARGETED_DEVICE_FAMILY = "1,2";' in pbx and "TARGETED_DEVICE_FAMILY = 1;" not in pbx
    assert "StoreRulesPure.swift in Sources" in pbx


def test_store_build_switches_off(tmp_path):
    ios = _run(tmp_path, store=True)
    info = _plist(ios / "native/App/App/Info.plist")
    assert info["AOStoreBuild"] is True
    assert info["UIBackgroundModes"] == ["audio", "bluetooth-central"]
    # No location in a store copy 1.0 (store gaps, 2026-12-19): both strings are gone.
    assert not [k for k in info if k.startswith("NSLocation")]
    assert _plist(ios / "native/App/App/App.entitlements") == {}
    assert _plist(ios / "watch/Info.plist")["AOStoreBuild"] is True
    keys = {s.get("Key"): s for s in _settings(ios)}
    assert keys["keep_awake"]["DefaultValue"] is False
    assert "lock_probe" not in keys and "outside_capture" not in keys
    pbx = (ios / "native/App/App.xcodeproj/project.pbxproj").read_text()
    assert 'TARGETED_DEVICE_FAMILY = "1,2";' not in pbx and "TARGETED_DEVICE_FAMILY = 1;" in pbx
    assert "TARGETED_DEVICE_FAMILY = 4;" in pbx  # the watch is left alone


def test_own_build_after_store_build_is_restored(tmp_path):
    ios = _run(tmp_path, store=True)
    env = {k: v for k, v in os.environ.items() if k != "AO_STORE_BUILD"}
    subprocess.run([sys.executable, "-I", str(ios / "scripts/patch-native.py"), "--no-icon"],
                   env=env, check=True, capture_output=True)
    assert _plist(ios / "native/App/App/App.entitlements") == _plist(IOS / "native/App/App/App.entitlements")
    assert "AOStoreBuild" not in _plist(ios / "watch/Info.plist")
    assert "push-to-talk" in _plist(ios / "native/App/App/Info.plist")["UIBackgroundModes"]
    pbx = (ios / "native/App/App.xcodeproj/project.pbxproj").read_text()
    assert "TARGETED_DEVICE_FAMILY = 1;" not in pbx


def test_store_site_comes_from_site_json_only_in_a_store_build(tmp_path):
    # The store pages' address is never in the source (mirror-fix, 2026-12-19): site.json fills
    # Info.plist AOStoreSite for a store copy; his own build and a copy without it get none.
    site = {"ios": {"store_site": "https://example.com/app/"}}
    assert _plist(_run(tmp_path / "a", store=True, site=site) / "native/App/App/Info.plist")["AOStoreSite"] == \
        "https://example.com/app"
    assert "AOStoreSite" not in _plist(_run(tmp_path / "b", store=False, site=site) / "native/App/App/Info.plist")
    assert "AOStoreSite" not in _plist(_run(tmp_path / "c", store=True) / "native/App/App/Info.plist")
    bad = {"ios": {"store_site": "http://example.com/app"}}
    assert "AOStoreSite" not in _plist(_run(tmp_path / "d", store=True, site=bad) / "native/App/App/Info.plist")
