#!/usr/bin/env python3
"""Apply Agent Operator's changes to the Capacitor iOS project (ios/native/App). Idempotent.

The native project is committed, so this only matters after a fresh `npx cap add ios`
(or to repair it). It:
  - adds FleetVoiceShell.swift, AgentAudio.swift, PhoneWatchLink.swift and
    NativeTranscriber.swift, PushToTalkLink.swift, BLELab.swift, BLELabCore.swift and ButtonLink*.swift, BgVoice*.swift, NowPlaying*.swift, SpeechOwner*.swift, PTTReplyPush*.swift, OwnMic*.swift, Omi*.swift, Places*.swift, PhoneAlerts*.swift, Driving*.swift, SpeakerGate*.swift, NavPause*.swift (sources) and
    Settings.bundle (resources) to the App target
  - the Apple Watch app target is added afterwards by add-watch-target.rb, the Live Activity
    extension (Action button) by add-live-target.rb (build.sh runs them)
  - sets the Info.plist keys: mic, camera, photo and location strings, background audio, portrait,
    arm64, display name; for the link: local network string, local-only http, the
    agentoperator:// pairing link
  - writes Settings.bundle (Bridge URL, Keep screen awake)
  - sets the team, bundle id and iOS 17 deployment target (FluidAudio needs 17)
  - installs the app icon set, launch screen and Now Playing art from ios/scripts/make_art.swift
AppDelegate.swift and SceneDelegate.swift carry two small hand edits (see docs/IOS.md).
"""
import os
import plistlib
import re
import subprocess
import sys
from pathlib import Path

IOS = Path(__file__).resolve().parent.parent
APP = IOS / "native" / "App"
SRC = APP / "App"
PBX = APP / "App.xcodeproj" / "project.pbxproj"
CAP_CONFIG = IOS / "capacitor.config.json"


def _site() -> dict:
    """voice/config/site.json (personal, gitignored; see site.example.json)."""
    try:
        import json
        d = json.loads((IOS.parent / "config" / "site.json").read_text())
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def _cap() -> dict:
    import json
    return json.loads(CAP_CONFIG.read_text())


SITE = _site()
_IOS_SITE = SITE.get("ios") or {}
# site.json wins; otherwise keep what the committed project already has.
BUNDLE_ID = _IOS_SITE.get("bundle_id") or _cap()["appId"]
# A copy with no Mac address (for other people): AO_NO_BRIDGE_URL=1, or "bridge_url": "" in
# site.json. It starts at "Connect to your Mac" and reaches the Mac over the link only
# (LinkStart in LinkPure.swift). The owner's site.json has an address: unchanged.
# A TestFlight or App Store copy: AO_STORE_BUILD=1. Always without a Mac address, and with
# Info.plist AOStoreBuild so the page never offers an over-the-air install (native-update.js).
STORE_BUILD = os.environ.get("AO_STORE_BUILD") == "1"
_NO_URL = STORE_BUILD or os.environ.get("AO_NO_BRIDGE_URL") == "1" or ("bridge_url" in SITE and not SITE.get("bridge_url"))
BRIDGE_URL = "" if _NO_URL else (SITE.get("bridge_url") or _cap().get("server", {}).get("url") or "").rstrip("/")
_m = re.search(r"DEVELOPMENT_TEAM = (\w+);", PBX.read_text()) if PBX.exists() else None
TEAM = _IOS_SITE.get("team_id") or (_m.group(1) if _m else "")

# Fixed ids so reruns find their own entries.
SHELL_REF, SHELL_BUILD = "F1EE7000000000000000A001", "F1EE7000000000000000A002"
SET_REF, SET_BUILD = "F1EE7000000000000000A003", "F1EE7000000000000000A004"
AUD_REF, AUD_BUILD = "F1EE7000000000000000A005", "F1EE7000000000000000A006"
WLK_REF, WLK_BUILD = "F1EE7000000000000000A007", "F1EE7000000000000000A008"
TRN_REF, TRN_BUILD = "F1EE7000000000000000A009", "F1EE7000000000000000A00A"
SPK_REF, SPK_BUILD = "F1EE7000000000000000A00B", "F1EE7000000000000000A00C"
NSP_REF, NSP_BUILD = "F1EE7000000000000000A00D", "F1EE7000000000000000A00E"
PTT_REF, PTT_BUILD, ENT_REF = "F1EE7000000000000000B001", "F1EE7000000000000000B002", "F1EE7000000000000000B003"
BLE_REF, BLE_BUILD = "F1EE7000000000000000C001", "F1EE7000000000000000C002"
BLC_REF, BLC_BUILD = "F1EE7000000000000000C003", "F1EE7000000000000000C004"
BTN_REF, BTN_BUILD = "F1EE7000000000000000D001", "F1EE7000000000000000D002"
BTC_REF, BTC_BUILD = "F1EE7000000000000000D003", "F1EE7000000000000000D004"
BTP_REF, BTP_BUILD = "F1EE7000000000000000D005", "F1EE7000000000000000D006"
BGV_REF, BGV_BUILD = "F1EE7000000000000000E001", "F1EE7000000000000000E002"
BGP_REF, BGP_BUILD = "F1EE7000000000000000E003", "F1EE7000000000000000E004"
NPL_REF, NPL_BUILD = "F1EE7000000000000000E005", "F1EE7000000000000000E006"
NPP_REF, NPP_BUILD = "F1EE7000000000000000E007", "F1EE7000000000000000E008"
ACT_REF, ACT_BUILD = "F1EE7000000000000000F001", "F1EE7000000000000000F002"
ACP_REF, ACP_BUILD = "F1EE7000000000000000F003", "F1EE7000000000000000F004"
ACA_REF, ACA_BUILD = "F1EE7000000000000000F005", "F1EE7000000000000000F006"
ACC_REF, ACC_BUILD = "F1EE7000000000000000F007", "F1EE7000000000000000F008"
ASL_REF, ASL_BUILD = "F1EE7000000000000000F011", "F1EE7000000000000000F012"
ASP_REF, ASP_BUILD = "F1EE7000000000000000F013", "F1EE7000000000000000F014"
SPO_REF, SPO_BUILD = "F1EE7000000000000000F021", "F1EE7000000000000000F022"
SPP_REF, SPP_BUILD = "F1EE7000000000000000F023", "F1EE7000000000000000F024"
BAP_REF, BAP_BUILD = "F1EE70000000000000BA0001", "F1EE70000000000000BA0002"  # ButtonActionsPure.swift: the one button catalogue (2026-11-12)
MRP_REF, MRP_BUILD = "F1EE7000000000000000A101", "F1EE7000000000000000A102"
PRP_REF, PRP_BUILD = "F1EE7000000000000000B011", "F1EE7000000000000000B012"
PRU_REF, PRU_BUILD = "F1EE7000000000000000B013", "F1EE7000000000000000B014"
LKP_REF, LKP_BUILD = "F1EE7000000000000001A001", "F1EE7000000000000001A002"
LKC_REF, LKC_BUILD = "F1EE7000000000000001A003", "F1EE7000000000000001A004"
LKS_REF, LKS_BUILD = "F1EE7000000000000001A005", "F1EE7000000000000001A006"
OMS_REF, OMS_BUILD = "F1EE7000000000000001B001", "F1EE7000000000000001B002"
OMP_REF, OMP_BUILD = "F1EE7000000000000001B003", "F1EE7000000000000001B004"
OMI_REF, OMI_BUILD = "F1EE7000000000000001C001", "F1EE7000000000000001C002"
OIP_REF, OIP_BUILD = "F1EE7000000000000001C003", "F1EE7000000000000001C004"
OPU_REF, OPU_BUILD = "F1EE7000000000000001C005", "F1EE7000000000000001C006"
PLA_REF, PLA_BUILD = "F1EE7000000000000001D001", "F1EE7000000000000001D002"
PLP_REF, PLP_BUILD = "F1EE7000000000000001D003", "F1EE7000000000000001D004"
PAL_REF, PAL_BUILD = "F1EE7000000000000001E001", "F1EE7000000000000001E002"
PAP_REF, PAP_BUILD = "F1EE7000000000000001E003", "F1EE7000000000000001E004"
DRV_REF, DRV_BUILD = "F1EE7000000000000001F001", "F1EE7000000000000001F002"
DRP_REF, DRP_BUILD = "F1EE7000000000000001F003", "F1EE7000000000000001F004"
SPG_REF, SPG_BUILD = "F1EE70000000000000020001", "F1EE70000000000000020002"  # SpeakerGate.swift (2026-11-30)
SGP_REF, SGP_BUILD = "F1EE70000000000000020003", "F1EE70000000000000020004"  # SpeakerGatePure.swift
NAV_REF, NAV_BUILD = "F1EE70000000000000021001", "F1EE70000000000000021002"  # NavPause.swift (2026-12-01)
NAP_REF, NAP_BUILD = "F1EE70000000000000021003", "F1EE70000000000000021004"  # NavPausePure.swift
PRV_REF, PRV_BUILD = "F1EE70000000000000022001", "F1EE70000000000000022002"  # PrivacyInfo.xcprivacy (2026-12-02)
STR_REF, STR_BUILD = "F1EE70000000000000023001", "F1EE70000000000000023002"  # StoreRulesPure.swift (2026-12-19)
PUR_REF, PUR_BUILD = "F1EE70000000000000024001", "F1EE70000000000000024002"  # StorePurchase.swift (2026-12-19)
PUP_REF, PUP_BUILD = "F1EE70000000000000024003", "F1EE70000000000000024004"  # PurchasePure.swift
WATCH_PLIST = IOS / "watch" / "Info.plist"
ENTITLEMENTS = SRC / "App.entitlements"


def patch_pbxproj() -> None:
    s = PBX.read_text()
    if SHELL_REF not in s:
        s = s.replace(
            "/* End PBXBuildFile section */",
            f"\t\t{SHELL_BUILD} /* FleetVoiceShell.swift in Sources */ = {{isa = PBXBuildFile; fileRef = {SHELL_REF} /* FleetVoiceShell.swift */; }};\n"
            f"\t\t{SET_BUILD} /* Settings.bundle in Resources */ = {{isa = PBXBuildFile; fileRef = {SET_REF} /* Settings.bundle */; }};\n"
            "/* End PBXBuildFile section */", 1)
        s = s.replace(
            "/* End PBXFileReference section */",
            f"\t\t{SHELL_REF} /* FleetVoiceShell.swift */ = {{isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = FleetVoiceShell.swift; sourceTree = \"<group>\"; }};\n"
            f"\t\t{SET_REF} /* Settings.bundle */ = {{isa = PBXFileReference; lastKnownFileType = \"wrapper.plug-in\"; path = Settings.bundle; sourceTree = \"<group>\"; }};\n"
            "/* End PBXFileReference section */", 1)
        # App group children
        s = re.sub(r"(/\* App \*/ = \{\s*isa = PBXGroup;\s*children = \()",
                   rf"\1\n\t\t\t\t{SHELL_REF} /* FleetVoiceShell.swift */,\n\t\t\t\t{SET_REF} /* Settings.bundle */,", s, count=1)
        s = re.sub(r"(/\* Sources \*/ = \{\s*isa = PBXSourcesBuildPhase;\s*buildActionMask = \d+;\s*files = \()",
                   rf"\1\n\t\t\t\t{SHELL_BUILD} /* FleetVoiceShell.swift in Sources */,", s, count=1)
        s = re.sub(r"(/\* Resources \*/ = \{\s*isa = PBXResourcesBuildPhase;\s*buildActionMask = \d+;\s*files = \()",
                   rf"\1\n\t\t\t\t{SET_BUILD} /* Settings.bundle in Resources */,", s, count=1)
    if AUD_REF not in s:  # AgentAudio.swift: native capture and playback (2026-11-09)
        s = s.replace(
            "/* End PBXBuildFile section */",
            f"\t\t{AUD_BUILD} /* AgentAudio.swift in Sources */ = {{isa = PBXBuildFile; fileRef = {AUD_REF} /* AgentAudio.swift */; }};\n"
            "/* End PBXBuildFile section */", 1)
        s = s.replace(
            "/* End PBXFileReference section */",
            f"\t\t{AUD_REF} /* AgentAudio.swift */ = {{isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = AgentAudio.swift; sourceTree = \"<group>\"; }};\n"
            "/* End PBXFileReference section */", 1)
        s = re.sub(r"(/\* App \*/ = \{\s*isa = PBXGroup;\s*children = \()",
                   rf"\1\n\t\t\t\t{AUD_REF} /* AgentAudio.swift */,", s, count=1)
        s = re.sub(r"(/\* Sources \*/ = \{\s*isa = PBXSourcesBuildPhase;\s*buildActionMask = \d+;\s*files = \()",
                   rf"\1\n\t\t\t\t{AUD_BUILD} /* AgentAudio.swift in Sources */,", s, count=1)
    if WLK_REF not in s:  # PhoneWatchLink.swift: Apple Watch messages and the lock probe (2026-11-10)
        s = s.replace(
            "/* End PBXBuildFile section */",
            f"\t\t{WLK_BUILD} /* PhoneWatchLink.swift in Sources */ = {{isa = PBXBuildFile; fileRef = {WLK_REF} /* PhoneWatchLink.swift */; }};\n"
            "/* End PBXBuildFile section */", 1)
        s = s.replace(
            "/* End PBXFileReference section */",
            f"\t\t{WLK_REF} /* PhoneWatchLink.swift */ = {{isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = PhoneWatchLink.swift; sourceTree = \"<group>\"; }};\n"
            "/* End PBXFileReference section */", 1)
        s = re.sub(r"(/\* App \*/ = \{\s*isa = PBXGroup;\s*children = \()",
                   rf"\1\n\t\t\t\t{WLK_REF} /* PhoneWatchLink.swift */,", s, count=1)
        s = re.sub(r"(/\* Sources \*/ = \{\s*isa = PBXSourcesBuildPhase;\s*buildActionMask = \d+;\s*files = \()",
                   rf"\1\n\t\t\t\t{WLK_BUILD} /* PhoneWatchLink.swift in Sources */,", s, count=1)
    if TRN_REF not in s:  # NativeTranscriber.swift: on-phone transcription (2026-11-11)
        s = s.replace(
            "/* End PBXBuildFile section */",
            f"\t\t{TRN_BUILD} /* NativeTranscriber.swift in Sources */ = {{isa = PBXBuildFile; fileRef = {TRN_REF} /* NativeTranscriber.swift */; }};\n"
            "/* End PBXBuildFile section */", 1)
        s = s.replace(
            "/* End PBXFileReference section */",
            f"\t\t{TRN_REF} /* NativeTranscriber.swift */ = {{isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = NativeTranscriber.swift; sourceTree = \"<group>\"; }};\n"
            "/* End PBXFileReference section */", 1)
        s = re.sub(r"(/\* App \*/ = \{\s*isa = PBXGroup;\s*children = \()",
                   rf"\1\n\t\t\t\t{TRN_REF} /* NativeTranscriber.swift */,", s, count=1)
        s = re.sub(r"(/\* Sources \*/ = \{\s*isa = PBXSourcesBuildPhase;\s*buildActionMask = \d+;\s*files = \()",
                   rf"\1\n\t\t\t\t{TRN_BUILD} /* NativeTranscriber.swift in Sources */,", s, count=1)
    if PTT_REF not in s:  # PushToTalkLink.swift and App.entitlements: Apple's Push to Talk (2026-11-11)
        s = s.replace(
            "/* End PBXBuildFile section */",
            f"\t\t{PTT_BUILD} /* PushToTalkLink.swift in Sources */ = {{isa = PBXBuildFile; fileRef = {PTT_REF} /* PushToTalkLink.swift */; }};\n"
            "/* End PBXBuildFile section */", 1)
        s = s.replace(
            "/* End PBXFileReference section */",
            f"\t\t{PTT_REF} /* PushToTalkLink.swift */ = {{isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = PushToTalkLink.swift; sourceTree = \"<group>\"; }};\n"
            f"\t\t{ENT_REF} /* App.entitlements */ = {{isa = PBXFileReference; lastKnownFileType = text.plist.entitlements; path = App.entitlements; sourceTree = \"<group>\"; }};\n"
            "/* End PBXFileReference section */", 1)
        s = re.sub(r"(/\* App \*/ = \{\s*isa = PBXGroup;\s*children = \()",
                   rf"\1\n\t\t\t\t{PTT_REF} /* PushToTalkLink.swift */,\n\t\t\t\t{ENT_REF} /* App.entitlements */,", s, count=1)
        s = re.sub(r"(/\* Sources \*/ = \{\s*isa = PBXSourcesBuildPhase;\s*buildActionMask = \d+;\s*files = \()",
                   rf"\1\n\t\t\t\t{PTT_BUILD} /* PushToTalkLink.swift in Sources */,", s, count=1)
    # Bluetooth lab (2026-11-11): BLELab.swift (radio, plugin) and BLELabCore.swift (logic); his talk
    # button: ButtonLink.swift (plugin, Push to Talk), ButtonLinkCore.swift and ButtonLinkPure.swift (logic).
    for ref, build, name in ((BLE_REF, BLE_BUILD, "BLELab.swift"), (BLC_REF, BLC_BUILD, "BLELabCore.swift"),
                             (BTN_REF, BTN_BUILD, "ButtonLink.swift"), (BTC_REF, BTC_BUILD, "ButtonLinkCore.swift"),
                             (BTP_REF, BTP_BUILD, "ButtonLinkPure.swift"),
                             # Replies while the page is away (2026-11-11): BgVoice.swift (plugin, stream, player), BgVoicePure.swift (plan).
                             (BGV_REF, BGV_BUILD, "BgVoice.swift"), (BGP_REF, BGP_BUILD, "BgVoicePure.swift"),
                             # System media controls (2026-11-11): NowPlaying.swift (plugin, card, commands), NowPlayingPure.swift (decisions).
                             (NPL_REF, NPL_BUILD, "NowPlaying.swift"), (NPP_REF, NPP_BUILD, "NowPlayingPure.swift"),
                             # The Action button (2026-11-11): ActionTalk.swift (intents, controller, plugin), ActionTalkPure.swift
                             # (press meanings), ActionTalkActivity.swift (Live Activity type; also in AgentOperatorLive).
                             (ACT_REF, ACT_BUILD, "ActionTalk.swift"), (ACP_REF, ACP_BUILD, "ActionTalkPure.swift"),
                             (ACA_REF, ACA_BUILD, "ActionTalkActivity.swift"),
                             # The Lock Screen control's intents (also in AgentOperatorLive, with the controls).
                             (ACC_REF, ACC_BUILD, "ActionTalkControl.swift"),
                             # On-phone speech (2026-11-11): NativeSpeaker.swift (plugin, Kokoro), NativeSpeakerPure.swift (decisions).
                             (SPK_REF, SPK_BUILD, "NativeSpeaker.swift"), (NSP_REF, NSP_BUILD, "NativeSpeakerPure.swift"),
                             # The Action button's slots and press cycle: ActionSlots.swift (the app side), ActionSlotsPure.swift (the cycle).
                             (ASL_REF, ASL_BUILD, "ActionSlots.swift"), (ASP_REF, ASP_BUILD, "ActionSlotsPure.swift"),
                             # The one speech owner (2026-11-12): SpeechOwner.swift (floor, plugin), SpeechOwnerPure.swift (rules).
                             (SPO_REF, SPO_BUILD, "SpeechOwner.swift"), (SPP_REF, SPP_BUILD, "SpeechOwnerPure.swift"),
                             # The one button catalogue (Bluetooth button pickers and the Action button slots, 2026-11-12).
                             (BAP_REF, BAP_BUILD, "ButtonActionsPure.swift"),
                             # Store-only switches (2026-12-19): StoreRulesPure.swift, every rule unchanged unless AOStoreBuild.
                             (STR_REF, STR_BUILD, "StoreRulesPure.swift"),
                             # The free week and the one-time unlock (2026-12-19, store copies only):
                             # StorePurchase.swift (StoreKit 2, plugin), PurchasePure.swift (ios/scripts/test-purchase.sh).
                             (PUR_REF, PUR_BUILD, "StorePurchase.swift"), (PUP_REF, PUP_BUILD, "PurchasePure.swift"),
                             # VoiceCore's mic recovery decisions (silent input, interruptions): MicRecoveryPure.swift.
                             (MRP_REF, MRP_BUILD, "MicRecoveryPure.swift"),
                             # Push to Talk replies pushed by the bridge (2026-11-12): PTTReplyPush.swift (token, await,
                             # playback), PTTReplyPushPure.swift (decisions, reply plan).
                             (PRP_REF, PRP_BUILD, "PTTReplyPush.swift"), (PRU_REF, PRU_BUILD, "PTTReplyPushPure.swift"),
                             # The link (no Tailscale, 2026-11-11): LinkPure.swift (decisions), LinkCore.swift (proxy,
                             # routes, iroh), LinkShell.swift (Keychain, screen, plugin). Needs the IrohLib pod
                             # (ios/vendor/IrohLib, fetched by scripts/fetch-iroh.sh).
                             (LKP_REF, LKP_BUILD, "LinkPure.swift"), (LKC_REF, LKC_BUILD, "LinkCore.swift"),
                             (LKS_REF, LKS_BUILD, "LinkShell.swift"),
                             # The own mic outside the app (prototype 2026-11-19, setting outside_capture, default
                             # off): OwnMic.swift (shell), OwnMicPure.swift (decisions, ios/scripts/test-ownmic.sh).
                             (OMS_REF, OMS_BUILD, "OwnMic.swift"), (OMP_REF, OMP_BUILD, "OwnMicPure.swift"),
                             # The Omi pendant as talk button and microphone (2026-11-21): OmiPendant.swift (app
                             # side), OmiPendantPure.swift (assembler, talk mic), OmiOpus.swift (Apple's Opus decoder).
                             (OMI_REF, OMI_BUILD, "OmiPendant.swift"), (OIP_REF, OIP_BUILD, "OmiPendantPure.swift"),
                             (OPU_REF, OPU_BUILD, "OmiOpus.swift"),
                             # Places (2026-11-22): region monitoring for named places, arrive / leave events to the
                             # bridge. Places.swift (CLLocationManager, plugin), PlacesPure.swift (ios/scripts/test-places.sh).
                             (PLA_REF, PLA_BUILD, "Places.swift"), (PLP_REF, PLP_BUILD, "PlacesPure.swift"),
                             # Phone alerts (2026-11-26): the fleet's priority 2 and 3 alerts as silent local
                             # notifications while the app runs in the background. PhoneAlerts.swift (poll, post,
                             # tap), PhoneAlertsPure.swift (ios/scripts/test-phonealerts.sh).
                             (PAL_REF, PAL_BUILD, "PhoneAlerts.swift"), (PAP_REF, PAP_BUILD, "PhoneAlertsPure.swift"),
                             # Driving mode from motion (2026-11-29): Driving.swift (CoreMotion, post, plugin),
                             # DrivingPure.swift (the on / off machine, ios/scripts/test-driving.sh).
                             (DRV_REF, DRV_BUILD, "Driving.swift"), (DRP_REF, DRP_BUILD, "DrivingPure.swift"),
                             # The one speaker gate (2026-11-30): SpeakerGate.swift (live, every sound start asks it),
                             # SpeakerGatePure.swift (rules, the sound path list; ios/scripts/test-speakergate.sh).
                             (SPG_REF, SPG_BUILD, "SpeakerGate.swift"), (SGP_REF, SGP_BUILD, "SpeakerGatePure.swift"),
                             # Pause the reply while a navigation app speaks (2026-12-01): NavPause.swift (read-only
                             # poll, pause and resume through NowPlayingLink), NavPausePure.swift (ios/scripts/test-navpause.sh).
                             (NAV_REF, NAV_BUILD, "NavPause.swift"), (NAP_REF, NAP_BUILD, "NavPausePure.swift")):
        if ref in s:
            continue
        s = s.replace(
            "/* End PBXBuildFile section */",
            f"\t\t{build} /* {name} in Sources */ = {{isa = PBXBuildFile; fileRef = {ref} /* {name} */; }};\n"
            "/* End PBXBuildFile section */", 1)
        s = s.replace(
            "/* End PBXFileReference section */",
            f"\t\t{ref} /* {name} */ = {{isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = {name}; sourceTree = \"<group>\"; }};\n"
            "/* End PBXFileReference section */", 1)
        s = re.sub(r"(/\* App \*/ = \{\s*isa = PBXGroup;\s*children = \()",
                   rf"\1\n\t\t\t\t{ref} /* {name} */,", s, count=1)
        s = re.sub(r"(/\* Sources \*/ = \{\s*isa = PBXSourcesBuildPhase;\s*buildActionMask = \d+;\s*files = \()",
                   rf"\1\n\t\t\t\t{build} /* {name} in Sources */,", s, count=1)
    if PRV_REF not in s:  # PrivacyInfo.xcprivacy: the App Store privacy manifest, a resource of the App target (2026-12-02)
        s = s.replace(
            "/* End PBXBuildFile section */",
            f"\t\t{PRV_BUILD} /* PrivacyInfo.xcprivacy in Resources */ = {{isa = PBXBuildFile; fileRef = {PRV_REF} /* PrivacyInfo.xcprivacy */; }};\n"
            "/* End PBXBuildFile section */", 1)
        s = s.replace(
            "/* End PBXFileReference section */",
            f"\t\t{PRV_REF} /* PrivacyInfo.xcprivacy */ = {{isa = PBXFileReference; lastKnownFileType = text.xml; path = PrivacyInfo.xcprivacy; sourceTree = \"<group>\"; }};\n"
            "/* End PBXFileReference section */", 1)
        s = re.sub(r"(/\* App \*/ = \{\s*isa = PBXGroup;\s*children = \()",
                   rf"\1\n\t\t\t\t{PRV_REF} /* PrivacyInfo.xcprivacy */,", s, count=1)
        # The first Resources phase in the file is the App target's (the same one Settings.bundle uses).
        s = re.sub(r"(/\* Resources \*/ = \{\s*isa = PBXResourcesBuildPhase;\s*buildActionMask = \d+;\s*files = \()",
                   rf"\1\n\t\t\t\t{PRV_BUILD} /* PrivacyInfo.xcprivacy in Resources */,", s, count=1)
    # Push to Talk and Push Notifications (aps-environment) for the App target only.
    if "CODE_SIGN_ENTITLEMENTS = App/App.entitlements;" not in s:
        s = re.sub(r"(\t+)(INFOPLIST_FILE = App/Info.plist;)", r"\1CODE_SIGN_ENTITLEMENTS = App/App.entitlements;\n\1\2", s)
    s = re.sub(r"IPHONEOS_DEPLOYMENT_TARGET = [\d.]+;", "IPHONEOS_DEPLOYMENT_TARGET = 17.0;", s)
    # The watch app's id (<bundle id>.watchkitapp, add-watch-target.rb) and the Live Activity
    # extension's (<bundle id>.live, add-live-target.rb) are left alone.
    s = re.sub(r"PRODUCT_BUNDLE_IDENTIFIER = (?![^;]*(?:watchkitapp|\.live;))[^;]+;", f"PRODUCT_BUNDLE_IDENTIFIER = {BUNDLE_ID};", s)
    if TEAM and "DEVELOPMENT_TEAM" in s:
        s = re.sub(r"DEVELOPMENT_TEAM = \w+;", f"DEVELOPMENT_TEAM = {TEAM};", s)
    if TEAM and "DEVELOPMENT_TEAM" not in s:
        s = s.replace("CODE_SIGN_STYLE = Automatic;", f"CODE_SIGN_STYLE = Automatic;\n\t\t\t\tDEVELOPMENT_TEAM = {TEAM};")
    for k in ("SHELL_REF", "SET_REF"):
        assert globals()[k] in s
    assert s.count(SHELL_BUILD) == 2 and s.count(SET_BUILD) == 2 and s.count(AUD_BUILD) == 2 and s.count(WLK_BUILD) == 2 and s.count(TRN_BUILD) == 2 and s.count(PTT_BUILD) == 2 and s.count(BLE_BUILD) == 2 and s.count(BLC_BUILD) == 2 and s.count(BTN_BUILD) == 2 and s.count(BTC_BUILD) == 2 and s.count(BTP_BUILD) == 2 and s.count(BGV_BUILD) == 2 and s.count(BGP_BUILD) == 2 and s.count(NPL_BUILD) == 2 and s.count(NPP_BUILD) == 2 and s.count(ACT_BUILD) == 2 and s.count(ACP_BUILD) == 2 and s.count(ACA_BUILD) == 2 and s.count(ACC_BUILD) == 2 and s.count(ASL_BUILD) == 2 and s.count(ASP_BUILD) == 2 and s.count(SPO_BUILD) == 2 and s.count(SPP_BUILD) == 2 and s.count(BAP_BUILD) == 2 and s.count(MRP_BUILD) == 2 and s.count(PRP_BUILD) == 2 and s.count(PRU_BUILD) == 2, "pbxproj patch did not land"
    assert s.count(SPK_BUILD) == 2 and s.count(NSP_BUILD) == 2, "pbxproj patch did not land (phone speech)"
    assert s.count(LKP_BUILD) == 2 and s.count(LKC_BUILD) == 2 and s.count(LKS_BUILD) == 2, "pbxproj patch did not land (link)"
    assert s.count(PLA_BUILD) == 2 and s.count(PLP_BUILD) == 2, "pbxproj patch did not land (places)"
    assert s.count(PAL_BUILD) == 2 and s.count(PAP_BUILD) == 2, "pbxproj patch did not land (phone alerts)"
    assert s.count(DRV_BUILD) == 2 and s.count(DRP_BUILD) == 2, "pbxproj patch did not land (driving)"
    assert s.count(NAV_BUILD) == 2 and s.count(NAP_BUILD) == 2, "pbxproj patch did not land (nav pause)"
    assert s.count(PRV_BUILD) == 2, "pbxproj patch did not land (privacy manifest)"
    assert s.count(STR_BUILD) == 2, "pbxproj patch did not land (store rules)"
    # A store copy is iPhone only (App Store prep, 2026-12-19: no iPad screenshots or iPad review).
    # His own copy keeps iPhone and iPad. The watch target (4) is left alone.
    if STORE_BUILD:
        s = s.replace('TARGETED_DEVICE_FAMILY = "1,2";', "TARGETED_DEVICE_FAMILY = 1;")
    else:
        s = s.replace("TARGETED_DEVICE_FAMILY = 1;", 'TARGETED_DEVICE_FAMILY = "1,2";')
    PBX.write_text(s)


def patch_info_plist() -> None:
    p = SRC / "Info.plist"
    d = plistlib.loads(p.read_bytes())
    d["CFBundleDisplayName"] = "Agent Operator"
    d["NSMicrophoneUsageDescription"] = (
        "Agent Operator listens while hands-free is on or while you hold the mic button, and sends "
        "what you say to your own Mac to turn it into text for your Claude sessions.")
    d["NSCameraUsageDescription"] = (
        "Agent Operator uses the camera only when you choose to take a photo to send to a session, "
        "or to scan the code on your Mac.")
    # The link (LinkShell.swift): the phone may reach the Mac directly on the same Wi-Fi. Asked
    # the first time the link connects; if refused the link still works through the relay.
    d["NSLocalNetworkUsageDescription"] = (
        "Agent Operator connects straight to your Mac when both are on the same Wi-Fi.")
    # The page loads from a proxy inside the app (http://127.0.0.1) while "Connect without
    # Tailscale" is on. This key allows plain http to local addresses only, nothing remote.
    d["NSAppTransportSecurity"] = {"NSAllowsLocalNetworking": True}
    # agentoperator://pair?... : the pairing code, when scanned with the system camera.
    d["CFBundleURLTypes"] = [{"CFBundleURLName": BUNDLE_ID + ".pair", "CFBundleURLSchemes": ["agentoperator"]}]
    d["NSPhotoLibraryUsageDescription"] = "Agent Operator reads a photo only when you pick one to send to a session."
    # Bluetooth lab (BLELab.swift): asked on first use of the lab, never at launch.
    d["NSBluetoothAlwaysUsageDescription"] = (
        "Agent Operator uses Bluetooth for the talk button you choose, and in its Bluetooth lab to find and "
        "test buttons and rings you are setting up, when you or your agents ask it to.")
    # Places (Places.swift): asked only when he turns Places on in the app's Settings, never at
    # launch. Region alerts need no "location" background mode, so none is added.
    d["NSLocationWhenInUseUsageDescription"] = (
        "Agent Operator uses your location only for the places you save, like your shop, so your agents "
        "know when you arrive or leave. It stays between your iPhone and your own Mac.")
    d["NSLocationAlwaysAndWhenInUseUsageDescription"] = (
        "With Always, Agent Operator notices when you arrive at or leave a place you saved, even while the "
        "app is closed. It watches only those places, keeps no history of where you go, and tells only your own Mac.")
    if STORE_BUILD:
        # A store copy names every place the arrival goes (5.1.1(ii), 5.1.2(i); audit Dec 9, 2.5): the
        # Mac forwards it to the agents the user allows, which run on Claude. His own copy: unchanged.
        d["NSLocationWhenInUseUsageDescription"] = (
            "Agent Operator uses your location only for the places you save, like your shop. When you arrive "
            "or leave, it tells your own Mac and the agents you allow there, which run on Claude by Anthropic.")
        d["NSLocationAlwaysAndWhenInUseUsageDescription"] = (
            "With Always, Agent Operator notices when you arrive at or leave a place you saved, even while the "
            "app is closed. It watches only those places and keeps no history of where you go. Each arrival "
            "goes to your own Mac and to the agents you allow there, which run on Claude by Anthropic.")
    if STORE_BUILD:
        # Store gaps (2026-12-19, review-notes.md proposals, wording pending the owner's yes): the
        # mic follows StoreRules.micForegroundOnly (with the app closed only when the user turns it
        # on); the Bluetooth lab is not reachable, so Bluetooth names only talk buttons.
        d["NSMicrophoneUsageDescription"] = (
            "Agent Operator listens while the app is open, so you can talk to your agents and your talk button "
            "records at once. With the app closed it listens only if you turn that on in Settings. Only the last "
            "two seconds are held, in memory. What you say is turned into text on this iPhone; only the text goes "
            "to your Mac and on to your Claude agents.")
        d["NSBluetoothAlwaysUsageDescription"] = "Agent Operator uses Bluetooth for the talk buttons you pair."
        # No location in version 1.0 (the owner, 2026-12-19): Places is hidden and refuses
        # (StoreRules.locationAllowed), so no location purpose string either (App Privacy: no location).
        for k in ("NSLocationWhenInUseUsageDescription", "NSLocationAlwaysAndWhenInUseUsageDescription",
                  "NSLocationAlwaysUsageDescription", "NSLocationUsageDescription"):
            d.pop(k, None)
    # Driving mode from motion (Driving.swift): asked once, with the app in front, while the
    # setting drivingAuto is on. Refused: driving mode stays as set, never asked again.
    d["NSMotionUsageDescription"] = (
        "Agent Operator notices when you are driving, so your agents keep their spoken replies short. "
        "It reads only whether you are in a moving car, keeps no history, and tells only your own Mac.")
    # push-to-talk: Apple's Push to Talk (PushToTalkLink.swift); needs App.entitlements too.
    # bluetooth-central: his talk button (ButtonLink.swift) and lab subscriptions work in the background.
    # A store copy has no Push to Talk (no entitlement, no team APNs key on the user's Mac; audit 2.4).
    d["UIBackgroundModes"] = ["audio", "bluetooth-central"] if STORE_BUILD else ["audio", "push-to-talk", "bluetooth-central"]
    d["UIRequiredDeviceCapabilities"] = ["arm64"]
    d["UISupportedInterfaceOrientations"] = ["UIInterfaceOrientationPortrait"]
    # Export compliance. A store copy states nothing here: the owner answers Apple's encryption
    # questions himself in App Store Connect (the build shows "Missing Compliance" until he does).
    # The app ships iroh (QUIC with TLS 1.3 in its own Rust code) besides Apple's own TLS.
    # His own ad hoc copy keeps the value it always had.
    if STORE_BUILD:
        d.pop("ITSAppUsesNonExemptEncryption", None)
        d.pop("ITSEncryptionExportComplianceCode", None)
    else:
        d["ITSAppUsesNonExemptEncryption"] = False
    # On-phone transcription (NativeTranscriber.swift, Speech framework). Upload validation can
    # refuse a build that links Speech without this string (ITMS-90683).
    d["NSSpeechRecognitionUsageDescription"] = (
        "Agent Operator can turn what you say into text on this iPhone, so it can send the words to your own Mac.")
    if STORE_BUILD:
        d["NSSpeechRecognitionUsageDescription"] = (
            "Agent Operator turns what you say into text on this iPhone, so only the words go to your Mac.")
    # The Action button's Live Activity (ActionTalk.swift, extension AgentOperatorLive): Apple requires one
    # while an AudioRecordingIntent records.
    d["NSSupportsLiveActivities"] = True
    # Dark only, on purpose (I24): the page is dark, so the keyboard, menus, alerts and the
    # status bar are too, whatever the phone's appearance setting.
    d["UIUserInterfaceStyle"] = "Dark"
    if STORE_BUILD:
        d["AOStoreBuild"] = True
    else:
        d.pop("AOStoreBuild", None)
    # The public pages' address (privacy policy, support) for a store copy's links: site.json
    # "ios": {"store_site": "https://..."}, never in the source. None: the copy shows no links.
    store_site = str(_IOS_SITE.get("store_site") or "").strip().rstrip("/")
    if STORE_BUILD and re.fullmatch(r"https://[^\s\"'<>]+", store_site):
        d["AOStoreSite"] = store_site
    else:
        d.pop("AOStoreSite", None)
    p.write_bytes(plistlib.dumps(d))
    patch_watch_plist()
    write_entitlements()


def patch_watch_plist() -> None:
    """The watch app reads AOStoreBuild too: a store copy has no Probe screen."""
    if not WATCH_PLIST.exists():
        return
    w = plistlib.loads(WATCH_PLIST.read_bytes())
    if STORE_BUILD:
        w["AOStoreBuild"] = True
    else:
        w.pop("AOStoreBuild", None)
    WATCH_PLIST.write_bytes(plistlib.dumps(w))


def write_entitlements() -> None:
    """App.entitlements: Push to Talk and its push (aps-environment) in his copy; none in a store copy."""
    ent = {} if STORE_BUILD else {"aps-environment": "development", "com.apple.developer.push-to-talk": True}
    ENTITLEMENTS.write_bytes(plistlib.dumps(ent))


def write_settings_bundle() -> None:
    b = SRC / "Settings.bundle"
    b.mkdir(exist_ok=True)
    root = {
        "StringsTable": "Root",
        "PreferenceSpecifiers": [
            {"Type": "PSGroupSpecifier", "Title": "Screen",
             "FooterText": "Keeps the iPhone from locking while Agent Operator is open, so hands-free keeps listening."},
            {"Type": "PSToggleSwitchSpecifier", "Title": "Keep screen awake", "Key": "keep_awake", "DefaultValue": not STORE_BUILD},
        ] + ([] if not BRIDGE_URL else [
            # Only with an address: a copy without one has no address to override and no switch
            # (the link is its only route).
            {"Type": "PSGroupSpecifier", "Title": "Bridge",
             "FooterText": f"Leave empty for {BRIDGE_URL}. Takes effect the next time Agent Operator starts."},
            {"Type": "PSTextFieldSpecifier", "Title": "Bridge URL", "Key": "bridge_url", "DefaultValue": "",
             "KeyboardType": "URL", "AutocapitalizationType": "None", "AutocorrectionType": "No"},
            {"Type": "PSGroupSpecifier", "Title": "Connection",
             "FooterText": "Reach your Mac with no Tailscale on this iPhone. Pair with the Mac first, in the app: "
                           "Settings, Connection. Takes effect the next time Agent Operator starts."},
            {"Type": "PSToggleSwitchSpecifier", "Title": "Connect without Tailscale", "Key": "link_enabled", "DefaultValue": False},
        ]) + ([] if STORE_BUILD else [
            # A test switch: not in a store copy (StoreRulesPure.swift lockProbe).
            {"Type": "PSGroupSpecifier", "Title": "Testing",
             "FooterText": "Lock probe: the headphone or ring Play/Pause button tries to open the microphone and logs "
                           "what iOS allows, even with the phone locked. Off for normal use (the button then controls replies)."},
            {"Type": "PSToggleSwitchSpecifier", "Title": "Lock probe: headphone button", "Key": "lock_probe", "DefaultValue": False},
        ]) + ([] if STORE_BUILD else [
            # A store copy has no Push to Talk, so no choice here (StoreRulesPure.swift outsideCapture).
            # The always-on mic (OwnMic.swift, 2026-11-19): the default; ptt goes back to Push to Talk. Also
            # in the app's Settings and the bridge (outsideCapture, alwaysOnMic), the same values.
            {"Type": "PSGroupSpecifier", "Title": "Button outside the app",
             "FooterText": "Always-on mic: once you have opened the app, your Bluetooth button records at once with the "
                           "phone locked or another app in front, with the app's own sounds and no Apple chimes. Its audio "
                           "stays on the phone and is dropped unless you press or turn on a listening mode. The orange mic "
                           "dot stays on and it uses some battery. Push to Talk: as before. Muted turns the mic off too."},
            {"Type": "PSMultiValueSpecifier", "Title": "Records with", "Key": "outside_capture", "DefaultValue": "always",
             "Titles": ["Always-on mic", "Push to Talk"], "Values": ["always", "ptt"]},
        ]) + [
            # The audio lock (build 18, OwnMicPure.swift AudioLock): one steady setup while the app is on.
            # Also in the app's Settings and the bridge (audioLock), the same values.
            {"Type": "PSGroupSpecifier", "Title": "Audio mode",
             "FooterText": "One steady audio setup while the app is on, never changed by a press or a reply. Standard: AirPods "
                           "mic, call quality, other music keeps playing. No echo cancelling: lets Maps speak directions (driving mode uses it). App audio "
                           "only: other music stops. Music: iPhone mic, AirPods stay in full music quality."},
            {"Type": "PSMultiValueSpecifier", "Title": "Audio mode", "Key": "audio_lock", "DefaultValue": "call",
             "Titles": ["Standard", "No echo cancelling", "Call mode, app audio only", "Music mode", "Music mode, app audio only"],
             "Values": ["call", "callPlain", "callSolo", "music", "musicSolo"]},
        ],
    }
    (b / "Root.plist").write_bytes(plistlib.dumps(root))
    (b / "en.lproj").mkdir(exist_ok=True)
    (b / "en.lproj" / "Root.strings").write_text("")


# (size in points, scales, idiom) for the full iPhone and iPad icon set, plus the 1024 marketing icon.
ICON_SPECS = [
    (20, (2, 3), "iphone"), (29, (2, 3), "iphone"), (40, (2, 3), "iphone"), (60, (2, 3), "iphone"),
    (20, (1, 2), "ipad"), (29, (1, 2), "ipad"), (40, (1, 2), "ipad"), (76, (1, 2), "ipad"), (83.5, (2,), "ipad"),
]
BG_HEX = "0f1115"  # web/styles.css --bg


def install_art() -> None:
    """App icon set, launch screen and Now Playing artwork from ios/scripts/make_art.swift."""
    import json, shutil, tempfile
    tmp = Path(tempfile.mkdtemp(prefix="fvart"))
    subprocess.run(["swift", str(IOS / "scripts" / "make_art.swift"), str(tmp)], check=True, capture_output=True)
    master = tmp / "icon-1024.png"

    icon_dir = SRC / "Assets.xcassets" / "AppIcon.appiconset"
    shutil.rmtree(icon_dir, ignore_errors=True)
    icon_dir.mkdir(parents=True)
    images = []
    for pt, scales, idiom in ICON_SPECS:
        for sc in scales:
            px = int(round(pt * sc))
            name = f"icon-{idiom}-{pt:g}@{sc}x.png"
            subprocess.run(["sips", "-z", str(px), str(px), str(master), "--out", str(icon_dir / name)],
                           check=True, capture_output=True)
            images.append({"idiom": idiom, "size": f"{pt:g}x{pt:g}", "scale": f"{sc}x", "filename": name})
    shutil.copy(master, icon_dir / "icon-1024.png")
    images.append({"idiom": "ios-marketing", "size": "1024x1024", "scale": "1x", "filename": "icon-1024.png"})
    (icon_dir / "Contents.json").write_text(json.dumps({"images": images, "info": {"author": "xcode", "version": 1}}, indent=2))

    splash_dir = SRC / "Assets.xcassets" / "Splash.imageset"
    shutil.rmtree(splash_dir, ignore_errors=True)
    splash_dir.mkdir(parents=True)
    shutil.copy(tmp / "splash-2732.png", splash_dir / "splash-2732.png")
    (splash_dir / "Contents.json").write_text(json.dumps({
        "images": [{"idiom": "universal", "filename": "splash-2732.png", "scale": s} for s in ("1x", "2x", "3x")],
        "info": {"author": "xcode", "version": 1}}, indent=2))

    # Launch screen: the splash image on the app background (no white flash around it).
    sb = SRC / "Base.lproj" / "LaunchScreen.storyboard"
    t = sb.read_text()
    r, g, b = (int(BG_HEX[i:i + 2], 16) / 255 for i in (0, 2, 4))
    color = f'<color key="backgroundColor" red="{r:.4f}" green="{g:.4f}" blue="{b:.4f}" alpha="1" colorSpace="custom" customColorSpace="sRGB"/>'
    t = re.sub(r'<color key="backgroundColor"[^>]*/>', color, t, count=1)
    sb.write_text(t)

    # Lock-screen artwork, served from the bundle's public/ folder (see FleetVoiceShell.swift).
    shutil.copy(tmp / "nowplaying-512.png", IOS / "www" / "nowplaying.png")
    shutil.rmtree(tmp, ignore_errors=True)


def sync_capacitor_config():
    """Write the site's bundle id and bridge URL into capacitor.config.json (run before cap sync).
    No address: drop server.url (Capacitor then serves the bundled page; errorPath stays)."""
    import json
    c = _cap()
    if c.get("appId") != BUNDLE_ID or c.get("server", {}).get("url") != (BRIDGE_URL or None):
        c["appId"] = BUNDLE_ID
        if BRIDGE_URL:
            c.setdefault("server", {})["url"] = BRIDGE_URL
        else:
            c.setdefault("server", {}).pop("url", None)
        CAP_CONFIG.write_text(json.dumps(c, indent=2) + "\n")


if __name__ == "__main__":
    sync_capacitor_config()
    patch_pbxproj()
    patch_info_plist()
    write_settings_bundle()
    if "--no-icon" not in sys.argv:
        install_art()
    print("patch-native: done")
