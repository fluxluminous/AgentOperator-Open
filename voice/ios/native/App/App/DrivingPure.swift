import Foundation

// Driving mode from the phone's motion: the decisions, no CoreMotion here, so
// ios/scripts/test-driving.sh compiles this file alone. The shell is Driving.swift.
//
// It turns on by itself once driving is detected with confidence.
// CoreMotion's activity reports arrive only when the activity changes, so each report holds
// until the next one: the machine keeps the current class and when it began, and decides at a
// report or at a tick (the deadline it names).
//   on:  "drive" (automotive at medium or high confidence) held for onHoldSec.
//   off: "notDrive" (any report without automotive) held for offHoldSec, so a red light or a
//        short stop never turns it off. A stop usually still reports automotive (with stationary).
//   "unsure" (automotive at low confidence) starts neither: it breaks a run toward on and
//        restarts the wait toward off.
// A passenger looks the same as a driver; accepted for now.

enum DrivingRules {
    /// Confident automotive must hold this long before driving mode turns on.
    static let onHoldSec: Double = 25
    /// Clearly not automotive must hold this long before it turns off.
    static let offHoldSec: Double = 180
    /// CMMotionActivityConfidence: 0 low, 1 medium, 2 high.
    static let minConfidence = 1
    /// How far back a catch-up looks when nothing was seen before (CoreMotion keeps 7 days).
    static let catchUpMaxSec: Double = 6 * 3600
}

enum MotionClass: String, Codable { case drive, notDrive, unsure }

enum DrivingPure {
    static func classify(automotive: Bool, confidence: Int) -> MotionClass {
        guard automotive else { return .notDrive }
        return confidence >= DrivingRules.minConfidence ? .drive : .unsure
    }

    /// Where a catch-up query starts: the newest report already seen, at most catchUpMaxSec back.
    static func catchUpFrom(lastAt: Double, now: Double) -> Double {
        max(lastAt, now - DrivingRules.catchUpMaxSec)
    }

    /// Whether to post, and what: the verdict differs from what the bridge last took.
    static func shouldPost(driving: Bool, posted: Bool?) -> Bool { posted != driving }

    /// A post's answer: done (2xx, or a bridge too old for the route), or try again later.
    static func postDone(status: Int, networkError: Bool) -> Bool {
        if networkError { return false }
        return (200..<300).contains(status) || status == 404 || status == 400
    }

    static func body(driving: Bool, at: Double, device: String, why: String) -> [String: Any] {
        ["driving": driving, "at": Int64(at * 1000), "device": device.isEmpty ? "phone" : device, "why": why]
    }
}

struct DrivingDetector: Codable, Equatable {
    var driving = false
    var cls: MotionClass = .notDrive
    /// When the current class began (seconds since 1970).
    var since: Double = 0
    /// The newest report fed (seconds since 1970).
    var lastAt: Double = 0

    /// A report: CoreMotion's activity class and its start. Older than the last one: ignored.
    /// Returns true when the verdict changed (by this report or the time before it).
    @discardableResult
    mutating func feed(at: Double, _ c: MotionClass) -> Bool {
        guard at >= lastAt else { return false }
        let before = driving
        settle(now: at) // the previous class up to this report (the app may have been asleep)
        if c != cls || since == 0 {
            cls = c
            since = at
        }
        lastAt = at
        settle(now: at)
        return driving != before
    }

    /// Time passes with no new report. Returns true when the verdict changed.
    @discardableResult
    mutating func settle(now: Double) -> Bool {
        if !driving, cls == .drive, now - since >= DrivingRules.onHoldSec {
            driving = true
            return true
        }
        if driving, cls == .notDrive, now - since >= DrivingRules.offHoldSec {
            driving = false
            return true
        }
        return false
    }

    /// When the verdict would change if nothing new arrives (for a timer), or nil.
    var deadline: Double? {
        if !driving, cls == .drive { return since + DrivingRules.onHoldSec }
        if driving, cls == .notDrive { return since + DrivingRules.offHoldSec }
        return nil
    }
}
