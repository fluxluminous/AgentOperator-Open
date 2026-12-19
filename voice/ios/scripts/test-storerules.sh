#!/bin/bash
# Unit test of the store-only switches (StoreRulesPure.swift, 2026-12-19), compiled alone for macOS:
# every rule keeps today's behaviour in his own copy (store false) and turns the switch off in a
# TestFlight or App Store copy built with AO_STORE_BUILD=1.
#   ios/scripts/test-storerules.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp "$IOS/native/App/App/StoreRulesPure.swift" "$TMP/"
cat > "$TMP/main.swift" <<'SWIFT'
import Foundation

var fails = 0
var n = 0
func check(_ ok: Bool, _ what: String) { n += 1; print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }
typealias R = StoreRules

// His own copy: unchanged.
check(R.silentHold(asked: nil, store: false), "own: silent hold defaults on")
check(R.silentHold(asked: true, store: false), "own: silent hold as asked (on)")
check(!R.silentHold(asked: false, store: false), "own: silent hold as asked (off)")
check(R.silentKeepAlive(store: false), "own: Action reply silent loop")
check(R.backgroundAlertPoll(store: false), "own: background alert poll")
check(R.keepAwakeDefault(store: false), "own: keep awake on by default")
check(R.applePushToTalk(store: false), "own: Push to Talk")
check(R.outsideCapture("ptt", store: false) == "ptt", "own: outside capture ptt kept")
check(R.outsideCapture(nil, store: false) == nil, "own: outside capture unset stays unset")
check(R.lockProbe(true, store: false) && !R.lockProbe(false, store: false), "own: lock probe as set")
check(R.bleLabAllows(op: "scan", source: "agent", store: false), "own: agents drive the lab")
check(R.bleLabAllows(op: "write", source: "agent", store: false), "own: agents write")

// A store copy: every switch off.
check(!R.silentHold(asked: nil, store: true), "store: no silent hold by default")
check(!R.silentHold(asked: true, store: true), "store: no silent hold even when the page asks")
check(!R.silentKeepAlive(store: true), "store: no Action reply silent loop")
check(!R.backgroundAlertPoll(store: true), "store: no background alert poll")
check(!R.keepAwakeDefault(store: true), "store: keep awake off by default")
check(!R.applePushToTalk(store: true), "store: no Push to Talk")
check(R.outsideCapture("ptt", store: true) == "always", "store: ptt becomes the always-on mic")
check(R.outsideCapture(nil, store: true) == "always", "store: unset is the always-on mic")
check(!R.lockProbe(true, store: true), "store: no lock probe")
check(!R.bleLabAllows(op: "scan", source: "agent", store: true), "store: agents cannot scan")
check(!R.bleLabAllows(op: "write", source: "agent", store: true), "store: agents cannot write")
check(R.bleLabAllows(op: "scan", source: "owner", store: true), "store: the lab screen's own scan works")
check(R.bleLabAllows(op: "end_session", source: "agent", store: true), "store: clean-up still goes through")
check(!R.bleLabRefusal.contains("\u{2014}"), "store: refusal has no em dash")

// Store gaps (2026-12-19): the mic with the app closed, the Keychain after a reinstall.
check(!R.micForegroundOnly(backgroundOn: false, store: false), "own: the mic is never foreground only")
check(!R.micForegroundOnly(backgroundOn: true, store: false), "own: the setting changes nothing")
check(R.micForegroundOnly(backgroundOn: false, store: true), "store: off by default, the mic runs only in front")
check(!R.micForegroundOnly(backgroundOn: true, store: true), "store: Listen with the app closed on, it keeps running")
check(!R.clearKeychainAtLaunch(installedFlag: false, store: false), "own: keys are never cleared")
check(R.clearKeychainAtLaunch(installedFlag: false, store: true), "store: first launch after an install clears old keys")
check(!R.clearKeychainAtLaunch(installedFlag: true, store: true), "store: later launches keep the keys")
check(R.locationAllowed(store: false), "own: Places and location as today")
check(!R.locationAllowed(store: true), "store: no location in 1.0")

print("\(n - fails)/\(n) passed")
exit(fails == 0 ? 0 : 1)
SWIFT
cd "$TMP" && swiftc -O -o storerules StoreRulesPure.swift main.swift && ./storerules
