#!/bin/bash
# Unit test of driving mode from motion (DrivingPure.swift, 2026-11-29), compiled alone for
# macOS: the classes, on after confident automotive holds, off only after a clear stop holds,
# red lights and low confidence, a replay after the app slept, the deadline, what to post.
#   ios/scripts/test-driving.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp "$IOS/native/App/App/DrivingPure.swift" "$TMP/"
cat > "$TMP/main.swift" <<'SWIFT'
import Foundation

var fails = 0
var n = 0
func check(_ ok: Bool, _ what: String) { n += 1; print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }
typealias P = DrivingPure
let ON = DrivingRules.onHoldSec, OFF = DrivingRules.offHoldSec
let T0 = 1_800_000_000.0

// MARK: classes and constants
check(ON == 25 && OFF == 180 && DrivingRules.minConfidence == 1, "thresholds: on 25 s, off 3 min, medium confidence")
check(P.classify(automotive: true, confidence: 2) == .drive && P.classify(automotive: true, confidence: 1) == .drive, "automotive medium or high: drive")
check(P.classify(automotive: true, confidence: 0) == .unsure, "automotive low: unsure")
check(P.classify(automotive: false, confidence: 2) == .notDrive && P.classify(automotive: false, confidence: 0) == .notDrive, "no automotive: not driving")

// MARK: on
var d = DrivingDetector()
check(!d.feed(at: T0, .drive) && !d.driving, "a drive report alone: not yet")
check(d.deadline == T0 + ON, "deadline: on at the hold's end")
check(!d.settle(now: T0 + ON - 1) && !d.driving, "24 s: not yet")
check(d.settle(now: T0 + ON) && d.driving, "25 s of confident automotive: on")
check(!d.settle(now: T0 + 1000) && d.driving, "stays on")
check(d.deadline == nil, "driving and still automotive: no deadline")

// a short burst does not turn it on
d = DrivingDetector()
d.feed(at: T0, .drive)
d.feed(at: T0 + 10, .notDrive)
check(!d.settle(now: T0 + 500) && !d.driving, "10 s of automotive, then walking: never on")
d = DrivingDetector()
d.feed(at: T0, .drive)
d.feed(at: T0 + 10, .unsure)
d.feed(at: T0 + 20, .drive)
check(!d.settle(now: T0 + 40) && !d.driving, "low confidence breaks the run: the wait starts again")
check(d.settle(now: T0 + 45) && d.driving, "25 s after the confident report again: on")
d = DrivingDetector()
d.feed(at: T0, .unsure)
check(!d.settle(now: T0 + 3600) && !d.driving, "low confidence only: never on")
check(d.deadline == nil, "low confidence: no deadline")

// MARK: off
d = DrivingDetector()
d.feed(at: T0, .drive)
d.settle(now: T0 + 60)
d.feed(at: T0 + 100, .notDrive)                       // a stop
check(d.driving && d.deadline == T0 + 100 + OFF, "a stop: still on, off due 3 min later")
check(!d.settle(now: T0 + 100 + OFF - 1) && d.driving, "2:59 stopped: still on")
d.feed(at: T0 + 200, .drive)                          // the light turns green
check(d.driving && d.deadline == nil, "moving again before 3 min: stays on, wait cleared")
d.feed(at: T0 + 300, .notDrive)
d.feed(at: T0 + 350, .notDrive)                       // a repeat report keeps the start of the stop
check(d.deadline == T0 + 300 + OFF, "a repeated stop report does not restart the wait")
check(d.settle(now: T0 + 300 + OFF) && !d.driving, "3 min clearly not automotive: off")
d = DrivingDetector()
d.feed(at: T0, .drive)
d.settle(now: T0 + 60)
d.feed(at: T0 + 100, .unsure)
check(!d.settle(now: T0 + 2000) && d.driving, "low-confidence automotive (a slow crawl) never turns it off")
d.feed(at: T0 + 2000, .notDrive)
d.feed(at: T0 + 2100, .unsure)
check(!d.settle(now: T0 + 2000 + OFF + 10) && d.driving, "unsure in the stop restarts the wait")

// MARK: replay after the app slept (catch-up feeds the history in order)
d = DrivingDetector()
d.feed(at: T0, .notDrive)
d.feed(at: T0 + 60, .drive)                           // drove for 20 min while suspended
d.feed(at: T0 + 1260, .notDrive)                      // parked
check(d.driving, "replay: the drive between reports turned it on")
d.settle(now: T0 + 1260 + 60)
check(d.driving, "replay ending 1 min after parking: still on")
check(d.settle(now: T0 + 1260 + OFF) && !d.driving, "then off at 3 min")
d = DrivingDetector()
d.feed(at: T0 + 60, .drive)
d.feed(at: T0 + 1260, .notDrive)
d.settle(now: T0 + 5000)
check(!d.driving, "a whole drive inside a long sleep: ends off (nothing to post if it was off)")
let snap = d
check(!d.feed(at: T0 + 100, .drive) && d == snap, "an older report than the last is ignored")
check(!d.feed(at: T0 + 5000, .notDrive) && d.lastAt == T0 + 5000, "the same class again: only the time moves")

// MARK: catch-up window, posting
check(P.catchUpFrom(lastAt: 0, now: T0) == T0 - DrivingRules.catchUpMaxSec, "nothing seen: six hours back")
check(P.catchUpFrom(lastAt: T0 - 60, now: T0) == T0 - 60, "else from the last report")
check(P.shouldPost(driving: false, posted: nil) && P.shouldPost(driving: true, posted: false), "post when the bridge has not taken it")
check(!P.shouldPost(driving: true, posted: true), "no post when it already has")
check(P.postDone(status: 200, networkError: false) && P.postDone(status: 404, networkError: false), "done: 2xx, or a bridge without the route")
check(!P.postDone(status: 0, networkError: true) && !P.postDone(status: 503, networkError: false), "again later: no network, bridge down")
let b = P.body(driving: true, at: 1.5, device: "", why: "live")
check(b["driving"] as? Bool == true && b["at"] as? Int64 == 1500 && b["device"] as? String == "phone" && b.count == 4, "body: verdict, ms, device, why; nothing else")

// MARK: Codable round trip (kept in UserDefaults)
var k = DrivingDetector()
k.feed(at: T0, .drive)
k.settle(now: T0 + 30)
let back = try! JSONDecoder().decode(DrivingDetector.self, from: JSONEncoder().encode(k))
check(back == k && back.driving, "the state survives a relaunch")

print(fails == 0 ? "PASS (\(n) checks)" : "FAIL \(fails) of \(n)")
exit(fails == 0 ? 0 : 1)
SWIFT
swiftc -O -o "$TMP/test" "$TMP/DrivingPure.swift" "$TMP/main.swift" 2>&1 | grep -v "^$" || true
"$TMP/test"
