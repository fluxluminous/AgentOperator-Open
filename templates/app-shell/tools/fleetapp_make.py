#!/usr/bin/env python3
"""Make an app's whole iOS project from the shell template in one step.

    python3 fleetapp_make.py <FleetApp.json> [<out>] [--capacitor-ios <dir>] [--no-pods]

<out> (default: `ios` next to FleetApp.json) becomes a copy of the template's base project
(base/ios: the stock Capacitor CocoaPods project, version in base/BASE.json), its Podfile pointed
at a Capacitor iOS source already on this Mac, then patched with tools/fleetapp_patch.py (the
template's Swift files, the app's files, resources, identity, entitlements, Info.plist keys,
quick actions), then `pod install --no-repo-update` (local path pods only: nothing is fetched).

The Capacitor iOS source is, in order: --capacitor-ios, "capacitor_ios" in FleetApp.json
(relative to it), node_modules/@capacitor/ios in FleetApp.json's folder or any folder above it,
or the voice app's own resolved copy in this repo. Its major version must match the base's.

Repeatable: <out> is made again from scratch each run (only a folder this tool made, marked by
.fleetapp-make, is replaced; any other existing folder is a conflict). The new copy is built
beside <out> and swapped in only when the patch succeeded, so a failed run changes nothing.
Exit 2 for a bad FleetApp.json or no Capacitor source, 3 for a conflict, 4 when pod install fails
or CocoaPods is missing (the project is written; run again or pass --no-pods).
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import fleetapp_patch as fp  # noqa: E402

SHELL = HERE.parent
BASE = SHELL / "base" / "ios"
BASE_INFO = SHELL / "base" / "BASE.json"
VOICE_CAPACITOR = SHELL.parents[1] / "voice" / "ios" / "node_modules" / "@capacitor" / "ios"
MARK = ".fleetapp-make"
STOCK_CAP_PATH = "../../node_modules/@capacitor/ios"


def find_capacitor(config_path: Path, given: Path | None) -> Path:
    cfg = json.loads(config_path.read_text())
    tries = []
    if given:
        tries.append(given)
    elif cfg.get("capacitor_ios"):
        tries.append(config_path.parent / cfg["capacitor_ios"])
    else:
        for d in [config_path.parent.resolve(), *config_path.parent.resolve().parents]:
            tries.append(d / "node_modules" / "@capacitor" / "ios")
        tries.append(VOICE_CAPACITOR)
    for t in tries:
        if (t / "Capacitor.podspec").is_file() and (t / "package.json").is_file():
            return t.resolve()
    raise fp.ConfigError("no Capacitor iOS source found (looked in " + ", ".join(str(t) for t in tries[:3])
                         + (" ..." if len(tries) > 3 else "") + '); give --capacitor-ios or "capacitor_ios"')


def check_version(cap: Path) -> str:
    want = json.loads(BASE_INFO.read_text())["capacitor"]
    have = json.loads((cap / "package.json").read_text()).get("version", "")
    if have.split(".")[0] != want.split(".")[0]:
        raise fp.ConfigError(f"Capacitor iOS at {cap} is {have}; the template's base project is for {want}")
    return have


def make(config_path: Path, out: Path, capacitor_ios: Path | None = None) -> list:
    """Builds <out>; returns report lines. Raises ConfigError or Conflict with <out> unchanged."""
    config_path = config_path.resolve()
    fp.load_config(config_path)
    cap = find_capacitor(config_path, capacitor_ios)
    version = check_version(cap)
    out = out.resolve()
    if out.exists() and not (out / MARK).exists() and any(out.iterdir()):
        raise fp.Conflict(f"{out} exists and was not made by fleetapp_make; give an empty or new folder")
    tmp = out.with_name(out.name + ".fleetapp-new")
    if tmp.exists():
        shutil.rmtree(tmp)
    shutil.copytree(BASE, tmp)
    try:
        podfile = tmp / "App" / "Podfile"
        # Relative when the source and the copy share a folder below the root (the copy moves with
        # its repo), else absolute.
        rel = os.path.relpath(cap, out / "App") if os.path.commonpath([cap, out]) != "/" else str(cap)
        podfile.write_text(podfile.read_text().replace(STOCK_CAP_PATH, rel))
        report = fp.patch(tmp / "App", config_path)
        (tmp / MARK).write_text(json.dumps({"base": json.loads(BASE_INFO.read_text())["source"],
                                            "capacitor_ios": rel, "capacitor": version}, indent=1) + "\n")
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    if out.exists():
        shutil.rmtree(out)
    tmp.rename(out)
    return [f"base: Capacitor {version} from {rel}", *report]


def pod_install(app_dir: Path) -> int:
    pod = shutil.which("pod")
    if not pod:
        print("CocoaPods (pod) is not installed: the project is written, pods are not; "
              "run again with --no-pods to skip this step", file=sys.stderr)
        return 4
    env = {**os.environ, "COCOAPODS_DISABLE_STATS": "1", "GIT_TERMINAL_PROMPT": "0"}
    r = subprocess.run(["nice", "-n", "19", pod, "install", "--no-repo-update"], cwd=app_dir, env=env)
    if r.returncode != 0:
        print("pod install failed (the project is written)", file=sys.stderr)
        return 4
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Make an app's iOS project from the shell template in one step.")
    ap.add_argument("config", type=Path, help="the app's FleetApp.json")
    ap.add_argument("out", type=Path, nargs="?", help="the ios folder to make (default: ios next to FleetApp.json)")
    ap.add_argument("--capacitor-ios", type=Path, help="a local @capacitor/ios source folder")
    ap.add_argument("--no-pods", action="store_true", help="skip pod install")
    a = ap.parse_args(argv)
    out = a.out or a.config.resolve().parent / "ios"
    try:
        for line in make(a.config, out, a.capacitor_ios):
            print(line)
    except fp.ConfigError as e:
        print(f"FleetApp.json: {e}", file=sys.stderr)
        return 2
    except fp.Conflict as e:
        print(f"CONFLICT: {e} (nothing was changed)", file=sys.stderr)
        return 3
    if not a.no_pods:
        rc = pod_install(out / "App")
        if rc:
            return rc
    print(f"ios project ready: {out / 'App' / 'App.xcworkspace'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
