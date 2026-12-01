#!/usr/bin/env python3
"""Build the Action button Shortcut for Agent Operator, so nobody has to build it on the phone.

The Shortcut (one per press of the Action button):
  1. Run "Talk button pressed" (the app's ActionTalkIntent; no app opened, works locked)
  2. If its answer is "flashlight": Set Flashlight to Toggle
That is all: the app does the rest (start, send, cancel, cues, reply).

  python3 make_shortcut.py           write the unsigned plist and sign it (macOS `shortcuts sign`)
  python3 make_shortcut.py --check   build in memory and check the structure only (tests)

Output: voice/ios/shortcuts/AgentOperatorTalk.shortcut (signed; the bridge serves it at
/shortcuts/AgentOperatorTalk.shortcut). It is NOT committed: it embeds your Apple team id and
bundle id (read from the Xcode project and capacitor.config.json), so build it on your own Mac
after setting those. The unsigned plist is a temporary file. Signing mode "anyone" (works for any
device; Apple signs it through this Mac's iCloud account). It is never imported into this Mac's
Shortcuts library (that library syncs to your phone).

To make the same Shortcut by hand on the iPhone instead (Shortcuts app):
  1. New Shortcut, name it AgentOperatorTalk.
  2. Add action: Agent Operator > "Talk button pressed". Turn off Show When Run.
  3. Add action: If, input = the result of "Talk button pressed", condition "is", text "flashlight".
  4. Inside the If: Set Flashlight to Toggle. Leave Otherwise empty.
  5. iPhone Settings > Action Button > Shortcut > AgentOperatorTalk.
"""
import json
import plistlib
import re
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
IOS = HERE.parent
PBX = IOS / "native" / "App" / "App.xcodeproj" / "project.pbxproj"
OUT = HERE / "AgentOperatorTalk.shortcut"
INTENT = "ActionTalkIntent"
APP_NAME = "Agent Operator"


def ids() -> tuple[str, str]:
    bundle = json.loads((IOS / "capacitor.config.json").read_text())["appId"]
    m = re.search(r"DEVELOPMENT_TEAM = (\w+);", PBX.read_text())
    if not m:
        if "--check" in sys.argv:
            return bundle, "TEAM000001"  # structure check only: a placeholder team is enough
        sys.exit("make_shortcut: set DEVELOPMENT_TEAM in the Xcode project first (your Apple team id)")
    return bundle, m.group(1)


def workflow(bundle: str, team: str) -> dict:
    # Fixed ids: the same input gives the same file (diffs stay readable).
    out_uuid = str(uuid.uuid5(uuid.NAMESPACE_URL, f"{bundle}/{INTENT}/output")).upper()
    group = str(uuid.uuid5(uuid.NAMESPACE_URL, f"{bundle}/{INTENT}/if")).upper()
    output = {"OutputUUID": out_uuid, "Type": "ActionOutput", "OutputName": "Talk button pressed"}
    run_intent = {
        "WFWorkflowActionIdentifier": f"{bundle}.{INTENT}",
        "WFWorkflowActionParameters": {
            "UUID": out_uuid,
            "AppIntentDescriptor": {
                "TeamIdentifier": team,
                "BundleIdentifier": bundle,
                "Name": APP_NAME,
                "AppIntentIdentifier": INTENT,
                "ActionRequiresAppInstallation": True,
            },
            "ShowWhenRun": False,
        },
    }
    if_start = {
        "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
        "WFWorkflowActionParameters": {
            "GroupingIdentifier": group,
            "WFControlFlowMode": 0,
            "WFCondition": 4,  # "is"
            "WFConditionalActionString": "flashlight",
            "WFInput": {"Type": "Variable", "Variable": {"Value": output, "WFSerializationType": "WFTextTokenAttachment"}},
        },
    }
    torch = {
        "WFWorkflowActionIdentifier": "is.workflow.actions.flashlight",
        "WFWorkflowActionParameters": {"WFFlashlightSetting": "Toggle"},
    }
    if_end = {
        "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
        "WFWorkflowActionParameters": {"GroupingIdentifier": group, "WFControlFlowMode": 2},
    }
    return {
        "WFWorkflowActions": [run_intent, if_start, torch, if_end],
        "WFWorkflowClientVersion": "2607.0.2",
        "WFWorkflowMinimumClientVersion": 900,
        "WFWorkflowMinimumClientVersionString": "900",
        "WFWorkflowIcon": {"WFWorkflowIconStartColor": 4282601983, "WFWorkflowIconGlyphNumber": 59511},
        "WFWorkflowImportQuestions": [],
        "WFWorkflowInputContentItemClasses": [],
        "WFWorkflowOutputContentItemClasses": [],
        "WFWorkflowTypes": [],  # no widget, no share sheet, no Watch: run from the Action button
        "WFQuickActionSurfaces": [],
        "WFWorkflowHasShortcutInputVariables": False,
        "WFWorkflowHasOutputFallback": False,
    }


def check(w: dict, bundle: str) -> list[str]:
    """Structure checks (also run by scripts/test-actionbutton.sh)."""
    errs = []
    acts = w["WFWorkflowActions"]
    if [a["WFWorkflowActionIdentifier"] for a in acts] != [f"{bundle}.{INTENT}", "is.workflow.actions.conditional",
                                                            "is.workflow.actions.flashlight", "is.workflow.actions.conditional"]:
        errs.append("action order")
    p0 = acts[0]["WFWorkflowActionParameters"]
    d = p0["AppIntentDescriptor"]
    if d["BundleIdentifier"] != bundle or d["AppIntentIdentifier"] != INTENT or not d["TeamIdentifier"]:
        errs.append("intent descriptor")
    if p0.get("ShowWhenRun") is not False:
        errs.append("ShowWhenRun must be false")
    c = acts[1]["WFWorkflowActionParameters"]
    if c["WFInput"]["Variable"]["Value"]["OutputUUID"] != p0["UUID"]:
        errs.append("If does not read the intent's answer")
    if c["WFCondition"] != 4 or c["WFConditionalActionString"] != "flashlight" or c["WFControlFlowMode"] != 0:
        errs.append("If condition")
    if acts[3]["WFWorkflowActionParameters"] != {"GroupingIdentifier": c["GroupingIdentifier"], "WFControlFlowMode": 2}:
        errs.append("End If")
    if acts[2]["WFWorkflowActionParameters"].get("WFFlashlightSetting") != "Toggle":
        errs.append("flashlight toggle")
    if w["WFWorkflowTypes"] or w["WFWorkflowImportQuestions"]:
        errs.append("no types, no import questions")
    blob = plistlib.dumps(w)
    if b"ShowWhenRun</key>\n\t\t\t\t<true" in blob or b"WFShowWhenRun" in blob:
        errs.append("a Show When Run flag")
    plistlib.loads(plistlib.dumps(w, fmt=plistlib.FMT_BINARY))  # round trip
    return errs


def main() -> None:
    bundle, team = ids()
    w = workflow(bundle, team)
    errs = check(w, bundle)
    if "--check" in sys.argv:
        print("shortcut structure: " + ("ok" if not errs else "FAIL " + ", ".join(errs)))
        sys.exit(1 if errs else 0)
    if errs:
        sys.exit("make_shortcut: " + ", ".join(errs))
    with tempfile.TemporaryDirectory() as tmp:
        src = Path(tmp) / "AgentOperatorTalk.shortcut"
        src.write_bytes(plistlib.dumps(w, fmt=plistlib.FMT_BINARY))
        dst = Path(tmp) / "signed.shortcut"
        r = subprocess.run(["shortcuts", "sign", "--mode", "anyone", "--input", str(src), "--output", str(dst)],
                           capture_output=True, text=True, timeout=120)
        if r.returncode != 0 or not dst.exists():
            sys.exit(f"make_shortcut: sign failed ({r.returncode}): {(r.stderr or r.stdout).strip()[:300]}")
        OUT.write_bytes(dst.read_bytes())
    print(f"make_shortcut: {OUT.name} signed ({OUT.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
