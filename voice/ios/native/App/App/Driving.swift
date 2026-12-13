import Foundation
import CoreMotion
import UIKit
import Capacitor

// Driving mode from the phone's motion (2026-11-29). Decisions live in DrivingPure.swift
// (ios/scripts/test-driving.sh); this file only feeds CoreMotion's activity reports in and
// posts the verdict to the bridge (POST api/driving/motion), which applies it while the global
// setting drivingAuto is on (bridge driving.py).
//
// - Motion access is asked once, with the app in front and drivingAuto on (the page's
//   configure call after it loads, or the app coming to the front). Refused: nothing runs and
//   nothing is asked again; driving mode simply stays as set.
// - While the app runs (in front, or in the background through its audio, Push to Talk or
//   Bluetooth modes) live reports arrive and a timer settles the waits. While iOS has it
//   suspended nothing runs; at the next wake (launch, front, a live report on resume) a
//   catch-up replays CoreMotion's history (queryActivityStarting) through the machine, so the
//   verdict catches up then. A post that cannot reach the bridge is tried again at the next
//   catch-up, tick or wake.
// - Logs carry the verdict and the class only, never a place: driving-class at each class
//   change (with CoreMotion's flags), driving-motion at each on or off with its reason.

final class DrivingMotion {
    static let shared = DrivingMotion()

    private let defaults = UserDefaults.standard
    private let kAuto = "driving.auto", kAsked = "driving.asked", kDetector = "driving.detector",
                kPosted = "driving.posted", kDevice = "driving.device"
    private let manager = CMMotionActivityManager()
    private var running = false
    private var timer: Timer?
    private var posting = false
    private var observers: [NSObjectProtocol] = []

    private var auto: Bool {
        get { defaults.object(forKey: kAuto) as? Bool ?? true }
        set { defaults.set(newValue, forKey: kAuto) }
    }

    private var detector: DrivingDetector {
        get { defaults.data(forKey: kDetector).flatMap { try? JSONDecoder().decode(DrivingDetector.self, from: $0) } ?? DrivingDetector() }
        set { defaults.set(try? JSONEncoder().encode(newValue), forKey: kDetector) }
    }

    /// What the bridge last took (nil: nothing posted yet).
    private var posted: Bool? {
        get { defaults.object(forKey: kPosted) as? Bool }
        set { if let v = newValue { defaults.set(v, forKey: kPosted) } else { defaults.removeObject(forKey: kPosted) } }
    }

    private var device: String {
        get { defaults.string(forKey: kDevice) ?? "" }
        set { defaults.set(newValue, forKey: kDevice) }
    }

    private var authWord: String {
        switch CMMotionActivityManager.authorizationStatus() {
        case .authorized: return "authorized"
        case .denied: return "denied"
        case .restricted: return "restricted"
        case .notDetermined: return "notDetermined"
        @unknown default: return "unknown"
        }
    }

    private func onMain(_ f: @escaping () -> Void) {
        if Thread.isMainThread { f() } else { DispatchQueue.main.async(execute: f) }
    }

    /// AppDelegate, every launch (in front or a background relaunch). Never prompts.
    func launch() {
        onMain {
            if self.observers.isEmpty {
                let nc = NotificationCenter.default
                self.observers.append(nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
                    self?.maybeAsk()
                    self?.catchUp("front")
                })
            }
            self.start("launch")
        }
    }

    /// The page: drivingAuto and its device id, after it loads and when the setting changes.
    func configure(auto a: Bool, device dev: String) {
        onMain {
            if !dev.isEmpty { self.device = dev }
            let changed = a != self.auto
            self.auto = a
            if changed { NativeEventLog.shared.send("driving-auto", ["auto": a, "auth": self.authWord]) }
            if a {
                self.maybeAsk()
                self.start("configure")
            } else {
                self.stop()
            }
        }
    }

    /// The motion verdict while the detector owns driving mode (drivingAuto on), any thread: the
    /// cue plan (CueLoudNow) takes it with the page's flag, which may be older while locked.
    var drivingNow: Bool { auto && detector.driving }

    func status() -> [String: Any] {
        let d = detector
        return ["available": CMMotionActivityManager.isActivityAvailable(), "auto": auto, "auth": authWord,
                "asked": defaults.bool(forKey: kAsked), "running": running, "driving": d.driving,
                "class": d.cls.rawValue, "posted": posted.map { $0 ? "on" : "off" } ?? "none"]
    }

    /// The one motion prompt: app in front, automatic on, never asked before.
    private func maybeAsk() {
        guard auto, CMMotionActivityManager.isActivityAvailable(),
              CMMotionActivityManager.authorizationStatus() == .notDetermined,
              !defaults.bool(forKey: kAsked), UIApplication.shared.applicationState == .active else { return }
        defaults.set(true, forKey: kAsked)
        NativeEventLog.shared.send("driving-ask", [:])
        // The first query raises iOS's motion prompt; its answer comes back here.
        manager.queryActivityStarting(from: Date(timeIntervalSinceNow: -60), to: Date(), to: .main) { [weak self] _, _ in
            guard let self else { return }
            NativeEventLog.shared.send("driving-auth", ["auth": self.authWord])
            self.start("granted")
        }
    }

    private func start(_ why: String) {
        guard auto, CMMotionActivityManager.isActivityAvailable() else { return }
        let status = CMMotionActivityManager.authorizationStatus()
        if status == .denied || status == .restricted {
            // Refused (or taken back): no detector. If it had turned driving mode on, say off once.
            if posted == true {
                var d = detector
                d.driving = false
                detector = d
                post(why: "motion refused")
            }
            return
        }
        guard status == .authorized else { return }
        if !running {
            running = true
            manager.startActivityUpdates(to: .main) { [weak self] a in
                guard let self, let a else { return }
                self.catchUp("live", then: a)
            }
            NativeEventLog.shared.send("driving-watch", ["why": why])
        }
        catchUp(why)
    }

    private func stop() {
        if running { manager.stopActivityUpdates() }
        running = false
        timer?.invalidate()
        timer = nil
    }

    /// Replay what CoreMotion saw since the last report, then the live one (if any), then decide.
    private func catchUp(_ why: String, then live: CMMotionActivity? = nil) {
        guard auto, CMMotionActivityManager.authorizationStatus() == .authorized else { return }
        let now = Date().timeIntervalSince1970
        let from = DrivingPure.catchUpFrom(lastAt: detector.lastAt, now: now)
        manager.queryActivityStarting(from: Date(timeIntervalSince1970: from), to: Date(), to: .main) { [weak self] list, _ in
            guard let self else { return }
            var d = self.detector
            let step = { (at: Double, a: CMMotionActivity, src: String) in
                let prev = d.cls
                let c = DrivingPure.classify(automotive: a.automotive, stationary: a.stationary, confidence: a.confidence.rawValue)
                if d.feed(at: at, c) { self.logVerdict(d, why: why, reason: DrivingPure.reason(driving: d.driving, from: prev)) }
                if d.cls != prev {
                    NativeEventLog.shared.send("driving-class", ["class": d.cls.rawValue, "from": prev.rawValue, "automotive": a.automotive,
                                                                 "stationary": a.stationary, "confidence": a.confidence.rawValue, "src": src])
                }
            }
            for a in list ?? [] { step(a.startDate.timeIntervalSince1970, a, "replay") }
            if let a = live { step(max(a.startDate.timeIntervalSince1970, d.lastAt), a, "live") }
            if d.settle(now: Date().timeIntervalSince1970) { self.logVerdict(d, why: why, reason: DrivingPure.reason(driving: d.driving, from: d.cls)) }
            self.detector = d
            self.post(why: why)
            self.schedule()
        }
    }

    /// One timer at the machine's next deadline (only fires while the app runs).
    private func schedule() {
        timer?.invalidate()
        timer = nil
        guard running, let at = detector.deadline else { return }
        let wait = max(1, at - Date().timeIntervalSince1970 + 0.5)
        timer = Timer.scheduledTimer(withTimeInterval: wait, repeats: false) { [weak self] _ in
            guard let self else { return }
            var d = self.detector
            if d.settle(now: Date().timeIntervalSince1970) {
                self.detector = d
                self.logVerdict(d, why: "tick", reason: DrivingPure.reason(driving: d.driving, from: d.cls))
            }
            self.post(why: "tick")
            self.schedule()
        }
    }

    /// One line per on or off decision, with its reason.
    private func logVerdict(_ d: DrivingDetector, why: String, reason: String) {
        NativeEventLog.shared.send("driving-motion", ["driving": d.driving, "class": d.cls.rawValue, "why": why, "reason": reason,
                                                      "background": UIApplication.shared.applicationState != .active])
    }

    /// Places.swift, entering a saved place: off at once if motion had turned it on (a value set
    /// by hand while the detector says not driving is left alone), then tell the bridge.
    func arrived() {
        onMain {
            guard self.auto else { return }
            var d = self.detector
            guard d.arrived(now: Date().timeIntervalSince1970) else { return }
            self.detector = d
            self.logVerdict(d, why: "place", reason: "arrived at a saved place")
            self.post(why: "place")
            self.schedule()
        }
    }

    /// Post the verdict when it differs from what the bridge last took; one at a time.
    private func post(why: String) {
        let d = detector
        guard !posting, DrivingPure.shouldPost(driving: d.driving, posted: posted) else { return }
        NativeEventLog.shared.ensureBaseURL()
        guard let base = NativeEventLog.shared.baseURL, let url = URL(string: "api/driving/motion", relativeTo: base),
              let data = try? JSONSerialization.data(withJSONObject: DrivingPure.body(driving: d.driving, at: Date().timeIntervalSince1970,
                                                                                       device: device, why: why)) else { return }
        posting = true
        var r = URLRequest(url: url, timeoutInterval: 10)
        r.httpMethod = "POST"
        r.httpBody = data
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.setValue(NativeEventLog.shared.userAgent, forHTTPHeaderField: "User-Agent")
        var bg = UIBackgroundTaskIdentifier.invalid
        bg = UIApplication.shared.beginBackgroundTask(withName: "driving") {
            UIApplication.shared.endBackgroundTask(bg)
            bg = .invalid
        }
        URLSession.shared.dataTask(with: r) { body, resp, err in
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            let done = DrivingPure.postDone(status: code, networkError: err != nil)
            let ans = body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            DispatchQueue.main.async {
                self.posting = false
                if done { self.posted = d.driving }
                NativeEventLog.shared.send("driving-post", ["driving": d.driving, "status": code, "why": why,
                                                            "applied": (ans?["applied"] as? Bool) ?? false,
                                                            "said": (ans?["why"] as? String) ?? ""])
                if done, self.detector.driving != d.driving { self.post(why: why) } // it changed meanwhile
                if !done, self.running { // off the tailnet or the bridge down: again in a while
                    DispatchQueue.main.asyncAfter(deadline: .now() + 30) { self.post(why: "retry") }
                }
                if bg != .invalid { UIApplication.shared.endBackgroundTask(bg); bg = .invalid }
            }
        }.resume()
    }
}

/// Capacitor.Plugins.DrivingMotion (voice/web/app.js configureDrivingMotion).
public class DrivingMotionPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "DrivingMotionPlugin"
    public let jsName = "DrivingMotion"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "configure", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
    ]

    /// {auto, device}
    @objc func configure(_ call: CAPPluginCall) {
        let a = call.getBool("auto") ?? true
        let dev = call.getString("device") ?? ""
        DispatchQueue.main.async {
            DrivingMotion.shared.configure(auto: a, device: dev)
            call.resolve(DrivingMotion.shared.status())
        }
    }

    @objc func status(_ call: CAPPluginCall) {
        DispatchQueue.main.async { call.resolve(DrivingMotion.shared.status()) }
    }
}
