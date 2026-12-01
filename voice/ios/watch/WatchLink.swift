// WatchLink.swift: the watch side of the Apple Watch push-to-talk companion (M1, 2026-11-10).
// Talks to PhoneWatchLink.swift in the iPhone app over WatchConnectivity; the protocol is
// described there. Button start, button end: explicit "start" and "stop" messages, never a
// toggle, so M2 (hold to talk) only changes which gesture sends them (ContentView).
//
// sendMessage from an active watch app wakes the iPhone app in the background, so a press
// always reaches the phone while the phone is in Bluetooth or Wi-Fi range. A press that never
// got there is queued with transferUserInfo (delivered later) so the bridge log still shows it.

import Foundation
import WatchConnectivity
import WatchKit

final class WatchLink: NSObject, ObservableObject, WCSessionDelegate {
    static let shared = WatchLink()

    enum Talk { case idle, starting, listening, stopping }

    @Published private(set) var talk: Talk = .idle
    @Published private(set) var status = "Tap to talk"
    @Published private(set) var reachable = false
    @Published private(set) var probeResult = ""
    @Published private(set) var keep = "off"

    func activate() {
        guard WCSession.isSupported() else { return }
        WCSession.default.delegate = self
        WCSession.default.activate()
        if ProcessInfo.processInfo.environment["FV_WATCH_SELFTEST"] != nil { selfTest() }
    }

    /// Simulator check (FV_WATCH_SELFTEST=1 in the launch environment): ping, probe, start,
    /// stop, printing each reply as "FVWATCH <what> <reply>".
    private func selfTest() {
        let steps: [(String, () -> Void)] = [
            ("ping", { self.send(["op": "ping"], what: "ping") { r, e in Self.out("ping", r, e) } }),
            ("probe", { self.send(["op": "probe"], what: "probe") { r, e in Self.out("probe", r, e) } }),
            ("start", { self.send(["op": "start"], what: "start") { r, e in Self.out("start", r, e) } }),
            ("stop", { self.send(["op": "stop"], what: "stop") { r, e in Self.out("stop", r, e) } }),
        ]
        for (i, step) in steps.enumerated() {
            DispatchQueue.main.asyncAfter(deadline: .now() + 4 + Double(i) * 4) {
                print("FVWATCH send \(step.0) reachable=\(WCSession.default.isReachable)")
                step.1()
            }
        }
    }

    private static func out(_ what: String, _ r: [String: Any], _ err: String?) {
        let keys = r.keys.sorted().map { "\($0)=\(r[$0]!)" }.joined(separator: " ")
        print("FVWATCH \(what) \(err.map { "error=\($0)" } ?? keys)")
        fflush(stdout)
    }

    // MARK: talk (the session on the phone's screen)

    func start() {
        guard talk == .idle else { return }
        WKInterfaceDevice.current().play(.click) // felt at once; .start when the phone confirms
        talk = .starting
        status = "Starting..."
        send(["op": "start"], what: "start") { [self] r, err in
            if let err {
                talk = .idle
                status = err
                return WKInterfaceDevice.current().play(.failure)
            }
            let st = r["state"] as? String ?? "?"
            if r["ok"] as? Bool == true, st == "listening" {
                talk = .listening
                let who = r["session"] as? String
                status = "Listening\(who.map { " to \($0)" } ?? "")  \(rtt(r))"
                WKInterfaceDevice.current().play(.start)
            } else {
                talk = .idle
                status = Self.explain(r)
                WKInterfaceDevice.current().play(.failure)
            }
        }
    }

    func stop() {
        guard talk == .listening || talk == .starting else { return }
        talk = .stopping
        status = "Sending..."
        send(["op": "stop"], what: "stop") { [self] r, err in
            talk = .idle
            if let err {
                status = err
                return WKInterfaceDevice.current().play(.failure)
            }
            let st = r["state"] as? String ?? "?"
            if r["ok"] as? Bool == true, st == "sent" {
                status = "Sent  \(rtt(r))"
                WKInterfaceDevice.current().play(.stop)
            } else if st == "idle" {
                status = "Nothing was open"
                WKInterfaceDevice.current().play(.retry)
            } else {
                status = Self.explain(r)
                WKInterfaceDevice.current().play(.failure)
            }
        }
    }

    // MARK: probe (what the phone allows locked or in the background)

    func probe() {
        probeResult = "Probing..."
        send(["op": "probe"], what: "probe") { [self] r, err in
            if let err {
                probeResult = err
                return WKInterfaceDevice.current().play(.failure)
            }
            probeResult = Self.summary(r) + "  " + rtt(r)
            WKInterfaceDevice.current().play(r["ok"] as? Bool == true ? .success : .failure)
        }
    }

    /// "off" | "play" (keep an audio session running on the phone) | "mic" (keep the mic running)
    func setKeep(_ mode: String) {
        probeResult = "Keep \(mode)..."
        send(["op": "keep", "mode": mode], what: "keep-\(mode)") { [self] r, err in
            if let err {
                probeResult = err
                return WKInterfaceDevice.current().play(.failure)
            }
            keep = r["keep"] as? String ?? keep
            probeResult = "Keep \(keep): \(r["result"] ?? "?")" + ((r["engineErrFourCC"] as? String).map { " \($0)" } ?? "")
            WKInterfaceDevice.current().play(r["ok"] as? Bool == true ? .success : .failure)
        }
    }

    // MARK: transport

    private func send(_ m: [String: Any], what: String, done: @escaping ([String: Any], String?) -> Void) {
        var msg = m
        msg["id"] = UUID().uuidString
        let t0 = Date()
        msg["t"] = t0.timeIntervalSince1970
        let s = WCSession.default
        guard WCSession.isSupported(), s.activationState == .activated else {
            return done([:], "Watch link not ready")
        }
        guard s.isReachable else {
            undelivered(what, err: "not reachable", t: t0)
            return done([:], "iPhone not reachable")
        }
        s.sendMessage(msg, replyHandler: { r in
            var reply = r
            reply["rttMs"] = Int(Date().timeIntervalSince(t0) * 1000)
            DispatchQueue.main.async { done(reply, nil) }
        }, errorHandler: { [self] e in
            let ns = e as NSError
            undelivered(what, err: "\(ns.domain) \(ns.code)", t: t0)
            DispatchQueue.main.async { done([:], "iPhone did not answer (\(ns.code))") }
        })
    }

    /// The bridge should still see a press that never reached the phone.
    private func undelivered(_ what: String, err: String, t: Date) {
        guard WCSession.default.activationState == .activated else { return }
        WCSession.default.transferUserInfo(["op": "undelivered", "what": what, "err": err, "t": t.timeIntervalSince1970])
    }

    private func rtt(_ r: [String: Any]) -> String {
        (r["rttMs"] as? Int).map { "\($0) ms" } ?? ""
    }

    private static func explain(_ r: [String: Any]) -> String {
        switch r["state"] as? String ?? "?" {
        case "background": return "iPhone app not open" + ((r["result"] as? String).map { ": \($0)" } ?? "")
        case "no-page-answer": return "App did not answer (update the web app?)"
        case "no-session": return "Pick a session on the iPhone"
        case let s: return "Failed: \(s)"
        }
    }

    /// One line: where the phone was and what the mic did.
    static func summary(_ r: [String: Any]) -> String {
        var parts = ["\(r["appState"] ?? "?")"]
        if r["locked"] as? Bool == true { parts.append("locked") }
        parts.append("keep \(r["keep"] ?? "?")")
        parts.append("\(r["result"] ?? "?")")
        if let fc = (r["engineErrFourCC"] as? String) ?? (r["activateErrFourCC"] as? String), !fc.isEmpty { parts.append("'\(fc)'") }
        if let code = (r["engineErrCode"] as? Int) ?? (r["activateErrCode"] as? Int) { parts.append("\(code)") }
        if let f = r["frames"] as? Int { parts.append("\(f) frames") }
        return parts.joined(separator: " ")
    }

    // MARK: WCSessionDelegate

    func session(_ s: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {
        DispatchQueue.main.async { self.reachable = s.isReachable }
    }

    func sessionReachabilityDidChange(_ s: WCSession) {
        DispatchQueue.main.async { self.reachable = s.isReachable }
    }

    func session(_ s: WCSession, didReceiveMessage message: [String: Any]) {
        DispatchQueue.main.async { self.fromPhone(message) }
    }

    func session(_ s: WCSession, didReceiveApplicationContext ctx: [String: Any]) {
        // Only a fresh one: the context is the last state, delivered whenever the app runs.
        guard let t = ctx["t"] as? Double, Date().timeIntervalSince1970 - t < 120 else { return }
        DispatchQueue.main.async { self.fromPhone(ctx) }
    }

    /// The phone says a watch message ended on its side (an end phrase sent it, or it was
    /// cancelled on screen): back to idle.
    private func fromPhone(_ m: [String: Any]) {
        guard m["op"] as? String == "ended", talk == .listening else { return }
        talk = .idle
        let why = m["why"] as? String ?? ""
        if why == "cancelled" {
            status = "Cancelled on iPhone"
            WKInterfaceDevice.current().play(.retry)
        } else {
            status = "Sent (\(why))"
            WKInterfaceDevice.current().play(.stop)
        }
    }
}
