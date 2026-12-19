// OwnMic.swift: the always-on mic (2026-11-19). Once the app has been opened, VoiceCore keeps its
// input running in the background and on the lock screen, so a Bluetooth button press away from
// the app records through our own session: no Apple Push to Talk transmission, no Apple chimes,
// the in-app bloop at once, the low listening tone as soon as the recording runs, the release
// ends it at once with the falling bloop. Push to Talk stays the fallback whenever the always-on
// mic is not live (the app killed, a call or Siri took the mic, after a reboot).
//
// The decisions are OwnMicPure.swift (OwnMicPress per press, StandbyPlan for the session,
// StandbyMeter for battery; unit tested by ios/scripts/test-ownmic.sh). This file carries them out:
//  - the session: StandbyPlan's start/stop go to NativeAudio.setStandby (VoiceCore keeps or lets
//    go of its input) and its ring to NativeAudio.setPreRoll (2.0 s in RAM, or 0 and emptied).
//    Fed by the app's life cycle, interruptions, the settings and a status check every 5 s in
//    front (20 s away) that says whether frames really arrive.
//  - a press: VoiceCore's status picks the route (OwnMicRoute). frames: every voice stops, the
//    recording takes VoiceCore's frames from 0.5 s before the down (PTTCapture's frame sink, no
//    mic start), ButtonLink's cue gate hears "live" (bloop, then the tone). ptt: Push to Talk.
//  - muted ("Muted: mic and voice off"): the session stops, the ring is emptied, a press is
//    refused with the thud and the muted vibration (MutedPress.records, the one line to flip).
//  - the reply to an always-on press, away from the app: asked of the bridge by this app itself
//    (PTTReplyPush.awaitOwn: no push, so no Push to Talk session that would end the mic).
//
// Trust (said in the handoff and the wiki): without a press, or a listening mode he turned on in
// the page, VoiceCore's frames go nowhere: not to the page, not to the backlog, not to the bridge.
//
// Telemetry (client.log): standby-state {text, want, live, appState}, standby-meter (uptime,
// interruptions, recoveries, battery while live against idle, every 30 min and at each return
// to the app), ownmic-route, ownmic-fallback {why}, ownmic-open, ownmic-end, ownmic-preroll,
// ownmic-muted.

import AVFoundation
import Foundation
import UIKit

final class OwnMicLink {
    static let shared = OwnMicLink()
    static let mutedKey = "talk_muted"

    private(set) var press = OwnMicPress(mode: .always)
    private(set) var plan = StandbyPlan()
    private var meter = StandbyMeter()
    private var quiet = false
    private var ownSession = false  // this press activated the session itself (path start, in front)
    private var downAt = Date()
    private var downT = 0.0         // ms since 1970
    private var fromT: Double?      // ms since 1970: record from here instead of the pre-roll before the down (a slipped finger's join)
    private var timer: DispatchSourceTimer?
    private var observers: [NSObjectProtocol] = []
    private var pressObservers: [NSObjectProtocol] = []
    private var lastSettings = ""
    private var lastSaid = ""
    private var poll: DispatchSourceTimer?
    private var pollEvery = 0.0
    private var lastMeterSample = 0.0
    private var lastMeterReport = 0.0
    private let launchedUp = ProcessInfo.processInfo.systemUptime
    private var launched = false
    private var lastRetry = Date.distantPast
    /// The reply a hold kept paused, waiting for that hold's recording to say how it ended
    /// (HeldTalkWait). Main thread.
    private var heldWait: HeldTalkWait?
    private var heldResumesNext = true // the press's held reply: resumed when nothing is said (HeldTalkWait.resumes)
    private var heldWaitSeq = 0

    private static let lock = NSLock()
    private static var openFlag = false
    private static var liveFlag = false
    /// Any thread: the always-on mic's press is open now (SpeechOwner: no automatic reply meanwhile).
    static var micOpenNow: Bool { lock.lock(); defer { lock.unlock() }; return openFlag }
    private static func setOpen(_ on: Bool) { lock.lock(); openFlag = on; lock.unlock() }
    /// Any thread: the always-on mic runs with frames (the app keeps running in the background).
    static var liveNow: Bool { lock.lock(); defer { lock.unlock() }; return liveFlag }
    private static func setLive(_ on: Bool) { lock.lock(); liveFlag = on; lock.unlock() }

    static var mode: OutsideCapture { OutsideCapture.parse(StoreRules.outsideCapture(UserDefaults.standard.string(forKey: OutsideCapture.key), store: ShellSettings.storeBuild)) }
    static var input: StandbyInput { StandbyInput.parse(UserDefaults.standard.string(forKey: StandbyInput.key)) }
    /// A store copy without "Listen with the app closed": the mic runs only in front (StoreRules.micForegroundOnly).
    static var foregroundOnly: Bool {
        StoreRules.micForegroundOnly(backgroundOn: UserDefaults.standard.bool(forKey: StoreRules.backgroundMicKey), store: ShellSettings.storeBuild)
    }
    /// Muted (the page's talk-back button, "Muted: mic and voice off"), as the page last said;
    /// before it ever did, the talk-back flag it gave the Action button settings.
    static var muted: Bool {
        if let m = UserDefaults.standard.object(forKey: mutedKey) as? Bool { return m }
        return !ActionStore.load().talkBack
    }
    /// Main thread: this machine holds the mic open (or is opening it).
    var micOpen: Bool { press.micOpen }
    /// The reply to a send away from the app is asked for by the app itself (PTTReplyPush.awaitOwn).
    var speaksRepliesItself: Bool { Self.liveNow }

    private init() {}

    // MARK: launch and the session

    /// AppDelegate.
    func launch() {
        guard !launched else { return }
        launched = true
        UIDevice.current.isBatteryMonitoringEnabled = true
        plan = StandbyPlan(mode: Self.mode, muted: Self.muted, permitted: AVAudioApplication.shared.recordPermission != .denied, foregroundOnly: Self.foregroundOnly)
        press = OwnMicPress(mode: plan.mode)
        lastSettings = settingsKey()
        let nc = NotificationCenter.default
        observers.append(nc.addObserver(forName: UserDefaults.didChangeNotification, object: nil, queue: .main) { [weak self] _ in
            self?.settingsChanged(why: "settings")
        })
        observers.append(nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            // A press went to Push to Talk while the armed mic was not alive: back in front, the
            // lock's own configuration again ("rearm", applied as the mic starts), unless a
            // transmission is still open.
            if AudioSessionGuard.shared.pttFallback && !PushToTalkLink.shared.transmitting {
                AudioSessionGuard.shared.pttFallback = false
                PushToTalkLink.tele("audio-rearm", ["lock": AudioSessionGuard.shared.lock.rawValue])
            }
            self?.event(.permission(AVAudioApplication.shared.recordPermission != .denied), why: "permission")
            self?.event(.foreground, why: "app active")
            self?.meterReport(why: "return")
        })
        observers.append(nc.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            self?.event(.background, why: "background")
        })
        observers.append(nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] n in
            guard let self, let raw = n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
            if type == .began {
                self.event(.interruptionBegan, why: "interruption")
            } else {
                let o = AVAudioSession.InterruptionOptions(rawValue: (n.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt) ?? 0)
                self.event(.interruptionEnded(shouldResume: o.contains(.shouldResume)), why: "interruption ended")
            }
        })
        observers.append(nc.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { [weak self] _ in
            self?.event(.lost("the audio system restarted"), why: "media reset")
            if UIApplication.shared.applicationState == .active { self?.event(.foreground, why: "media reset") }
        })
        let m0 = plan.muted
        NativeAudio.shared.async("mute at launch") { NativeAudio.shared.setSessionMuted(m0, why: "launch") }
        lastLock = AudioSessionGuard.shared.lock
        PushToTalkLink.tele("standby-launch", ["mode": plan.mode.rawValue, "input": Self.input.rawValue, "muted": plan.muted,
                                               "lock": lastLock.rawValue, "appState": PushToTalkLink.appState()])
        if UIApplication.shared.applicationState == .active { event(.foreground, why: "launch") }
        sayState(why: "launch")
        schedulePoll()
    }

    private func settingsKey() -> String { "\(Self.mode.rawValue)/\(Self.input.rawValue)/\(Self.muted)/\(AudioSessionGuard.shared.lock.rawValue)/\(Self.foregroundOnly)" }
    private var lastLock: AudioLock = .call

    /// The setting or mute changed (UserDefaults: iOS Settings, the page through the plugin).
    private func settingsChanged(why: String) {
        let k = settingsKey()
        guard k != lastSettings else { return }
        let inputChanged = lastSettings.split(separator: "/").dropFirst().first.map(String.init) != Self.input.rawValue
        lastSettings = k
        let m = Self.mode
        if m != plan.mode { event(.mode(m), why: why) }
        if Self.foregroundOnly != plan.foregroundOnly { event(.foregroundOnly(Self.foregroundOnly), why: why) }
        if Self.muted != plan.muted { setMuted(Self.muted, why: why) }
        let lock = AudioSessionGuard.shared.lock
        if lock != lastLock {
            // The audio lock (Settings, the bridge's audioLock): the one deliberate reconfiguration.
            // In front it is applied now (the engine rebuilt only if voice processing differs, and
            // never inside a press); away, at the next return to the app.
            PushToTalkLink.tele("audio-lock", ["from": lastLock.rawValue, "to": lock.rawValue, "why": why, "appState": PushToTalkLink.appState()])
            lastLock = lock
            if UIApplication.shared.applicationState == .active, !Self.muted {
                NativeAudio.shared.async("audio lock") { NativeAudio.shared.coreEnsure("audio lock \(lock.rawValue)") }
            }
        }
        if inputChanged && plan.want { apply(.start, why: "input \(Self.input.rawValue)") } // the session's options follow (in front)
        if !press.micOpen && press.mode != m { press = OwnMicPress(mode: m) }
        PushToTalkLink.tele("standby-settings", ["mode": m.rawValue, "input": Self.input.rawValue, "muted": Self.muted, "why": why])
    }

    /// Mute on or off (the page's button, an agent, a voice command, all through the page; or the
    /// plugin). On: the mic closes (session stopped, ring emptied); a press open now is closed and
    /// kept unsent. Off: started again in front, else at the next return to the app.
    func setMuted(_ m: Bool, why: String) {
        if UserDefaults.standard.object(forKey: Self.mutedKey) as? Bool != m { UserDefaults.standard.set(m, forKey: Self.mutedKey) }
        lastSettings = settingsKey()
        if m && press.micOpen { apply(press.muted()) }
        // First the session (build 18): muted lets the headset go once and silences speech; unmuted
        // in front puts the lock's configuration back. Then the always-on mic follows (event below).
        NativeAudio.shared.async("mute") { NativeAudio.shared.setSessionMuted(m, why: why) }
        if m { StatusCues.on { $0.muted() } } // no thinking pad while muted (the page's rule)
        event(.muted(m), why: why)
        PushToTalkLink.tele("ownmic-muted", ["muted": m, "why": why, "appState": PushToTalkLink.appState(), "text": plan.text])
    }

    /// The page's settings (plugin alwaysOn): any of mode, input, muted.
    func configure(mode: String?, input: String?, muted: Bool?, lock: String? = nil, background: Bool? = nil, why: String) {
        let d = UserDefaults.standard
        // background: "Listen with the app closed" (a store copy's page only; his copy never sends it).
        if let b = background, ShellSettings.storeBuild, d.bool(forKey: StoreRules.backgroundMicKey) != b { d.set(b, forKey: StoreRules.backgroundMicKey) }
        if let l = lock, AudioLock(rawValue: l) != nil, d.string(forKey: AudioLock.key) != l { d.set(l, forKey: AudioLock.key) }
        if let m = mode, OutsideCapture(rawValue: m) != nil, d.string(forKey: OutsideCapture.key) != m { d.set(m, forKey: OutsideCapture.key) }
        if let i = input, StandbyInput(rawValue: i) != nil, d.string(forKey: StandbyInput.key) != i { d.set(i, forKey: StandbyInput.key) }
        if let mu = muted {
            if mu != plan.muted { setMuted(mu, why: why) } else if d.object(forKey: Self.mutedKey) as? Bool != mu { d.set(mu, forKey: Self.mutedKey) }
        }
        settingsChanged(why: why)
    }

    /// For the page and the selftest.
    func status() -> [String: Any] {
        let phase: String = { switch plan.phase { case .off: return "off"; case .starting: return "starting"; case .live: return "live"; case .paused: return "paused" } }()
        return ["mode": plan.mode.rawValue, "input": Self.input.rawValue, "muted": plan.muted, "want": plan.want, "phase": phase,
                "text": plan.text, "fallback": plan.fallback, "ringMs": plan.ringMs, "armed": plan.armed,
                "interruptions": plan.interruptions, "recoveries": plan.recoveries, "losses": plan.losses,
                "pressOpen": press.micOpen, "mutedPressRecords": MutedPress.records,
                "lock": AudioSessionGuard.shared.lock.rawValue, "lockLabel": AudioSessionGuard.shared.lock.label,
                "lockDetail": AudioSessionGuard.shared.lock.detail, "locks": AudioLock.allCases.map { ["id": $0.rawValue, "label": $0.label, "detail": $0.detail] }]
    }

    private func event(_ e: StandbyPlan.Event, why: String) {
        let a = plan.on(e)
        apply(a, why: why)
        sayState(why: why)
    }

    private func apply(_ a: StandbyPlan.Action, why: String) {
        let ring = plan.ringMs
        let input: AudioSessionGuard.Standby = Self.input == .headset ? .headset : .phone
        let bg = UIApplication.shared.applicationState != .active
        switch a {
        case .none:
            NativeAudio.shared.async("always-on ring") { NativeAudio.shared.setPreRoll(ms: ring) }
        case .start:
            NativeAudio.shared.async("always-on mic on") {
                NativeAudio.shared.setPreRoll(ms: ring)
                let s = NativeAudio.shared.setStandby(true, input: input, why: why, bgTry: bg)
                DispatchQueue.main.async { self.statusSeen(s, why: why) }
            }
        case .stop:
            Self.setLive(false)
            NativeAudio.shared.async("always-on mic off") {
                NativeAudio.shared.setPreRoll(ms: 0) // emptied: nothing of the last moments is kept
                NativeAudio.shared.setStandby(false, input: input, why: why)
            }
        }
    }

    /// Say a change of the session's state (client.log and the page's Settings line).
    private func sayState(why: String) {
        let text = plan.text
        let live = plan.phase == .live
        Self.setLive(live)
        meterSample()
        guard text != lastSaid else { return }
        lastSaid = text
        let d: [String: Any] = ["text": text, "want": plan.want, "live": live, "fallback": plan.fallback, "why": why,
                                "appState": PushToTalkLink.appState(), "interruptions": plan.interruptions,
                                "recoveries": plan.recoveries, "losses": plan.losses]
        PushToTalkLink.tele("standby-state", d)
        NativeAudio.shared.emit?("standby", status())
        schedulePoll()
    }

    // MARK: is it really live (VoiceCore's status, every 5 s in front, 20 s away)

    private func schedulePoll() {
        let every: Double = UIApplication.shared.applicationState == .active ? 5 : 20
        guard poll == nil || every != pollEvery else { return }
        poll?.cancel()
        pollEvery = every
        let t = DispatchSource.makeTimerSource(queue: .main)
        t.schedule(deadline: .now() + every, repeating: every, leeway: .seconds(2))
        t.setEventHandler { [weak self] in self?.check() }
        t.resume()
        poll = t
    }

    private func check() {
        schedulePoll()
        guard NativeAudio.shared.hungOp == nil else { return }
        NativeAudio.shared.queue.async {
            let s = NativeAudio.shared.status()
            DispatchQueue.main.async { self.statusSeen(s, why: "check") }
        }
        if Date().timeIntervalSince1970 * 1000 - lastMeterReport >= 30 * 60_000 { meterReport(why: "every 30 min") }
    }

    /// VoiceCore's status: live (the input runs and frames arrive), or lost (with why).
    private func statusSeen(_ s: [String: Any], why: String) {
        let running = (s["running"] as? Bool ?? false) && (s["input"] as? Bool ?? false)
        let age = s["inputAgeMs"] as? Int ?? -1
        let fresh = age >= 0 && Double(age) < OwnMicRoute.freshMs
        let typing = s["typing"] as? Bool ?? false
        if typing != plan.typing { event(.typing(typing), why: "typing") }
        guard plan.want else { return }
        // In front and still not live (a start that waited for the input, failed or was
        // refused): ask again, at most every 30 s (setStandby is idempotent).
        if !(running && fresh), UIApplication.shared.applicationState == .active, why == "check",
           Date().timeIntervalSince(lastRetry) >= 30 {
            lastRetry = Date()
            apply(.start, why: "retry in front")
        }
        if running && fresh {
            if plan.phase != .live { event(.live, why: why) }
        } else if plan.phase == .live || (plan.phase == .starting && why == "check") {
            let w = (s["interrupted"] as? Bool ?? false) ? "a call, Siri or another app has the microphone"
                : typing ? "typing" : running ? "the microphone gives no sound" : "the microphone stopped"
            event(.lost(w), why: why)
        }
    }

    // MARK: battery and uptime

    private func meterSample() {
        let now = Date().timeIntervalSince1970 * 1000
        guard now - lastMeterSample >= 60_000 || lastMeterSample == 0 else { return }
        lastMeterSample = now
        let dev = UIDevice.current
        let onBattery = dev.batteryState == .unplugged
        meter.sample(.init(t: now, level: Double(dev.batteryLevel), onBattery: onBattery, live: plan.phase == .live))
    }

    private func meterReport(why: String) {
        lastMeterSample = 0
        meterSample()
        let now = Date().timeIntervalSince1970 * 1000
        lastMeterReport = now
        var d = meter.report(now: now)
        d["why"] = why
        d["uptimeMin"] = Int((ProcessInfo.processInfo.systemUptime - launchedUp) / 60)
        d["interruptions"] = plan.interruptions
        d["recoveries"] = plan.recoveries
        d["losses"] = plan.losses
        d["text"] = plan.text
        d["level"] = Int(UIDevice.current.batteryLevel * 100)
        d["lowPower"] = ProcessInfo.processInfo.isLowPowerModeEnabled
        d["thermal"] = ProcessInfo.processInfo.thermalState.rawValue
        PushToTalkLink.tele("standby-meter", d)
    }

    private static func nowMs() -> Double { Date().timeIntervalSince1970 * 1000 }

    // MARK: ButtonLink

    /// ButtonLink's .begin (the page not alive). false: not handled here, the caller uses Push to
    /// Talk as before. true: this press is ours (refused, recorded, or handed to Push to Talk here).
    /// replyHeld: a reply was paused at this press's down (or before it); it keeps its place.
    /// heldResumes: false when he had paused that reply himself before the press: a talk that
    /// says nothing keeps it paused (rule G); true: the press paused it, nothing said resumes it.
    func begin(quiet q: Bool, t: Double, replyHeld: Bool = false, heldResumes: Bool = true, fromT from: Double? = nil) -> Bool {
        heldResumesNext = heldResumes
        fromT = from
        let m = Self.mode
        if !press.micOpen && press.mode != m { press = OwnMicPress(mode: m) }
        quiet = q
        downAt = Date()
        downT = t > 0 ? min(t, Self.nowMs()) : Self.nowMs()
        // A wait that knows its recording keeps following it (its words may still be on their way);
        // one that does not could take this press's events for its own: it ends, the reply as it is.
        if let w = heldWait, w.uid == nil { endHeldWait(.keep, why: "a new press") }
        let muted = Self.muted
        apply(press.down(at: Self.nowMs(), muted: muted, replyHeld: replyHeld))
        if muted && MutedPress.refuses(muted: true) {
            PushToTalkLink.tele("ownmic-route", ["mode": m.rawValue, "path": "refuse: muted", "appState": PushToTalkLink.appState()])
        }
        return press.phase != .idle
    }

    /// ButtonLink's .end. false: not this machine's press (or handed to Push to Talk): the
    /// caller releases Push to Talk.
    func release(drop: Bool) -> Bool {
        let was = press.phase
        guard was != .idle else { return false }
        apply(press.release(at: Self.nowMs(), drop: drop))
        return was != .handedToPTT
    }

    /// Another button's "Send silently" while this records.
    func markQuiet() { quiet = true; PushToTalkLink.shared.markQuiet() }

    // MARK: effects

    private func apply(_ fx: [OwnMicPress.Effect]) {
        for e in fx {
            switch e {
            case .decide: decide()
            case .barge: VoiceBarge.now(why: "ownmic")
            case .bargeKeepHeld: VoiceBarge.now(why: "ownmic", keepHeld: true)
            case .stopHeld: VoiceBarge.stopHeld(why: "ownmic-send") // not a talk start: the page stops it at once
            case .awaitHeld: awaitHeld()
            case .open(let p): open(p)
            case .live:
                Self.setOpen(true)
                watch()
                PushToTalkLink.shared.buttonObserver?("live", ["uid": PushToTalkLink.shared.externalUid ?? "", "capture": press.path == .frames ? "frames" : "engine"])
            case .stopTone: PushToTalkLink.shared.stopTone(why: "ownmic")
            case .close(let o): close(o)
            case .beginPTT:
                PushToTalkLink.tele("ownmic-fallback", ["mode": press.mode.rawValue, "why": plan.fallback ? plan.text : "the always-on mic failed",
                                                        "lock": AudioSessionGuard.shared.lock.rawValue, "appState": PushToTalkLink.appState()])
                let q = quiet
                let go = {
                    // Released while the session was being set up: nothing to begin (no orphan).
                    if PushToTalkLink.shared.pressHeld?("ble") == false {
                        PushToTalkLink.tele("ownmic-fallback-released", ["appState": PushToTalkLink.appState()])
                        return
                    }
                    if !PushToTalkLink.shared.talk(true, source: "ble", quiet: q) {
                        PushToTalkLink.shared.buttonObserver?("dead", ["reason": "the lock screen talk button is not ready"])
                    }
                }
                // Apple (DTS, forum 812592): a mixable session keeps Push to Talk from activating in the
                // background. With the armed mic not alive (nothing to break), the lock's configuration
                // without mixWithOthers first, once ("ptt fallback"; back at the next return to the app).
                // With the armed mic alive (another recording open) nothing is changed.
                let g = AudioSessionGuard.shared
                if !lastMicAlive && g.wanted.mix && NativeAudio.shared.hungOp == nil {
                    g.pttFallback = true
                    NativeAudio.shared.async("ptt fallback") {
                        g.configure(reason: "ptt fallback")
                        DispatchQueue.main.async(execute: go)
                    }
                } else {
                    go()
                }
            case .failCue(let why):
                PushToTalkLink.shared.buttonObserver?("dead", ["reason": why])
            case .mutedHint:
                ButtonCue.muted()
            }
        }
        if !press.micOpen { Self.setOpen(false); unwatch() }
    }

    // MARK: a hold over a held reply: its fate follows the recording's (HeldTalkWait)

    /// Before the release closes the mic (the recording's end event can come at once): wait.
    private func awaitHeld() {
        heldWaitSeq += 1
        let seq = heldWaitSeq
        heldWait = HeldTalkWait(uid: PushToTalkLink.shared.externalUid, at: Self.nowMs(), resumes: heldResumesNext)
        PushToTalkLink.tele("ownmic-held", ["act": "wait", "uid": heldWait?.uid ?? "", "appState": PushToTalkLink.appState()])
        DispatchQueue.main.asyncAfter(deadline: .now() + HeldTalkWait.maxMs / 1000) { [weak self] in
            guard let self, self.heldWaitSeq == seq, self.heldWait != nil else { return }
            self.endHeldWait(.keep, why: "no outcome")
        }
    }

    /// A Bluetooth hold over a paused reply that went through Push to Talk (not this machine's
    /// mic): the reply follows that recording's fate the same way (HeldTalkWait). ButtonLink, at
    /// the release, before the transmission ends (main thread).
    func followHeld(resumes: Bool) {
        heldResumesNext = resumes
        awaitHeld()
    }

    /// The app's "ptt" events (PushToTalk plugin), any thread.
    func talkEvent(_ d: [String: Any]) {
        DispatchQueue.main.async { [weak self] in
            guard let self, var w = self.heldWait, let type = d["type"] as? String else { return }
            let act = w.event(type: type, uid: d["uid"] as? String, op: d["op"] as? String, reason: d["reason"] as? String,
                              kept: d["kept"] as? Bool, now: Self.nowMs())
            self.heldWait = w
            guard let act, act != .wait else { return }
            self.endHeldWait(act, why: type + ((d["reason"] as? String).map { " " + $0 } ?? ""), adopted: d["adopted"] as? Bool ?? false)
        }
    }

    /// resume: the reply goes on where it was paused, through the lock screen's own Play (one
    /// owner of speech: the page's reply, BgVoice's, the Action button's), as a single tap's
    /// resume does. stop: as the send always did. keep: it stays paused (Play goes on from it).
    /// adopted: the send's turn was taken by BgVoice (adoptNativeTurn), whose re-arm already
    /// stopped the reply it held; only another speaker's (the Action button's) is stopped then.
    private func endHeldWait(_ act: HeldTalkWait.Act, why: String, adopted: Bool = false) {
        heldWait = nil
        heldWaitSeq += 1
        var d: [String: Any] = ["act": "\(act)", "why": why, "appState": PushToTalkLink.appState()]
        switch act {
        case .resume where Self.muted:
            d["act"] = "keep"
            d["muted"] = true // muted meanwhile: nothing speaks; it stays paused for after
        case .resume:
            d["state"] = NowPlayingLink.shared.replyState.rawValue
            _ = NowPlayingLink.shared.handle(.play)
        case .stop where adopted:
            // Not VoiceBarge.stopHeld: its BgVoice barge (and a revoke of BgVoice's grant) would
            // cancel the plan just armed for this message's reply (2026-11-22, a locked reply unheard).
            d["adopted"] = true
            DispatchQueue.main.async { MainActor.assumeIsolated { ActionTalk.shared.reply.cancel(why: "barge") } }
        case .stop:
            VoiceBarge.stopHeld(why: "ownmic-send")
        case .keep, .wait:
            break
        }
        PushToTalkLink.tele("ownmic-held", d)
    }

    /// VoiceCore's status on its queue (never waited on from main for more than 0.4 s).
    private func decide() {
        let ptt = PushToTalkLink.shared
        var w = OwnMicWorld(pttJoined: ptt.joined, busy: ptt.transmitting || ptt.externalUid != nil)
        w.appActive = UIApplication.shared.applicationState == .active
        let t0 = Date()
        var answered = false
        let finish: ([String: Any]?) -> Void = { [weak self] s in
            guard let self, !answered else { return }
            answered = true
            if let s {
                let running = s["running"] as? Bool ?? false
                w.coreInput = running && (s["input"] as? Bool ?? false) && !(s["systemSession"] as? Bool ?? false)
                let age = s["inputAgeMs"] as? Int ?? -1
                w.inputFresh = age >= 0 && Double(age) < OwnMicRoute.freshMs
                w.audioAlive = running && (s["sessionActive"] as? Bool ?? false)
                w.interrupted = s["interrupted"] as? Bool ?? false
                w.pendant = s["pendant"] as? Bool ?? false
            } else {
                w.inputFresh = false
            }
            let path = OwnMicRoute.choose(self.press.mode, w)
            self.lastMicAlive = w.coreInput && w.inputFresh
            // Read on VoiceCore's queue with the status (never an audio server call on main, QA1715).
            let hfp = (s?["inputs"] as? [String])?.contains(AVAudioSession.Port.bluetoothHFP.rawValue) ?? false
            var d: [String: Any] = ["mode": self.press.mode.rawValue, "path": Self.name(path), "coreInput": w.coreInput, "fresh": w.inputFresh,
                                    "audioAlive": w.audioAlive, "interrupted": w.interrupted, "pttJoined": w.pttJoined,
                                    "busy": w.busy, "status": s != nil, "decideMs": Int(Date().timeIntervalSince(t0) * 1000),
                                    "hfp": hfp, "pendant": w.pendant, "standby": self.plan.text, "lock": AudioSessionGuard.shared.lock.rawValue,
                                    "appState": PushToTalkLink.appState()]
            if path == .ptt { d["fallbackWhy"] = OwnMicRoute.fallbackWhy(w) }
            PushToTalkLink.tele("ownmic-route", d)
            // A press that found the mic dead tells the session too (Settings says it, the next check retries).
            if path == .ptt, self.plan.phase == .live, !w.coreInput || !w.inputFresh { self.event(.lost(OwnMicRoute.fallbackWhy(w)), why: "press") }
            self.apply(self.press.decided(path, hfp: hfp))
        }
        if NativeAudio.shared.hungOp != nil { return finish(nil) }
        NativeAudio.shared.queue.async {
            let s = NativeAudio.shared.status()
            DispatchQueue.main.async { finish(s) }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { finish(nil) }
    }

    private static func name(_ p: OwnMicPath) -> String {
        switch p {
        case .ptt: return "ptt"
        case .frames: return "frames"
        case .start: return "start"
        case .refuse(let w): return "refuse: \(w)"
        }
    }

    private var lastMicAlive = false
    private var target: (sid: String?, name: String) { (LockTalkSettings.targetSid, LockTalkSettings.targetName) }

    private func open(_ p: OwnMicPath) {
        ownSession = false
        switch p {
        case .frames: openFrames()
        case .start: openStart()
        default: break
        }
    }

    /// The always-on mic runs: the recording takes its frames from 0.5 s before the down (the
    /// pre-roll ring), then live ones. No mic start, no gate: the press's frame sink is all.
    private func openFrames() {
        let t0 = Date()
        let from = fromT ?? downT - StandbyPlan.preRollMs
        fromT = nil
        do {
            let (sid, name) = target
            let r = try PushToTalkLink.shared.externalBegin(source: "ble", sid: sid, name: name, useFrames: true, quiet: quiet,
                                                            preRollFromT: from, onLevel: level)
            telemetryOpen("frames", ok: true, t0: t0, capture: r.capture)
            apply(press.opened(at: Self.nowMs()))
        } catch {
            telemetryOpen("frames", ok: false, t0: t0, err: String(describing: error).prefix(80).description)
            apply(press.failed("could not record", pttJoined: PushToTalkLink.shared.joined))
        }
    }

    /// In front with no live input (rare: the page is not alive): the app opens the mic itself.
    private func openStart() {
        let t0 = Date()
        let sess = AVAudioSession.sharedInstance()
        AudioSessionGuard.shared.configure(reason: "own mic")
        try? sess.setAllowHapticsAndSystemSoundsDuringRecording(true)
        do {
            try SessionTrace.run("setActive(true)", who: "ownmic.start", ["background": UIApplication.shared.applicationState != .active]) { try sess.setActive(true) }
        } catch {
            telemetryOpen("start", ok: false, t0: t0, err: "session-\((error as NSError).code)")
            return apply(press.failed("session-\((error as NSError).code)", pttJoined: PushToTalkLink.shared.joined))
        }
        ownSession = true
        NativeAudio.shared.systemActivatedSession() // VoiceCore leaves setActive to us meanwhile
        do {
            let (sid, name) = target
            let r = try PushToTalkLink.shared.externalBegin(source: "ble", sid: sid, name: name, useFrames: false, quiet: quiet, onLevel: level)
            telemetryOpen("start", ok: true, t0: t0, capture: r.capture)
            apply(press.opened(at: Self.nowMs()))
        } catch {
            releaseSession(why: "start failed")
            let code = (error as NSError).code
            telemetryOpen("start", ok: false, t0: t0, err: "engine-\(code)")
            apply(press.failed("engine-\(code)", pttJoined: PushToTalkLink.shared.joined))
        }
    }

    private func telemetryOpen(_ path: String, ok: Bool, t0: Date, capture: String = "", err: String = "") {
        let d: [String: Any] = ["path": path, "ok": ok, "ms": Int(Date().timeIntervalSince(t0) * 1000),
                                "downToOpenMs": Int(Self.nowMs() - downT), "capture": capture, "err": err,
                                "lock": AudioSessionGuard.shared.lock.rawValue, "appState": PushToTalkLink.appState()]
        // The route is read off main (an audio server call can block while the headset changes profile).
        DispatchQueue.global(qos: .utility).async {
            var e = d
            e["inputs"] = AVAudioSession.sharedInstance().currentRoute.inputs.map { $0.portType.rawValue }.joined(separator: ",")
            DispatchQueue.main.async { PushToTalkLink.tele("ownmic-open", e) }
        }
    }

    /// One chunk of the recording (capture queue): (peak dBFS, ms).
    private lazy var level: (Float, Double) -> Void = { [weak self] db, _ in
        DispatchQueue.main.async { self?.press.frame(at: Self.nowMs(), sound: db > -120) }
    }

    private func close(_ o: OwnMicPress.Outcome) {
        let ptt = PushToTalkLink.shared
        let kept: Bool
        let why: String
        switch o {
        case .send: why = "release"; kept = ptt.externalEnd(discard: false, why: "ownmic-release")
        case .discard: why = "cancel"; kept = ptt.externalEnd(discard: true, why: "ownmic-cancel")
        case .stale(let w): why = w; kept = ptt.externalEnd(discard: false, why: "ownmic-stale", stale: w)
        }
        if ownSession {
            // After the release cue (listen_stop) has played on this session.
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in
                guard let self, !self.press.micOpen else { return }
                self.releaseSession(why: "recording over")
            }
        }
        Self.setOpen(false)
        PushToTalkLink.tele("ownmic-end", ["outcome": { if case .stale = o { return "stale" }; return o == .send ? "send" : "discard" }(),
                                           "why": why, "kept": kept, "path": Self.name(press.path),
                                           "heldMs": Int(Date().timeIntervalSince(downAt) * 1000), "appState": PushToTalkLink.appState()])
    }

    private func releaseSession(why: String) {
        guard ownSession else { return }
        ownSession = false
        NativeAudio.shared.systemDeactivatedSession()
    }

    // MARK: while open: watchdog, interruptions, route changes

    private func watch() {
        guard timer == nil else { return }
        let t = DispatchSource.makeTimerSource(queue: .main)
        t.schedule(deadline: .now() + 1, repeating: 1)
        t.setEventHandler { [weak self] in
            guard let self else { return }
            let ptt = PushToTalkLink.shared
            self.apply(self.press.tick(at: Self.nowMs(), held: ptt.pressHeld?("ble"), pttJoined: ptt.joined))
        }
        t.resume()
        timer = t
        let nc = NotificationCenter.default
        pressObservers.append(nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] n in
            guard let self, let raw = n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  AVAudioSession.InterruptionType(rawValue: raw) == .began else { return }
            PushToTalkLink.tele("ownmic-interrupted", ["appState": PushToTalkLink.appState()])
            self.apply(self.press.interrupted())
        })
        pressObservers.append(nc.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: nil) { [weak self] n in
            // A headset arriving or leaving mid-press (build 18): the same engine is started again by
            // VoiceCore (never rebuilt inside a press); what was recorded is kept, and the gap logged.
            let raw = (n.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt) ?? 0
            NativeAudio.shared.queue.async {
                let r = AVAudioSession.sharedInstance().currentRoute
                let gone = r.inputs.isEmpty, hfp = r.inputs.contains { $0.portType == .bluetoothHFP }
                let ins = r.inputs.map { $0.portType.rawValue }.joined(separator: ",")
                DispatchQueue.main.async {
                    guard let self, self.press.micOpen else { return }
                    PushToTalkLink.tele("press-route-change", ["reason": NativeAudio.reasonName(raw), "inputs": ins, "inputGone": gone,
                                                               "kept": !gone, "lock": AudioSessionGuard.shared.lock.rawValue,
                                                               "heldMs": Int(Date().timeIntervalSince(self.downAt) * 1000),
                                                               "appState": PushToTalkLink.appState()])
                    self.apply(self.press.route(inputGone: gone, hfp: hfp))
                }
            }
        })
    }

    private func unwatch() {
        timer?.cancel()
        timer = nil
        pressObservers.forEach { NotificationCenter.default.removeObserver($0) }
        pressObservers = []
    }
}
