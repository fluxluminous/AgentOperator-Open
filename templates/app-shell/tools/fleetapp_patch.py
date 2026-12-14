#!/usr/bin/env python3
"""Patch a copy of the shell template's iOS project with an app's own parts (template piece 2).

    python3 fleetapp_patch.py <ios-app-dir> <FleetApp.json> [--template <native/App/App dir>]

<ios-app-dir> is the copy's `ios/App` folder (it holds App.xcodeproj, App/ and the Podfile).
To make a whole copy from the template's base project in one step use tools/fleetapp_make.py,
which runs this patcher. One run:
  - the template's own Swift files (native/App/App here) are copied in and added to the App target;
  - the app's own Swift files ("native.files", paths relative to FleetApp.json) are copied into
    App/ and added to the App target;
  - FleetAppHookList.swift is written from "native.launch_hooks" (FleetAppHooks.swift);
  - the app's other files ("native.resources": the offline page, config files) are copied in
    (top level of App/ joins the Resources phase; under a folder reference such as public/ they
    are bundled with it);
  - capacitor.config.json is written from "capacitor" (plus appId and appName); config.xml and
    public/index.html are written when missing (what `cap sync` would write);
  - "native.entitlements" are merged into App/App.entitlements (made and wired when missing);
  - "native.info_plist" keys and "native.quick_actions" (as UIApplicationShortcutItems) are merged
    into App/Info.plist;
  - the app's identity: "name" (display name), "bundle_id", "team", "ios_min" (deployment target,
    also the Podfile platform), "device_family", "orientations" and "icon" (a 1024 px PNG or an
    .appiconset folder);
  - the template's own Info.plist fixes: the scene manifest that uses SceneDelegate, no Main
    storyboard (the template SceneDelegate makes the window itself), arm64 instead of armv7.

Repeatable and idempotent: the last run is recorded in App/.fleetapp-patch.json and undone before
the next one is applied, so running it again gives the same project, and a changed FleetApp.json
(a file, key, setting or quick action removed) leaves nothing stale and puts the template's own
values back.

Fails loudly, and writes nothing, on a conflict: an app file named like a template or project
file, a key the template already sets to another value, a file, key or setting changed by hand
since the last run, a launch hook no app file declares. Exit 2 for a bad FleetApp.json, 3 for a
conflict.
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
import plistlib
import re
import struct
import sys
from pathlib import Path, PurePosixPath

HERE = Path(__file__).resolve().parent
TEMPLATE_NATIVE = HERE.parent / "native" / "App" / "App"
MANIFEST = ".fleetapp-patch.json"
HOOK_LIST = "FleetAppHookList.swift"
ENT_SETTING = "CODE_SIGN_ENTITLEMENTS = App/App.entitlements;"
IDENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
SHORTCUTS = "UIApplicationShortcutItems"
ICON_SET = "FleetAppIcon"
TEMPLATE_IOS_MIN = (15, 0)
FAMILIES = {"iphone": "1", "ipad": "2", "universal": "1,2"}
ORIENTATIONS = {"portrait": "UIInterfaceOrientationPortrait",
                "portrait-upside-down": "UIInterfaceOrientationPortraitUpsideDown",
                "landscape-left": "UIInterfaceOrientationLandscapeLeft",
                "landscape-right": "UIInterfaceOrientationLandscapeRight"}
CAP_CONFIG, CONFIG_XML, INDEX_HTML = "capacitor.config.json", "config.xml", "public/index.html"
# The template's own Info.plist key: SceneDelegate.swift is used only with a scene manifest.
SCENE_MANIFEST = {
    "UIApplicationSupportsMultipleScenes": False,
    "UISceneConfigurations": {"UIWindowSceneSessionRoleApplication": [{
        "UISceneConfigurationName": "Default Configuration",
        "UISceneDelegateClassName": "$(PRODUCT_MODULE_NAME).SceneDelegate",
    }]},
}
DEFAULT_CONFIG_XML = """<?xml version='1.0' encoding='utf-8'?>
<widget version="1.0.0" xmlns="http://www.w3.org/ns/widgets" xmlns:cdv="http://cordova.apache.org/ns/1.0">
  <access origin="*" />
</widget>
"""
# Capacitor needs a bundled index.html even when the page comes from server.url.
DEFAULT_INDEX_HTML = """<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body></body></html>
"""
RES_TYPES = {".json": "text.json", ".xml": "text.xml", ".html": "text.html", ".js": "sourcecode.javascript",
             ".css": "text.css", ".png": "image.png", ".jpg": "image.jpeg", ".txt": "text",
             ".plist": "text.plist.xml", ".xcprivacy": "text.xml", ".wav": "audio.wav", ".mp3": "audio.mp3"}


class ConfigError(Exception):
    pass


class Conflict(Exception):
    pass


# ---------- FleetApp.json ----------

def _str(cfg: dict, key: str, pattern: str, what: str) -> str | None:
    v = cfg.get(key)
    if v is None:
        return None
    if not isinstance(v, str) or not re.match(pattern, v):
        raise ConfigError(f'"{key}" must be {what}, not {v!r}')
    return v


def load_config(path: Path) -> dict:
    try:
        cfg = json.loads(path.read_text())
    except (OSError, ValueError) as e:
        raise ConfigError(f"cannot read {path}: {e}")
    if not isinstance(cfg, dict):
        raise ConfigError("FleetApp.json must be an object")
    nat = cfg.get("native") or {}
    if not isinstance(nat, dict):
        raise ConfigError('"native" must be an object')
    out = {
        "files": nat.get("files") or [],
        "launch_hooks": nat.get("launch_hooks") or [],
        "entitlements": nat.get("entitlements") or {},
        "info_plist": nat.get("info_plist") or {},
        "quick_actions": nat.get("quick_actions") or [],
    }
    if not isinstance(out["files"], list) or not all(isinstance(f, str) and f for f in out["files"]):
        raise ConfigError('"native.files" must be a list of paths')
    for h in out["launch_hooks"]:
        if not isinstance(h, str) or not IDENT.match(h):
            raise ConfigError(f'"native.launch_hooks": {h!r} is not a Swift type name')
    if len(set(out["launch_hooks"])) != len(out["launch_hooks"]):
        raise ConfigError('"native.launch_hooks" lists a hook twice')
    for k in ("entitlements", "info_plist"):
        if not isinstance(out[k], dict):
            raise ConfigError(f'"native.{k}" must be an object')
    if SHORTCUTS in out["info_plist"]:
        raise ConfigError(f'put quick actions under "native.quick_actions", not "{SHORTCUTS}"')
    for k, use in (("CFBundleDisplayName", "name"), ("UISupportedInterfaceOrientations", "orientations"),
                   ("UISupportedInterfaceOrientations~ipad", "orientations")):
        if k in out["info_plist"]:
            raise ConfigError(f'set {k} with "{use}", not "native.info_plist"')
    out["shortcut_items"] = shortcut_items(out["quick_actions"])
    out["resources"] = resources(nat.get("resources") or [], path.parent)

    # The app's identity.
    name = cfg.get("name")
    if name is not None and (not isinstance(name, str) or not name.strip()):
        raise ConfigError('"name" must be the app\'s display name')
    out["name"] = name
    out["bundle_id"] = _str(cfg, "bundle_id", r"^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$", "a bundle id like com.example.app")
    out["team"] = _str(cfg, "team", r"^[A-Z0-9]{10}$", "a 10 character Apple team id")
    out["ios_min"] = _str(cfg, "ios_min", r"^\d+\.\d+$", 'an iOS version like "17.0"')
    if out["ios_min"] and tuple(int(x) for x in out["ios_min"].split(".")) < TEMPLATE_IOS_MIN:
        raise ConfigError(f'"ios_min" {out["ios_min"]} is below the template\'s own '
                          f'{TEMPLATE_IOS_MIN[0]}.{TEMPLATE_IOS_MIN[1]}')
    fam = cfg.get("device_family")
    if fam is not None and fam not in FAMILIES:
        raise ConfigError(f'"device_family" must be one of {", ".join(FAMILIES)}')
    out["device_family"] = FAMILIES.get(fam) if fam else None
    ori = cfg.get("orientations")
    if ori is not None and (not isinstance(ori, list) or not ori or any(o not in ORIENTATIONS for o in ori)):
        raise ConfigError(f'"orientations" must be a list of {", ".join(ORIENTATIONS)}')
    out["orientations"] = [ORIENTATIONS[o] for o in ori] if ori else None
    out["icon"] = icon_files(cfg.get("icon"), path.parent)
    cap = cfg.get("capacitor")
    if cap is not None and not isinstance(cap, dict):
        raise ConfigError('"capacitor" must be an object (capacitor.config.json)')
    out["capacitor"] = cap
    return out


def shortcut_items(actions: list) -> list:
    if not isinstance(actions, list):
        raise ConfigError('"native.quick_actions" must be a list')
    items, seen = [], set()
    for a in actions:
        if not isinstance(a, dict) or not a.get("type") or not a.get("title"):
            raise ConfigError("each quick action needs a type and a title")
        if a["type"] in seen:
            raise ConfigError(f"quick action type {a['type']!r} is listed twice")
        seen.add(a["type"])
        it = {"UIApplicationShortcutItemType": str(a["type"]), "UIApplicationShortcutItemTitle": str(a["title"])}
        if a.get("subtitle"):
            it["UIApplicationShortcutItemSubtitle"] = str(a["subtitle"])
        if a.get("icon"):
            it["UIApplicationShortcutItemIconSymbolName"] = str(a["icon"])
        info = {str(k): str(v) for k, v in (a.get("userInfo") or {}).items()}
        if a.get("route"):
            info["route"] = str(a["route"])
        if info:
            it["UIApplicationShortcutItemUserInfo"] = info
        items.append(it)
    if len(items) > 4:
        raise ConfigError("iOS shows at most 4 quick actions")
    return items


def resources(items: list, base: Path) -> dict:
    """"native.resources": "path" (copied to the top of App/ under its own name) or
    {"from": "path", "to": "public/offline.html"}; a folder copies everything in it.
    Returns {dest path under App/: source file}."""
    if not isinstance(items, list):
        raise ConfigError('"native.resources" must be a list')
    out: dict[str, Path] = {}
    for it in items:
        if isinstance(it, str):
            frm, to = it, None
        elif isinstance(it, dict) and isinstance(it.get("from"), str):
            frm, to = it["from"], it.get("to")
        else:
            raise ConfigError('each resource is a path or {"from": ..., "to": ...}')
        src = (base / frm).resolve()
        if not src.exists():
            raise ConfigError(f"resource {frm} not found next to FleetApp.json")
        dest = PurePosixPath(to if to else src.name)
        if dest.is_absolute() or ".." in dest.parts or not dest.parts:
            raise ConfigError(f"resource destination {to!r} must be a path inside App/")
        pairs = [(dest / PurePosixPath(*f.relative_to(src).parts), f) for f in sorted(src.rglob("*")) if f.is_file()] \
            if src.is_dir() else [(dest, src)]
        for d, f in pairs:
            d = str(d)
            if d == CAP_CONFIG:
                raise ConfigError(f'write {CAP_CONFIG} with the "capacitor" key, not as a resource')
            if d.endswith(".swift"):
                raise ConfigError(f'{d}: Swift files go in "native.files"')
            if d in out:
                raise ConfigError(f"two resources go to App/{d}")
            out[d] = f
    return out


def png_size(data: bytes):
    if data[:8] != b"\x89PNG\r\n\x1a\n" or data[12:16] != b"IHDR":
        return None
    return struct.unpack(">II", data[16:24])


def icon_files(icon, base: Path) -> dict | None:
    """"icon": a 1024x1024 PNG, or an .appiconset folder. Returns {file name: bytes} of the set."""
    if icon is None:
        return None
    if not isinstance(icon, str) or not icon:
        raise ConfigError('"icon" must be a path to a 1024 px PNG or an .appiconset folder')
    src = (base / icon).resolve()
    if src.is_dir():
        files = {f.name: f.read_bytes() for f in sorted(src.iterdir()) if f.is_file() and not f.name.startswith(".")}
        if "Contents.json" not in files:
            raise ConfigError(f"icon folder {icon} has no Contents.json")
        return files
    if not src.is_file():
        raise ConfigError(f"icon {icon} not found next to FleetApp.json")
    data = src.read_bytes()
    if png_size(data) != (1024, 1024):
        raise ConfigError(f"icon {icon} must be a 1024x1024 PNG")
    contents = {"images": [{"filename": "icon-1024.png", "idiom": "universal", "platform": "ios",
                            "size": "1024x1024"}], "info": {"author": "xcode", "version": 1}}
    return {"Contents.json": (json.dumps(contents, indent=2) + "\n").encode(), "icon-1024.png": data}


# ---------- project file ----------

def pbx_id(kind: str, name: str) -> str:
    return hashlib.sha1(f"fleetapp/{kind}/{name}".encode()).hexdigest()[:24].upper()


def pbx_has_path(s: str, name: str) -> bool:
    return re.search(r"isa = PBXFileReference;[^\n]*path = \"?" + re.escape(name) + r"\"?;", s) is not None \
        or re.search(r"path = \"?" + re.escape(name) + r"\"?; sourceTree", s) is not None


def pbx_folder_refs(s: str) -> set:
    return set(re.findall(r"isa = PBXFileReference; lastKnownFileType = folder; path = \"?([^\";]+)\"?;", s))


def pbx_phase(s: str, kind: str) -> str:
    m = re.search(r"/\* App \*/ = \{\s*isa = PBXNativeTarget;.*?buildPhases = \((.*?)\);", s, re.S)
    if not m:
        raise Conflict("project has no App target")
    p = re.search(r"([0-9A-F]{24}) /\* " + kind + r" \*/", m.group(1))
    if not p:
        raise Conflict(f"the App target has no {kind} phase")
    return p.group(1)


def pbx_sources_phase(s: str) -> str:
    return pbx_phase(s, "Sources")


def pbx_add_file(s: str, name: str, kind: str = "Sources", ftype: str = "sourcecode.swift") -> str:
    ref, build = pbx_id("ref", name), pbx_id("build", name)
    if ref in s:
        return s
    phase = pbx_phase(s, kind)
    s = s.replace("/* End PBXBuildFile section */",
                  f"\t\t{build} /* {name} in {kind} */ = {{isa = PBXBuildFile; fileRef = {ref} /* {name} */; }};\n"
                  "/* End PBXBuildFile section */", 1)
    s = s.replace("/* End PBXFileReference section */",
                  f"\t\t{ref} /* {name} */ = {{isa = PBXFileReference; lastKnownFileType = {ftype}; "
                  f"path = {pbx_quote(name)}; sourceTree = \"<group>\"; }};\n"
                  "/* End PBXFileReference section */", 1)
    s, n1 = re.subn(r"(/\* App \*/ = \{\s*isa = PBXGroup;\s*children = \()",
                    rf"\1\n\t\t\t\t{ref} /* {name} */,", s, count=1)
    phase_isa = "PBXSourcesBuildPhase" if kind == "Sources" else "PBXResourcesBuildPhase"
    s, n2 = re.subn(r"(" + phase + r" /\* " + kind + r" \*/ = \{\s*isa = " + phase_isa
                    + r";\s*buildActionMask = \d+;\s*files = \()",
                    rf"\1\n\t\t\t\t{build} /* {name} in {kind} */,", s, count=1)
    if not (n1 and n2):
        raise Conflict(f"could not add {name} to the App target (project layout not recognised)")
    return s


def pbx_add_source(s: str, name: str) -> str:
    return pbx_add_file(s, name)


def pbx_remove_source(s: str, name: str) -> str:
    ref, build = pbx_id("ref", name), pbx_id("build", name)
    return "".join(l for l in s.splitlines(keepends=True) if ref not in l and build not in l)


def pbx_quote(v: str) -> str:
    return v if re.match(r"^[A-Za-z0-9_./$()]+$", v) else '"' + v.replace('"', '\\"') + '"'


def pbx_app_configs(s: str) -> list:
    """The App target's build settings blocks (those reading App/Info.plist)."""
    return [m.span() for m in re.finditer(r"buildSettings = \{[^{}]*?INFOPLIST_FILE = App/Info\.plist;[^{}]*?\};", s, re.S)]


def pbx_get(block: str, key: str) -> str | None:
    m = re.search(r"\n\t+" + key + r" = ([^\n]*);\n", block)
    return m.group(1) if m else None


def pbx_put(block: str, key: str, raw: str | None) -> str:
    """Sets (raw value) or removes (None) a build setting in one block."""
    if pbx_get(block, key) is not None:
        if raw is None:
            return re.sub(r"\n\t+" + key + r" = [^\n]*;(?=\n)", "", block, count=1)
        return re.sub(r"(\n\t+" + key + r" = )[^\n]*;(?=\n)", lambda m: m.group(1) + raw + ";", block, count=1)
    if raw is None:
        return block
    return re.sub(r"(\n(\t+))(INFOPLIST_FILE = App/Info\.plist;)",
                  lambda m: m.group(1) + f"{key} = {raw};" + m.group(1) + m.group(3), block, count=1)


def pbx_map_blocks(s: str, fn) -> str:
    spans = pbx_app_configs(s)
    for i, (a, b) in reversed(list(enumerate(spans))):
        s = s[:a] + fn(i, s[a:b]) + s[b:]
    return s


def pbx_entitlements_setting(s: str) -> str | None:
    for a, b in pbx_app_configs(s):
        m = re.search(r"CODE_SIGN_ENTITLEMENTS = ([^;]+);", s[a:b])
        if m:
            return m.group(1).strip().strip('"')
    return None


def pbx_add_entitlements(s: str) -> str:
    return re.sub(r"(\t+)(INFOPLIST_FILE = App/Info\.plist;)", r"\1" + ENT_SETTING + r"\n\1\2", s)


def pbx_remove_entitlements(s: str) -> str:
    return re.sub(r"\t+" + re.escape(ENT_SETTING) + r"\n", "", s)


# ---------- plist merge ----------

def merge_keys(target: dict, wanted: dict, where: str):
    """Adds `wanted` into `target`. Returns (owned keys -> value, added list items -> items).
    A key already set to another value is a conflict; lists gain the missing items."""
    owned, added = {}, {}
    for k, v in wanted.items():
        if k not in target:
            target[k] = copy.deepcopy(v)
            owned[k] = v
        elif target[k] == v:
            continue
        elif isinstance(target[k], list) and isinstance(v, list):
            new = [x for x in v if x not in target[k]]
            target[k].extend(copy.deepcopy(new))
            if new:
                added[k] = new
        else:
            raise Conflict(f"{where} already sets {k} to {target[k]!r}; the app wants {v!r}")
    return owned, added


def unmerge_keys(target: dict, owned: dict, added: dict, where: str):
    for k, v in owned.items():
        if k in target and target[k] != v:
            raise Conflict(f"{where} {k} was changed by hand since the last patch")
        target.pop(k, None)
    for k, items in added.items():
        if isinstance(target.get(k), list):
            target[k] = [x for x in target[k] if x not in items]


def template_info_fixes(info: dict):
    """The template's own Info.plist state: its SceneDelegate makes the window, so no Main
    storyboard (else iOS also builds the storyboard's unused bridge view controller); arm64."""
    if "UIApplicationSceneManifest" not in info:
        info["UIApplicationSceneManifest"] = copy.deepcopy(SCENE_MANIFEST)
    info.pop("UIMainStoryboardFile", None)
    roles = (info.get("UIApplicationSceneManifest") or {}).get("UISceneConfigurations") or {}
    for c in roles.get("UIWindowSceneSessionRoleApplication") or []:
        if isinstance(c, dict) and str(c.get("UISceneDelegateClassName", "")).endswith(".SceneDelegate"):
            c.pop("UISceneStoryboardFile", None)
    caps = info.get("UIRequiredDeviceCapabilities")
    if isinstance(caps, list) and "armv7" in caps:
        info["UIRequiredDeviceCapabilities"] = ["arm64" if c == "armv7" else c for c in caps if c != "arm64"] \
            if "arm64" not in caps else [c for c in caps if c != "armv7"]


# ---------- the step ----------

def sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def hook_list_source(hooks: list) -> str:
    body = ", ".join(f"{h}.self" for h in hooks)
    return ("// Written by tools/fleetapp_patch.py from FleetApp.json \"native.launch_hooks\". Do not edit by hand.\n\n"
            "enum FleetAppHookList {\n"
            f"    static let all: [FleetAppLaunchHook.Type] = [{body}]\n"
            "}\n")


def capacitor_config(cfg: dict) -> bytes:
    c = {}
    if cfg["bundle_id"]:
        c["appId"] = cfg["bundle_id"]
    if cfg["name"]:
        c["appName"] = cfg["name"]
    c["webDir"] = "public"
    c.update(cfg["capacitor"] or {})
    return (json.dumps(c, indent=2) + "\n").encode()


PODFILE_PLATFORM = re.compile(r"^platform :ios, '([^']+)'$", re.M)


def patch(ios_app: Path, config_path: Path, template: Path = TEMPLATE_NATIVE) -> list:
    """Applies the config; returns report lines. Raises ConfigError or Conflict before writing anything."""
    cfg = load_config(config_path)
    app = ios_app / "App"
    pbx_path = ios_app / "App.xcodeproj" / "project.pbxproj"
    info_path, ent_path, man_path = app / "Info.plist", app / "App.entitlements", app / MANIFEST
    pod_path = ios_app / "Podfile"
    for p in (pbx_path, info_path):
        if not p.exists():
            raise ConfigError(f"{p} is missing: give the copy's ios/App folder")
    prev = json.loads(man_path.read_text()) if man_path.exists() else {}
    pbx = pbx_path.read_text()
    info = plistlib.loads(info_path.read_bytes())
    ent = plistlib.loads(ent_path.read_bytes()) if ent_path.exists() else None
    podfile = pod_path.read_text() if pod_path.exists() else None
    writes: dict[Path, bytes] = {}
    deletes: list[Path] = []
    report = []

    # 1. Undo the last run (in memory), so this run starts from the template's own state.
    for name, digest in (prev.get("files") or {}).items():
        f = app / name
        if f.exists() and sha(f.read_bytes()) != digest:
            raise Conflict(f"App/{name} was changed by hand since the last patch")
        deletes.append(f)
        pbx = pbx_remove_source(pbx, name)
    unmerge_keys(info, prev.get("info_owned") or {}, prev.get("info_added") or {}, "Info.plist")
    for k, (orig, was_set) in (prev.get("info_replaced") or {}).items():
        if info.get(k) != was_set:
            raise Conflict(f"Info.plist {k} was changed by hand since the last patch")
        if orig is None:
            info.pop(k, None)
        else:
            info[k] = orig
    if ent is not None:
        unmerge_keys(ent, prev.get("ent_owned") or {}, prev.get("ent_added") or {}, "App.entitlements")
    if prev.get("ent_created"):
        pbx = pbx_remove_entitlements(pbx)
        if ent == {}:
            ent = None
            deletes.append(ent_path)
    for key, rec in (prev.get("settings") or {}).items():
        if len(rec["orig"]) != len(pbx_app_configs(pbx)):
            raise Conflict("the App target's build configurations changed since the last patch")

        def undo(i, block, key=key, rec=rec):
            if pbx_get(block, key) != rec["set"]:
                raise Conflict(f"build setting {key} was changed by hand since the last patch")
            return pbx_put(block, key, rec["orig"][i])
        pbx = pbx_map_blocks(pbx, undo)
    if prev.get("podfile_platform"):
        rec = prev["podfile_platform"]
        m = PODFILE_PLATFORM.search(podfile or "")
        if not m or m.group(1) != rec["set"]:
            raise Conflict("the Podfile platform line was changed by hand since the last patch")
        podfile = podfile[:m.start(1)] + rec["orig"] + podfile[m.end(1):]

    def free(rel: str) -> bool:
        """True when App/<rel> may be written: missing, or ours from the last run."""
        return not (app / rel).exists() or (app / rel) in deletes

    # 2. The template's own files (the template owns them: always its current copy).
    tmpl_files = sorted(p for p in template.glob("*.swift"))
    tmpl_names = {p.name for p in tmpl_files}
    for p in tmpl_files:
        data = p.read_bytes()
        if p.name == HOOK_LIST:
            data = hook_list_source(cfg["launch_hooks"]).encode()
        writes[app / p.name] = data
        if not pbx_has_path(pbx, p.name):
            pbx = pbx_add_source(pbx, p.name)
    template_info_fixes(info)
    report.append(f"template: {len(tmpl_files)} files")

    # 3. The app's own files.
    files, sources = {}, []
    for rel in cfg["files"]:
        src = (config_path.parent / rel).resolve()
        name = src.name
        if not src.is_file():
            raise ConfigError(f"native file {rel} not found next to FleetApp.json")
        if src.suffix != ".swift":
            raise ConfigError(f'native file {rel}: only .swift files go in "native.files"; '
                              f'other files go in "native.resources"')
        if name in files:
            raise Conflict(f"two app files are named {name}")
        if name in tmpl_names:
            raise Conflict(f"app file {name} has the name of a template file; rename it")
        if not free(name):
            raise Conflict(f"App/{name} already exists in the project; rename the app file")
        if pbx_has_path(pbx, name):
            raise Conflict(f"the project already lists a file named {name}; rename the app file")
        data = src.read_bytes()
        files[name] = sha(data)
        writes[app / name] = data
        sources.append(data.decode("utf-8", "replace"))
        pbx = pbx_add_source(pbx, name)
    for h in cfg["launch_hooks"]:
        if not any(re.search(r"\b(class|struct|enum)\s+" + h + r"\b", s) for s in sources):
            raise Conflict(f"launch hook {h} is not declared in any of the app's native files")
    report.append(f"app files: {len(files)}, launch hooks: {len(cfg['launch_hooks'])}")

    # 4. Resources and the files `cap sync` would write.
    folders = pbx_folder_refs(pbx)
    out_files: dict[str, bytes] = {d: f.read_bytes() for d, f in cfg["resources"].items()}
    for d in out_files:
        top = d.split("/")[0]
        if "/" in d and top not in folders:
            raise Conflict(f"resource App/{d}: App/{top} is not a folder the project bundles; "
                           f"put it at the top of App/ or under {', '.join(sorted(folders)) or 'a folder reference'}")
        if d.split("/")[-1] in tmpl_names or d == MANIFEST:
            raise Conflict(f"resource {d} has the name of a template file; rename it")
        if not free(d):
            raise Conflict(f"App/{d} already exists in the project; rename the resource")
        if "/" not in d and d != CONFIG_XML and pbx_has_path(pbx, d):
            raise Conflict(f"the project already lists a file named {d}; rename the resource")
    if cfg["capacitor"] is not None:
        if not free(CAP_CONFIG):
            raise Conflict(f"App/{CAP_CONFIG} already exists and was not written by the patcher; "
                           f'remove it or drop "capacitor" from FleetApp.json')
        out_files[CAP_CONFIG] = capacitor_config(cfg)
    elif free(CAP_CONFIG):
        out_files[CAP_CONFIG] = capacitor_config(cfg)
    if CONFIG_XML not in out_files and free(CONFIG_XML):
        out_files[CONFIG_XML] = DEFAULT_CONFIG_XML.encode()
    if "public" in folders and INDEX_HTML not in out_files and free(INDEX_HTML):
        out_files[INDEX_HTML] = DEFAULT_INDEX_HTML.encode()
    for d, data in sorted(out_files.items()):
        files[d] = sha(data)
        writes[app / d] = data
        if "/" not in d and not pbx_has_path(pbx, d):
            pbx = pbx_add_file(pbx, d, "Resources", RES_TYPES.get(Path(d).suffix, "file"))
    report.append(f"resources: {len(cfg['resources'])}")

    # 5. Identity: display name, build settings, icon, Podfile platform.
    info_replaced = {}
    if cfg["name"]:
        info_replaced["CFBundleDisplayName"] = [info.get("CFBundleDisplayName"), cfg["name"]]
        info["CFBundleDisplayName"] = cfg["name"]
    if cfg["orientations"]:
        for k in ("UISupportedInterfaceOrientations", "UISupportedInterfaceOrientations~ipad"):
            info_replaced[k] = [info.get(k), cfg["orientations"]]
            info[k] = list(cfg["orientations"])
    settings_want = {"PRODUCT_BUNDLE_IDENTIFIER": cfg["bundle_id"], "DEVELOPMENT_TEAM": cfg["team"],
                     "IPHONEOS_DEPLOYMENT_TARGET": cfg["ios_min"], "TARGETED_DEVICE_FAMILY": cfg["device_family"]}
    if cfg["icon"]:
        icon_dir = app / "Assets.xcassets"
        if not icon_dir.is_dir():
            raise Conflict("the project has no App/Assets.xcassets for the icon")
        for n, data in cfg["icon"].items():
            rel = f"Assets.xcassets/{ICON_SET}.appiconset/{n}"
            if not free(rel):
                raise Conflict(f"App/{rel} already exists and was not written by the patcher")
            files[rel] = sha(data)
            writes[app / rel] = data
        settings_want["ASSETCATALOG_COMPILER_APPICON_NAME"] = ICON_SET
    settings = {}
    if not pbx_app_configs(pbx) and any(settings_want.values()):
        raise Conflict("the App target has no build configurations reading App/Info.plist")
    for key, val in settings_want.items():
        if not val:
            continue
        raw = pbx_quote(val)
        rec = {"set": raw, "orig": []}

        def apply(i, block, key=key, raw=raw, rec=rec):
            rec["orig"].append(pbx_get(block, key))
            return pbx_put(block, key, raw)
        pbx = pbx_map_blocks(pbx, apply)
        rec["orig"].reverse()  # pbx_map_blocks walks the blocks last first
        settings[key] = rec
    podfile_platform = None
    if cfg["ios_min"] and podfile is not None:
        m = PODFILE_PLATFORM.search(podfile)
        if m:
            podfile_platform = {"orig": m.group(1), "set": cfg["ios_min"]}
            podfile = podfile[:m.start(1)] + cfg["ios_min"] + podfile[m.end(1):]
    report.append("identity: " + (", ".join(k for k, v in settings_want.items() if v) or "template's own")
                  + (", display name" if cfg["name"] else ""))

    # 6. Info.plist keys and quick actions.
    if cfg["shortcut_items"] and SHORTCUTS in info:
        raise Conflict(f"Info.plist already has {SHORTCUTS}; quick actions come only from FleetApp.json")
    wanted = dict(cfg["info_plist"])
    if cfg["shortcut_items"]:
        wanted[SHORTCUTS] = cfg["shortcut_items"]
    info_owned, info_added = merge_keys(info, wanted, "Info.plist")
    report.append(f"Info.plist keys: {len(wanted)}, quick actions: {len(cfg['shortcut_items'])}")

    # 7. Entitlements.
    ent_owned, ent_added, ent_created = {}, {}, False
    if cfg["entitlements"]:
        setting = pbx_entitlements_setting(pbx)
        if setting not in (None, "App/App.entitlements"):
            raise Conflict(f"the App target signs with {setting}; the patcher only writes App/App.entitlements")
        if ent is None:
            ent = {}
        if setting is None:
            pbx = pbx_add_entitlements(pbx)
            ent_created = True
        ent_owned, ent_added = merge_keys(ent, cfg["entitlements"], "App.entitlements")
    report.append(f"entitlements: {len(cfg['entitlements'])}")

    # 8. Write.
    for f in deletes:
        if f not in writes and f.exists():
            f.unlink()
            d = f.parent
            while d != app and d.is_dir() and not any(d.iterdir()):
                d.rmdir()
                d = d.parent
    for f, data in writes.items():
        if not f.exists() or f.read_bytes() != data:
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_bytes(data)
    if ent is not None:
        data = plistlib.dumps(ent)
        if not ent_path.exists() or ent_path.read_bytes() != data:
            ent_path.write_bytes(data)
    data = plistlib.dumps(info)
    if info_path.read_bytes() != data:
        info_path.write_bytes(data)
    if pbx_path.read_text() != pbx:
        pbx_path.write_text(pbx)
    if podfile is not None and pod_path.read_text() != podfile:
        pod_path.write_text(podfile)
    man = {"files": files, "info_owned": info_owned, "info_added": info_added,
           "info_replaced": info_replaced, "ent_owned": ent_owned, "ent_added": ent_added,
           "ent_created": ent_created, "settings": settings, "podfile_platform": podfile_platform}
    man_text = json.dumps(man, indent=1, sort_keys=True) + "\n"
    if not man_path.exists() or man_path.read_text() != man_text:
        man_path.write_text(man_text)
    return report


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Add an app's own native files, resources, identity, entitlements "
                                             "and Info.plist keys to a copy of the shell template.")
    ap.add_argument("ios_app", type=Path, help="the copy's ios/App folder (App.xcodeproj and App/)")
    ap.add_argument("config", type=Path, help="the app's FleetApp.json")
    ap.add_argument("--template", type=Path, default=TEMPLATE_NATIVE, help="the template's native/App/App folder")
    a = ap.parse_args(argv)
    try:
        for line in patch(a.ios_app, a.config, a.template):
            print(line)
    except ConfigError as e:
        print(f"FleetApp.json: {e}", file=sys.stderr)
        return 2
    except Conflict as e:
        print(f"CONFLICT: {e} (nothing was changed)", file=sys.stderr)
        return 3
    print("patched")
    return 0


if __name__ == "__main__":
    sys.exit(main())
