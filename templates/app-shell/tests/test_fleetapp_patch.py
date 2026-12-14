"""Shell template pieces (L-272): the patcher, the launch hooks, quick actions.

Run: scripts/test_fleet.sh templates/app-shell/tests/test_fleetapp_patch.py
The Swift checks compile only Foundation files for macOS (no packages, no network); they are
skipped where swiftc is missing. The page helper's checks run under node.
"""
from __future__ import annotations

import json
import plistlib
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

SHELL = Path(__file__).resolve().parents[1]
REPO = SHELL.parents[1]
sys.path.insert(0, str(SHELL / "tools"))
import fleetapp_patch as fp  # noqa: E402

BASE = SHELL / "base" / "ios" / "App"
EXAMPLE = SHELL / "example" / "FleetApp.json"
TEMPLATE = SHELL / "native" / "App" / "App"


def snapshot(root: Path) -> dict:
    return {str(p.relative_to(root)): p.read_bytes() for p in sorted(root.rglob("*")) if p.is_file()}


@pytest.fixture
def ios(tmp_path):
    """The template's base project (stock Capacitor), with two keys a template may set itself."""
    d = tmp_path / "ios-app"
    shutil.copytree(BASE, d)
    p = d / "App" / "Info.plist"
    i = plistlib.loads(p.read_bytes())
    i["NSCameraUsageDescription"] = "Template camera text."
    i["UIBackgroundModes"] = ["remote-notification"]
    p.write_bytes(plistlib.dumps(i))
    return d


@pytest.fixture
def example(tmp_path):
    d = tmp_path / "example"
    shutil.copytree(SHELL / "example", d)
    return d


def run(ios_dir: Path, cfg: Path) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, str(SHELL / "tools" / "fleetapp_patch.py"), str(ios_dir), str(cfg)],
                          capture_output=True, text=True)


def info(ios_dir):
    return plistlib.loads((ios_dir / "App" / "Info.plist").read_bytes())


def test_patch_adds_template_and_app_parts(ios):
    r = run(ios, EXAMPLE)
    assert r.returncode == 0, r.stderr
    app = ios / "App"
    pbx = (ios / "App.xcodeproj" / "project.pbxproj").read_text()
    for name in ["ExampleSync.swift", "FleetAppHooks.swift", "FleetAppHookList.swift", "QuickActions.swift",
                 "QuickActionsPure.swift", "FleetShellViewController.swift"]:
        assert (app / name).exists(), name
        assert pbx.count(f"{fp.pbx_id('build', name)} /* {name} in Sources */") == 2, name  # build file + Sources phase
        assert pbx.count(f"{fp.pbx_id('ref', name)} /* {name} */") == 3, name  # file ref, group, build file
    for name in ("AppDelegate.swift", "SceneDelegate.swift"):
        assert pbx.count(f"{name} in Sources */,") == 1, f"the stock {name} entry is reused, not doubled"
        assert (app / name).read_bytes() == (TEMPLATE / name).read_bytes()
    assert "[ExampleSync.self]" in (app / "FleetAppHookList.swift").read_text()
    d = info(ios)
    assert d["UIBackgroundModes"] == ["remote-notification", "fetch", "processing"], "lists gain the missing items"
    assert d["BGTaskSchedulerPermittedIdentifiers"] == ["com.example.app.refresh"]
    assert d["NSCameraUsageDescription"] == "Template camera text.", "template keys untouched"
    sc = d["UIApplicationShortcutItems"]
    assert [s["UIApplicationShortcutItemType"] for s in sc] == ["new-photo", "today"]
    assert sc[0]["UIApplicationShortcutItemUserInfo"] == {"route": "#/new?mode=camera"}
    assert sc[0]["UIApplicationShortcutItemIconSymbolName"] == "camera"
    assert sc[1]["UIApplicationShortcutItemSubtitle"] == "Open today's page"
    assert "SceneDelegate" in json.dumps(d["UIApplicationSceneManifest"])
    ent = plistlib.loads((app / "App.entitlements").read_bytes())
    assert ent == {"com.apple.developer.usernotifications.time-sensitive": True}
    assert pbx.count(fp.ENT_SETTING) == 2, "Debug and Release sign with the new entitlements"


def test_patch_is_idempotent(ios):
    assert run(ios, EXAMPLE).returncode == 0
    first = snapshot(ios)
    for _ in range(2):
        r = run(ios, EXAMPLE)
        assert r.returncode == 0, r.stderr
        assert snapshot(ios) == first


def test_a_changed_config_leaves_nothing_stale(ios, example):
    cfg = example / "FleetApp.json"
    assert run(ios, cfg).returncode == 0
    first = snapshot(ios)
    c = json.loads(cfg.read_text())
    c["native"] = {"quick_actions": [{"type": "today", "title": "Today"}]}
    cfg.write_text(json.dumps(c))
    assert run(ios, cfg).returncode == 0
    app = ios / "App"
    pbx = (ios / "App.xcodeproj" / "project.pbxproj").read_text()
    assert not (app / "ExampleSync.swift").exists() and "ExampleSync" not in pbx
    assert (app / "FleetAppHookList.swift").read_text() == fp.hook_list_source([])
    d = info(ios)
    assert d["UIBackgroundModes"] == ["remote-notification"], "only the items the patch added are taken back"
    assert "BGTaskSchedulerPermittedIdentifiers" not in d
    assert [s["UIApplicationShortcutItemType"] for s in d["UIApplicationShortcutItems"]] == ["today"]
    assert not (app / "App.entitlements").exists() and fp.ENT_SETTING not in pbx
    shutil.copy(EXAMPLE, cfg)
    assert run(ios, cfg).returncode == 0
    assert snapshot(ios) == first, "back to the first config: the same project as the first run"


def test_conflicting_key_fails_and_writes_nothing(ios, example):
    cfg = example / "FleetApp.json"
    c = json.loads(cfg.read_text())
    c["native"]["info_plist"]["NSCameraUsageDescription"] = "Another text."
    cfg.write_text(json.dumps(c))
    before = snapshot(ios)
    r = run(ios, cfg)
    assert r.returncode == 3 and "CONFLICT" in r.stderr and "NSCameraUsageDescription" in r.stderr
    assert snapshot(ios) == before


@pytest.mark.parametrize("name", ["QuickActions.swift", "AppDelegate.swift"])
def test_app_file_named_like_a_template_or_project_file_fails(ios, example, name):
    (example / "native" / "ExampleSync.swift").rename(example / "native" / name)
    cfg = example / "FleetApp.json"
    c = json.loads(cfg.read_text())
    c["native"]["files"] = [f"native/{name}"]
    cfg.write_text(json.dumps(c))
    before = snapshot(ios)
    r = run(ios, cfg)
    assert r.returncode == 3 and name in r.stderr
    assert snapshot(ios) == before


def test_project_file_with_the_same_name_fails(ios, example):
    (ios / "App" / "ExampleSync.swift").write_text("// the copy's own file\n")
    r = run(ios, example / "FleetApp.json")
    assert r.returncode == 3 and "ExampleSync.swift" in r.stderr


def test_hand_edit_since_the_last_patch_fails(ios):
    assert run(ios, EXAMPLE).returncode == 0
    f = ios / "App" / "ExampleSync.swift"
    f.write_text(f.read_text() + "// edited\n")
    r = run(ios, EXAMPLE)
    assert r.returncode == 3 and "changed by hand" in r.stderr
    d = info(ios)
    d["BGTaskSchedulerPermittedIdentifiers"] = ["x"]
    f.write_bytes((SHELL / "example" / "native" / "ExampleSync.swift").read_bytes())
    (ios / "App" / "Info.plist").write_bytes(plistlib.dumps(d))
    r = run(ios, EXAMPLE)
    assert r.returncode == 3 and "BGTaskSchedulerPermittedIdentifiers" in r.stderr


def test_undeclared_hook_and_bad_config_fail(ios, example):
    cfg = example / "FleetApp.json"
    c = json.loads(cfg.read_text())
    c["native"]["launch_hooks"] = ["NoSuchHook"]
    cfg.write_text(json.dumps(c))
    r = run(ios, cfg)
    assert r.returncode == 3 and "NoSuchHook" in r.stderr
    c["native"]["launch_hooks"] = ["not a type"]
    cfg.write_text(json.dumps(c))
    assert run(ios, cfg).returncode == 2
    c["native"]["launch_hooks"] = []
    c["native"]["quick_actions"] = [{"type": "a", "title": "A"}] * 2
    cfg.write_text(json.dumps(c))
    assert run(ios, cfg).returncode == 2
    c["native"]["quick_actions"] = []
    c["native"]["info_plist"] = {"UIApplicationShortcutItems": []}
    cfg.write_text(json.dumps(c))
    assert run(ios, cfg).returncode == 2


def test_patch_fits_a_real_capacitor_project(tmp_path):
    """A copy of the voice app's own project (read only; its multi-target layout and its own
    entitlements): the app files land in the App target's Sources phase, nothing else moves."""
    src = REPO / "voice" / "ios" / "native" / "App"
    if not (src / "App.xcodeproj" / "project.pbxproj").exists():
        pytest.skip("no voice app project here")
    cfg = tmp_path / "example" / "FleetApp.json"
    shutil.copytree(SHELL / "example", cfg.parent)
    c = json.loads(cfg.read_text())
    c.pop("icon")  # the copy below holds no asset catalog
    cfg.write_text(json.dumps(c))
    d = tmp_path / "real"
    (d / "App.xcodeproj").mkdir(parents=True)
    (d / "App").mkdir()
    shutil.copy(src / "App.xcodeproj" / "project.pbxproj", d / "App.xcodeproj" / "project.pbxproj")
    for n in ("Info.plist", "App.entitlements"):
        shutil.copy(src / "App" / n, d / "App" / n)
    before_ent = plistlib.loads((d / "App" / "App.entitlements").read_bytes())
    r = run(d, cfg)
    assert r.returncode == 0, r.stderr
    pbx = (d / "App.xcodeproj" / "project.pbxproj").read_text()
    phase = fp.pbx_sources_phase(pbx)
    block = re.search(phase + r" /\* Sources \*/ = \{.*?\};", pbx, re.S).group(0)
    assert "ExampleSync.swift in Sources" in block and "QuickActions.swift in Sources" in block
    assert pbx.count(fp.ENT_SETTING) == 2, "the project's own entitlements setting is reused"
    ent = plistlib.loads((d / "App" / "App.entitlements").read_bytes())
    assert ent == {**before_ent, "com.apple.developer.usernotifications.time-sensitive": True}
    assert pbx.count("PRODUCT_BUNDLE_IDENTIFIER = com.example.app;") == 2, "only the App target's two configs"
    assert (d / "App" / "public" / "offline.html").exists(), "the project's own public folder reference"
    assert run(d, cfg).returncode == 0
    assert (d / "App.xcodeproj" / "project.pbxproj").read_text() == pbx


def make(cfg: Path, out: Path, cap: Path) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, str(SHELL / "tools" / "fleetapp_make.py"), str(cfg), str(out),
                           "--capacitor-ios", str(cap), "--no-pods"], capture_output=True, text=True)


@pytest.fixture
def cap(tmp_path):
    """A stand-in for a local @capacitor/ios source (the tool only reads its version)."""
    d = tmp_path / "node_modules" / "@capacitor" / "ios"
    d.mkdir(parents=True)
    (d / "Capacitor.podspec").write_text("# stand-in\n")
    (d / "package.json").write_text(json.dumps({"version": json.loads((SHELL / "base" / "BASE.json").read_text())["capacitor"]}))
    return d


def test_make_builds_a_whole_copy_in_one_step(tmp_path, cap, example):
    """Bug 1: the template ships its base project; one step makes a full copy, offline."""
    out = tmp_path / "app" / "ios"
    r = make(example / "FleetApp.json", out, cap)
    assert r.returncode == 0, r.stderr
    a = out / "App"
    for f in ["App.xcodeproj/project.pbxproj", "Podfile",
              "App/Base.lproj/LaunchScreen.storyboard", "App/AppDelegate.swift", "App/ExampleSync.swift",
              "App/capacitor.config.json", "App/config.xml", "App/public/index.html", "App/public/offline.html"]:
        assert (a / f).exists(), f
    pod = (a / "Podfile").read_text()
    assert "node_modules/@capacitor/ios" in pod and "'../../node_modules" not in pod
    assert (a / pod.split("pod 'Capacitor', :path => '")[1].split("'")[0] / "Capacitor.podspec").exists()
    assert "platform :ios, '17.0'" in pod
    first = snapshot(out)
    assert make(example / "FleetApp.json", out, cap).returncode == 0
    assert snapshot(out) == first, "made again: the same bytes"
    c = json.loads((example / "FleetApp.json").read_text())
    c["native"]["launch_hooks"] = ["NoSuchHook"]
    (example / "FleetApp.json").write_text(json.dumps(c))
    r = make(example / "FleetApp.json", out, cap)
    assert r.returncode == 3 and "NoSuchHook" in r.stderr
    assert snapshot(out) == first and not (out.parent / "ios.fleetapp-new").exists(), "a failed run changes nothing"
    mine = tmp_path / "mine"
    mine.mkdir()
    (mine / "keep.txt").write_text("x")
    assert make(EXAMPLE, mine, cap).returncode == 3 and (mine / "keep.txt").exists(), "never replaces a folder it did not make"
    (cap / "package.json").write_text(json.dumps({"version": "7.4.0"}))
    assert make(EXAMPLE, tmp_path / "other", cap).returncode == 2, "a Capacitor of another major version"


def test_no_main_storyboard_after_patch(ios):
    """Bug 2: the template SceneDelegate makes the window; the stock Main storyboard keys go."""
    before = info(ios)
    assert before["UIMainStoryboardFile"] == "Main" and before["UIRequiredDeviceCapabilities"] == ["armv7"]
    assert run(ios, EXAMPLE).returncode == 0
    d = info(ios)
    assert "UIMainStoryboardFile" not in d
    scene = d["UIApplicationSceneManifest"]["UISceneConfigurations"]["UIWindowSceneSessionRoleApplication"][0]
    assert "UISceneStoryboardFile" not in scene and scene["UISceneDelegateClassName"].endswith(".SceneDelegate")
    assert d["UIRequiredDeviceCapabilities"] == ["arm64"]


def test_resources_and_capacitor_files(ios, example):
    """Bug 3: the offline page, config files and other resources go in; a changed config takes them out."""
    cfg = example / "FleetApp.json"
    assert run(ios, cfg).returncode == 0
    app = ios / "App"
    pbx = (ios / "App.xcodeproj" / "project.pbxproj").read_text()
    assert (app / "public" / "offline.html").read_bytes() == (example / "web" / "offline.html").read_bytes()
    assert (app / "public" / "index.html").exists() and (app / "config.xml").exists()
    res = re.search(fp.pbx_phase(pbx, "Resources") + r" /\* Resources \*/ = \{.*?\};", pbx, re.S).group(0)
    assert "example-defaults.json in Resources" in res and (app / "example-defaults.json").exists()
    assert res.count("capacitor.config.json in Resources") == 1, "the stock entry is reused"
    cc = json.loads((app / "capacitor.config.json").read_text())
    assert cc["appId"] == "com.example.app" and cc["appName"] == "Example" and cc["webDir"] == "public"
    assert cc["server"] == {"url": "https://example.invalid/app/", "errorPath": "offline.html"}
    c = json.loads(cfg.read_text())
    c["native"].pop("resources")
    c.pop("capacitor")
    cfg.write_text(json.dumps(c))
    assert run(ios, cfg).returncode == 0
    pbx = (ios / "App.xcodeproj" / "project.pbxproj").read_text()
    assert not (app / "public" / "offline.html").exists() and not (app / "example-defaults.json").exists()
    assert "example-defaults.json" not in pbx
    assert "server" not in json.loads((app / "capacitor.config.json").read_text())
    for bad, code in [({"from": "web/offline.html", "to": "pages/offline.html"}, 3),
                      ({"from": "web/offline.html", "to": "Info.plist"}, 3),
                      ({"from": "native/example-defaults.json", "to": "capacitor.config.json"}, 2),
                      ({"from": "web/offline.html", "to": "../offline.html"}, 2), ("web/missing.html", 2)]:
        c["native"]["resources"] = [bad]
        cfg.write_text(json.dumps(c))
        before = snapshot(ios)
        r = run(ios, cfg)
        assert r.returncode == code, (bad, r.stderr)
        assert snapshot(ios) == before
    (app / "capacitor.config.json").unlink()
    (app / "capacitor.config.json").write_text("{}")
    c["native"]["resources"] = []
    c["capacitor"] = {"server": {"url": "https://example.invalid/"}}
    cfg.write_text(json.dumps(c))
    r = run(ios, cfg)
    assert r.returncode == 3 and "changed by hand" in r.stderr


def pbx_values(ios_dir: Path, key: str) -> list:
    s = (ios_dir / "App.xcodeproj" / "project.pbxproj").read_text()
    return [fp.pbx_get(s[a:b], key) for a, b in fp.pbx_app_configs(s)]


def test_identity_name_bundle_team_icon_and_ios_min(ios, example):
    """Bug 4: name, bundle id, team, icon, device family and the iOS minimum per app; taken back
    to the template's own values when the config drops them."""
    base_pbx = (ios / "App.xcodeproj" / "project.pbxproj").read_text()
    assert run(ios, example / "FleetApp.json").returncode == 0
    assert pbx_values(ios, "PRODUCT_BUNDLE_IDENTIFIER") == ["com.example.app"] * 2
    assert pbx_values(ios, "DEVELOPMENT_TEAM") == ["ABCDE12345"] * 2
    assert pbx_values(ios, "IPHONEOS_DEPLOYMENT_TARGET") == ["17.0"] * 2
    assert pbx_values(ios, "TARGETED_DEVICE_FAMILY") == ["1"] * 2
    assert pbx_values(ios, "ASSETCATALOG_COMPILER_APPICON_NAME") == [fp.ICON_SET] * 2
    s = (ios / "App.xcodeproj" / "project.pbxproj").read_text()
    assert s.count("IPHONEOS_DEPLOYMENT_TARGET = 15.0;") == 2, "the project level stays; the App target overrides"
    assert info(ios)["CFBundleDisplayName"] == "Example"
    assert info(ios)["UISupportedInterfaceOrientations"] == ["UIInterfaceOrientationPortrait"]
    assert info(ios)["UISupportedInterfaceOrientations~ipad"] == ["UIInterfaceOrientationPortrait"]
    iset = ios / "App" / "Assets.xcassets" / f"{fp.ICON_SET}.appiconset"
    assert (iset / "icon-1024.png").read_bytes() == (example / "icon-1024.png").read_bytes()
    assert json.loads((iset / "Contents.json").read_text())["images"][0]["size"] == "1024x1024"
    assert "platform :ios, '17.0'" in (ios / "Podfile").read_text()
    cfg = example / "FleetApp.json"
    c = json.loads(cfg.read_text())
    c["ios_min"] = "18.0"
    cfg.write_text(json.dumps(c))
    assert run(ios, cfg).returncode == 0
    assert pbx_values(ios, "IPHONEOS_DEPLOYMENT_TARGET") == ["18.0"] * 2
    assert "platform :ios, '18.0'" in (ios / "Podfile").read_text()
    stock = plistlib.loads((BASE / "App" / "Info.plist").read_bytes())
    for k in ("name", "bundle_id", "team", "ios_min", "device_family", "icon", "orientations"):
        c.pop(k)
    cfg.write_text(json.dumps(c))
    assert run(ios, cfg).returncode == 0
    assert pbx_values(ios, "PRODUCT_BUNDLE_IDENTIFIER") == ["com.getcapacitor.App"] * 2
    assert pbx_values(ios, "DEVELOPMENT_TEAM") == [None, None]
    assert pbx_values(ios, "IPHONEOS_DEPLOYMENT_TARGET") == ["15.0"] * 2
    assert pbx_values(ios, "TARGETED_DEVICE_FAMILY") == ['"1,2"'] * 2
    assert pbx_values(ios, "ASSETCATALOG_COMPILER_APPICON_NAME") == ["AppIcon"] * 2
    assert info(ios)["CFBundleDisplayName"] == "My App" and not iset.exists()
    for k in ("UISupportedInterfaceOrientations", "UISupportedInterfaceOrientations~ipad"):
        assert info(ios)[k] == stock[k]
    assert "platform :ios, '15.0'" in (ios / "Podfile").read_text()
    after = (ios / "App.xcodeproj" / "project.pbxproj").read_text()
    for a, b in fp.pbx_app_configs(after):
        blk = after[a:b]
        assert blk in base_pbx or fp.ENT_SETTING in blk, "each setting line is back as it was"


def test_identity_hand_edit_and_bad_values_fail(ios, example):
    cfg = example / "FleetApp.json"
    assert run(ios, cfg).returncode == 0
    p = ios / "App.xcodeproj" / "project.pbxproj"
    p.write_text(p.read_text().replace("PRODUCT_BUNDLE_IDENTIFIER = com.example.app;",
                                       "PRODUCT_BUNDLE_IDENTIFIER = com.example.other;", 1))
    r = run(ios, cfg)
    assert r.returncode == 3 and "PRODUCT_BUNDLE_IDENTIFIER" in r.stderr
    (example / "small.png").write_bytes((example / "icon-1024.png").read_bytes()[:16] + b"IHDR" + bytes(8))
    for k, v in [("ios_min", "14.0"), ("ios_min", "17"), ("bundle_id", "app"), ("team", "abc"),
                 ("device_family", "watch"), ("orientations", ["sideways"]), ("icon", "small.png"), ("icon", "missing.png")]:
        c = json.loads((SHELL / "example" / "FleetApp.json").read_text())
        c[k] = v
        cfg.write_text(json.dumps(c))
        assert run(ios, cfg).returncode == 2, (k, v)


def test_template_holds_nothing_personal():
    """The shell is copied into other people's apps, so it names nobody. The words come from the
    private repo's own never-public list (the mirror's scanner reads the same file); the public
    copy has no such list, so there the test skips (its tree was already scanned on export)."""
    terms = REPO / "scripts" / "mirror" / "private-terms.txt"
    if not terms.is_file():
        pytest.skip("no private terms list in this copy")
    sys.path.insert(0, str(terms.parent))
    import scan  # noqa: E402  private, only present with the list
    rules = [r for r in scan.load_terms(terms) if r.name != "reviewed-list"]  # that one is broad
    for p in SHELL.rglob("*"):
        if p.is_file() and p.suffix in {".swift", ".py", ".js", ".mjs", ".json", ".md", ".plist", ".pbxproj"}:
            hits = scan.text_term_hits(p.read_text(errors="replace"), rules)
            assert not hits, f"{p.relative_to(SHELL)} names {[(h[0], h[1]) for h in hits]}"


def swiftc_run(tmp_path: Path, main: Path, files: list) -> str:
    if not shutil.which("swiftc"):
        pytest.skip("no swiftc")
    b = tmp_path / "swift"
    b.mkdir()
    shutil.copy(main, b / "main.swift")
    for f in files:
        shutil.copy(f, b / f.name)
    exe = b / "t"
    c = subprocess.run(["nice", "-n", "19", "swiftc", "-j", "2", "-module-name", "T", "-o", str(exe),
                        str(b / "main.swift"), *[str(b / f.name) for f in files]],
                       capture_output=True, text=True, timeout=300)
    assert c.returncode == 0, c.stderr[-3000:]
    r = subprocess.run([str(exe)], capture_output=True, text=True, timeout=30)
    assert r.returncode == 0 and "ALL OK" in r.stdout, r.stdout
    return r.stdout


def test_swift_launch_hooks_after_patch(ios, tmp_path):
    assert run(ios, EXAMPLE).returncode == 0
    app = ios / "App"
    swiftc_run(tmp_path, SHELL / "tests" / "swift" / "hooks_main.swift",
               [app / "FleetAppHooks.swift", app / "FleetAppHookList.swift", app / "ExampleSync.swift"])


def test_swift_quick_actions_rules(tmp_path):
    swiftc_run(tmp_path, SHELL / "tests" / "swift" / "quickactions_main.swift", [TEMPLATE / "QuickActionsPure.swift"])


def test_page_helper_quick_actions():
    node = shutil.which("node")
    if not node:
        pytest.skip("no node")
    r = subprocess.run([node, "--test", str(SHELL / "tests" / "quickactions.test.mjs")],
                       capture_output=True, text=True, timeout=120)
    assert r.returncode == 0, r.stdout[-3000:] + r.stderr[-2000:]
