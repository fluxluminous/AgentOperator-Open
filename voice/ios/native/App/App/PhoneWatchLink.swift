// PhoneWatchLink.swift: the iPhone side of the Apple Watch push-to-talk companion (M1,
// 2026-11-10; plan in the operator's handoff/apple-watch-ptt-plan-2026-11-10.md).
//
// Protocol (watch -> phone, WCSession.sendMessage with a reply; watch app in voice/ios/watch):
//   {op: "start" | "stop", id, t}  button start, button end. App active: forwarded to the page
//                                  (fvNative._emit("watch", {op, id, lagMs})); the page answers
//                                  through the fvaudio channel {op: "watch", id, ok, state} and
//                                  that answer is the reply. App not active: a "start" runs the
//                                  lock probe (can the mic open from here?) and replies with it.
//   {op: "probe", id, t}           the lock probe now (LockProbe.attempt)
//   {op: "keep", mode, id, t}      arm a probe keep mode: "off" | "play" | "mic" (LockProbe)
//   {op: "ping", id, t}            reachability and round trip only
// Phone -> watch: {op: "ended", why} when a watch message ended some other way (an end phrase,
// the cancel button), by sendMessage when reachable, else updateApplicationContext.
// Watch -> phone transferUserInfo {op: "undelivered", what, err, t}: a press the phone never got.
//
// Logged to the bridge (voice/scripts/app-events.sh --ev watch,lock-probe): watch-msg (every
// message: op, appState, locked, lagMs), watch-undelivered, watch-link, lock-probe (every mic
// attempt with its exact result), lock-probe-keep (keep mode changes and a heartbeat every
// 20 s while one is on). Probe results are kept on the phone until the bridge accepts them,
// so a result from a locked phone with no network still arrives later (sentLate: true).

import AVFoundation
import MediaPlayer
import UIKit
import WatchConnectivity
import WebKit

final class PhoneWatchLink: NSObject, WCSessionDelegate {
    static let shared = PhoneWatchLink()
    private var pending: [String: (timer: DispatchWorkItem, reply: ([String: Any]) -> Void, ctx: [String: Any])] = [:]
    private var observers: [NSObjectProtocol] = []

    /// AppDelegate.didFinishLaunching (also on a background launch by the watch).
    func activate() {
        NativeEventLog.shared.ensureBaseURL()
        LockProbe.shared.start()
        if observers.isEmpty {
            observers.append(NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
                ReliableLog.shared.flush()
                LockProbe.shared.syncRemoteCommands()
            })
        }
        ReliableLog.shared.flush()
        guard WCSession.isSupported() else { return }
        WCSession.default.delegate = self
        WCSession.default.activate()
    }

    // MARK: WCSessionDelegate

    func session(_ s: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {
        var d: [String: Any] = ["what": "activated", "state": state.rawValue, "paired": s.isPaired, "installed": s.isWatchAppInstalled]
        if let e = error as NSError? { d["errDomain"] = e.domain; d["errCode"] = e.code }
        NativeEventLog.shared.send("watch-link", d)
    }

    func sessionDidBecomeInactive(_ s: WCSession) {}

    func sessionDidDeactivate(_ s: WCSession) {
        WCSession.default.activate() // a watch switch: talk to the new one
    }

    func sessionWatchStateDidChange(_ s: WCSession) {
        NativeEventLog.shared.send("watch-link", ["what": "watch-state", "paired": s.isPaired, "installed": s.isWatchAppInstalled])
    }

    func session(_ s: WCSession, didReceiveMessage message: [String: Any], replyHandler: @escaping ([String: Any]) -> Void) {
        DispatchQueue.main.async { self.handle(message, reply: replyHandler) }
    }

    func session(_ s: WCSession, didReceiveMessage message: [String: Any]) {
        DispatchQueue.main.async { self.handle(message, reply: { _ in }) }
    }

    func session(_ s: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
        DispatchQueue.main.async {
            var d = Self.plain(userInfo)
            d["what"] = d["what"] ?? "?"
            if let t = userInfo["t"] as? Double { d["t"] = Int(t * 1000) } // when the press happened
            ReliableLog.shared.record("watch-undelivered", d)
        }
    }

    // MARK: messages

    /// Main thread.
    private func handle(_ m: [String: Any], reply: @escaping ([String: Any]) -> Void) {
        let op = m["op"] as? String ?? "?"
        let id = m["id"] as? String ?? UUID().uuidString
        let lagMs: Int? = (m["t"] as? Double).map { Int((Date().timeIntervalSince1970 - $0) * 1000) }
        var ctx = LockProbe.shared.context()
        ctx["op"] = op
        if let lagMs { ctx["lagMs"] = lagMs }
        NativeEventLog.shared.send("watch-msg", ctx)
        let active = UIApplication.shared.applicationState == .active
        switch op {
        case "start", "stop":
            if active, let emit = AudioSessionGuard.shared.emit {
                let timer = DispatchWorkItem { [weak self] in
                    guard let p = self?.pending.removeValue(forKey: id) else { return }
                    // An older page (no watch handler) or a stuck one: nothing happened.
                    p.reply(p.ctx.merging(["ok": false, "state": "no-page-answer"]) { _, b in b })
                    NativeEventLog.shared.send("watch-msg", ["op": op, "what": "no-page-answer"])
                }
                pending[id] = (timer, reply, ["appState": "active", "lagMs": lagMs ?? -1])
                DispatchQueue.main.asyncAfter(deadline: .now() + 2.5, execute: timer)
                var d: [String: Any] = ["op": op, "id": id]
                if let lagMs { d["lagMs"] = lagMs }
                emit("watch", d)
            } else if op == "start" {
                // The phone is locked or the app is not on screen: this IS the probe's case (a).
                LockProbe.shared.attempt(source: "watch-start") { r in
                    reply(r.merging(["state": "background"]) { _, b in b })
                }
            } else {
                reply(["ok": false, "state": active ? "no-page" : "background", "appState": ctx["appState"] ?? "?"])
            }
        case "probe":
            LockProbe.shared.attempt(source: "watch-probe") { r in reply(r) }
        case "keep":
            LockProbe.shared.setKeep(m["mode"] as? String ?? "off", source: "watch") { r in reply(r) }
        case "ping":
            reply(["ok": true, "state": "pong", "appState": ctx["appState"] ?? "?", "locked": ctx["locked"] ?? false])
        default:
            reply(["ok": false, "state": "unknown-op"])
        }
    }

    /// The page's answer (fvaudio {op: "watch", id, ok, state, ...}). Main thread.
    func pageMessage(_ body: [String: Any]) {
        if let id = body["id"] as? String, let p = pending.removeValue(forKey: id) {
            p.timer.cancel()
            var r = p.ctx
            for (k, v) in Self.plain(body) where k != "op" { r[k] = v }
            p.reply(r)
            return
        }
        if (body["state"] as? String) == "ended" {
            // A watch message ended on the phone (sent by an end phrase, cancelled): the watch
            // goes back to idle.
            let msg: [String: Any] = ["op": "ended", "why": body["why"] as? String ?? "", "t": Date().timeIntervalSince1970]
            guard WCSession.isSupported(), WCSession.default.activationState == .activated else { return }
            if WCSession.default.isReachable {
                WCSession.default.sendMessage(msg, replyHandler: nil) { _ in try? WCSession.default.updateApplicationContext(msg) }
            } else {
                try? WCSession.default.updateApplicationContext(msg)
            }
        }
    }

    /// Only property-list values cross WatchConnectivity and JSON.
    static func plain(_ d: [String: Any]) -> [String: Any] {
        var out: [String: Any] = [:]
        for (k, v) in d {
            switch v {
            case is String, is Bool, is Int, is Double, is Float: out[k] = v
            case let n as NSNumber: out[k] = n
            default: out[k] = "\(v)"
            }
        }
        return out
    }
}

/// Events that must reach the bridge even when the phone is locked with no network at the
/// moment: kept in UserDefaults until the bridge answers 2xx, resent when the app is next
/// active (sentLate: true). The bridge keeps each event's own "t".
final class ReliableLog {
    static let shared = ReliableLog()
    private let key = "fv_pending_events"
    private let lock = NSLock()
    private var inFlight: Set<String> = []

    func record(_ ev: String, _ detail: [String: Any]) {
        var d = PhoneWatchLink.plain(detail)
        d["t"] = d["t"] ?? Int(Date().timeIntervalSince1970 * 1000)
        let uid = UUID().uuidString
        lock.lock()
        var all = UserDefaults.standard.array(forKey: key) as? [[String: Any]] ?? []
        all.append(["uid": uid, "ev": ev, "d": d])
        if all.count > 200 { all.removeFirst(all.count - 200) }
        UserDefaults.standard.set(all, forKey: key)
        lock.unlock()
        send(uid: uid, ev: ev, d: d, late: false)
    }

    func flush() {
        lock.lock()
        let all = UserDefaults.standard.array(forKey: key) as? [[String: Any]] ?? []
        lock.unlock()
        for e in all {
            guard let uid = e["uid"] as? String, let ev = e["ev"] as? String, let d = e["d"] as? [String: Any] else { continue }
            send(uid: uid, ev: ev, d: d, late: true)
        }
    }

    private func send(uid: String, ev: String, d: [String: Any], late: Bool) {
        lock.lock()
        if inFlight.contains(uid) { lock.unlock(); return }
        inFlight.insert(uid)
        lock.unlock()
        var detail = d
        if late { detail["sentLate"] = true }
        NativeEventLog.shared.send(ev, detail) { [weak self] ok in
            guard let self else { return }
            self.lock.lock()
            self.inFlight.remove(uid)
            if ok {
                var all = UserDefaults.standard.array(forKey: self.key) as? [[String: Any]] ?? []
                all.removeAll { ($0["uid"] as? String) == uid }
                UserDefaults.standard.set(all, forKey: self.key)
            }
            self.lock.unlock()
        }
    }
}

/// The lock probe: answers "can the phone's mic be opened while it is locked or the app is in
/// the background?" for each trigger the plan depends on, and logs the exact result.
///   source  watch-start | watch-probe (a watch message), remote-<command> (a media Play/Pause
///           remote command: AirPods stem press, a Bluetooth ring), keep (heartbeat)
///   keep    "off": nothing of ours is running (cold);
///           "play": a silent player keeps an active playAndRecord session running and makes
///                   the app the Now Playing app (session already active, not recording);
///           "mic": a probe engine keeps capturing from the moment it was armed (a hot mic
///                  started in the foreground: does it survive the lock, and do frames flow?).
///   result  captured (frames with signal), captured-silence (frames, all zero: iOS muted
///           them), no-frames, activate-failed, engine-failed (errDomain, errCode, errFourCC:
///           '!rec' = 561145187 cannotStartRecording), skipped-foreground (app on screen: the
///           page owns the mic, nothing touched), keep-mic-frames (keep "mic": frames counted
///           in the last 0.6 s of the running probe engine).
/// Every record also has the context: appState, locked, protectedData, keep, remoteArmed,
/// category, mode, otherAudio, inputs, outputs and native (the app's own engine state).
/// Remote commands are only taken while a keep mode is on or iOS Settings > Agent Operator >
/// "Lock probe: headphone button" is on (off by default: then the page's media controls
/// keep them).
final class LockProbe {
    static let shared = LockProbe()
    private(set) var keep = "off"
    private var keepEngine: AVAudioEngine?
    private var keepPlayer: AVAudioPlayerNode?
    private var keepFrames = 0
    private var keepPeak: Float = 0
    private let counterLock = NSLock()
    private var heartbeat: DispatchSourceTimer?
    private var remoteTargets: [(MPRemoteCommand, Any)] = []
    private var remoteArmed: Bool { !remoteTargets.isEmpty }
    private var started = false

    func start() {
        guard !started else { return }
        started = true
        syncRemoteCommands()
    }

    private var settingsFlag: Bool { StoreRules.lockProbe(UserDefaults.standard.bool(forKey: "lock_probe"), store: ShellSettings.storeBuild) }

    /// Main thread: what the phone looks like right now.
    func context() -> [String: Any] {
        let app = UIApplication.shared
        let s = AVAudioSession.sharedInstance()
        let state: String
        switch app.applicationState {
        case .active: state = "active"
        case .inactive: state = "inactive"
        default: state = "background"
        }
        var d: [String: Any] = [
            "appState": state,
            "locked": !app.isProtectedDataAvailable, // protected data goes away shortly after the lock
            "keep": keep,
            "remoteArmed": remoteArmed,
            "category": s.category.rawValue.replacingOccurrences(of: "AVAudioSessionCategory", with: ""),
            "mode": s.mode.rawValue.replacingOccurrences(of: "AVAudioSessionMode", with: ""),
            "mixable": s.categoryOptions.contains(.mixWithOthers),
            "otherAudio": s.isOtherAudioPlaying,
            "inputs": s.currentRoute.inputs.map { $0.portType.rawValue }.joined(separator: ","),
            "outputs": s.currentRoute.outputs.map { $0.portType.rawValue }.joined(separator: ","),
        ]
        #if targetEnvironment(simulator)
        d["sim"] = true // a simulator run: not evidence about the phone
        #endif
        return d
    }

    /// Try to open the mic from wherever the app is now; log and return the result.
    /// Main thread; completion on main.
    func attempt(source: String, completion: @escaping ([String: Any]) -> Void) {
        var r = context()
        r["source"] = source
        let t0 = Date()
        let finish: ([String: Any]) -> Void = { res in
            var out = res
            out["ms"] = Int(Date().timeIntervalSince(t0) * 1000)
            out["ok"] = (out["result"] as? String).map { $0 == "captured" || $0 == "skipped-foreground" || ($0 == "keep-mic-frames" && (out["frames"] as? Int ?? 0) > 0) } ?? false
            DispatchQueue.main.async {
                ReliableLog.shared.record("lock-probe", out)
                completion(out)
            }
        }
        let foreground = UIApplication.shared.applicationState == .active
        // The work is session and engine calls: the native audio queue (ordered with the app's
        // own engine, watched for hangs), never main.
        NativeAudio.shared.async("lock probe") { [self] in
            let na = NativeAudio.shared.status()
            r["native"] = "owned=\(na["owned"] ?? "?") capture=\(na["capture"] ?? "?") running=\(na["running"] ?? "?")"
            if keep == "mic", let e = keepEngine {
                // The hot mic: are frames still arriving right now?
                r["keepRunning"] = e.isRunning
                _ = takeCounters(reset: true)
                NativeAudio.shared.queue.asyncAfter(deadline: .now() + 0.6) { [self] in
                    let (frames, peak) = takeCounters(reset: false)
                    r["frames"] = frames
                    r["peak"] = Double(peak)
                    r["result"] = "keep-mic-frames"
                    finish(r)
                }
                return
            }
            if foreground {
                // The page owns the mic on screen: touching the session would cut its capture.
                r["result"] = "skipped-foreground"
                return finish(r)
            }
            coldAttempt(into: r, finish: finish)
        }
    }

    /// On the native audio queue: activate, start a throwaway input engine, count frames for
    /// 0.6 s, stop it. The session is left active (deactivating could stop WebKit's playback).
    private func coldAttempt(into base: [String: Any], finish: @escaping ([String: Any]) -> Void) {
        var r = base
        let s = AVAudioSession.sharedInstance()
        do {
            try SessionTrace.run("setActive(true)", who: "lockprobe.cold") { try s.setActive(true) }
            r["activated"] = true
        } catch {
            Self.put(error, into: &r, prefix: "activate")
            r["activated"] = false
            // Keep going: the engine start says what really happens with the mic.
        }
        let e = AVAudioEngine()
        let input = e.inputNode
        let fmt = input.outputFormat(forBus: 0)
        r["inputRate"] = fmt.sampleRate
        if fmt.sampleRate == 0 || fmt.channelCount == 0 {
            r["result"] = "no-input-format"
            return finish(r)
        }
        var frames = 0
        var peak: Float = 0
        let lock = NSLock()
        input.installTap(onBus: 0, bufferSize: 4096, format: fmt) { buf, _ in
            let p = Self.peak(buf)
            lock.lock(); frames += Int(buf.frameLength); peak = max(peak, p); lock.unlock()
        }
        do {
            try e.start()
            r["engineStarted"] = true
        } catch {
            input.removeTap(onBus: 0)
            Self.put(error, into: &r, prefix: "engine")
            r["engineStarted"] = false
            r["result"] = r["activateErrCode"] != nil ? "activate-failed" : "engine-failed"
            return finish(r)
        }
        NativeAudio.shared.queue.asyncAfter(deadline: .now() + 0.6) {
            e.stop()
            input.removeTap(onBus: 0)
            lock.lock(); let f = frames; let pk = peak; lock.unlock()
            r["frames"] = f
            r["peak"] = Double(pk)
            r["result"] = f == 0 ? "no-frames" : (pk > 0 ? "captured" : "captured-silence")
            finish(r)
        }
    }

    /// Arm or disarm a keep mode. Main thread; completion on main.
    func setKeep(_ mode: String, source: String, completion: @escaping ([String: Any]) -> Void) {
        let want = ["off", "play", "mic"].contains(mode) ? mode : "off"
        var r = context()
        r["source"] = source
        r["want"] = want
        NativeAudio.shared.async("lock probe keep") { [self] in
            stopKeepEngine()
            if want != "off" {
                let s = AVAudioSession.sharedInstance()
                do { try SessionTrace.run("setActive(true)", who: "lockprobe.keep") { try s.setActive(true) } } catch { Self.put(error, into: &r, prefix: "activate") }
                let e = AVAudioEngine()
                let player = AVAudioPlayerNode()
                e.attach(player)
                let outFmt = e.mainMixerNode.outputFormat(forBus: 0)
                let fmt = AVAudioFormat(standardFormatWithSampleRate: outFmt.sampleRate > 0 ? outFmt.sampleRate : 48000, channels: 1)!
                e.connect(player, to: e.mainMixerNode, format: fmt)
                if want == "mic" {
                    let input = e.inputNode
                    let inFmt = input.outputFormat(forBus: 0)
                    r["inputRate"] = inFmt.sampleRate
                    if inFmt.sampleRate > 0 && inFmt.channelCount > 0 {
                        input.installTap(onBus: 0, bufferSize: 4096, format: inFmt) { [weak self] buf, _ in
                            guard let self else { return }
                            let p = Self.peak(buf)
                            self.counterLock.lock(); self.keepFrames += Int(buf.frameLength); self.keepPeak = max(self.keepPeak, p); self.counterLock.unlock()
                        }
                    }
                }
                // Silence, looped: the app is "playing", so it keeps running locked and can be
                // the Now Playing app (remote commands come to it).
                if let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(fmt.sampleRate)) {
                    buf.frameLength = buf.frameCapacity
                    player.scheduleBuffer(buf, at: nil, options: .loops)
                }
                do {
                    try e.start()
                    player.play() // speaker-gate: exempt (lock probe keep engine: silence only)
                    keepEngine = e
                    keepPlayer = player
                    keep = want
                    r["result"] = "armed"
                } catch {
                    Self.put(error, into: &r, prefix: "engine")
                    if want == "mic" { e.inputNode.removeTap(onBus: 0) }
                    keep = "off"
                    r["result"] = "arm-failed"
                }
            } else {
                keep = "off"
                r["result"] = "off"
            }
            r["keep"] = keep
            r["ok"] = (r["result"] as? String) != "arm-failed"
            let out = r
            DispatchQueue.main.async { [self] in
                syncRemoteCommands()
                setHeartbeat(on: keep != "off")
                updateNowPlaying()
                var logged = out
                logged["remoteArmed"] = remoteArmed
                ReliableLog.shared.record("lock-probe-keep", logged)
                completion(logged)
            }
        }
    }

    /// On the native audio queue.
    private func stopKeepEngine() {
        if let e = keepEngine {
            keepPlayer?.stop()
            if keep == "mic" { e.inputNode.removeTap(onBus: 0) }
            e.stop()
        }
        keepEngine = nil
        keepPlayer = nil
        _ = takeCounters(reset: true)
    }

    private func takeCounters(reset: Bool) -> (Int, Float) {
        counterLock.lock(); defer { counterLock.unlock() }
        let r = (keepFrames, keepPeak)
        if reset { keepFrames = 0; keepPeak = 0 }
        return r
    }

    /// Every 20 s while a keep mode is on: is it still running, and (mic) are frames flowing?
    /// That shows whether a session kept alive from the foreground survives the lock.
    private func setHeartbeat(on: Bool) {
        heartbeat?.cancel()
        heartbeat = nil
        guard on else { return }
        let t = DispatchSource.makeTimerSource(queue: .main)
        t.schedule(deadline: .now() + 20, repeating: 20)
        t.setEventHandler { [weak self] in
            guard let self else { return }
            var r = self.context()
            r["source"] = "heartbeat"
            NativeAudio.shared.async("lock probe heartbeat") { [self] in
                r["keepRunning"] = self.keepEngine?.isRunning ?? false
                let (f, pk) = self.takeCounters(reset: true)
                r["frames"] = f
                r["peak"] = Double(pk)
                let out = r
                DispatchQueue.main.async { ReliableLog.shared.record("lock-probe-keep", out) }
            }
        }
        t.resume()
        heartbeat = t
    }

    // MARK: remote commands (probe case c)

    /// Main thread: take the media remote commands while a keep mode or the Settings flag is on.
    func syncRemoteCommands() {
        let want = keep != "off" || settingsFlag
        if want == remoteArmed { return }
        let c = MPRemoteCommandCenter.shared()
        if want {
            let cmds: [(MPRemoteCommand, String)] = [(c.togglePlayPauseCommand, "toggle"), (c.playCommand, "play"), (c.pauseCommand, "pause")]
            for (cmd, name) in cmds {
                cmd.isEnabled = true
                let target = cmd.addTarget { [weak self] _ in
                    self?.remote(name)
                    return .success
                }
                remoteTargets.append((cmd, target))
            }
        } else {
            for (cmd, target) in remoteTargets { cmd.removeTarget(target) }
            remoteTargets.removeAll()
        }
        NativeEventLog.shared.send("lock-probe-keep", ["source": "remote", "remoteArmed": want, "settingsFlag": settingsFlag, "keep": keep])
    }

    private func remote(_ name: String) {
        DispatchQueue.main.async {
            self.attempt(source: "remote-\(name)") { _ in }
        }
    }

    private var nowPlayingSet = false

    /// While a keep mode is on the app says what it is on the lock screen; cleared after.
    private func updateNowPlaying() {
        let info = MPNowPlayingInfoCenter.default()
        if keep != "off" {
            info.nowPlayingInfo = [MPMediaItemPropertyTitle: "Agent Operator lock probe (\(keep))",
                                   MPMediaItemPropertyArtist: "Agent Operator",
                                   MPNowPlayingInfoPropertyPlaybackRate: 1.0]
            nowPlayingSet = true
        } else if nowPlayingSet {
            info.nowPlayingInfo = nil
            nowPlayingSet = false
        }
    }

    // MARK: helpers

    private static func peak(_ buf: AVAudioPCMBuffer) -> Float {
        guard let ch = buf.floatChannelData, buf.frameLength > 0 else { return 0 }
        var m: Float = 0
        let p = ch[0]
        for i in 0..<Int(buf.frameLength) { m = max(m, abs(p[i])) }
        return m
    }

    /// The exact error: domain, code and the four-character code ('!rec' = 561145187).
    private static func put(_ error: Error, into r: inout [String: Any], prefix: String) {
        let e = error as NSError
        r["\(prefix)ErrDomain"] = e.domain
        r["\(prefix)ErrCode"] = e.code
        r["\(prefix)ErrFourCC"] = fourCC(e.code)
        r["\(prefix)Err"] = e.localizedDescription
    }

    static func fourCC(_ code: Int) -> String {
        let v = UInt32(truncatingIfNeeded: code)
        let bytes = [UInt8((v >> 24) & 0xff), UInt8((v >> 16) & 0xff), UInt8((v >> 8) & 0xff), UInt8(v & 0xff)]
        guard bytes.allSatisfy({ $0 >= 32 && $0 < 127 }) else { return "" }
        return String(bytes: bytes, encoding: .ascii) ?? ""
    }
}
