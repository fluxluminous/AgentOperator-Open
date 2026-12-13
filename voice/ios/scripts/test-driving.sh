#!/bin/bash
# Unit test of driving mode from motion (DrivingPure.swift, 2026-11-29), compiled alone for
# macOS: the classes, on after confident automotive holds, off after a clear stop holds or
# after parked (automotive with stationary, or low confidence) holds 5 min, off at once on
# arriving at a saved place, never touching a value set by hand, red lights, a replay after the
# app slept, the deadline, what to post.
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
let ON = DrivingRules.onHoldSec, OFF = DrivingRules.offHoldSec, PARK = DrivingRules.parkedHoldSec
let T0 = 1_800_000_000.0

// MARK: classes and constants
check(ON == 25 && OFF == 180 && PARK == 300 && DrivingRules.minConfidence == 1, "thresholds: on 25 s, off 3 min, parked 5 min, medium confidence")
check(P.classify(automotive: true, stationary: false, confidence: 2) == .drive && P.classify(automotive: true, stationary: false, confidence: 1) == .drive, "automotive medium or high: drive")
check(P.classify(automotive: true, stationary: false, confidence: 0) == .parked, "automotive low: parked")
check(P.classify(automotive: true, stationary: true, confidence: 2) == .parked && P.classify(automotive: true, stationary: true, confidence: 0) == .parked, "automotive and stationary: parked")
check(P.classify(automotive: false, stationary: false, confidence: 2) == .notDrive && P.classify(automotive: false, stationary: true, confidence: 0) == .notDrive, "no automotive: not driving")
check(P.reason(driving: true, from: .drive) == "moving 25 s" && P.reason(driving: false, from: .notDrive) == "not in a car 180 s"
      && P.reason(driving: false, from: .parked) == "parked 300 s", "reasons for the log")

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
d.feed(at: T0 + 10, .parked)
d.feed(at: T0 + 20, .drive)
check(!d.settle(now: T0 + 40) && !d.driving, "low confidence or stationary breaks the run: the wait starts again")
check(d.settle(now: T0 + 45) && d.driving, "25 s after the confident report again: on")
d = DrivingDetector()
d.feed(at: T0, .parked)
check(!d.settle(now: T0 + 3600) && !d.driving, "parked or low confidence only: never on")
check(d.deadline == nil, "parked while off: no deadline")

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
d.feed(at: T0 + 100, .parked)                         // low confidence
check(d.deadline == T0 + 100 + PARK, "low-confidence car: off due 5 min later")
check(!d.settle(now: T0 + 100 + PARK - 1) && d.driving, "4:59 of low confidence: still on")
check(d.settle(now: T0 + 100 + PARK) && !d.driving, "5 min of low-confidence car: off")
d = DrivingDetector()
d.feed(at: T0, .drive)
d.settle(now: T0 + 60)
d.feed(at: T0 + 1000, .notDrive)
d.feed(at: T0 + 1100, .parked)
check(!d.settle(now: T0 + 1000 + OFF + 10) && d.driving, "parked in a stop restarts the wait")

// MARK: parked (automotive and stationary: CoreMotion's word for a parked car, 2026-12-01)
d = DrivingDetector()
d.feed(at: T0, .drive)
d.settle(now: T0 + 60)
d.feed(at: T0 + 1000, .parked)                        // parked at the shop
check(d.driving && d.deadline == T0 + 1000 + PARK, "parked: still on, off due 5 min later")
check(!d.settle(now: T0 + 1000 + PARK - 1) && d.driving, "4:59 parked: still on")
check(d.settle(now: T0 + 1000 + PARK) && !d.driving, "5 min parked: off")
check(d.deadline == nil, "off and parked: no deadline")
check(!d.settle(now: T0 + 9000) && !d.driving, "parked for hours after: stays off")
d.feed(at: T0 + 9000, .drive)
check(d.settle(now: T0 + 9000 + ON) && d.driving, "the next drive turns it on again")
d = DrivingDetector()
d.feed(at: T0, .drive)
d.settle(now: T0 + 60)
d.feed(at: T0 + 1000, .parked)                        // a long red light, or a jam
d.feed(at: T0 + 1000 + PARK - 10, .drive)             // moving again before 5 min
check(d.driving && d.deadline == nil, "a stop under 5 min, then moving: stays on, wait cleared")
check(!d.settle(now: T0 + 1000 + PARK + 600) && d.driving, "and keeps driving")
d.feed(at: T0 + 2000, .parked)
d.feed(at: T0 + 2100, .parked)                        // a repeat report keeps the start
check(d.deadline == T0 + 2000 + PARK, "a repeated parked report does not restart the wait")
var u = DrivingDetector()                             // a detector stored by an older build
u.feed(at: T0, .drive); u.settle(now: T0 + 60); u.feed(at: T0 + 100, .unsure)
check(u.settle(now: T0 + 100 + PARK) && !u.driving, "a stored unsure class counts as parked")

// MARK: arrival at a saved place
d = DrivingDetector()
d.feed(at: T0, .drive)
d.settle(now: T0 + 60)
check(d.arrived(now: T0 + 1000) && !d.driving, "arrival while motion has it on: off at once")
check(d.cls == .notDrive && d.since == T0 + 1000 && d.lastAt == T0 + 1000 && d.deadline == nil, "arrival clears the drive reading")
check(!d.feed(at: T0 + 500, .drive) && !d.settle(now: T0 + 2000) && !d.driving, "the drive before arrival, replayed, cannot turn it on again")
check(P.shouldPost(driving: d.driving, posted: true), "arrival posts off to the bridge")
d.feed(at: T0 + 5000, .drive)
check(d.settle(now: T0 + 5000 + ON) && d.driving, "the next drive turns it on and is posted again")
check(P.shouldPost(driving: d.driving, posted: false), "posted again: the bridge took off at arrival")

// MARK: a value set by hand (bridge: drivingMode on while the detector says not driving)
var m = DrivingDetector()
m.feed(at: T0, .parked)
check(!m.settle(now: T0 + 3600) && !m.driving, "manual on, sitting parked an hour: the detector changes nothing")
check(!m.arrived(now: T0 + 3600), "manual on, arriving at a place: nothing to turn off")
check(!P.shouldPost(driving: m.driving, posted: false), "so nothing is posted and the hand value stands")
m = DrivingDetector()
m.feed(at: T0, .notDrive)
check(!m.settle(now: T0 + 3600) && !m.driving && !m.arrived(now: T0 + 3600), "manual on, walking: untouched")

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
