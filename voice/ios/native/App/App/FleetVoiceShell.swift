// FleetVoiceShell.swift: the native side of the Agent Operator iPhone app.
// The app is a Capacitor shell around the web client that the bridge serves at
// https://redmac.tail-example.ts.net:8444 (web/ in the repo), so a web deploy reaches
// the phone on the next load with no reinstall. This file only adds what a browser
// tab cannot do:
//  - audio session: one category and mode for the app's lifetime (playAndRecord,
//    .default mode), kept that way while WebKit plays TTS, so the mic is not dropped
//    when a reply starts (the Safari dropout bug) and the volume never jumps between
//    listening and idle; mixable with other apps' audio until the page first needs it
//  - microphone: the WebKit per-site prompt is answered "allow" for the bridge host,
//    so iOS asks once (the system prompt) and never again
//  - keep the screen awake (iOS Settings > Agent Operator, on by default)
//  - bridge URL override (iOS Settings > Agent Operator)
//  - window.fvNative for the web client: platform, haptic(kind), keepAwake(on)
//  - Apple Watch messages (PhoneWatchLink.swift): fvnative {type: "watch"} events to the page
//  - native mic and playback (AgentAudio.swift, since 2026-11-09): the page records and
//    plays through AVAudioEngine in the foreground, so WebKit has no media and never
//    switches the session; then the legacy reassert below is off (nativeEngaged)

import AVFoundation
import Capacitor
import MetricKit
import UIKit
import WebKit

enum ShellSettings {
    /// The Mac address built into this copy (capacitor.config.json server.url), nil when the build
    /// has none: then the app starts at "Connect to your Mac" and reaches the Mac over the link only.
    static let bundledURL: String? = {
        guard let u = Bundle.main.url(forResource: "capacitor.config", withExtension: "json"),
              let d = try? Data(contentsOf: u), let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
              let server = j["server"] as? [String: Any] else { return nil }
        return LinkAddress.usable(server["url"] as? String)
    }()

    /// The address the shell uses: the iOS Settings one, else the built-in one; nil: none.
    static var configuredURL: String? { LinkAddress.configured(override: bridgeURLOverride, bundled: bundledURL) }

    static func registerDefaults() {
        UserDefaults.standard.register(defaults: ["keep_awake": StoreRules.keepAwakeDefault(store: storeBuild), "bridge_url": "", "lock_probe": false])
    }

    /// The bridge URL from iOS Settings, if the owner set one; nil means capacitor.config.json.
    static var bridgeURLOverride: String? {
        var s = (UserDefaults.standard.string(forKey: "bridge_url") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        while s.hasSuffix("/") { s.removeLast() }
        guard !s.isEmpty, let u = URL(string: s), u.scheme == "https" || u.scheme == "http", u.host != nil else { return nil }
        return s
    }

    static var keepAwake: Bool { UserDefaults.standard.bool(forKey: "keep_awake") }

    /// A TestFlight or App Store copy (Info.plist AOStoreBuild, set by patch-native.py with
    /// AO_STORE_BUILD=1): TestFlight updates it, so the page never offers an over-the-air install.
    static let storeBuild: Bool = Bundle.main.infoDictionary?["AOStoreBuild"] as? Bool ?? false

    static func applyKeepAwake() {
        UIApplication.shared.isIdleTimerDisabled = keepAwake
    }
}

/// Keeps the app's audio session in its one configuration (build 18: the audio lock, see "one
/// configuration" below and OwnMicPure.swift). Before build 18 this class switched between a call
/// setup, a quiet always-on setup and an echo setup, and WebKit switched it again in the background;
/// every switch moved AirPods between HFP and A2DP and stopped the engine (the 2026-11-19 handoffs).
///
/// Other apps: Maps prompts, calls and Siri take the audio session from us (once claimed
/// our session is deliberately not mixable, so iOS interrupts us instead of talking over
/// a reply, and we stay the Now Playing app). On "began" the page is told `audioInterrupted`
/// (mic and playback hold); on "ended" with shouldResume, or the next time the app
/// becomes active, it is told `audioResumed`. Headphones unplugged: `audioRouteLost`
/// (playback holds until the next tap).
final class AudioSessionGuard {
    static let shared = AudioSessionGuard()
    private var lastFix = Date.distantPast
    private var observers: [NSObjectProtocol] = []
    /// Sends an event to the page: (type, detail as JSON-able dictionary).
    var emit: ((String, [String: Any]) -> Void)?
    /// An interruption ended without shouldResume: resume when the app is next active.
    private(set) var held = false
    /// The page has needed audio (listening or playing): no longer mixable with other apps.
    private(set) var claimed = false
    /// The page has used native audio (AgentAudio) at least once: WebKit's own audio is only
    /// used in the background from then on, and the legacy reassert below is off.
    var nativeEngaged = false
    /// Native audio has the session now (app in the foreground).
    var nativeOwned = false { didSet { if nativeOwned { nativeEngaged = true } } }
    /// How often something else changed our category while native audio owned it.
    private(set) var nativeRestores = 0
    private var nativeRestoreWork: DispatchWorkItem?

    func start() {
        SessionTrace.start()
        muted = OwnMicLink.muted // muted at launch: the playback session from the start, not after a switch
        front = UIApplication.shared.applicationState == .active
        let nc0 = NotificationCenter.default
        observers.append(nc0.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in self?.front = true })
        observers.append(nc0.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in self?.front = false })
        sessionWork("launch") { [weak self] in self?.configure(reason: "launch") } // never on main (QA1715: session calls can block)
        let nc = NotificationCenter.default
        observers.append(nc.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] n in
            let raw = n.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
            let reason = raw.flatMap(AVAudioSession.RouteChangeReason.init)
            self?.reportRouteSoon(reason: Self.routeReasonName(reason)) // bursts collapse into one
            switch reason {
            case .categoryChange?:
                if self?.nativeEngaged == true {
                    // The page uses AgentAudio (AgentAudio.swift). In the foreground nothing in
                    // WebKit should touch the session; if something did, put ours back once.
                    // In the background WebKit has the audio: never fight it there.
                    if self?.nativeOwned == true { self?.nativeReassert() }
                } else {
                    self?.reassert()
                }
            case .oldDeviceUnavailable?:
                // VoiceCore's route guard (AgentAudio.swift) handles this and the cases that
                // never say "device gone" (a Mac taking the AirPods): it holds there.
                if NativeAudio.shared.routeGuardOn { break }
                // Headphones unplugged or a Bluetooth headset dropped: do not start
                // talking out of the speaker; hold playback until the owner taps.
                let prev = (n.userInfo?[AVAudioSessionRouteChangePreviousRouteKey] as? AVAudioSessionRouteDescription)?
                    .outputs.first?.portType.rawValue ?? "?"
                CAPLog.print("AgentOperator: route lost (\(prev))")
                self?.emit?("audioRouteLost", ["previous": prev])
            default:
                break
            }
        })
        observers.append(nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] n in
            self?.interruption(n)
        })
        // Back from the background the session may have been deactivated: activate again then.
        observers.append(nc.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            self?.activated = false
        })
        observers.append(nc.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { [weak self] _ in
            self?.activated = false
            self?.noteMediaReset()
            self?.sessionWork("media reset") { self?.configure(reason: "media services reset") }
        })
    }

    private func interruption(_ n: Notification) {
        let info = n.userInfo ?? [:]
        let type = (info[AVAudioSessionInterruptionTypeKey] as? UInt).flatMap(AVAudioSession.InterruptionType.init)
        if type == .began {
            let reason = (info[AVAudioSessionInterruptionReasonKey] as? UInt) ?? 0
            CAPLog.print("AgentOperator: audio interrupted (reason \(reason))")
            held = true
            activated = false
            emit?("audioInterrupted", ["reason": reason])
        } else if type == .ended {
            let opts = AVAudioSession.InterruptionOptions(rawValue: (info[AVAudioSessionInterruptionOptionKey] as? UInt) ?? 0)
            CAPLog.print("AgentOperator: interruption ended, shouldResume=\(opts.contains(.shouldResume))")
            if opts.contains(.shouldResume) { resume(reason: "interruption ended") }
            // Otherwise (a call that ended with the app in the background, say) we stay
            // held and resume when the app is next active.
        }
    }

    /// Reclaim the session and let the page continue. Called on shouldResume, and when
    /// the app becomes active while held.
    func resume(reason: String) {
        guard held else { return }
        held = false
        let native = nativeEngaged
        sessionWork("resume") { [weak self] in
            self?.configure(reason: reason)
            // Native audio activates the session itself when it rebuilds (resumeNow).
            if !native && !NativeAudio.shared.systemOwnsSession {
                do { try SessionTrace.run("setActive(true)", who: "guard.resume") { try AVAudioSession.sharedInstance().setActive(true) } } catch {
                    CAPLog.print("AgentOperator: reactivate failed: \(error.localizedDescription)")
                }
            }
            DispatchQueue.main.async { self?.emit?("audioResumed", ["reason": reason]) }
        }
        NativeAudio.shared.resumeAfterInterruption(reason: reason)
    }

    /// AVAudioSession calls block (an IPC to the media server) and, back from another app,
    /// one never returned on the main thread (2026-11-09 15:14 freeze). They run on the
    /// native audio queue, in order with the engine's own calls, under its hang watchdog.
    private func sessionWork(_ op: String, _ body: @escaping () -> Void) {
        NativeAudio.shared.async("session: \(op)", body)
    }

    /// Native audio is taking the session (foreground): make it ours if WebKit left it
    /// in another category while it had the audio in the background.
    func ensureOurs(reason: String) {
        configure(reason: reason)
    }

    /// Something (WebKit, if anything) changed the category while native audio owned the
    /// session: restore ours once, a second later, and say so (client.log
    /// native-category-restored). With no WebKit media in the page this should not happen.
    private func nativeReassert() {
        guard !isOurs else { return }
        let s = AVAudioSession.sharedInstance()
        let was = "\(s.category.rawValue)/\(s.mode.rawValue)"
        nativeRestoreWork?.cancel()
        let w = DispatchWorkItem { [weak self] in
            guard let self, self.nativeOwned, !self.isOurs else { return }
            self.nativeRestores += 1
            CAPLog.print("AgentOperator: category changed to \(was) under native audio, restoring ours")
            self.sessionWork("restore category") { self.configure(reason: "native: category changed") }
            self.emit?("nativeCategoryRestored", ["was": was, "count": self.nativeRestores])
            NativeAudio.shared.categoryRestored()
        }
        nativeRestoreWork = w
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0, execute: w)
    }

    /// Pre-warm on launch and on every return to the foreground: activate the session now,
    /// so WebKit's first microphone capture does not pay for it (it took about 2 s on a
    /// first tap), and tell the page so it can reopen its mic stream before the tap.
    /// Activated since launch or since the app last went to the background; activating
    /// again while active only interrupts the mic for a moment.
    private var activated = false

    func prewarm(reason: String) {
        let activate = !activated || held
        sessionWork("prewarm") { [weak self] in
            self?.configure(reason: reason)
            let t0 = Date()
            var ok = false
            // Native engine still running (capture kept through the background): the session
            // is active; activating it again would only blip the mic.
            // Push to Talk owns the session: never activate it here.
            let running = NativeAudio.shared.engineRunningNow || NativeAudio.shared.systemOwnsSession
            if running { ok = true }
            if activate && !running {
                do {
                    try SessionTrace.run("setActive(true)", who: "guard.prewarm", ["why": reason]) { try AVAudioSession.sharedInstance().setActive(true) }
                    ok = true
                } catch {
                    CAPLog.print("AgentOperator: prewarm activate failed (\(reason)): \(error.localizedDescription)")
                }
            }
            let ms = Int(Date().timeIntervalSince(t0) * 1000)
            DispatchQueue.main.async {
                guard let self else { return }
                if ok { self.activated = true }
                CAPLog.print("AgentOperator: audio session prewarmed in \(ms) ms (\(reason))")
                self.emit?("appActive", ["reason": reason, "activate_ms": ms])
                self.reportRoute(reason: reason)
            }
        }
    }

    /// The page needs audio now (mic listening, a reply or wait sound playing): stop
    /// mixing with other apps. Once per app lifetime; later calls do nothing.
    func claim(reason: String) {
        guard !claimed else { return }
        claimed = true
        let activate = !activated // already active: nothing to do (no mic blip)
        sessionWork("claim") { [weak self] in
            self?.configure(reason: "claimed: \(reason)")
            guard activate, !NativeAudio.shared.systemOwnsSession else { return }
            do {
                try SessionTrace.run("setActive(true)", who: "guard.claim", ["why": reason]) { try AVAudioSession.sharedInstance().setActive(true) }
                DispatchQueue.main.async { self?.activated = true }
            } catch {
                CAPLog.print("AgentOperator: claim activate failed: \(error.localizedDescription)")
            }
        }
    }

    private static let headphonePorts: Set<AVAudioSession.Port> = [
        .headphones, .bluetoothA2DP, .bluetoothHFP, .bluetoothLE, .usbAudio, .lineOut, .airPlay, .carAudio,
    ]

    private var routeReport: DispatchWorkItem?
    /// Route notifications come in bursts (4 per change); report once, 300 ms after the last.
    func reportRouteSoon(reason: String) {
        routeReport?.cancel()
        let w = DispatchWorkItem { [weak self] in self?.reportRoute(reason: reason) }
        routeReport = w
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3, execute: w)
    }

    /// Tell the page where audio goes now (it logs it and picks mic processing to match).
    func reportRoute(reason: String) {
        let r = AVAudioSession.sharedInstance().currentRoute
        let outs = r.outputs.map { $0.portType.rawValue }
        let ins = r.inputs.map { $0.portType.rawValue }
        let headphones = r.outputs.contains { Self.headphonePorts.contains($0.portType) }
        let s = AVAudioSession.sharedInstance()
        emit?("audioRoute", ["reason": reason, "outputs": outs, "inputs": ins, "headphones": headphones,
                             "category": s.category.rawValue, "mode": s.mode.rawValue, "mixable": s.categoryOptions.contains(.mixWithOthers),
                             "outputVolume": s.outputVolume])
    }

    private static func routeReasonName(_ r: AVAudioSession.RouteChangeReason?) -> String {
        switch r {
        case .newDeviceAvailable?: return "new device"
        case .oldDeviceUnavailable?: return "device gone"
        case .categoryChange?: return "category change"
        case .override?: return "override"
        case .wakeFromSleep?: return "wake"
        case .noSuitableRouteForCategory?: return "no route"
        case .routeConfigurationChange?: return "route config"
        default: return "route change"
        }
    }

    // Headset mode (2026-11-11, a page switch, default hfp): legacy core only since build 18. VoiceCore
    // follows the audio lock (AudioLock in OwnMicPure.swift) and ignores it (logged by configure).
    enum Profile: String { case hfp, echo, hq }
    static let profileKey = "voicecore_headset"
    private(set) var profile: Profile = Profile(rawValue: UserDefaults.standard.string(forKey: AudioSessionGuard.profileKey) ?? "") ?? .hfp
    private(set) var activeProfile: Profile = .hfp
    private(set) var echoCancelAvailable = false

    /// Queue (NativeAudio.configure): the page's headset switch, remembered; no session change under VoiceCore.
    func setProfile(_ p: Profile) {
        profile = p
        UserDefaults.standard.set(p.rawValue, forKey: Self.profileKey)
    }

    // The always-on mic's input choice (build 17). Kept for status; the session no longer depends on it.
    enum Standby: Equatable { case off, phone, headset }
    private let standbyLock = NSLock()
    private var standbyValue: Standby = .off
    /// Any thread.
    var standby: Standby {
        get { standbyLock.lock(); defer { standbyLock.unlock() }; return standbyValue }
        set { standbyLock.lock(); standbyValue = newValue; standbyLock.unlock() }
    }

    // MARK: one configuration (build 18, OwnMicPure.swift "one audio owner")
    //
    // The session has exactly one configuration while the app is armed: SessionPlan.shape(role, lock,
    // outside). It changes only when one of those changes, each a deliberate act: the audio lock
    // picked in Settings ("lock"), the outside_capture setting ("setting"), mute and unmute, a press
    // handed to Push to Talk because the armed mic is not alive ("ptt fallback", the lock without
    // mixWithOthers) and its end at the next return to the app ("rearm"). Every change is logged
    // (audio-config, with its reason and whether it was expected) and counted (ledger, status()).
    // Every call site that used to pick a configuration (resume, claim, the own mic, the Action
    // button, a category WebKit changed) now only asks for this one: no change when it is in place.
    // shapeLock guards only the ledger, lastInputs and mediaResetPending: its sections never call a
    // property or function that locks (NSLock is not recursive) and never an audio session call
    // (2026-12-12: pauseOtherMedia read `wanted` inside it, `wanted` reads `role`, which took it again,
    // and the shell froze). muted, pttFallback and front have their own stateLock, so `wanted` and
    // `role` take no shapeLock and the main thread (front) never waits behind audio work.
    private let shapeLock = NSLock()
    private let stateLock = NSLock()
    private var ledgerValue = SessionLedger()
    private var lastInputs: (role: SessionRole, lock: AudioLock, outside: OutsideCapture)?
    private var mutedValue = false
    private var fallbackValue = false
    private var mediaResetPending = false
    var ledger: SessionLedger { shapeLock.lock(); defer { shapeLock.unlock() }; return ledgerValue }
    /// Muted (mic and voice off): the plain playback session. NativeAudio sets it on its queue.
    var muted: Bool {
        get { stateLock.lock(); defer { stateLock.unlock() }; return mutedValue }
        set { stateLock.lock(); mutedValue = newValue; stateLock.unlock() }
    }
    /// A press went to Push to Talk with the armed mic not alive (OwnMicLink); cleared at the next
    /// return to the app with no transmission open.
    var pttFallback: Bool {
        get { stateLock.lock(); defer { stateLock.unlock() }; return fallbackValue }
        set { stateLock.lock(); fallbackValue = newValue; stateLock.unlock() }
    }
    var role: SessionRole { muted ? .muted : pttFallback ? .fallback : .armed }
    private var frontValue = false
    /// The app is active (any thread; set on main from UIKit's notifications).
    var front: Bool {
        get { stateLock.lock(); defer { stateLock.unlock() }; return frontValue }
        set { stateLock.lock(); frontValue = newValue; stateLock.unlock() }
    }
    var lock: AudioLock { AudioLock.parse(UserDefaults.standard.string(forKey: AudioLock.key)) }
    /// The configuration wanted now (any thread).
    var wanted: SessionShape { SessionPlan.shape(role, lock: lock, outside: OwnMicLink.mode) }

    /// The duplex engine enables voice processing exactly when the lock has it (never per press).
    var wantsVoiceProcessing: Bool { NativeAudio.shared.isCore ? wanted.voiceProcessing : activeProfile == .hfp }

    var isOurs: Bool {
        guard NativeAudio.shared.isCore else {
            let s = AVAudioSession.sharedInstance()
            return s.category == .playAndRecord && s.mode == .voiceChat
        }
        return Self.current() == wanted
    }

    /// The session's configuration as it is now (an audio server call: queue only).
    static func current() -> SessionShape {
        let s = AVAudioSession.sharedInstance()
        let o = s.categoryOptions
        var sh = SessionShape(category: s.category == .playback ? .playback : .playAndRecord,
                              mode: s.mode == .voiceChat ? .voiceChat : .default)
        let other = s.category != .playAndRecord && s.category != .playback // ambient, soloAmbient (the launch default): never equal
        sh.speaker = other || o.contains(.defaultToSpeaker)
        sh.hfp = o.contains(.allowBluetooth)
        sh.a2dp = o.contains(.allowBluetoothA2DP)
        sh.mix = o.contains(.mixWithOthers)
        sh.voiceProcessing = sh.mode == .voiceChat // the plan pairs voice processing with voiceChat, always
        return sh
    }

    static func options(_ sh: SessionShape) -> AVAudioSession.CategoryOptions {
        var o: AVAudioSession.CategoryOptions = []
        if sh.speaker { o.insert(.defaultToSpeaker) }
        if sh.hfp { o.insert(.allowBluetooth) }
        if sh.a2dp { o.insert(.allowBluetoothA2DP) }
        if sh.mix { o.insert(.mixWithOthers) }
        return o
    }

    /// Queue (NativeAudio's): put the one configuration in place if it is not. `reason` is what the
    /// caller was doing; the ledger's reason is what changed (role, lock, setting), so a deliberate
    /// act is counted as such wherever it is applied.
    func configure(reason: String) {
        guard NativeAudio.shared.isCore else { return configureLegacy(reason: reason) }
        let r = role, l = lock, out = OwnMicLink.mode
        let want = SessionPlan.shape(r, lock: l, outside: out)
        let s = AVAudioSession.sharedInstance()
        if #available(iOS 18.2, *), s.prefersEchoCancelledInput { try? s.setPrefersEchoCancelledInput(false) }
        let have = Self.current()
        shapeLock.lock()
        let prev = lastInputs
        lastInputs = (r, l, out)
        let reset = mediaResetPending
        mediaResetPending = false
        shapeLock.unlock()
        guard have != want else {
            if r == .armed && front { armLedger() }
            return
        }
        var kind = "restore"
        if let p = prev {
            if p.role != r {
                kind = r == .muted ? "mute" : p.role == .muted ? "unmute" : r == .fallback ? "ptt fallback" : "rearm"
            } else if p.lock != l { kind = "lock" } else if p.outside != out { kind = "setting" }
        } else { kind = "arm" }
        if reset { kind = "media reset" }
        let t0 = Date()
        var err: String?
        do {
            try SessionTrace.run("setCategory(\(want))", who: "guard.configure", ["why": reason, "kind": kind]) {
                try s.setCategory(want.category == .playback ? .playback : .playAndRecord,
                                  mode: want.mode == .voiceChat ? .voiceChat : .default, options: Self.options(want))
            }
            if want.category == .playAndRecord, !s.allowHapticsAndSystemSoundsDuringRecording {
                try? s.setAllowHapticsAndSystemSoundsDuringRecording(true) // once: the vibrations of a press (ButtonCue)
            }
        } catch {
            err = (error as NSError).code.description
            CAPLog.print("AgentOperator: audio session error (\(reason)): \(error.localizedDescription)")
        }
        shapeLock.lock()
        let ok = ledgerValue.change(from: have, to: want, reason: kind)
        let n = ledgerValue.changes, bad = ledgerValue.unexpected, armed = ledgerValue.armed
        shapeLock.unlock()
        if r == .armed && front && err == nil { armLedger() }
        let ms = Int(Date().timeIntervalSince(t0) * 1000)
        CAPLog.print("AgentOperator: audio session \(want) (\(kind): \(reason)) \(ms) ms")
        var d: [String: Any] = ["from": "\(have)", "to": "\(want)", "kind": kind, "why": reason, "expected": ok, "n": n,
                                "unexpected": bad, "armedBefore": armed, "lock": l.rawValue, "role": r.rawValue,
                                "outside": out.rawValue, "ms": ms]
        if let err { d["err"] = err }
        DispatchQueue.main.async { NativeEventLog.shared.send("audio-config", d) }
    }

    /// A talk button's single tap with another app's media playing (2026-12-03, loop L-114: "a
    /// single tap pauses a song or movie ... never plays"). iOS lets an app stop another app's
    /// audio only by interrupting it: the session goes active without mixWithOthers (the shape now,
    /// minus that one option; category, mode, Bluetooth and speaker options unchanged, so the
    /// AirPods stay in their profile), and a moment later the one configuration comes back. The
    /// session is never deactivated here, and never with notifyOthersOnDeactivation, so the other
    /// app gets no "interruption ended, resume" and stays paused. A non-mixable lock (callSolo,
    /// musicSolo, the Push to Talk fallback) only activates. Counted in the ledger as "pause
    /// others" (deliberate). done (main thread): true when it was playing and the activation went
    /// through (iOS may refuse a non-mixable activation in the background: cannotInterruptOthers).
    ///
    /// atDown (2026-12-12, ): every press's first
    /// down. Nothing playing: nothing changes and nothing is logged. Push to Talk owning the session
    /// (or about to: the fallback) is left alone; its own activation interrupts other audio.
    func pauseOtherMedia(why: String, atDown: Bool = false, done: @escaping (Bool) -> Void) {
        let fallback = atDown && pttFallback
        sessionWork("pause others") { [self] in
            let s = AVAudioSession.sharedInstance()
            if atDown && (fallback || NativeAudio.shared.systemOwnsSession) {
                DispatchQueue.main.async { done(false) }
                return
            }
            guard s.isOtherAudioPlaying else {
                DispatchQueue.main.async {
                    if !atDown { NativeEventLog.shared.send("pause-others", ["why": why, "act": "nothing playing"]) }
                    done(false)
                }
                return
            }
            let cat = s.category, mode = s.mode, opts = s.categoryOptions
            let plan = OtherMediaPause.plan(category: cat == .ambient ? "ambient" : cat == .soloAmbient ? "soloAmbient" : "other",
                                            mixes: opts.contains(.mixWithOthers))
            var err: String?
            do {
                if plan.change {
                    let tmp: AVAudioSession.Category = cat == .ambient ? .soloAmbient : cat
                    try SessionTrace.run("setCategory(\(tmp.rawValue), no mix)", who: "guard.pauseOthers", ["why": why]) {
                        try s.setCategory(tmp, mode: mode, options: opts.subtracting(.mixWithOthers))
                    }
                }
                try SessionTrace.run("setActive(true)", who: "guard.pauseOthers", ["why": why]) { try s.setActive(true) }
            } catch {
                err = (error as NSError).code.description
            }
            if plan.change {
                // Read before the lock: `wanted` locks (role) and current() calls the audio server.
                let have = Self.current(), want = wanted
                shapeLock.lock()
                ledgerValue.change(from: have, to: want, reason: "pause others")
                shapeLock.unlock()
                // Back to the one configuration once the interruption has reached the other app.
                NativeAudio.shared.queue.asyncAfter(deadline: .now() + OtherMediaPause.restoreSec) {
                    NativeAudio.shared.async("session: pause others restore") {
                        try? SessionTrace.run("setCategory(\(cat.rawValue), restore)", who: "guard.pauseOthers", ["why": why]) {
                            try s.setCategory(cat, mode: mode, options: opts)
                        }
                    }
                }
            }
            let d: [String: Any] = ["why": why, "act": err == nil ? "paused" : "refused", "changed": plan.change, "err": err ?? "",
                                    "lock": lock.rawValue, "category": cat.rawValue]
            DispatchQueue.main.async { NativeEventLog.shared.send("pause-others", d); done(err == nil) }
        }
    }

    /// The app is armed: from now on every change must have a deliberate reason.
    private func armLedger() {
        shapeLock.lock()
        let was = ledgerValue.armed
        ledgerValue.arm()
        shapeLock.unlock()
        if !was {
            let d: [String: Any] = ["lock": lock.rawValue, "shape": "\(wanted)", "outside": OwnMicLink.mode.rawValue]
            DispatchQueue.main.async { NativeEventLog.shared.send("audio-armed", d) }
        }
    }

    /// Media services were reset: the next configuration is that, not a fault.
    func noteMediaReset() { shapeLock.lock(); mediaResetPending = true; shapeLock.unlock() }

    /// An engine rebuild (NativeAudio.coreRebuild / coreDestroyDuplex), counted with its reason.
    func noteRebuild(_ reason: String) -> (ok: Bool, n: Int, unexpected: Int) {
        shapeLock.lock(); defer { shapeLock.unlock() }
        let ok = ledgerValue.rebuild(reason)
        return (ok, ledgerValue.rebuilds, ledgerValue.rebuildsUnexpected)
    }

    /// The legacy core (page switch voiceCore off): playAndRecord / voiceChat as before build 18.
    private func configureLegacy(reason: String) {
        activeProfile = .hfp
        let s = AVAudioSession.sharedInstance()
        if #available(iOS 18.2, *), s.prefersEchoCancelledInput { try? s.setPrefersEchoCancelledInput(false) }
        if s.category == .playAndRecord && s.mode == .voiceChat { return }
        do {
            try SessionTrace.run("setCategory(playAndRecord,voiceChat)", who: "guard.configure", ["why": reason]) {
                try s.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP])
            }
        } catch {
            CAPLog.print("AgentOperator: audio session error (\(reason)): \(error.localizedDescription)")
        }
    }

    private func reassert() {
        guard !isOurs else { return }
        // Debounced so we never fight WebKit in a loop.
        guard Date().timeIntervalSince(lastFix) > 0.5 else { return }
        lastFix = Date()
        let s = AVAudioSession.sharedInstance()
        CAPLog.print("AgentOperator: category changed to \(s.category.rawValue)/\(s.mode.rawValue), restoring ours")
        configure(reason: "category change")
    }
}

/// Wraps Capacitor's WKUIDelegate and answers WebKit's microphone and camera prompt
/// for the bridge host, so the page never asks again after the one iOS permission.
final class MediaGrantUIDelegate: NSObject, WKUIDelegate {
    weak var inner: WKUIDelegate?
    var allowedHosts: Set<String>

    init(inner: WKUIDelegate?, allowedHosts: Set<String>) {
        self.inner = inner
        self.allowedHosts = allowedHosts
    }

    @available(iOS 15.0, *)
    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(allowedHosts.contains(origin.host) ? .grant : .prompt)
    }

    // Everything else goes to Capacitor's handler (alerts, confirm, new windows).
    override func responds(to aSelector: Selector!) -> Bool {
        super.responds(to: aSelector) || (inner?.responds(to: aSelector) ?? false)
    }

    override func forwardingTarget(for aSelector: Selector!) -> Any? {
        if let inner, inner.responds(to: aSelector) { return inner }
        return super.forwardingTarget(for: aSelector)
    }
}

/// Sends native-side events straight to the bridge (POST api/clientlog), so they arrive
/// even when the page is suspended, blank or its web process is dead (evaluateJavaScript
/// cannot deliver then). Same record shape as the web client's log batches.
final class NativeEventLog {
    static let shared = NativeEventLog()
    // Any thread (2026-11-19: a launch crashed in send, called on WatchConnectivity's queue,
    // reading baseURL while the main thread set it: swift_unknownObjectRetain on a freed URL).
    private let lock = NSLock()
    private var baseValue: URL?
    private var agentValue = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148"
    private var versionValue: String?
    var baseURL: URL? {
        get { lock.lock(); defer { lock.unlock() }; return baseValue }
        set { lock.lock(); baseValue = newValue; lock.unlock() }
    }
    var userAgent: String {
        get { lock.lock(); defer { lock.unlock() }; return agentValue }
        set { lock.lock(); agentValue = newValue; lock.unlock() }
    }
    var webVersion: String? {
        get { lock.lock(); defer { lock.unlock() }; return versionValue }
        set { lock.lock(); versionValue = newValue; lock.unlock() }
    }

    /// A launch in the background (the watch woke the app) loads no web view, so the URL the
    /// web view would set is worked out here: the Settings override, else the bundled config.
    func ensureBaseURL() {
        guard baseURL == nil else { return }
        // The in-app proxy while the link is on, else the address; none (no address, not connected yet): no log.
        guard let str = LinkRuntime.shared.pageURL ?? ShellSettings.configuredURL else { return }
        baseURL = URL(string: str.hasSuffix("/") ? str : str + "/")
    }

    /// done (any thread): true when the bridge took it (2xx).
    func send(_ ev: String, _ detail: [String: Any] = [:], done: ((Bool) -> Void)? = nil) {
        guard let base = baseURL, let url = URL(string: "api/clientlog", relativeTo: base) else { done?(false); return }
        var e: [String: Any] = ["t": Int(Date().timeIntervalSince1970 * 1000), "ev": ev, "native": true]
        for (k, v) in detail { e[k] = v }
        var body: [String: Any] = ["events": [e]]
        if let v = webVersion { body["version"] = v }
        guard let data = try? JSONSerialization.data(withJSONObject: body) else { done?(false); return }
        var r = URLRequest(url: url, timeoutInterval: 8)
        r.httpMethod = "POST"
        r.httpBody = data
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        // A short background task so the event leaves the phone as the app is suspended.
        var bg = UIBackgroundTaskIdentifier.invalid
        bg = UIApplication.shared.beginBackgroundTask(withName: "nativelog") {
            UIApplication.shared.endBackgroundTask(bg)
        }
        URLSession.shared.dataTask(with: r) { _, resp, err in
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            done?(err == nil && (200..<300).contains(code))
            if bg != .invalid { UIApplication.shared.endBackgroundTask(bg) }
        }.resume()
    }
}

/// Every audio session call the app makes, every Push to Talk call and callback, and every
/// session notification, as "session-trace" events in client.log (2026-11-12: the AirPods left
/// after each transmission). `at` is the moment it happened in ms (`t` is when it was sent,
/// which lags while the main thread is busy), `seq` the order. Each carries the category, mode,
/// options and route right after the call. No words, no tokens. Any thread.
enum SessionTrace {
    private static let lock = NSLock()
    private static var seq = 0
    private static var observers: [NSObjectProtocol] = []

    static func note(_ op: String, who: String, error: Error? = nil, ms: Int? = nil, _ extra: [String: Any] = [:]) {
        let at = Int(Date().timeIntervalSince1970 * 1000)
        lock.lock()
        seq += 1
        let n = seq
        lock.unlock()
        var d: [String: Any] = ["op": op, "who": who, "at": at, "seq": n, "ok": error == nil, "main": Thread.isMainThread]
        if let error {
            let e = error as NSError
            d["err"] = "\(e.domain) \(e.code)"
        }
        if let ms { d["ms"] = ms }
        for (k, v) in extra { d[k] = v }
        let fixed = d
        // Never on the caller's thread (build 18): every AVAudioSession getter is a call to the audio
        // server and can block for seconds while the headset changes profile (QA1715; 2026-11-19 11:02
        // AM, a Push to Talk callback waited 17 s here before it reached the app). The caller goes on at
        // once; the category, mode, options and route are read on this low-priority queue, in order.
        queue.async {
            let s = AVAudioSession.sharedInstance()
            var out = fixed
            out["cat"] = short(s.category.rawValue)
            out["mode"] = short(s.mode.rawValue)
            out["opts"] = s.categoryOptions.rawValue
            out["route"] = route(s.currentRoute)
            DispatchQueue.main.async {
                out["appState"] = PushToTalkLink.appState()
                CAPLog.print("SessionTrace: \(n) \(op) \(who) \(out["err"] as? String ?? "ok") \(out["route"] ?? "")")
                NativeEventLog.shared.send("session-trace", out)
            }
        }
    }
    private static let queue = DispatchQueue(label: "sessiontrace", qos: .utility)

    /// A session call with its duration and outcome; the error goes on to the caller.
    @discardableResult
    static func run<T>(_ op: String, who: String, _ extra: [String: Any] = [:], _ body: () throws -> T) rethrows -> T {
        let t0 = Date()
        do {
            let r = try body()
            note(op, who: who, ms: Int(Date().timeIntervalSince(t0) * 1000), extra)
            return r
        } catch {
            note(op, who: who, error: error, ms: Int(Date().timeIntervalSince(t0) * 1000), extra)
            throw error
        }
    }

    /// The session's own notifications, on the thread that posts them (AudioSessionGuard.start).
    static func start() {
        guard observers.isEmpty else { return }
        let nc = NotificationCenter.default
        observers.append(nc.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: nil) { n in
            let raw = (n.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt) ?? 0
            let prev = (n.userInfo?[AVAudioSessionRouteChangePreviousRouteKey] as? AVAudioSessionRouteDescription).map(route) ?? ""
            note("route-change", who: "ios", ["reason": PTTHold.routeReason(raw), "prev": prev])
        })
        observers.append(nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: nil) { n in
            let i = n.userInfo ?? [:]
            note("interruption", who: "ios", ["type": (i[AVAudioSessionInterruptionTypeKey] as? UInt) == 1 ? "began" : "ended",
                                               "reason": (i[AVAudioSessionInterruptionReasonKey] as? UInt) ?? 0,
                                               "options": (i[AVAudioSessionInterruptionOptionKey] as? UInt) ?? 0])
        })
        observers.append(nc.addObserver(forName: AVAudioSession.mediaServicesWereLostNotification, object: nil, queue: nil) { _ in
            note("media-lost", who: "ios")
        })
        observers.append(nc.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: nil) { _ in
            note("media-reset", who: "ios")
        })
    }

    static func short(_ s: String) -> String {
        s.replacingOccurrences(of: "AVAudioSessionCategory", with: "").replacingOccurrences(of: "AVAudioSessionMode", with: "")
    }

    /// "BluetoothHFP>BluetoothHFP" (inputs>outputs, port types).
    static func route(_ r: AVAudioSessionRouteDescription) -> String {
        r.inputs.map { $0.portType.rawValue }.joined(separator: "+") + ">" + r.outputs.map { $0.portType.rawValue }.joined(separator: "+")
    }
}

/// Why earlier runs ended, as iOS counts it (2026-12-12, after the shell froze and was killed:
/// app-prev-exit names only the last lifecycle stamp). MetricKit hands over the exit counts of
/// the past day (memory limit, watchdog, abnormal, and the rest) and each hang or crash report;
/// both go out as one "app-exit-metrics" event: those already waiting at launch, new ones as they come.
final class ExitMetricsLog: NSObject, MXMetricManagerSubscriber {
    static let shared = ExitMetricsLog()
    private var started = false

    func start() {
        guard !started else { return }
        started = true
        let m = MXMetricManager.shared
        m.add(self)
        send(m.pastPayloads, m.pastDiagnosticPayloads, why: "launch")
    }

    func didReceive(_ payloads: [MXMetricPayload]) { send(payloads, [], why: "metrics") }
    func didReceive(_ payloads: [MXDiagnosticPayload]) { send([], payloads, why: "diagnostics") }

    private func send(_ metrics: [MXMetricPayload], _ diags: [MXDiagnosticPayload], why: String) {
        guard !metrics.isEmpty || !diags.isEmpty else { return }
        var d: [String: Any] = ["why": why, "payloads": metrics.count]
        if let p = metrics.last, let x = p.applicationExitMetrics {
            let f = x.foregroundExitData, b = x.backgroundExitData
            d["from"] = Int(p.timeStampBegin.timeIntervalSince1970 * 1000)
            d["to"] = Int(p.timeStampEnd.timeIntervalSince1970 * 1000)
            d["fg"] = ["normal": f.cumulativeNormalAppExitCount, "memory": f.cumulativeMemoryResourceLimitExitCount,
                       "watchdog": f.cumulativeAppWatchdogExitCount, "abnormal": f.cumulativeAbnormalExitCount,
                       "badAccess": f.cumulativeBadAccessExitCount, "illegal": f.cumulativeIllegalInstructionExitCount]
            d["bg"] = ["normal": b.cumulativeNormalAppExitCount, "memory": b.cumulativeMemoryResourceLimitExitCount,
                       "memoryPressure": b.cumulativeMemoryPressureExitCount, "watchdog": b.cumulativeAppWatchdogExitCount,
                       "abnormal": b.cumulativeAbnormalExitCount, "badAccess": b.cumulativeBadAccessExitCount,
                       "cpu": b.cumulativeCPUResourceLimitExitCount, "lockedFile": b.cumulativeSuspendedWithLockedFileExitCount,
                       "taskTimeout": b.cumulativeBackgroundTaskAssertionTimeoutExitCount]
        }
        let hangs = diags.flatMap { $0.hangDiagnostics ?? [] }, crashes = diags.flatMap { $0.crashDiagnostics ?? [] }
        d["hangs"] = hangs.map { Int($0.hangDuration.converted(to: .milliseconds).value) }
        d["crashes"] = crashes.map { "\($0.exceptionType ?? 0)/\($0.signal ?? 0) \($0.terminationReason ?? "")" }
        NativeEventLog.shared.send("app-exit-metrics", d)
    }
}

/// App lifecycle as "app-lifecycle" events with a state field: active, resign, background,
/// foreground, terminate, locked, unlocked. awayMs on foreground/active = time since the
/// app went to the background.
final class AppLifecycleLogger {
    static let shared = AppLifecycleLogger()
    private var observers: [NSObjectProtocol] = []
    private var backgroundAt: Date?
    weak var webView: WKWebView?

    func start() {
        guard observers.isEmpty else { return }
        let nc = NotificationCenter.default
        func watch(_ name: Notification.Name, _ state: String) {
            observers.append(nc.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                self?.note(state)
            })
        }
        watch(UIApplication.didBecomeActiveNotification, "active")
        watch(UIApplication.willResignActiveNotification, "resign")
        watch(UIApplication.didEnterBackgroundNotification, "background")
        watch(UIApplication.willEnterForegroundNotification, "foreground")
        watch(UIApplication.willTerminateNotification, "terminate")
        // Lock proxy: protected data goes away shortly after the screen locks.
        watch(UIApplication.protectedDataWillBecomeUnavailableNotification, "locked")
        watch(UIApplication.protectedDataDidBecomeAvailableNotification, "unlocked")
        observers.append(nc.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main) { [weak self] _ in
            guard let self else { return }
            self.memoryWarnings += 1
            self.stamp(self.lastState)
        })
        sendPrevExit()
        ExitMetricsLog.shared.start()
        note("launch")
    }

    // Who ended the previous run (2026-12-06, voice/scripts/restarts.py).
    // Every lifecycle state is
    // stamped in UserDefaults (state, time, build, uptime, memory warnings); at launch the previous
    // run's stamp goes out as "app-prev-exit". iOS never says "he swiped it away": willTerminate
    // reaches an app still running in the background (ours, with the always-on mic) when he swipes
    // it away or the phone shuts down, and never when iOS kills it for memory or kills it while
    // suspended. So a last stamp of "terminate" is a swipe (or a shutdown: "rebooted" tells); a
    // last stamp of "background" is a swipe of a suspended app or an iOS kill, told apart only by
    // timing in the report. Memory warnings in the previous run point at a memory kill.
    private static let stampKey = "ao.lifecycle.last"
    private var memoryWarnings = 0
    private var lastState = "launch"

    private static var build: String { Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "?" }

    private func stamp(_ state: String) {
        lastState = state
        let d: [String: Any] = ["state": state, "t": Date().timeIntervalSince1970, "build": Self.build,
                                "uptime": ProcessInfo.processInfo.systemUptime, "mem": memoryWarnings]
        UserDefaults.standard.set(d, forKey: Self.stampKey)
        if state == "terminate" { UserDefaults.standard.synchronize() } // the process ends right after
    }

    private func sendPrevExit() {
        let now = Date().timeIntervalSince1970
        var d: [String: Any] = ["build": Self.build]
        if let p = UserDefaults.standard.dictionary(forKey: Self.stampKey), let t = p["t"] as? Double {
            let since = max(0, now - t)
            d["prevState"] = p["state"] as? String ?? "?"
            d["sinceMs"] = Int(since * 1000)
            d["prevBuild"] = p["build"] as? String ?? "?"
            d["buildChanged"] = (p["build"] as? String) != Self.build
            d["prevMemWarnings"] = p["mem"] as? Int ?? 0
            // The phone restarted since: its uptime is shorter than the time since the last stamp.
            d["rebooted"] = ProcessInfo.processInfo.systemUptime < since
        } else {
            d["prevState"] = "none"
        }
        NativeEventLog.shared.send("app-prev-exit", d)
        stamp("launch")
    }

    private var lastActiveNote = Date.distantPast

    /// SceneDelegate.sceneDidBecomeActive: on a return from another app the UIApplication
    /// notification never showed in client.log (14:27, 15:14), so the scene says it too.
    func sceneActive() {
        note("active")
    }

    private func note(_ state: String) {
        if state == "active" {
            if Date().timeIntervalSince(lastActiveNote) < 1 { return } // scene and app both say it
            lastActiveNote = Date()
        }
        var d: [String: Any] = ["state": state, "appState": Self.appStateName()]
        stamp(state)
        if state == "background" { backgroundAt = Date() }
        if (state == "foreground" || state == "active"), let t = backgroundAt {
            d["awayMs"] = Int(Date().timeIntervalSince(t) * 1000)
        }
        NativeEventLog.shared.send("app-lifecycle", d)
        if state == "active", backgroundAt != nil { probeWebView() }
        if state == "active" { backgroundAt = nil }
    }

    private static func appStateName() -> String {
        switch UIApplication.shared.applicationState {
        case .active: return "active"
        case .inactive: return "inactive"
        default: return "background"
        }
    }

    /// Back in the foreground: the page's JS must answer, and its bridge link must be open
    /// within 10 s (2026-11-09 14:27: the page answered but its WebSocket never reconnected,
    /// so the app looked dead). Otherwise the page is reloaded. Logged as foreground-probe.
    private func probeWebView() {
        guard let wv = webView else { return }
        probe = ForegroundProbe(webView: wv)
        probe?.run()
    }
    private var probe: ForegroundProbe?
}

/// One foreground check: webview-probe (JS answers), then polls window.__fvLink() each
/// second until "open" (or "idle": no session; "unknown": a page without the hook). Not
/// open after 10 s, or no answer in 4 s: reload, through window.__fvReload when the page
/// answers (it saves the voice state and skips the reload when the bridge is down), else
/// a plain reload. Logs foreground-probe {ok, reloaded, link, why, ms}.
final class ForegroundProbe {
    private weak var webView: WKWebView?
    private let start = Date()
    private var answered = false
    private var finished = false
    private static let linkLimit: TimeInterval = 10

    init(webView: WKWebView) { self.webView = webView }

    private var ms: Int { Int(Date().timeIntervalSince(start) * 1000) }

    func run() {
        guard let wv = webView else { return }
        wv.evaluateJavaScript("typeof window.__fvBooted") { [self] r, err in
            answered = true
            NativeEventLog.shared.send("webview-probe", ["ok": err == nil, "ms": ms,
                                                         "booted": "\(r ?? "?")", "err": err.map { "\($0)" } ?? ""])
            if err != nil { finish(ok: false, reload: true, link: "?", why: "js-error", pageAnswers: false) } else { pollLink() }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [self] in
            if !answered {
                NativeEventLog.shared.send("webview-unresponsive", ["ms": 4000])
                finish(ok: false, reload: true, link: "?", why: "unresponsive", pageAnswers: false)
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.linkLimit + 1.5) { [self] in
            if !finished { finish(ok: false, reload: true, link: "?", why: "probe-timeout", pageAnswers: false) }
        }
    }

    private func pollLink() {
        guard !finished, let wv = webView else { return }
        wv.evaluateJavaScript("typeof window.__fvLink === 'function' ? String(window.__fvLink()) : 'unknown'") { [self] r, _ in
            if finished { return }
            let link = (r as? String) ?? "?"
            if link == "open" || link == "idle" || link == "unknown" {
                finish(ok: true, reload: false, link: link, why: "link-\(link)", pageAnswers: true)
            } else if Date().timeIntervalSince(start) >= Self.linkLimit {
                finish(ok: false, reload: true, link: link, why: "link-not-open", pageAnswers: true)
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [self] in pollLink() }
            }
        }
    }

    private func finish(ok: Bool, reload: Bool, link: String, why: String, pageAnswers: Bool) {
        if finished { return }
        finished = true
        NativeEventLog.shared.send("foreground-probe", ["ok": ok, "reloaded": reload, "link": link, "why": why, "ms": ms])
        guard reload, let wv = webView else { return }
        if !pageAnswers { wv.reload(); return }
        // The page reloads itself (voice state restored); a page that does not take the
        // request within 2 s gets a plain reload.
        var taken = false
        wv.evaluateJavaScript("typeof window.__fvReload === 'function' ? window.__fvReload('foreground-probe') : 'none'") { r, err in
            taken = err == nil && (r as? String) == "ok"
            if !taken { wv.reload() }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { if !taken { wv.reload() } }
    }
}

/// Wraps Capacitor's WKNavigationDelegate to see webViewWebContentProcessDidTerminate (iOS
/// killed the web content process, usually under memory pressure while backgrounded):
/// log "webkit-process-terminated" to the bridge, then reload the page.
final class ProcessTerminationDelegate: NSObject, WKNavigationDelegate {
    weak var inner: WKNavigationDelegate?
    /// The "cannot reach the Mac" page (Capacitor's errorPath, www/offline.html).
    var errorURL: URL?
    init(inner: WKNavigationDelegate?) { self.inner = inner }

    // I27: the bridge page did not load. Capacitor shows offline.html for any failure, even a
    // navigation that another one replaced (a reload over a reload). Here: a replaced or
    // policy-stopped navigation shows nothing; a real failure shows the page with its error
    // code (offline.html?code=-1004), so it can say what is wrong in plain words.
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let ns = error as NSError
        if Self.superseded(ns) {
            CAPLog.print("AgentOperator: navigation replaced (\(ns.code)), no offline page")
            // Nothing replaced it after all (an empty web view): the page after all.
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self, weak webView] in
                guard let webView, let u = self?.errorURL, !webView.isLoading,
                      webView.url == nil || webView.url?.absoluteString == "about:blank" else { return }
                webView.load(URLRequest(url: Self.withCode(u, ns)))
            }
            return
        }
        guard let errorURL else {
            inner?.webView?(webView, didFailProvisionalNavigation: navigation, withError: error)
            return
        }
        CAPLog.print("AgentOperator: bridge page did not load: \(ns.domain) \(ns.code) \(ns.localizedDescription)")
        webView.load(URLRequest(url: Self.withCode(errorURL, ns)))
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        let ns = error as NSError
        if Self.superseded(ns) { return }
        inner?.webView?(webView, didFail: navigation, withError: error) // its load state; it shows offline.html
        if let errorURL { webView.load(URLRequest(url: Self.withCode(errorURL, ns))) } // the same page, with the reason
    }

    static func superseded(_ ns: NSError) -> Bool {
        (ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled) || (ns.domain == "WebKitErrorDomain" && ns.code == 102)
    }

    static func withCode(_ u: URL, _ ns: NSError) -> URL {
        var c = URLComponents(url: u, resolvingAgainstBaseURL: false)
        c?.queryItems = [URLQueryItem(name: "code", value: String(ns.domain == NSURLErrorDomain ? ns.code : 0))]
        return c?.url ?? u
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        NativeEventLog.shared.send("webkit-process-terminated", [
            "appState": UIApplication.shared.applicationState == .active ? "active" : "not-active",
            "url": webView.url?.absoluteString ?? "",
        ])
        if let inner, inner.responds(to: #selector(WKNavigationDelegate.webViewWebContentProcessDidTerminate(_:))) {
            inner.webViewWebContentProcessDidTerminate?(webView)
        }
        webView.reload()
    }

    override func responds(to aSelector: Selector!) -> Bool {
        super.responds(to: aSelector) || (inner?.responds(to: aSelector) ?? false)
    }

    override func forwardingTarget(for aSelector: Selector!) -> Any? {
        if let inner, inner.responds(to: aSelector) { return inner }
        return super.forwardingTarget(for: aSelector)
    }
}

class FleetVoiceViewController: CAPBridgeViewController {
    private var mediaDelegate: MediaGrantUIDelegate?
    private var navDelegate: ProcessTerminationDelegate?

    override func instanceDescriptor() -> InstanceDescriptor {
        let d = super.instanceDescriptor()
        if let url = ShellSettings.bridgeURLOverride {
            d.serverURL = url
        }
        // "Connect without Tailscale" (or no address): the page loads from the proxy inside the app,
        // which reaches the Mac over Tailscale or the link (LinkShell.swift). Off: nil.
        if let url = LinkRuntime.shared.pageURL {
            d.serverURL = url
        }
        // Safari Web Inspector works on the phone (Develop menu on the Mac).
        d.isWebDebuggable = true
        return d
    }

    override func webViewConfiguration(for instanceConfiguration: InstanceConfiguration) -> WKWebViewConfiguration {
        let c = super.webViewConfiguration(for: instanceConfiguration)
        c.allowsInlineMediaPlayback = true
        c.mediaTypesRequiringUserActionForPlayback = [] // TTS may start without a tap
        return c
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        LinkRuntime.shared.viewDidAppear() // no address, no Mac yet: "Connect to your Mac"
    }

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        guard let webView else { return }
        var hosts: Set<String> = []
        if let h = bridge?.config.serverURL.host { hosts.insert(h) }
        if let h = ShellSettings.bundledURL.flatMap({ URL(string: $0)?.host }) { hosts.insert(h) }
        if let h = ShellSettings.bridgeURLOverride.flatMap({ URL(string: $0)?.host }) { hosts.insert(h) }
        // No address: the page only ever loads from the proxy in the app, so its mic grant needs this host.
        if !LinkRuntime.hasAddress { hosts.insert("127.0.0.1") }
        // Capacitor installs its own WKUserContentController after webViewConfiguration(for:),
        // so the scripts go in here, before the first load.
        let ucc = webView.configuration.userContentController
        // No address and not connected yet: Capacitor serves the bundled page (capacitor://), so no URL.
        let bridgeURL = LinkAddress.usable(bridge?.config.serverURL.absoluteString) ?? ""
        let js = """
        window.FV_BRIDGE_URL = \(jsString(bridgeURL.isEmpty || bridgeURL.hasSuffix("/") ? bridgeURL : bridgeURL + "/"));
        window.FV_HAS_ADDRESS = \(LinkRuntime.hasAddress ? "true" : "false");
        window.fvNative = {
          platform: "ios",
          shellVersion: \(jsString(Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "?")),
          // Native build number (CFBundleVersion YYMMDD.HHMM from publish-ota.sh, as YYMMDDHHMM); the web
          // client compares it with /native/latest.json to offer an over-the-air update.
          // storeBuild: a TestFlight or App Store copy; native-update.js stays silent (no check, banner or row).
          storeBuild: \(ShellSettings.storeBuild ? "true" : "false"),
          // storeSite: the store copy's public pages (Info.plist AOStoreSite, from site.json via
          // patch-native.py); "" hides the privacy and support links (storegaps.js).
          storeSite: \(jsString(Bundle.main.infoDictionary?["AOStoreSite"] as? String ?? "")),
          shellBuild: \(Int((Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "").replacingOccurrences(of: ".", with: "")) ?? 0),
          // Native microphone capture and playback (AgentAudio.swift, Capacitor.Plugins.AgentAudio):
          // when present the page never calls getUserMedia and plays no <audio> in the foreground.
          // background: AgentAudio.background({keep}) and backlog({after}) exist: a live mic can
          // be kept through the background (version 2, 2026-11-11).
          // core: AgentAudio.configure({core, idle, headset}) exists: one long-lived engine (VoiceCore),
          // with the page's switches (version 3, 2026-11-11).
          // typing: AgentAudio.typing({on, why}) exists: the text field lets go of the mic for the
          // keyboard's dictation (2026-11-11).
          // oneOwner (build 18): native owns all audio in the background too: the page never hands
          // playback to <audio> and never falls back to WebKit audio. audioLock: alwaysOn({lock}).
          capture: { native: true, version: 3, background: true, core: true, typing: true, oneOwner: true, audioLock: true, frameSamples: 512, sampleRate: 16000 },
          // kind: "send" | "typed" | "cancel" | "hold" | "swipe"
          haptic(kind) {
            const H = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Haptics;
            if (!H) return;
            if (kind === "typed") return H.notification({ type: "SUCCESS" });
            if (kind === "cancel") return H.notification({ type: "WARNING" });
            if (kind === "swipe") return H.selectionChanged();
            return H.impact({ style: kind === "hold" ? "LIGHT" : "MEDIUM" });
          },
          // Other apps taking the audio (see AudioSessionGuard). The page can listen with
          // window.addEventListener("fvnative", e => e.detail.type ...), and set
          // fvNative.handlesAudioInterruptions = true to replace the default hold below.
          interrupted: false,
          handlesAudioInterruptions: false,
          _emit(type, detail) {
            const d = Object.assign({ type }, detail || {});
            try { window.dispatchEvent(new CustomEvent("fvnative", { detail: d })); } catch (e) {}
            if (this.handlesAudioInterruptions) return;
            if (type === "audioInterrupted") this._hold(true);
            else if (type === "audioResumed") this._release();
            else if (type === "audioRouteLost") { this._routeHold = true; this._hold(false); }
            else if (type === "audioRouteBack" && this._routeHold) this._release("headset back");
          },
          // Pause what is speaking and keep new sentences waiting; with mic, also mute the
          // mic tracks (the VAD hears silence) and suspend Web Audio (the wait pad).
          _hold(mic) {
            const h = window.__fvHold;
            this.interrupted = true;
            h.on = true;
            for (const el of h.media) if (!el.paused && !el.ended) { el.pause(); h.paused.add(el); }
            if (mic) {
              for (const st of h.streams) for (const t of st.getAudioTracks())
                if (t.readyState === "live" && t.enabled) { t.enabled = false; h.tracks.add(t); }
              for (const c of h.ctxs) if (c.state === "running") { c.suspend().catch(() => {}); h.suspended.add(c); }
            } else {
              const tap = () => { document.removeEventListener("pointerdown", tap, true); this._release(); };
              document.addEventListener("pointerdown", tap, true); // resume on the next tap
            }
          },
          _release(why) {
            const h = window.__fvHold;
            if (!h.on) return;
            // A tap is not his choice of the speaker (2026-11-30, SpeakerGate.swift): this only
            // ends the hold of WebKit audio; the page's routewatch.js posts routeOK itself for
            // "Play on this phone" and a dictated send.
            this._routeHold = false;
            h.on = false;
            this.interrupted = false;
            for (const t of h.tracks) if (t.readyState === "live") t.enabled = true;
            for (const c of h.suspended) c.resume().catch(() => {});
            for (const el of h.paused) el.play().catch(() => {});
            const waiting = h.waiting.splice(0);
            waiting.forEach((f) => f());
            h.tracks.clear(); h.suspended.clear(); h.paused.clear();
          },
          // The page needs audio now (listening, or a reply or wait sound playing): the
          // session stops mixing with other apps' audio. Before this, music keeps playing.
          claimAudio(reason) {
            try { window.webkit.messageHandlers.fvaudio.postMessage({ op: "claim", reason: String(reason || "") }); } catch (e) {}
          },
          // Ask for an "audioRoute" event now (also sent on every route change).
          reportRoute() {
            try { window.webkit.messageHandlers.fvaudio.postMessage({ op: "route" }); } catch (e) {}
          },
          keepAwake(on) {
            const K = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.KeepAwake;
            if (!K) return;
            return on ? K.keepAwake() : K.allowSleep();
          },
        };
        """
        ucc.addUserScript(WKUserScript(source: js, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        ucc.addUserScript(WKUserScript(source: Self.holdTracker, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        // Over-the-air native updates: the web module (voice/web/native-update.js) checks
        // /native/latest.json and offers "Install app update". Loaded from here so app.js
        // needs no change; a 404 (older bridge) is ignored.
        ucc.addUserScript(WKUserScript(source: """
        if (document.getElementById("settingsSheet") || document.getElementById("transcript")) {
          import(new URL("native-update.js", document.baseURI).href).catch(() => {});
        }
        """, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        ucc.addUserScript(WKUserScript(source: nowPlayingScript(), injectionTime: .atDocumentStart, forMainFrameOnly: true))
        // Headless end-to-end check (ios/scripts/simtest.sh): the simulator passes a test
        // script in SIMCTL_CHILD_FV_SELFTEST_JS; it drives the page and logs to the console.
        if let test = ProcessInfo.processInfo.environment["FV_SELFTEST_JS"], !test.isEmpty {
            ucc.add(SelfTestLog(), name: "fvlog")
            ucc.addUserScript(WKUserScript(source: test, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        }
        ucc.add(AudioMessages(), name: "fvaudio")
        // Native capture and playback (AgentAudio.swift): the page finds it as
        // Capacitor.Plugins.AgentAudio and fvNative.capture.
        bridge?.registerPluginInstance(AgentAudioPlugin())
        bridge?.registerPluginInstance(AppControlPlugin())
        // On-phone transcription (NativeTranscriber.swift): Capacitor.Plugins.AgentSTT, fvNative.stt.
        bridge?.registerPluginInstance(AgentSTTPlugin())
        ucc.addUserScript(AgentSTTPlugin.pageScript)
        // On-phone speech (NativeSpeaker.swift): Capacitor.Plugins.AgentTTS, fvNative.tts.
        bridge?.registerPluginInstance(AgentTTSPlugin())
        ucc.addUserScript(AgentTTSPlugin.pageScript)
        bridge?.registerPluginInstance(PushToTalkPlugin()) // Capacitor.Plugins.PushToTalk (PushToTalkLink.swift)
        bridge?.registerPluginInstance(BLELabPlugin()) // Capacitor.Plugins.BLELab: the Bluetooth lab (BLELab.swift)
        bridge?.registerPluginInstance(ButtonLinkPlugin()) // Capacitor.Plugins.ButtonLink: his talk button (ButtonLink.swift)
        bridge?.registerPluginInstance(BgVoicePlugin()) // Capacitor.Plugins.BgVoice: replies while the page is away (BgVoice.swift)
        bridge?.registerPluginInstance(NowPlayingPlugin()) // Capacitor.Plugins.NowPlaying: Control Center / lock screen / headset controls (NowPlaying.swift)
        bridge?.registerPluginInstance(ActionButtonPlugin()) // Capacitor.Plugins.ActionButton: the Action button (ActionTalk.swift)
        bridge?.registerPluginInstance(SpeechOwnerPlugin()) // Capacitor.Plugins.SpeechOwner: the one speech owner (SpeechOwner.swift)
        bridge?.registerPluginInstance(PlacesPlugin()) // Capacitor.Plugins.Places: arrive / leave alerts for named places (Places.swift)
        bridge?.registerPluginInstance(PhoneAlertsPlugin()) // Capacitor.Plugins.PhoneAlerts: silent alert pop-ups in the background (PhoneAlerts.swift)
        bridge?.registerPluginInstance(DrivingMotionPlugin()) // Capacitor.Plugins.DrivingMotion: driving mode from motion (Driving.swift)
        if ShellSettings.storeBuild {
            // The free week and the one-time unlock, store copies only (StorePurchase.swift,
            // voice/web/purchase.js). His own copies never load either.
            bridge?.registerPluginInstance(PurchasePlugin()) // Capacitor.Plugins.Purchase
            ucc.addUserScript(WKUserScript(source: PurchaseRules.pageScript, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        }
        LinkRuntime.shared.attach(self) // Capacitor.Plugins.Link, fvNative.link: connect without Tailscale (LinkShell.swift)
        let d = MediaGrantUIDelegate(inner: webView.uiDelegate, allowedHosts: hosts)
        mediaDelegate = d
        AudioSessionGuard.shared.emit = { [weak self] type, detail in
            let json = (try? JSONSerialization.data(withJSONObject: detail)).flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
            self?.webView?.evaluateJavaScript("window.fvNative && window.fvNative._emit(\(self?.jsString(type) ?? "''"), \(json))")
        }
        webView.uiDelegate = d
        // Crash and lifecycle telemetry straight to the bridge (works with a dead page).
        let logBase = bridgeURL.hasSuffix("/") ? bridgeURL : bridgeURL + "/"
        NativeEventLog.shared.baseURL = URL(string: logBase)
        if let ua = webView.value(forKey: "userAgent") as? String, !ua.isEmpty { NativeEventLog.shared.userAgent = ua }
        let nd = ProcessTerminationDelegate(inner: webView.navigationDelegate)
        nd.errorURL = bridge?.config.errorPathURL // offline.html, with the reason (I27)
        navDelegate = nd
        webView.navigationDelegate = nd
        AppLifecycleLogger.shared.webView = webView
        AppLifecycleLogger.shared.start()
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        // Never zoom (a two-finger touch while holding the mic zoomed the page to 2x,
        // 2026-11-08 23:17): no pinch on the scroll view, scale pinned at 1. The page's
        // viewport (user-scalable=no) also turns off double-tap zoom.
        webView.scrollView.pinchGestureRecognizer?.isEnabled = false
        webView.scrollView.minimumZoomScale = 1
        webView.scrollView.maximumZoomScale = 1
        webView.scrollView.bouncesZoom = false
        view.backgroundColor = UIColor(red: 0.059, green: 0.067, blue: 0.082, alpha: 1) // web --bg #0f1115
        if ProcessInfo.processInfo.environment["FV_SELFTEST_JS"] != nil {
            // Self-test: report what the web view shows, in case the page never boots.
            Timer.scheduledTimer(withTimeInterval: 12, repeats: false) { [weak self] _ in
                let probe = "[location.href, document.readyState, (document.body ? document.body.innerText.length : -1), typeof window.fvNative, !!window.__fvBooted, !!document.getElementById('sessionList')].join(' | ')"
                self?.webView?.evaluateJavaScript(probe) { r, e in
                    let wv = self?.webView
                    print("FVSELFTEST probe: \(r.map { "\($0)" } ?? "nil") err=\(e.map { "\($0)" } ?? "none") frame=\(wv?.frame ?? .zero) inWindow=\(wv?.window != nil) hidden=\(wv?.isHidden ?? true) opaque=\(wv?.isOpaque ?? true)")
                    fflush(stdout)
                }
            }
        }
    }

    /// Lock-screen Now Playing card: WebKit fills it from the page's Media Session metadata.
    /// When the page sets none, give it "Agent Operator", the session name and the app art
    /// (www/nowplaying.png, made by ios/scripts/make_art.swift). Metadata the page sets wins.
    private func nowPlayingScript() -> String {
        guard let url = Bundle.main.url(forResource: "nowplaying", withExtension: "png", subdirectory: "public"),
              let data = try? Data(contentsOf: url) else { return "" }
        let art = "data:image/png;base64," + data.base64EncodedString()
        return """
        (() => {
          if (!("mediaSession" in navigator) || typeof MediaMetadata === "undefined") return;
          const art = \(jsString(art));
          let ours = null;
          const apply = () => {
            const ms = navigator.mediaSession;
            if (ms.metadata && ms.metadata !== ours) {
              // The page set its own; only fill in the art if it has none.
              if (!ms.metadata.artwork || !ms.metadata.artwork.length) {
                ms.metadata.artwork = [{ src: art, sizes: "512x512", type: "image/png" }];
              }
              return;
            }
            const el = document.getElementById("activeName");
            const name = (el && el.textContent || "").trim();
            const artist = name && !/^no session/i.test(name) ? name : "Claude Code";
            if (ours && ms.metadata === ours && ours.artist === artist) return;
            ours = new MediaMetadata({ title: "Agent Operator", artist, album: "Agent Operator",
                                       artwork: [{ src: art, sizes: "512x512", type: "image/png" }] });
            ms.metadata = ours;
          };
          document.addEventListener("play", apply, true);
          document.addEventListener("DOMContentLoaded", apply);
        })();
        """
    }

    /// Tracks what the page plays and records (media elements, getUserMedia streams, Web
    /// Audio contexts) so an interruption can hold and resume them, and makes play()
    /// wait while held, so a sentence that arrives during a Maps prompt waits its turn.
    static let holdTracker = """
    (() => {
      const h = window.__fvHold = { on: false, media: new Set(), paused: new Set(), streams: new Set(),
                                    tracks: new Set(), ctxs: new Set(), suspended: new Set(), waiting: [] };
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        h.media.add(this);
        if (!h.on) return play.call(this);
        return new Promise((ok, bad) => h.waiting.push(() => play.call(this).then(ok, bad)));
      };
      const md = navigator.mediaDevices;
      if (md && md.getUserMedia) {
        const gum = md.getUserMedia.bind(md);
        md.getUserMedia = (c) => gum(c).then((st) => { h.streams.add(st); return st; });
      }
      for (const name of ["AudioContext", "webkitAudioContext"]) {
        const Base = window[name];
        if (!Base) continue;
        const Tracked = class extends Base { constructor(...a) { super(...a); h.ctxs.add(this); } };
        window[name] = Tracked;
      }
    })();
    """

    func jsString(_ s: String) -> String {
        let data = try? JSONSerialization.data(withJSONObject: [s])
        let arr = data.flatMap { String(data: $0, encoding: .utf8) } ?? "[\"\"]"
        return String(arr.dropFirst().dropLast())
    }
}

/// Prints the self-test's results (window.webkit.messageHandlers.fvlog) to stdout.
/// fvNative.claimAudio() and fvNative.reportRoute() from the page, and its answers to watch
/// messages (PhoneWatchLink.swift).
final class AudioMessages: NSObject, WKScriptMessageHandler {
    func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let op = body["op"] as? String else { return }
        switch op {
        case "claim": AudioSessionGuard.shared.claim(reason: body["reason"] as? String ?? "")
        case "route": AudioSessionGuard.shared.reportRoute(reason: "page asked")
        case "routeOK": NativeAudio.shared.speakerChosen() // a tap released the headset-lost hold
        case "watch": PhoneWatchLink.shared.pageMessage(body) // the page's answer to a watch message
        default: break
        }
    }
}

final class SelfTestLog: NSObject, WKScriptMessageHandler {
    func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage) {
        let body = "\(message.body)"
        if body.hasPrefix("simulate:") {
            // VoiceCore self-test: configChange, mediaReset, stall:<seconds>, interruption
            // (the engine stops as iOS does, then began; ended with shouldResume 1.5 s later).
            let what = String(body.dropFirst(9))
            if what == "interruption" {
                NativeAudio.shared.debugSimulate("interruptionBegan")
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                    NotificationCenter.default.post(name: AVAudioSession.interruptionNotification, object: AVAudioSession.sharedInstance(),
                                                    userInfo: [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue,
                                                               AVAudioSessionInterruptionOptionKey: AVAudioSession.InterruptionOptions.shouldResume.rawValue])
                }
            } else {
                NativeAudio.shared.debugSimulate(what)
            }
            return
        }
        if body == "simulateInterruption" {
            // Exercise the real path: the same notifications iOS posts for a Maps prompt.
            let nc = NotificationCenter.default
            let session = AVAudioSession.sharedInstance()
            nc.post(name: AVAudioSession.interruptionNotification, object: session,
                    userInfo: [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue])
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                nc.post(name: AVAudioSession.interruptionNotification, object: session,
                        userInfo: [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue,
                                   AVAudioSessionInterruptionOptionKey: AVAudioSession.InterruptionOptions.shouldResume.rawValue])
            }
            return
        }
        print("\(message.body)")
        fflush(stdout)
    }
}


/// AppControl: open an external URL through the system (itms-services install links must not
/// load inside the web view) and send the app to the background (suspend), which is when iOS
/// actually starts an over-the-air install.
@objc(AppControlPlugin)
public class AppControlPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "AppControlPlugin"
    public let jsName = "AppControl"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "openURL", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "suspend", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shellSettings", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setShellSetting", returnType: CAPPluginReturnPromise),
    ]

    /// The iOS Settings app values (Settings.bundle) the page reports to the bridge, so agents can
    /// read them (voice/web/link.js, bridge settings.py keepAwake). The bridge URL is reported as
    /// set or not only: changing it could cut the phone off, so it stays his, in iOS Settings.
    private func shellValues() -> [String: Any] {
        ["keepAwake": ShellSettings.keepAwake, "lockProbe": StoreRules.lockProbe(UserDefaults.standard.bool(forKey: "lock_probe"), store: ShellSettings.storeBuild),
         "bridgeURLSet": ShellSettings.bridgeURLOverride != nil]
    }

    @objc func shellSettings(_ call: CAPPluginCall) {
        DispatchQueue.main.async { call.resolve(self.shellValues()) }
    }

    /// Only keepAwake is settable from the page (an agent's change, applied by link.js).
    @objc func setShellSetting(_ call: CAPPluginCall) {
        guard call.getString("key") == "keepAwake", let on = call.getBool("value") else {
            return call.reject("only keepAwake (true or false)")
        }
        DispatchQueue.main.async {
            UserDefaults.standard.set(on, forKey: "keep_awake")
            ShellSettings.applyKeepAwake()
            call.resolve(self.shellValues())
        }
    }

    @objc func openURL(_ call: CAPPluginCall) {
        guard let s = call.getString("url"), let u = URL(string: s) else { return call.reject("bad url") }
        DispatchQueue.main.async {
            UIApplication.shared.open(u, options: [:]) { ok in call.resolve(["opened": ok]) }
        }
    }

    @objc func suspend(_ call: CAPPluginCall) {
        call.resolve()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
            // Same effect as pressing Home, no private selector of UIApplication itself.
            UIControl().sendAction(#selector(URLSessionTask.suspend), to: UIApplication.shared, for: nil)
        }
    }
}
