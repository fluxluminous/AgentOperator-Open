// OwnMicPure.swift: the always-on mic (the mic stays on, and the mute button mutes both the
// microphone and speech). Decision logic only,
// compiled alone by ios/scripts/test-ownmic.sh; OwnMic.swift is the shell.
//
// Why: with Apple Push to Talk a press away from the app gets Apple's own chimes (not
// replaceable), our sounds about 30 dB quieter on the speaker, a hand-over of 0.5 to 24 s
// (median 1.8 s over 30 presses) and a life cycle with its own stuck states. Apple forbids
// starting the mic from the background (DTS: "we disabled all background recording activation
// in late-iOS 12"), so the only way to record a background press without Push to Talk is a mic
// that was opened in front and never closed. That is this file: once the app has been opened,
// VoiceCore keeps its input running (the orange dot stays on), the frames are dropped on the
// phone, and a press records from them at once, with 0.5 s from before the press.
//
// Setting outside_capture (iOS Settings, the app's Settings, or the bridge's outsideCapture):
// "always" (the default) or "ptt" (Push to Talk for every press away from the app, as before).
// Push to Talk stays the fallback whenever the always-on mic is not live (the app killed, a
// call or Siri took the mic, after a reboot, before the app was first opened).
//
// What "mic on" means (the trust rule, test-ownmic.sh checks it): the always-on mic's audio is
// dropped on the phone unless a talk press is held, or a listening mode the user chose (Waiting for
// Hey, Hands-free) is on, exactly as before. The only thing kept is a ring of the last 2.0 s
// in memory (NativeAudio.preRoll, overwritten continuously, never written or sent) that a press
// starts from. Always-on never turns on wake word listening and never sends anything.
//
// Mute (the talk-back button, "Muted: mic and voice off") now closes the mic too: the
// always-on session stops, the ring is dropped, the page turns wake word and hands-free off.
// A talk press while muted records nothing (MutedPress.records, the one line to flip).

import Foundation

enum OutsideCapture: String, CaseIterable {
    case always, ptt
    static let key = "outside_capture"
    /// Missing or unknown: always (the default). The prototype's "own" and "hybrid" were both
    /// "own mic when it is live, else Push to Talk": that is always now.
    static func parse(_ s: String?) -> OutsideCapture { s == "ptt" ? .ptt : .always }
}

/// Which mic the always-on session listens with while nothing else needs the mic.
/// phone (default): the iPhone's own mic; a Bluetooth headset stays in its music profile (A2DP)
/// for output. headset: the headset's mic (AirPods switch to the call profile, HFP, while it runs).
enum StandbyInput: String, CaseIterable {
    case phone, headset
    static let key = "outside_capture_input"
    static func parse(_ s: String?) -> StandbyInput { s == "headset" ? .headset : .phone }
}

/// THE ONE LINE TO FLIP (a product decision, still to be confirmed): while muted, a deliberate talk press
/// (a Bluetooth button, the Action button, the lock screen Talk button) records nothing: muted
/// means the mic is off, full stop. It gives the nothing-happened thud and a "muted" vibration.
/// true: a press while muted records and sends as if unmuted (the reply still is not spoken).
/// The page has the same switch: web/mutemic.js MUTED_PRESS_RECORDS.
enum MutedPress {
    static let records = false
    static let why = "muted"
    /// A press now: refused for mute?
    static func refuses(muted: Bool) -> Bool { muted && !records }
}

/// How one press records.
enum OwnMicPath: Equatable {
    case ptt             // Apple Push to Talk (setting ptt, or the fallback)
    case frames          // the always-on mic (VoiceCore's input) is live: its frames, no new mic start
    case start           // the app is in front: it may open the mic itself
    case refuse(String)  // nothing can record now: the failure cue
}

/// What the app knows at the press (VoiceCore's status, the channel).
struct OwnMicWorld: Equatable {
    var coreInput = false   // VoiceCore's engine runs with the input (the orange dot is on)
    var inputFresh = true   // and its frames are arriving (the last one under OwnMicRoute.freshMs ago)
    var audioAlive = false  // the session is active with an engine running
    var interrupted = false // a call, Siri or another app has the audio
    var pttJoined = false   // the Push to Talk channel is joined (the fallback exists)
    var busy = false        // another recording is open (the Action button, a transmission)
    var appActive = false   // the app is in front (it may start the mic itself)
    var pendant = false     // the Omi pendant is the talk mic and its audio arrives (NativeAudio.pendantLive)
}

enum OwnMicRoute {
    static let freshMs = 1500.0

    static func choose(_ mode: OutsideCapture, _ w: OwnMicWorld) -> OwnMicPath {
        switch mode {
        case .ptt:
            return .ptt
        case .always:
            if w.busy || w.interrupted {
                return w.pttJoined ? .ptt : .refuse(w.busy ? "another recording is open" : "a call or another app has the audio")
            }
            if w.coreInput && w.inputFresh { return .frames }
            // The pendant's own microphone needs no input of ours: its frames, in front or not.
            if w.pendant { return .frames }
            if w.appActive { return .start } // in front: allowed (rare: the page is not alive)
            // Apple (DTS, forum 812592): "we disabled all background recording activation in
            // late-iOS 12"; a Bluetooth wake is no exception. Push to Talk is the fallback.
            return w.pttJoined ? .ptt : .refuse("the microphone is off until you open the app")
        }
    }

    /// Why a press of mode always did not take the always-on mic (logged as ownmic-fallback).
    static func fallbackWhy(_ w: OwnMicWorld) -> String {
        if w.busy { return "another recording is open" }
        if w.interrupted { return "a call or another app has the audio" }
        if !w.coreInput { return "the always-on mic is not running" }
        if !w.inputFresh { return "the always-on mic gives no frames" }
        return "unknown"
    }

    /// The always-on mic could not open (or gave no sound) while the button is still held: hand
    /// the press to Push to Talk (joined, not released).
    static func fallback(_ mode: OutsideCapture, pttJoined: Bool, released: Bool) -> Bool {
        mode == .always && pttJoined && !released
    }
}

/// The reply a hold kept paused (OwnMicPress.replyHeld), waiting for what became of the hold's
/// recording (the app's "ptt" events, PushToTalkLink). The page's rule (talkpause.js
/// nativeTalkVerdict, 03ac9ab and c3ab55c), away: nothing said (too short, no voice, an empty
/// transcript, noise taken for words, dropped) resumes it where it stopped; words that go out,
/// or a send that failed after something was said, stop it for good; a recording kept for the
/// user to look at (stale) or no word for maxMs leaves it paused, where Play goes on from.
struct HeldTalkWait: Equatable {
    enum Act: Equatable { case wait, resume, stop, keep }
    static let maxMs = 180_000.0

    private(set) var uid: String?
    let at: Double
    /// false: the user had paused the reply before the press (talkpause.js talkKeepsPause): a
    /// talk that comes to nothing keeps it paused where it is (never resumes it); only a sent
    /// message stops it (rule G). true: the press paused it, nothing said resumes it.
    let resumes: Bool
    init(uid: String?, at: Double, resumes: Bool = true) { self.uid = (uid?.isEmpty ?? true) ? nil : uid; self.at = at; self.resumes = resumes }

    /// One "ptt" event (type, uid, op, reason, kept). nil: not about this recording (another one,
    /// a state report). Otherwise what the held reply does now (.wait: nothing yet).
    mutating func event(type: String, uid u: String?, op: String? = nil, reason: String? = nil, kept: Bool? = nil, now: Double) -> Act? {
        let a = decide(type: type, uid: u, op: op, reason: reason, kept: kept, now: now)
        return a == .resume && !resumes ? .keep : a
    }

    private mutating func decide(type: String, uid u: String?, op: String?, reason: String?, kept: Bool?, now: Double) -> Act? {
        if now - at > Self.maxMs { return .keep }
        let id = (u?.isEmpty ?? true) ? nil : u
        if let mine = uid, let id, id != mine { return nil } // another recording
        switch type {
        case "begin":
            return nil // a new press: it decides its own (the caller drops this wait at a new down)
        case "end":
            if uid == nil, let id { uid = id }
            return kept == false ? .resume : nil
        case "discarded":
            return .resume
        case "recording", "offer":
            if uid == nil, let id { uid = id }
            return .wait
        case "sent":
            return .stop
        case "stale":
            return .keep
        case "failed":
            if op == "stt" && reason == "empty" { return .resume }
            if id == nil && (op == "begin" || op == "capture") { return .resume }
            return id != nil ? .stop : nil
        default:
            return nil
        }
    }
}

/// One press at a time. Times in ms on any common clock. Every event returns the effects the
/// shell carries out, in order.
struct OwnMicPress: Equatable {
    enum Phase: Equatable {
        case idle
        case deciding    // down: the app reads VoiceCore's status (one queue hop)
        case opening     // the mic is being opened (frames sink or own engine)
        case live        // recording
        case handedToPTT // this press is Push to Talk's now (its release goes there)
        case closed      // the app closed it (released, interrupted, left open, refused): nothing more
    }
    enum Outcome: Equatable { case send, discard, stale(String) }
    enum Effect: Equatable {
        case decide              // ask for the world (VoiceCore status), then decided(path)
        case barge               // every voice stops: the user's turn (one owner of speech)
        case bargeKeepHeld       // as barge, but the reply paused at the press keeps the floor and its place
        case stopHeld            // that paused reply stops for good: the user's words go out
        case awaitHeld           // the paused reply waits for this recording's fate (HeldTalkWait): sent stops it, nothing said resumes it
        case open(OwnMicPath)    // open the mic this way, then opened() or failed()
        case live                // tell the cue gate the mic records (bloop, then the tone)
        case stopTone
        case close(Outcome)      // the mic closes now
        case beginPTT            // Push to Talk takes this press (fallback)
        case failCue(String)     // the one refusal cue (ButtonLink.fail)
        case mutedHint           // muted: the "muted" vibration (no voice: muted means no speech)
    }

    static let deadMs = 1500.0    // own engine live, digital silence this long: dead (PTTPress.deadMs)
    static let deadHfpMs = 3000.0 // AirPods give exact zeros in quiet rooms (PTTPress.deadHfpMs)
    static let stallMs = 2000.0   // frames stopped this long while recording: the mic went away
    static let unheldGraceMs = 2000.0 // PTTPress.unheldGraceMs
    static let maxOpenMs = 300_000.0  // PTTPress.maxOpenMs

    let mode: OutsideCapture
    private(set) var phase: Phase = .idle
    private(set) var path: OwnMicPath = .ptt
    private(set) var pressAt = 0.0
    private(set) var liveAt: Double?
    private(set) var lastFrameAt: Double?
    private(set) var heardSound = false
    private(set) var released = true
    private(set) var unheldSince: Double?
    private(set) var hfp = false
    private(set) var lastOutcome: Outcome?
    /// A reply was paused at this press (the single tap's pause at the down) or before it: the
    /// press keeps it paused where it is; only words that go out stop it (locked
    /// design; before it, a tap paused the reply, the mic's barge at that same down stopped it for good, and
    /// the next tap's Play went to another reply from its start).
    private(set) var replyHeld = false

    init(mode: OutsideCapture) { self.mode = mode }

    /// The mic is open (or being opened) by this machine.
    var micOpen: Bool { phase == .opening || phase == .live }
    /// This press runs here (not handed to Push to Talk, not over).
    var owns: Bool { phase == .deciding || micOpen }
    /// One owner of speech: an automatic reply may start only with the mic closed.
    var maySpeak: Bool { !micOpen }

    /// A release that sends over a held reply (a hold, not a tap: a tap's capture is dropped and
    /// keeps it paused) does not decide it yet: the reply waits for the recording's fate, set up
    /// before the close (whose end event may come at once), as the page does in the app
    /// (talkpause.js). The default is to pick up where the voice last stopped: a hold that said nothing
    /// resumes the reply away as it does in the app; one whose words go out stops it.
    private mutating func close(_ o: Outcome) -> [Effect] {
        phase = .closed
        lastOutcome = o
        let held = replyHeld && o == .send
        replyHeld = false
        return (held ? [.awaitHeld] : []) + [.stopTone, .close(o)]
    }

    /// A press. muted (and MutedPress.records off): refused, nothing records, in either mode.
    /// Mode ptt otherwise: no effects, phase idle, the caller uses Push to Talk.
    mutating func down(at t: Double, muted: Bool = false, replyHeld held: Bool = false) -> [Effect] {
        var fx: [Effect] = []
        // A release that never came (the button's up lost, a disconnect): that one closes
        // unsent first, this press begins after it.
        if micOpen { fx += close(.stale("the mic was left open after a release")) }
        replyHeld = held
        path = .ptt
        pressAt = t
        liveAt = nil
        lastFrameAt = nil
        heardSound = false
        released = false
        unheldSince = nil
        lastOutcome = nil
        if MutedPress.refuses(muted: muted) {
            phase = .closed
            path = .refuse(MutedPress.why)
            return fx + [.mutedHint, .failCue(MutedPress.why)]
        }
        guard mode != .ptt else { phase = .idle; return fx }
        phase = .deciding
        return fx + [.decide]
    }

    /// The world is known: how this press records.
    mutating func decided(_ p: OwnMicPath, hfp: Bool = false) -> [Effect] {
        guard phase == .deciding else { return [] }
        path = p
        self.hfp = hfp
        switch p {
        case .ptt:
            phase = .handedToPTT
            return [.beginPTT]
        case .refuse(let why):
            phase = .closed
            return [.failCue(why)]
        case .frames, .start:
            phase = .opening
            return [replyHeld ? .bargeKeepHeld : .barge, .open(p)]
        }
    }

    /// The mic records now (externalBegin returned).
    mutating func opened(at t: Double) -> [Effect] {
        guard phase == .opening else { return [] }
        phase = .live
        liveAt = t
        lastFrameAt = t
        return [.live]
    }

    /// The mic could not open (session refused, engine start threw, busy).
    mutating func failed(_ why: String, pttJoined: Bool) -> [Effect] {
        guard phase == .opening || phase == .deciding else { return [] }
        if OwnMicRoute.fallback(mode, pttJoined: pttJoined, released: released) {
            phase = .handedToPTT
            return [.beginPTT]
        }
        phase = .closed
        return [.failCue(why)]
    }

    /// A chunk of audio arrived (sound: not digital silence).
    mutating func frame(at t: Double, sound: Bool) {
        guard phase == .live else { return }
        lastFrameAt = t
        if sound { heardSound = true }
    }

    /// The button's release (drop: Cancel or a quick slip, nothing kept). handedToPTT: the
    /// caller releases Push to Talk.
    mutating func release(at t: Double, drop: Bool) -> [Effect] {
        released = true
        switch phase {
        case .idle, .closed, .handedToPTT:
            if phase == .handedToPTT { phase = .idle }
            return []
        case .deciding:
            // Released before anything opened: nothing recorded (the nothing-recorded thud).
            phase = .closed
            return [.failCue("released before the microphone opened")]
        case .opening, .live:
            return close(drop ? .discard : .send)
        }
    }

    /// A call, Siri or another app took the audio.
    mutating func interrupted() -> [Effect] {
        switch phase {
        case .opening, .live:
            return close(.stale("a call or Siri took the microphone")) + [.failCue("interrupted")]
        case .deciding:
            phase = .closed
            return [.failCue("interrupted")]
        default:
            return []
        }
    }

    /// Muted while a press records (the page's button, an agent): the mic closes now and what
    /// was said is kept unsent (it can be put back), like any recording the app had to close.
    mutating func muted() -> [Effect] {
        switch phase {
        case .opening, .live: return close(.stale("muted while recording"))
        case .deciding: phase = .closed; return [.mutedHint, .failCue(MutedPress.why)]
        default: return []
        }
    }

    /// The route changed. inputGone: no input any more (the headset left and no other mic).
    /// A change with an input keeps recording: VoiceCore restarts its engine on its own and the
    /// frame watchdog (tick) catches an input that never comes back.
    mutating func route(inputGone: Bool, hfp: Bool) -> [Effect] {
        self.hfp = hfp
        guard micOpen, inputGone else { return [] }
        return close(.stale("the microphone went away")) + [.failCue("the microphone went away")]
    }

    /// Once a second while open. held: the button is held now (nil: not known).
    mutating func tick(at t: Double, held: Bool?, pttJoined: Bool = false) -> [Effect] {
        guard micOpen else { return [] }
        if held == false { unheldSince = unheldSince ?? t } else { unheldSince = nil }
        if let u = unheldSince, t - u >= Self.unheldGraceMs {
            return close(.stale("the mic was left open"))
        }
        if t - pressAt >= Self.maxOpenMs {
            // Held past the cap: the user's words, sent as a release would (PTTPress, 4524a2c).
            return close(held == true ? .send : .stale("the mic was left open"))
        }
        guard phase == .live, let l = liveAt else { return [] }
        if !heardSound, path == .start, t - l >= (hfp ? Self.deadHfpMs : Self.deadMs) {
            // iOS gave the engine nothing but zeros.
            _ = close(.discard)
            if OwnMicRoute.fallback(mode, pttJoined: pttJoined, released: released) {
                phase = .handedToPTT
                return [.stopTone, .close(.discard), .beginPTT]
            }
            return [.stopTone, .close(.discard), .failCue("the microphone gave no sound")]
        }
        if let f = lastFrameAt, t - f >= Self.stallMs {
            return close(.stale("the microphone stopped")) + [.failCue("the microphone stopped")]
        }
        return []
    }
}

// MARK: the always-on session (StandbyPlan)

/// Whether VoiceCore should keep its input running for presses away from the app, and what to
/// say about it (Settings, client.log). The shell feeds it events; `want` goes to
/// NativeAudio.setStandby, `ringMs` to its pre-roll ring.
///
/// Rules (Apple: a recording may continue in the background but never start there):
///  - armed: the app has been in front since it was launched (a Bluetooth relaunch, a reboot or a
///    launch for a push leaves it unarmed: nothing may start the mic then). Push to Talk covers it.
///  - want = mode always, not muted, permission granted, armed. Muted: want false, ring dropped.
///  - lost in the background (a call, Siri, another app, the session gone): it is not started again
///    there except once when iOS says the interruption is over and may resume (a mixable session
///    may try; a refusal is logged), else when the app is next in front.
struct StandbyPlan: Equatable {
    static let ringMs = 2000      // NativeAudio.preRoll while wanted: the last 2.0 s, RAM only
    static let preRollMs = 500.0  // a press records from this long before its down

    enum Phase: Equatable {
        case off(String)     // not wanted: "push to talk" (setting), "muted", "no microphone permission", "not opened yet"
        case starting        // wanted, the app in front, the mic starting
        case live            // the input runs and frames arrive
        case paused(String)  // wanted, not running: why; Push to Talk takes presses meanwhile
    }

    enum Event: Equatable {
        case mode(OutsideCapture)
        case muted(Bool)
        case permission(Bool)
        case foreground            // the app is active
        case background
        case live                  // VoiceCore reports its input running with frames
        case lost(String)          // VoiceCore lost the input (stopped, no frames, the session taken)
        case interruptionBegan
        case interruptionEnded(shouldResume: Bool)
        case typing(Bool)          // the keyboard has the mic (VoiceCore lets it go)
    }

    enum Action: Equatable {
        case none
        case start        // ask VoiceCore for the input now (allowed: in front, or one resume attempt)
        case stop         // the input off, the ring dropped
    }

    private(set) var mode: OutsideCapture = .always
    private(set) var muted = false
    private(set) var permitted = true
    private(set) var armed = false
    private(set) var appActive = false
    private(set) var running = false
    private(set) var interrupted = false
    private(set) var typing = false
    private(set) var lostWhy: String?
    private(set) var interruptions = 0
    private(set) var recoveries = 0
    private(set) var losses = 0

    init(mode: OutsideCapture = .always, muted: Bool = false, permitted: Bool = true) {
        self.mode = mode
        self.muted = muted
        self.permitted = permitted
    }

    /// VoiceCore should keep (or get) its input for presses away from the app.
    var want: Bool { mode == .always && !muted && permitted && armed }
    /// The pre-roll ring: on only while wanted (muted, ptt: 0, emptied).
    var ringMs: Int { want ? Self.ringMs : 0 }
    /// A press away from the app falls back to Push to Talk (the always-on mic is not live).
    var fallback: Bool { phase != .live }

    var phase: Phase {
        if mode == .ptt { return .off("push to talk") }
        if muted { return .off("muted") }
        if !permitted { return .off("no microphone permission") }
        if !armed { return .off("not opened yet") }
        if running { return .live }
        if typing { return .paused("the keyboard has the microphone") }
        if interrupted { return .paused("a call, Siri or another app has the microphone") }
        if let w = lostWhy { return .paused(appActive ? w : "\(w); it starts again when you open the app") }
        return appActive ? .starting : .paused("it starts when you open the app")
    }

    /// Plain words for Settings and the page (one line).
    var text: String {
        switch phase {
        case .off("push to talk"): return "Off: presses outside the app use Push to Talk"
        case .off("muted"): return "Off while muted"
        case .off("no microphone permission"): return "Off: the app has no microphone permission"
        case .off(let w): return "Off: \(w)"
        case .starting: return "Starting"
        case .live: return "On: your button records at once outside the app"
        case .paused(let w): return "Paused (\(w)); presses use Push to Talk meanwhile"
        }
    }

    mutating func on(_ e: Event) -> Action {
        let was = want
        switch e {
        case .mode(let m): mode = m
        case .muted(let m): muted = m
        case .permission(let p): permitted = p
        case .foreground:
            appActive = true
            armed = true
            interrupted = false // in front, VoiceCore checks for itself; a still-held session is lost(…) again
            if want && !running { if lostWhy != nil { recoveries += 1 }; lostWhy = nil; return .start }
        case .background:
            appActive = false
        case .live:
            if !running, lostWhy != nil || interrupted { recoveries += 1 }
            running = true
            lostWhy = nil
            interrupted = false
        case .lost(let w):
            if running { losses += 1 }
            running = false
            lostWhy = w
        case .interruptionBegan:
            if running { losses += 1 }
            interruptions += 1
            running = false
            interrupted = true
        case .interruptionEnded(let resume):
            interrupted = false
            if want && !running {
                if appActive || resume { return .start }
                lostWhy = lostWhy ?? "a call or Siri took the microphone"
            }
        case .typing(let t):
            typing = t
            if !t && want && !running && appActive { return .start }
        }
        if was && !want { running = false; return .stop }
        if !was && want { return appActive ? .start : .none }
        return .none
    }
}

// MARK: battery and uptime telemetry (StandbyMeter)

/// Real numbers after a day of use (client.log standby-meter): how long the always-on mic ran,
/// how often it was interrupted and came back, and the battery it cost: percent per hour on
/// battery while it ran, against percent per hour on battery while it did not (the baseline).
/// Samples come every few minutes and at every change; an interval counts only when both of its
/// ends are on battery (a charger in between spoils it), for the state at its start.
struct StandbyMeter: Equatable {
    struct Sample: Equatable { var t: Double; var level: Double; var onBattery: Bool; var live: Bool }
    private(set) var last: Sample?
    private(set) var liveMs = 0.0          // the always-on mic running, any power
    private(set) var liveBatteryMs = 0.0
    private(set) var liveDrop = 0.0        // battery fraction (0 to 1) used while live on battery
    private(set) var idleBatteryMs = 0.0
    private(set) var idleDrop = 0.0
    private(set) var since: Double?

    mutating func sample(_ s: Sample) {
        if since == nil { since = s.t }
        if let p = last, s.t > p.t {
            let dt = s.t - p.t
            if p.live { liveMs += dt }
            // A level that went up was a charger (or a calibration step): not a drop.
            if p.onBattery && s.onBattery && p.level >= 0 && s.level >= 0 && s.level <= p.level {
                if p.live { liveBatteryMs += dt; liveDrop += p.level - s.level } else { idleBatteryMs += dt; idleDrop += p.level - s.level }
            }
        }
        last = s
    }

    /// Percent per hour, or -1 under 10 minutes of data.
    static func perHour(_ drop: Double, _ ms: Double) -> Double {
        ms < 600_000 ? -1 : (drop * 100) / (ms / 3_600_000)
    }

    func report(now: Double) -> [String: Any] {
        let r = { (x: Double) in (x * 10).rounded() / 10 }
        return ["sinceMin": Int(((now - (since ?? now)) / 60000).rounded()), "liveMin": Int((liveMs / 60000).rounded()),
                "liveBatteryMin": Int((liveBatteryMs / 60000).rounded()), "liveDropPct": r(liveDrop * 100),
                "livePctPerHour": r(Self.perHour(liveDrop, liveBatteryMs)),
                "idleBatteryMin": Int((idleBatteryMs / 60000).rounded()), "idleDropPct": r(idleDrop * 100),
                "idlePctPerHour": r(Self.perHour(idleDrop, idleBatteryMs))]
    }
}

// MARK: the pre-roll (which ring frames a press starts with)

/// A frame in the ring: seq (VoiceCore's frame counter), t (ms since 1970, when it was made), n samples.
struct RingFrame: Equatable { var seq: Int; var t: Double; var n: Int }

enum PreRoll {
    /// The frames a press replays: those made at or after fromT, in order, and the last seq
    /// replayed (live frames after it follow; nothing doubled or skipped). -1: none.
    static func pick(_ ring: [RingFrame], fromT: Double) -> (frames: [RingFrame], last: Int) {
        let f = ring.filter { $0.t >= fromT }
        return (f, f.last?.seq ?? -1)
    }

    /// A live frame after the replay goes to the press only if it is newer than the replay.
    static func takesLive(seq: Int, after last: Int) -> Bool { last < 0 || seq > last }
}

// MARK: one audio owner (build 18)

/// One audio owner, one session configuration (the main use is with headphones, and good input
/// and dictation matter more than music quality). VoiceCore (AgentAudio.swift) is the only thing in the app that captures or plays
/// while the shell can: the always-on capture and its ring, every cue, the thinking pad and speech.
/// The session is configured once when the app is armed (opened, not muted) and then left alone:
/// no flip between the call profile (HFP) and the music profile (A2DP) at a press, a release, a
/// reply, a mute hand-off, typing, a replay or the app going to and from the background. Every good
/// call and voice app does this (Apple DTS: "once you go active, don't mess with your audio session").
///
/// The one configuration is chosen by a device setting, audio_lock (locked into call mode, or
/// locked into music mode, to test each). Each
/// option is a single steady configuration; picking another one is the only reconfiguration while
/// armed (besides mute and unmute, and the Push to Talk fallback below).
enum AudioLock: String, CaseIterable {
    case call, callPlain, callSolo, music, musicSolo // order: Standard, No echo cancelling, app audio only
    static let key = "audio_lock"
    static func parse(_ s: String?) -> AudioLock { s.flatMap(AudioLock.init(rawValue:)) ?? .call }

    /// Short plain label (Settings).
    var label: String {
        switch self {
        case .call: return "Standard"
        case .callSolo: return "Call mode, app audio only"
        case .callPlain: return "No echo cancelling"
        case .music: return "Music mode"
        case .musicSolo: return "Music mode, app audio only"
        }
    }

    /// One line: the mic, music quality, other apps' music, AirPods presses.
    var detail: String {
        switch self {
        case .call: return "AirPods mic, AirPods in call quality, other apps' music keeps playing at call quality, echo cancelling on. AirPods presses go to the music app, not here."
        case .callSolo: return "AirPods mic, call quality, other apps' music stops while the app is on. AirPods presses talk and send."
        case .callPlain: return "Lets Maps speak directions. Driving mode uses this. AirPods mic with no voice processing (no echo cancelling: avoid the phone speaker), call quality, other music keeps playing. AirPods presses go to the music app."
        case .music: return "iPhone mic, AirPods stay in full music quality, other apps' music keeps playing. AirPods presses go to the music app."
        case .musicSolo: return "iPhone mic, full music quality, other apps' music stops while the app is on. AirPods presses talk and send."
        }
    }

    /// The headset's mic in its call profile (HFP); false: the iPhone's own mic, the headset in A2DP.
    var headsetMic: Bool { self == .call || self == .callSolo || self == .callPlain }
    /// Apple voice processing (echo cancelling) on VoiceCore's input, with the voiceChat mode.
    var voiceProcessing: Bool { self == .call || self == .callSolo }
    /// Mixes with other apps' audio. Not mixable: the app is the Now Playing app (AirPods presses come
    /// here) and Push to Talk may activate in the background with no change.
    var mixes: Bool { self == .call || self == .callPlain || self == .music }
}

/// One audio session configuration, as plain values (so the decisions are testable off the phone).
struct SessionShape: Hashable, CustomStringConvertible {
    enum Category: String { case playAndRecord, playback }
    enum Mode: String { case voiceChat, `default` }
    var category: Category
    var mode: Mode
    var speaker = false   // defaultToSpeaker
    var hfp = false       // allowBluetoothHFP (the headset's mic in the call profile)
    var a2dp = false      // allowBluetoothA2DP (output to music-profile devices)
    var mix = false       // mixWithOthers
    var voiceProcessing = false

    var description: String {
        var o: [String] = []
        if speaker { o.append("speaker") }
        if hfp { o.append("hfp") }
        if a2dp { o.append("a2dp") }
        if mix { o.append("mix") }
        return "\(category.rawValue)/\(mode.rawValue)/[\(o.joined(separator: ","))]\(voiceProcessing ? "+vp" : "")"
    }
}

/// Why the session is what it is now.
enum SessionRole: String, Equatable {
    case armed     // the app was opened and is not muted: the lock's configuration
    case muted     // the mic is off and speech silenced: a plain mixable playback session (the headset in A2DP)
    case fallback  // the armed mic is not alive and a press went to Push to Talk: the lock without mixWithOthers
}

enum SessionPlan {
    /// The one configuration for a role. ptt (outside_capture): Push to Talk takes every press away
    /// from the app, so the session is never mixable (Apple DTS, forum 812592: mixWithOthers keeps
    /// the Push to Talk session from activating in the background).
    static func shape(_ role: SessionRole, lock: AudioLock, outside: OutsideCapture) -> SessionShape {
        if role == .muted { return SessionShape(category: .playback, mode: .default, mix: true) }
        var s = SessionShape(category: .playAndRecord, mode: lock.voiceProcessing ? .voiceChat : .default)
        s.speaker = true
        s.hfp = lock.headsetMic
        s.a2dp = true
        s.mix = lock.mixes && outside == .always && role == .armed
        s.voiceProcessing = lock.voiceProcessing
        return s
    }

    /// The reasons a change may happen once the app is armed. Anything else is a fault to count
    /// (the goal: zero in normal use). "arm" is the first configuration of an app life (or after
    /// the app was not armed: a relaunch in the background, a media services reset).
    static let deliberate: Set<String> = ["arm", "mute", "unmute", "lock", "setting", "ptt fallback", "rearm", "media reset"]

    static func expected(_ reason: String, armed: Bool) -> Bool { !armed || deliberate.contains(reason) }
}

/// Counts every session configuration change and every engine rebuild with its reason (client.log
/// audio-config and voicecore-rebuild; status() for the simulator test).
struct SessionLedger: Equatable {
    private(set) var changes = 0
    private(set) var unexpected = 0
    private(set) var rebuilds = 0
    private(set) var rebuildsUnexpected = 0
    private(set) var armed = false
    private(set) var reasons: [String] = []   // the last 20, "reason: from -> to"

    /// A configuration was applied (from nil: the first one). Returns whether it was expected.
    @discardableResult
    mutating func change(from: SessionShape?, to: SessionShape, reason: String) -> Bool {
        if from == to { return true }
        let ok = SessionPlan.expected(reason, armed: armed)
        changes += 1
        if !ok { unexpected += 1 }
        reasons.append("\(reason): \(from.map { "\($0)" } ?? "none") -> \(to)")
        if reasons.count > 20 { reasons.removeFirst() }
        return ok
    }

    /// The duplex engine was destroyed and built again. Expected only for mute and unmute, a lock
    /// change, a media services reset, a failed start and the frame watchdog's one rebuild.
    @discardableResult
    mutating func rebuild(_ reason: String) -> Bool {
        rebuilds += 1
        let ok = !armed || ["mute", "unmute", "lock", "media", "start failed", "restart failed", "no input", "keeps stopping", "page"].contains { reason.hasPrefix($0) }
        if !ok { rebuildsUnexpected += 1 }
        return ok
    }

    mutating func arm() { armed = true }
    mutating func disarm() { armed = false }
}

/// A route change (a headset arriving or leaving) while a press records: iOS stops the engine for
/// the new hardware format; the same engine is started again, never rebuilt inside a press. What
/// was recorded before stays in the press; the gap is logged.
enum RouteDuringPress {
    enum Act: Equatable { case restartSame, rebuildAfterPress, nothing }
    static func act(engineStopped: Bool, pressOpen: Bool, wantsRebuild: Bool) -> Act {
        if wantsRebuild { return pressOpen ? .rebuildAfterPress : .restartSame }
        return engineStopped ? .restartSame : .nothing
    }
}

/// Push to Talk fallback, a button's quick tap (build 18): a transmission is requested only once the
/// press has been held gateMs. A tap released before never opens and closes a transmission, so it
/// never moves the headset between profiles (three quick taps once
/// wedged the audio stack). The press then counts as a tap by its length, as before (minTalkMs 600).
enum PTTTapGate {
    static let gateMs = 250.0
    static func begins(heldMs: Double, released: Bool) -> Bool { !released && heldMs >= gateMs }
}

/// AirPods stem presses (one press starts a talk, another finishes and sends it, and the double and
/// triple taps do what they do elsewhere in the app). iOS gives them as remote commands: play, pause and
/// togglePlayPause (one press), nextTrack (two), previousTrack (three). They are fed to the
/// Bluetooth button's own engine as its main talk button: one press is its down (talk starts, as a
/// hold) and the next one its up (finished and sent); two and three are that many quick presses, so
/// they do whatever buttonmap.js assigns to the button's double and triple press.
enum StemPress {
    enum Gesture: String { case single, double, triple, other }
    /// A toggled talk left open this long is no longer held: the left-open rule closes it kept,
    /// unsent, with Put back and Delete (OwnMicPress.unheldGraceMs later). Below the 5 minute cap
    /// that would send it.
    static let capMs = 240_000.0
    /// Spacing of the synthetic presses of a double or triple (the button's gap is 450 ms or more,
    /// its debounce 40 ms).
    static let stepMs = 90.0

    static func gesture(_ cmd: String) -> Gesture {
        switch cmd {
        case "toggle", "play", "pause": return .single
        case "next": return .double
        case "previous": return .triple
        default: return .other
        }
    }

    /// The button events for a gesture: (down, ms after now). down: the toggle is open (talking).
    static func events(_ g: Gesture, open: Bool) -> [(down: Bool, atMs: Double)] {
        switch g {
        case .single: return [(!open, 0)]
        case .double, .triple:
            let n = g == .double ? 2 : 3
            var out: [(Bool, Double)] = []
            var t = 0.0
            if open { out.append((false, 0)); t = stepMs * 2 } // the talk ends first, then the quick presses (the button's after-release rule applies)
            for _ in 0..<n { out.append((true, t)); out.append((false, t + stepMs)); t += stepMs * 2 }
            return out
        case .other: return []
        }
    }

    /// Still counts as held for the left-open rule: no toggle open (the button says), or one open
    /// under the cap.
    static func held(open: Bool, sinceMs: Double?, nowMs: Double) -> Bool {
        guard open, let s = sinceMs else { return true }
        return nowMs - s < capMs
    }
}
