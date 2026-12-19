"""The free week and the one-time unlock (App Store prep, 2026-12-19), store copies only.

His own copies must never load StoreKit's plugin or the page module; patch-native.py adds the two
Swift files to the app in both builds (so both compile); the product ids live in one place and the
local StoreKit configuration file matches them. The decision logic is tested in
voice/ios/scripts/test-purchase.sh and voice/web/tests/purchase.test.mjs.
"""

import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

IOS = Path(__file__).resolve().parents[2] / "ios"
APP = IOS / "native/App/App"
WEB = Path(__file__).resolve().parents[2] / "web"
FILES = [
    "scripts/patch-native.py",
    "capacitor.config.json",
    "native/App/App/Info.plist",
    "native/App/App/App.entitlements",
    "native/App/App.xcodeproj/project.pbxproj",
    "watch/Info.plist",
]


def _patched_pbx(tmp: Path, store: bool) -> str:
    ios = tmp / ("store" if store else "own") / "voice" / "ios"
    for f in FILES:
        (ios / f).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(IOS / f, ios / f)
    env = {k: v for k, v in os.environ.items() if k not in ("AO_STORE_BUILD", "AO_NO_BRIDGE_URL")}
    if store:
        env["AO_STORE_BUILD"] = "1"
    subprocess.run([sys.executable, "-I", str(ios / "scripts/patch-native.py"), "--no-icon"],
                   env=env, check=True, capture_output=True)
    return (ios / "native/App/App.xcodeproj/project.pbxproj").read_text()


def test_both_builds_compile_the_purchase_files(tmp_path):
    for store in (False, True):
        pbx = _patched_pbx(tmp_path, store)
        assert pbx.count("StorePurchase.swift in Sources */,") == 1
        assert pbx.count("PurchasePure.swift in Sources */,") == 1


def test_plugin_and_page_module_only_in_a_store_copy():
    shell = (APP / "FleetVoiceShell.swift").read_text()
    m = re.search(r"if ShellSettings\.storeBuild \{\n(.*?)\n        \}", shell, re.S)
    assert m, "the purchase registration sits under the store flag"
    assert "registerPluginInstance(PurchasePlugin())" in m.group(1)
    assert "PurchaseRules.pageScript" in m.group(1)
    assert shell.count("PurchasePlugin()") == 1 and shell.count("PurchaseRules.pageScript") == 1
    js = (WEB / "purchase.js").read_text()
    assert "if (typeof window !== \"undefined\" && window.fvNative?.storeBuild) start();" in js
    # app.js and index.html never load it (his page is unchanged).
    assert "purchase.js" not in (WEB / "app.js").read_text()
    assert "purchase.js" not in (WEB / "index.html").read_text()


def test_product_ids_in_one_place_and_the_storekit_file_matches():
    pure = (APP / "PurchasePure.swift").read_text()
    assert 'static let trialProductID = "trial7"' in pure
    assert 'static let unlockProductID = "unlock"' in pure
    for f in APP.glob("*.swift"):
        if f.name != "PurchasePure.swift":
            assert '"trial7"' not in f.read_text(), f.name
    kit = json.loads((IOS / "native/App/AgentOperator.storekit").read_text())
    prods = {p["productID"]: p for p in kit["products"]}
    assert set(prods) == {"trial7", "unlock"}
    assert all(p["type"] == "NonConsumable" for p in prods.values())
    assert prods["trial7"]["displayPrice"] == "0.0"
    assert prods["trial7"]["localizations"][0]["displayName"] == "7-day Trial"  # Apple 3.1.1 "XX-day Trial"
    assert prods["unlock"]["displayPrice"] == "9.99"
    assert kit["subscriptionGroups"] == []


def test_no_em_dashes():
    for p in (APP / "PurchasePure.swift", APP / "StorePurchase.swift", WEB / "purchase.js",
              IOS / "scripts/test-purchase.sh"):
        assert "—" not in p.read_text(), p.name
