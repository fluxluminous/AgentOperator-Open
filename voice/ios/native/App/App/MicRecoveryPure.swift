// MicRecoveryPure.swift: VoiceCore's mic recovery decisions, free of AVFoundation so
// ios/scripts/test-micrecovery.sh can compile and test them on their own (macOS, swiftc).
// AgentAudio.swift (NativeAudio) feeds them facts and carries out what they decide.

import Foundation

/// A capture that delivers buffers full of digital silence (seen on a phone: the
/// Bluetooth hands-free mic sent all-zero samples for 10 to 15 s, five times in one day, at
/// 31 buffers a second with no gaps; the page asked for a rebuild and VoiceCore refused it,
/// since buffers were flowing). Real silence is never all zero: a working mic always has a
/// noise floor of a few least significant bits, so a run of samples that round to zero in 16
/// bits means the input is deaf, gated or muted.
///
/// One episode climbs at most once through: restart the input node of the same engine (with
/// the input route selected again), then rebuild the engine (once, and not again within
/// `rebuildGap`), then the phone's own mic (only when the input is a headset), then give up
/// and say so. Sound coming back (or a press) ends the episode. A muted input (the user
/// muted it) is reported, never "repaired". Times are seconds on any monotonic clock.
struct SilentInputLadder {
    enum Step: Int { case none = 0, restarted, rebuilt, phoneMic, gaveUp }
    enum Action: Equatable {
        case none
        case restart(silentMs: Int)
        case rebuild(silentMs: Int)
        case phoneMic(silentMs: Int)
        case giveUp(silentMs: Int)
        case muted
        case recovered(after: Step, silentMs: Int)
    }

    /// Digital silence this long while capturing starts an episode.
    var zeroAfter: Double = 2.5
    /// The same on a Bluetooth hands-free (HFP) input. AirPods on HFP with voice processing
    /// send exact zeros in plain room quiet (22 restarts in an
    /// hour, each a gap, all "recovered" 1 to 4 s later), while the real dead-mic episodes
    /// lasted 10 to 15 s. So a headset's zeros count as deaf only after this long.
    var hfpZeroAfter: Double = 10
    /// Sound this recent means the capture is live: never a step, whatever the input.
    var liveWithin: Double = 1
    /// After every (re)start the input may deliver zeros while it settles: not counted.
    var grace: Double = 1.5
    /// After a step, silence this long (past the grace) takes the next one.
    var stepWait: Double = 3
    /// At most one rebuild for silence in this many seconds (no rebuild loop).
    var rebuildGap: Double = 60

    private(set) var step: Step = .none
    private(set) var lastSound: Double
    private(set) var lastStart: Double
    private(set) var lastStepAt: Double = -.infinity
    private(set) var lastRebuildAt: Double = -.infinity
    private(set) var episodeFrom: Double?
    private(set) var mutedSaid = false

    init(now: Double) {
        lastSound = now
        lastStart = now
    }

    /// A buffer with a sample of at least one 16-bit step, or our own playback (voice
    /// processing cancels its echo to silence, which is not a deaf mic).
    mutating func sound(_ now: Double) { lastSound = max(lastSound, now) }

    /// The input (re)started: the grace begins.
    mutating func inputStarted(_ now: Double) { lastStart = now }

    /// A press: whatever happened before, this capture gets a fresh try.
    mutating func reset(_ now: Double) {
        step = .none
        episodeFrom = nil
        mutedSaid = false
        lastSound = now
        lastStart = now
    }

    /// The silence that starts an episode on this input.
    func zeroLimit(hfp: Bool) -> Double { hfp ? max(zeroAfter, hfpZeroAfter) : zeroAfter }

    /// Seconds of digital silence that count now (grace after starts and steps excluded).
    func silentFor(_ now: Double) -> Double {
        now - max(lastSound, lastStart + grace, lastStepAt + grace)
    }

    /// Once a second while the duplex engine runs. capturing: the page has the mic (the gate
    /// is open); headsetInput: the input is not the phone's own mic; muted: the app's or the
    /// voice processing input is muted (the user did it: report, do not repair); hfp: the
    /// input is a Bluetooth hands-free headset (the longer `hfpZeroAfter` applies).
    mutating func tick(_ now: Double, capturing: Bool, headsetInput: Bool, muted: Bool, hfp: Bool = false) -> Action {
        if step != .none, lastSound > lastStepAt {
            // Sound came back after the last step: the episode is over.
            let after = step
            let ms = Int(((lastSound - (episodeFrom ?? lastSound)) * 1000).rounded())
            step = .none
            episodeFrom = nil
            return .recovered(after: after, silentMs: max(0, ms))
        }
        if mutedSaid && !muted { mutedSaid = false }
        guard capturing else { return .none }
        // A live capture with sound in the last second is never touched.
        guard now - lastSound >= liveWithin else { return .none }
        let quiet = silentFor(now)
        let ms = Int((max(0, now - max(lastSound, lastStart + grace)) * 1000).rounded())
        switch step {
        case .none:
            guard quiet >= zeroLimit(hfp: hfp) else { return .none }
            if muted {
                if mutedSaid { return .none }
                mutedSaid = true
                return .muted
            }
            episodeFrom = max(lastSound, lastStart + grace)
            return take(.restarted, now, ms)
        case .restarted:
            guard quiet >= stepWait else { return .none }
            if muted { return .none }
            if now - lastRebuildAt >= rebuildGap {
                lastRebuildAt = now
                return take(.rebuilt, now, ms)
            }
            return headsetInput ? take(.phoneMic, now, ms) : take(.gaveUp, now, ms)
        case .rebuilt:
            guard quiet >= stepWait, !muted else { return .none }
            return headsetInput ? take(.phoneMic, now, ms) : take(.gaveUp, now, ms)
        case .phoneMic:
            guard quiet >= stepWait, !muted else { return .none }
            return take(.gaveUp, now, ms)
        case .gaveUp:
            return .none
        }
    }

    /// The page asked for a rebuild while buffers flow: the next step now if it is due by
    /// the page's own measure (it already waited), else nothing (an episode is under way).
    mutating func pageAsked(_ now: Double, headsetInput: Bool, muted: Bool, hfp: Bool = false) -> Action {
        guard step == .none, !muted, now - lastSound >= liveWithin,
              now - max(lastSound, lastStart + grace) >= zeroLimit(hfp: hfp) else { return .none }
        episodeFrom = max(lastSound, lastStart + grace)
        return take(.restarted, now, Int(((now - (episodeFrom ?? now)) * 1000).rounded()))
    }

    private mutating func take(_ s: Step, _ now: Double, _ ms: Int) -> Action {
        step = s
        lastStepAt = now
        switch s {
        case .restarted: return .restart(silentMs: ms)
        case .rebuilt: return .rebuild(silentMs: ms)
        case .phoneMic: return .phoneMic(silentMs: ms)
        case .gaveUp: return .giveUp(silentMs: ms)
        case .none: return .none
        }
    }
}

/// An interruption that never says it ended (another app took the audio and no "ended" came;
/// once a mic start hung until the page gave up at 12 s, once the mic came back only after a
/// tap). Apple notes the end may never arrive, so VoiceCore checks again on its
/// own: on a talk request, on return to the foreground, on a route change, when other apps'
/// audio stops (the secondary-audio hint) and every 2 s while the app is open.
enum InterruptionCheck {
    enum Trigger: String { case press, foreground, route, poll, hintEnded }
    enum Decision: Equatable {
        case nothing // not interrupted
        case reactivate // take the session back now (setActive); refused: still interrupted
        case forget // nothing needs the audio: drop the flag, the next start activates
        case wait // leave the other app alone for now
    }
    struct Facts {
        var interrupted: Bool
        var appActive: Bool
        /// The mic (capture or a live conversation) or playback is wanted now.
        var wanted: Bool
        var otherAudio: Bool
        var inputAvailable: Bool
        var needInput: Bool
    }

    static func decide(_ t: Trigger, _ f: Facts) -> Decision {
        guard f.interrupted else { return .nothing }
        guard f.appActive else { return .wait } // the hardware starts only while the app is active
        switch t {
        case .press:
            return .reactivate // the user asked, in our app: take the audio back, or say who has it
        case .foreground:
            return f.wanted ? .reactivate : .forget
        case .route, .poll, .hintEnded:
            guard f.wanted, !f.otherAudio else { return .wait } // another app still plays: its turn
            if f.needInput && !f.inputAvailable { return .wait } // no mic on the route yet
            return .reactivate
        }
    }
}

/// Did a reply reach the user's ears? Telemetry only: once a 22 s reply played "in full" on
/// AirPods (HFP), nothing was heard, and within a minute the headset mic sent exact zeros and
/// the button dropped. The phone cannot see Bluetooth output loss, and the silent-mic
/// check is off while a reply plays (voice processing cancels our own playback, and AirPods on
/// HFP gate plain quiet to exact zeros: 55 to 83% of samples, runs of 1 to 4 s many times an
/// hour). There is no data on what a live link's mic sends during a reply, so nothing acts on
/// this yet: each reply logs how much of it the mic was exact zeros, and the 10 s after it, so
/// heard replies and the next unheard one can be compared before any reply is kept as unheard.
///
/// Fed once a second (VoiceCore's frame watchdog, while the duplex engine runs): the reply on
/// the speech floor now (token), whether its producer is sounding, and the input buffers since
/// the last tick (all, and those with no sample of one 16-bit step). One report per reply, when
/// the watch after it ends, a new reply starts, or ticks stopped coming (the engine stopped).
///
/// Also the audio session the reply played into (second pass of that silent reply, where the
/// output volume, port name and any change mid-reply were not logged): a
/// snapshot at its first tick and its last tick on the floor, the volume's range in between, and
/// the route notifications and interruptions while it was on the floor. The rendered output
/// level is not measured: there is no tap on the output side, and adding one to the voice
/// processing engine is not worth the risk of glitches for telemetry.
struct ReplyLinkMeter {
    struct Reply: Equatable {
        var token: Int
        var who: String
        var turn: String
    }
    /// The audio session at one tick.
    struct Audio: Equatable {
        var volume = -1.0 // outputVolume (0 to 1; -1 unknown)
        var out = "" // output port types, "," joined
        var outName = "" // output port names
        var input = "" // input port types
        var inName = ""
        var rate = 0.0 // sampleRate (Hz)
        var otherAudio = false // isOtherAudioPlaying
        var silenceHint = false // secondaryAudioShouldBeSilencedHint

        func fields(_ prefix: String) -> [String: Any] {
            [prefix + "Volume": (volume * 100).rounded() / 100, prefix + "Out": out, prefix + "OutName": outName,
             prefix + "In": input, prefix + "InName": inName, prefix + "Rate": Int(rate.rounded()),
             prefix + "OtherAudio": otherAudio, prefix + "SilenceHint": silenceHint]
        }
    }
    struct Tick {
        var now: Double
        var reply: Reply?
        var sounding: Bool
        var bufs: Int
        var zeroBufs: Int
        var hfp: Bool
        var output: String
        var muted: Bool
        var audio: Audio? = nil // nil: not read this tick
        var routeNotes = 0 // route notifications since launch (cumulative)
        var interruptions = 0 // interruptions began since launch (cumulative)
    }
    struct Report: Equatable {
        var reply: Reply
        var cut = "" // "" (the watch after it ended), "next" (another reply), "gap" (no ticks)
        var hfp = false
        var outputs: [String] = []
        var routeChanges = 0
        var muted = false
        var speakSec = 0 // ticks with the reply sounding
        var micSec = 0 // of those, ticks with input buffers
        var zeroSec = 0 // of those, ticks whose every buffer was exact zeros
        var bufs = 0
        var zeroBufs = 0
        var zeroRun = 0 // longest run of zero ticks while sounding (s)
        var afterSec = 0
        var afterMicSec = 0
        var afterZeroSec = 0
        var afterSoundSec = -1 // first tick after the end with a sample that is not zero (-1: none)
        var start: Audio? // the session at the reply's first tick
        var end: Audio? // and at its last tick on the floor
        var volMin = -1.0 // outputVolume's range while it was on the floor (-1: never read)
        var volMax = -1.0
        var routeNotes = 0 // route notifications while it was on the floor
        var interruptions = 0 // interruptions that began while it was on the floor

        /// Hypotheses to test against heard replies, never acted on: the mic was exact zeros the
        /// whole time the reply sounded, and in the watch after it.
        var zeroAll: Bool { micSec >= 3 && zeroSec == micSec }
        var afterDead: Bool { afterMicSec >= 5 && afterZeroSec == afterMicSec }

        var fields: [String: Any] {
            ["token": reply.token, "who": reply.who, "turn": reply.turn, "cut": cut, "hfp": hfp,
             "outputs": outputs.joined(separator: "|"), "routeChanges": routeChanges, "muted": muted,
             "speakSec": speakSec, "micSec": micSec, "zeroSec": zeroSec,
             "zeroPct": bufs > 0 ? Int((Double(zeroBufs) * 100 / Double(bufs)).rounded()) : -1,
             "zeroRun": zeroRun, "afterSec": afterSec, "afterMicSec": afterMicSec, "afterZeroSec": afterZeroSec,
             "afterSoundSec": afterSoundSec, "zeroAll": zeroAll, "afterDead": afterDead]
                .merging(start?.fields("start") ?? [:]) { a, _ in a }
                .merging(end?.fields("end") ?? [:]) { a, _ in a }
                .merging(["volMin": (volMin * 100).rounded() / 100, "volMax": (volMax * 100).rounded() / 100,
                          "routeNotes": routeNotes, "interruptions": interruptions]) { a, _ in a }
        }
    }

    /// Seconds watched after the reply leaves the floor.
    var watchAfter = 10
    /// Ticks further apart than this: the engine stopped in between (no input to judge).
    var maxGap = 3.0

    private(set) var report: Report?
    private var ended = false // the reply left the floor: watching after it
    private var run = 0
    private var lastTick: Double?
    private var lastOutput = ""
    private var routeBase = 0
    private var interruptBase = 0

    mutating func tick(_ t: Tick) -> Report? {
        defer { lastTick = t.now }
        if let last = lastTick, t.now - last > maxGap {
            // Counts that span the gap belong to no second: dropped; a reply on the floor now
            // starts fresh.
            let r = finish("gap")
            if let rep = t.reply { begin(rep, t) }
            return r
        }
        var out: Report?
        if let rep = t.reply, rep != report?.reply {
            if report != nil { out = finish("next") }
            begin(rep, t)
        } else if t.reply == nil, report != nil {
            ended = true
        }
        guard var r = report else { return out }
        if t.output != lastOutput {
            if !t.output.isEmpty, !r.outputs.contains(t.output) { r.outputs.append(t.output) }
            r.routeChanges += 1
            lastOutput = t.output
        }
        if t.muted { r.muted = true }
        let zero = t.bufs > 0 && t.zeroBufs >= t.bufs
        if !ended {
            r.routeNotes = max(0, t.routeNotes - routeBase)
            r.interruptions = max(0, t.interruptions - interruptBase)
            if let a = t.audio { r.end = a; noteVolume(&r, a.volume) }
            if t.sounding {
                r.speakSec += 1
                if t.bufs > 0 {
                    r.micSec += 1
                    r.bufs += t.bufs
                    r.zeroBufs += min(t.zeroBufs, t.bufs)
                }
                if zero { r.zeroSec += 1; run += 1; r.zeroRun = max(r.zeroRun, run) } else if t.bufs > 0 { run = 0 }
            }
            report = r
            return out
        }
        r.afterSec += 1
        if t.bufs > 0 {
            r.afterMicSec += 1
            if zero { r.afterZeroSec += 1 } else if r.afterSoundSec < 0 { r.afterSoundSec = r.afterSec }
        }
        report = r
        if r.afterSec >= watchAfter { return finish("") }
        return out
    }

    private mutating func begin(_ rep: Reply, _ t: Tick) {
        var r = Report(reply: rep)
        r.hfp = t.hfp
        if !t.output.isEmpty { r.outputs = [t.output] }
        r.start = t.audio
        lastOutput = t.output
        routeBase = t.routeNotes
        interruptBase = t.interruptions
        report = r
        ended = false
        run = 0
    }

    private func noteVolume(_ r: inout Report, _ v: Double) {
        guard v >= 0 else { return }
        r.volMin = r.volMin < 0 ? v : min(r.volMin, v)
        r.volMax = max(r.volMax, v)
    }

    private mutating func finish(_ cut: String) -> Report? {
        guard var r = report else { return nil }
        r.cut = cut
        report = nil
        ended = false
        run = 0
        return r
    }
}

/// Every capture start answers within `seconds`, whatever the engine is waiting for, and
/// says why in words the page already has (micstart.js micReasonText).
enum StartLimit {
    static let seconds: Double = 10

    /// blocker: what the start waits for ("interrupted", "background", "input",
    /// "system session", "hung:<op>", or "").
    static func failure(_ blocker: String) -> (message: String, code: String) {
        switch blocker {
        case "interrupted": return ("interrupted: another app or a call has the audio", "EINTERRUPTED")
        case "background": return ("app in background: the mic starts when it is open", "EBACKGROUND")
        case "input": return ("no microphone input available", "ENOINPUT")
        case "system session": return ("interrupted: the system has the audio (Push to Talk)", "EINTERRUPTED")
        default:
            if blocker.hasPrefix("hung:") { return ("native audio is not responding (\(blocker.dropFirst(5)))", "EHUNG") }
            return ("microphone start timed out after \(Int(seconds)) s", "ETIMEOUT")
        }
    }
}

/// Push to Talk's claim on the session gone quiet. A background press ended with the system activating the session again
/// (didActivate); 62 s later iOS dropped it (route to the AirPods' A2DP output with no input,
/// reason "unknown") and no didDeactivate came. VoiceCore still took the session for the
/// system's, so it never called setActive(true): every start in front waited for an input that
/// could not come (ENOINPUT every 10 s) until the app was relaunched 6 minutes later. An active
/// play-and-record session always has an input port; none for this long, in front and with no
/// transmission, means the claim lapsed: the app takes its session back (its own configuration,
/// which keeps the AirPods mic) and activates it.
struct SystemSessionLapse {
    /// Longer than a Push to Talk hand-over (didDeactivate then didActivate, up to about 2.6 s
    /// after the begin with no input in the route meanwhile, but a transmission runs then, which
    /// the caller checks), shorter than one input wait (3 s), so the first wait already recovers.
    static let afterSec: Double = 2
    /// No look this long: an earlier wait, not this one (input waits retry every 0.25 s and the
    /// page's starts follow each other about every 3.2 s while no input comes).
    static let gapSec: Double = 5

    private(set) var noInputSince: Double?
    private var lastTick: Double?

    /// Each time VoiceCore waits for an input route. True once per episode: the claim lapsed,
    /// take the session back (the caller first checks on main that no transmission runs).
    mutating func tick(_ now: Double, systemOwns: Bool, appActive: Bool, inputReady: Bool) -> Bool {
        if let l = lastTick, now - l > Self.gapSec { noInputSince = nil }
        lastTick = now
        guard systemOwns, appActive, !inputReady else { noInputSince = nil; return false }
        guard let since = noInputSince else { noInputSince = now; return false }
        guard now - since >= Self.afterSec else { return false }
        noInputSince = nil
        return true
    }

    /// The decision on main: never while a Push to Talk transmission is starting or running
    /// (its hand-over has no input for a moment, and the system gives the session back itself).
    static func reclaim(transmitting: Bool, systemOwns: Bool, appActive: Bool) -> Bool {
        !transmitting && systemOwns && appActive
    }
}
