"""Store gaps (2026-12-19): a store copy's purpose strings for the mic, speech and Bluetooth say
what that copy does (review-notes.md proposals); his own copy keeps today's text. Runs
patch-native.py in a temp copy of the iOS tree, like test_store_build_1219.py."""
from tests.test_store_build_1219 import _plist, _run


def test_store_purpose_strings(tmp_path):
    info = _plist(_run(tmp_path, store=True) / "native/App/App/Info.plist")
    mic = info["NSMicrophoneUsageDescription"]
    assert "With the app closed it listens only if you turn that on" in mic
    assert "Claude" in mic and "two seconds" in mic
    assert info["NSBluetoothAlwaysUsageDescription"] == "Agent Operator uses Bluetooth for the talk buttons you pair."
    assert "only the words go to your Mac" in info["NSSpeechRecognitionUsageDescription"]
    for k, v in info.items():
        if k.endswith("UsageDescription"):
            assert "—" not in v, k


def test_store_has_no_location(tmp_path):
    ios = _run(tmp_path, store=True)
    info = _plist(ios / "native/App/App/Info.plist")
    assert not [k for k in info if k.startswith("NSLocation")]
    assert "location" not in info["UIBackgroundModes"]
    ent = _plist(ios / "native/App/App/App.entitlements")
    assert not [k for k in ent if "location" in k.lower()]


def test_own_purpose_strings_unchanged(tmp_path):
    info = _plist(_run(tmp_path, store=False) / "native/App/App/Info.plist")
    assert info["NSMicrophoneUsageDescription"].startswith("Agent Operator listens while hands-free is on")
    assert "Bluetooth lab" in info["NSBluetoothAlwaysUsageDescription"]
    assert info["NSSpeechRecognitionUsageDescription"].startswith("Agent Operator can turn what you say")
    assert "tells only your own Mac" in info["NSLocationAlwaysAndWhenInUseUsageDescription"]
    assert "NSLocationWhenInUseUsageDescription" in info
