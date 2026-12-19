// MicRecoveryPure.swift: VoiceCore's mic recovery decisions, free of AVFoundation so
// ios/scripts/test-micrecovery.sh can compile and test them on their own (macOS, swiftc).
// AgentAudio.swift (NativeAudio) feeds them facts and carries out what they decide.

import Foundation

/// One page, on the phone only (2026-12-16 presentation, loop L-312). With an HDMI adapter in,
/// iOS connects a second scene for the external display (role
/// UIWindowSceneSessionRoleExternalDisplayNonInteractive). Given a delegate and a window there,
/// the app ran a second page that took the mic frames and the button, and the phone's own page
/// showed a false "Reconnecting the microphone" and rebuilt a mic that worked. Only the phone's
/// application scene opens a page; any other scene gets no delegate and no window, so iOS
/// simply mirrors the phone on the display (AppDelegate.swift, SceneDelegate.swift).
enum ScenePage {
    /// UISceneSession.Role.windowApplication's raw value (kept as a string so this file has no UIKit).
    static let applicationRole = "UIWindowSceneSessionRoleApplication"
    /// Does a scene of this role open the page (a window with the web view)?
    static func opensPage(role: String) -> Bool { role == applicationRole }
}

/// A capture that delivers buffers full of digital silence (2026-11-11, his phone: the
/// Bluetooth hands-free mic sent all-zero samples for 10 to 15 s, five times in one day, at
/// 31 buffers a second with no gaps; the page asked for a rebuild and VoiceCore refused it,
/// since buffers were flowing). Real silence is never all zero: a working mic always has a
/// noise floor of a few least significant bits, so a run of samples that round to zero in 16
/// bits means the input is deaf, gated or muted.
///
/// One episode climbs once through: restart the input node of the same engine (with the input
/// route selected again), then rebuild the engine (once, and not again within `rebuildGap`).
/// On the phone's own mic it then gives up and says so. On a headset it never goes to the
/// phone's mic (the owner, 2026-11-21)
/// 2026-12-05: "Yes, don't auto switch to the phone mic"): the headset mic
/// is lost (the failure cue once per outage, the page gets no frames: no silence is recorded)
/// and the headset is tried again with a backoff, for as long as the capture is wanted.
/// Sound coming back (or a press) ends the episode; only the mic's own sound ends the outage.
/// A headset that is gone (the route has none) ends it too: the phone's mic is right then.
/// A muted input (the user muted it) is reported, never "repaired". Times are seconds on any
/// monotonic clock.
struct SilentInputLadder {
    enum Step: Int { case none = 0, restarted, rebuilt, lost, gaveUp }
    enum Action: Equatable {
        case none
        case restart(silentMs: Int)
        case rebuild(silentMs: Int)
        /// The headset mic cannot record: frames stop, cue (once per outage), retries follow.
        case lost(silentMs: Int, cue: Bool)
        /// The headset again (input selected again and the engine restarted, or rebuilt).
        case retry(n: Int, rebuild: Bool, silentMs: Int)
        /// The outage ends because the route has no headset any more (case closed, another
        /// device took it): the phone's mic is the right one now.
        case headsetGone
        case giveUp(silentMs: Int)
        case muted
        case recovered(after: Step, silentMs: Int)
    }

    /// Digital silence this long while capturing starts an episode.
    var zeroAfter: Double = 2.5
    /// The same on a Bluetooth hands-free (HFP) input. AirPods on HFP with voice processing
    /// send exact zeros in plain room quiet (2026-11-12, build 2611120258: 22 restarts in an
    /// hour, each a gap, all "recovered" 1 to 4 s later), while the real dead-mic episodes of
    /// Nov 11 lasted 10 to 15 s. So a headset's zeros count as deaf only after this long.
    var hfpZeroAfter: Double = 10
    /// Sound this recent means the capture is live: never a step, whatever the input.
    var liveWithin: Double = 1
    /// After every (re)start the input may deliver zeros while it settles: not counted.
    var grace: Double = 1.5
    /// After a step, silence this long (past the grace) takes the next one.
    var stepWait: Double = 3
    /// At most one rebuild for silence in this many seconds (no rebuild loop).
    var rebuildGap: Double = 60
    /// A lost headset mic is tried again after these many seconds, then every last one.
    var retryDelays: [Double] = [5, 10, 20, 30]

    private(set) var step: Step = .none
    private(set) var lastSound: Double
    /// The mic's own sound (not our playback): the only thing that ends an outage.
    private(set) var lastMicSound: Double
    private(set) var lastStart: Double
    private(set) var lastStepAt: Double = -.infinity
    private(set) var lastRebuildAt: Double = -.infinity
    private(set) var episodeFrom: Double?
    private(set) var mutedSaid = false
    /// The headset mic is lost (cue given, frames held back) until the mic itself sounds or
    /// the headset leaves the route. A press does not end it: the next capture would record
    /// silence, so it retries at once instead (`press`).
    private(set) var outage = false
    private(set) var outageSince: Double = 0
    /// Retries in this outage (logged as "retry n").
    private(set) var retries = 0

    init(now: Double) {
        lastSound = now
        lastMicSound = now
        lastStart = now
    }

    /// A buffer with a sample of at least one 16-bit step (mic), or our own playback (voice
    /// processing cancels its echo to silence, which is not a deaf mic; mic false).
    mutating func sound(_ now: Double, mic: Bool = true) {
        lastSound = max(lastSound, now)
        guard mic else { return }
        lastMicSound = max(lastMicSound, now)
        if outage, lastMicSound > outageSince { outage = false }
    }

    /// The input (re)started: the grace begins.
    mutating func inputStarted(_ now: Double) { lastStart = now }

    /// A press: whatever happened before, this capture gets a fresh try. An open outage stays
    /// open (see `press`).
    mutating func reset(_ now: Double) {
        step = .none
        episodeFrom = nil
        mutedSaid = false
        lastSound = now
        lastStart = now
    }

    /// A new capture (a press) while a headset is on the route: a fresh try, and if the
    /// headset mic is known to be lost, the headset again now (a retry, frames still held back
    /// until the mic sounds) instead of letting the press record silence for the 10 s an
    /// episode needs to start.
    mutating func press(_ now: Double) -> Action {
        reset(now)
        guard outage else { return .none }
        retries += 1
        step = .lost
        lastStepAt = now
        episodeFrom = outageSince
        return .retry(n: retries, rebuild: false, silentMs: Int(((now - outageSince) * 1000).rounded()))
    }

    /// The route has no headset any more: an outage or a lost step ends (the phone's mic is
    /// right now). True if there was one.
    @discardableResult
    mutating func headsetLeft() -> Bool {
        let had = outage || step == .lost
        outage = false
        retries = 0
        if step == .lost { step = .none; episodeFrom = nil }
        return had
    }

    func retryDelay(_ n: Int) -> Double {
        guard let last = retryDelays.last else { return 30 }
        return n < retryDelays.count ? retryDelays[n] : last
    }

    /// The silence that starts an episode on this input.
    func zeroLimit(hfp: Bool) -> Double { hfp ? max(zeroAfter, hfpZeroAfter) : zeroAfter }

    /// Seconds of digital silence that count now (grace after starts and steps excluded).
    func silentFor(_ now: Double) -> Double {
        now - max(lastSound, lastStart + grace, lastStepAt + grace)
    }

    /// Once a second while the duplex engine runs. capturing: the page has the mic (the gate
    /// is open); headsetInput: a headset is on the route (its mic is the input, or it is in
    /// use and its mic should be: `HeadsetRoute`), so the phone's own mic is never the answer;
    /// muted: the app's or the voice processing input is muted (the user did it: report, do
    /// not repair); hfp: the input is a Bluetooth hands-free headset (the longer `hfpZeroAfter`
    /// applies); canRebuild: a rebuild may be tried for a headset (the app is in front: in the
    /// background a new engine's start can be refused, 2026-12-05 1:17 PM, and then nothing
    /// records until the app opens; a restart revived the headset in the background twice).
    mutating func tick(_ now: Double, capturing: Bool, headsetInput: Bool, muted: Bool, hfp: Bool = false,
                       canRebuild: Bool = true) -> Action {
        if step == .lost || outage, !headsetInput {
            // The headset left the route (not a silent headset): the phone's mic is right now.
            headsetLeft()
            return .headsetGone
        }
        // Sound came back after the last step: the episode is over. A lost headset mic is
        // back only on its own sound (our playback is no proof of a live mic).
        if step != .none, (step == .lost ? lastMicSound : lastSound) > lastStepAt {
            let after = step
            let end = step == .lost ? lastMicSound : lastSound
            let ms = Int(((end - (episodeFrom ?? end)) * 1000).rounded())
            step = .none
            episodeFrom = nil
            if !outage { retries = 0 }
            return .recovered(after: after, silentMs: max(0, ms))
        }
        if mutedSaid && !muted { mutedSaid = false }
        guard capturing else { return .none }
        // A live capture with sound in the last second is never touched.
        guard now - lastSound >= liveWithin else { return .none }
        let quiet = silentFor(now)
        let ms = Int((max(0, now - max(lastSound, lastStart + grace)) * 1000).rounded())
        let mayRebuild = !headsetInput || canRebuild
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
            if mayRebuild, now - lastRebuildAt >= rebuildGap {
                lastRebuildAt = now
                return take(.rebuilt, now, ms)
            }
            return headsetInput ? lose(now, ms) : take(.gaveUp, now, ms)
        case .rebuilt:
            guard quiet >= stepWait, !muted else { return .none }
            return headsetInput ? lose(now, ms) : take(.gaveUp, now, ms)
        case .lost:
            guard !muted, now - lastStepAt >= retryDelay(retries) else { return .none }
            retries += 1
            lastStepAt = now
            let rebuild = mayRebuild && now - lastRebuildAt >= rebuildGap
            if rebuild { lastRebuildAt = now }
            return .retry(n: retries, rebuild: rebuild, silentMs: ms)
        case .gaveUp:
            return .none
        }
    }

    /// The headset mic is lost: the cue only if this outage has not had it yet.
    private mutating func lose(_ now: Double, _ ms: Int) -> Action {
        let cue = !outage
        if !outage {
            outage = true
            outageSince = episodeFrom ?? now
            retries = 0
        }
        step = .lost
        lastStepAt = now
        return .lost(silentMs: ms, cue: cue)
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
        case .lost: return .lost(silentMs: ms, cue: false) // only through lose()
        case .gaveUp: return .giveUp(silentMs: ms)
        case .none: return .none
        }
    }
}

/// Which mic may record (V-068). A silent headset mic is not a missing headset: while a
/// headset is in use, the phone's own mic never records; with no headset in use (none
/// connected, the case closed, taken out of the ears so the sound is on the phone, moved to
/// another device) the phone's mic is right. Port types are AVAudioSession.Port raw values.
struct HeadsetRoute {
    struct Port: Equatable {
        var type: String
        var uid: String
        var name: String
    }
    enum Choice: Equatable {
        /// No headset in use (or one with no mic at all, A2DP only): the phone's mic is right.
        case phone
        /// A headset's (or other external) mic is the input: keep it (silence is the ladder's).
        case headset
        /// The headset is in use and offers its mic, but the input is the phone's: select it.
        case select(uid: String)
        /// The headset is in use and is known to have a mic, but offers none now: never the
        /// phone's mic; wait and try again.
        case wait
        var headsetPresent: Bool { self != .phone }
        var name: String {
            switch self {
            case .phone: return "phone"
            case .headset: return "headset"
            case .select: return "select"
            case .wait: return "wait"
            }
        }
    }

    static let builtInMic = "MicrophoneBuiltIn"
    /// Outputs that mean a headset (or car) is in use: the sound goes there.
    static let headsetOutputs: Set<String> = ["BluetoothA2DPOutput", "BluetoothHFP", "BluetoothLE", "CarAudio"]
    /// Inputs that are a headset's (or car's) mic.
    static let headsetMics: Set<String> = ["BluetoothHFP", "BluetoothLE", "CarAudio", "MicrophoneWired", "USBAudio"]

    /// Devices seen offering a mic since launch (key: Bluetooth address or port name), so an
    /// A2DP-only moment of AirPods is told from a speaker that never had a mic.
    private(set) var micDevices: Set<String> = []

    /// One device's ports share the Bluetooth address before "-" (AirPods: "...-tacl" for
    /// A2DP out, "...-tsco" for hands-free) and the port name.
    static func keys(_ p: Port) -> [String] {
        var k: [String] = []
        if p.uid.contains(":"), let a = p.uid.split(separator: "-").first, !a.isEmpty { k.append("addr:" + a) }
        if !p.name.isEmpty { k.append("name:" + p.name) }
        return k
    }

    static func sameDevice(_ a: Port, _ b: Port) -> Bool {
        !Set(keys(a)).isDisjoint(with: keys(b))
    }

    /// outputs and current: the route now; available: availableInputs; hfpAllowed: the
    /// session lets a headset's hands-free mic in (playAndRecord with HFP, or voiceChat).
    /// A session that does not (the old music modes) is left as it is.
    mutating func choose(outputs: [Port], current: [Port], available: [Port], hfpAllowed: Bool) -> Choice {
        for p in available where Self.headsetMics.contains(p.type) { micDevices.formUnion(Self.keys(p)) }
        for p in current where Self.headsetMics.contains(p.type) { micDevices.formUnion(Self.keys(p)) }
        if current.contains(where: { $0.type != Self.builtInMic }) { return .headset }
        guard hfpAllowed, let out = outputs.first(where: { Self.headsetOutputs.contains($0.type) }) else { return .phone }
        if let mic = available.first(where: { Self.headsetMics.contains($0.type) && Self.sameDevice($0, out) }) {
            return .select(uid: mic.uid)
        }
        if !micDevices.isDisjoint(with: Self.keys(out)) { return .wait }
        return .phone
    }
}

/// A capture asked for while the headset mic is lost (or the headset is in use with the
/// phone's mic as input) is answered only when the headset mic sounds, or failed after
/// `seconds` with the existing start failure ("no microphone input available"): never a
/// recording of silence, never one from the phone's mic. Before StartLimit's 10 s.
enum HeadsetWait {
    static let seconds: Double = 8
    static let failure = StartLimit.failure("input")

    /// Hold the start (instead of answering it at once) when the headset mic is not known to work.
    static func hold(outage: Bool, choice: HeadsetRoute.Choice) -> Bool {
        switch choice {
        case .phone: return false
        case .select, .wait: return true
        case .headset: return outage
        }
    }
}

/// The duplex engine is gone while the mic is still wanted (2026-12-05 1:17 PM: a rebuild in
/// the background could not start, the engine was dropped and nothing tried again for 163 s,
/// until he opened the app). Tried again on this backoff while the app is in the background.
enum MicRetry {
    static let delays: [Double] = [2, 5, 10, 20, 30]
    /// About 9 minutes of tries, then the app opening (or a press) starts it as before.
    static let maxTries = 20
    static func delay(_ n: Int) -> Double { n < delays.count ? delays[n] : delays[delays.count - 1] }
}

/// An interruption that never says it ended (2026-11-11: another app took the audio and no
/// "ended" came; once a mic start hung until the page gave up at 12 s, once the mic came back
/// only after his tap). Apple notes the end may never arrive, so VoiceCore checks again on its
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
            return .reactivate // he asked, in our app: take the audio back, or say who has it
        case .foreground:
            return f.wanted ? .reactivate : .forget
        case .route, .poll, .hintEnded:
            guard f.wanted, !f.otherAudio else { return .wait } // another app still plays: its turn
            if f.needInput && !f.inputAvailable { return .wait } // no mic on the route yet
            return .reactivate
        }
    }
}

/// Did a reply reach his ears? Telemetry only (2026-11-23): at 1:18:47 AM a 22 s reply played
/// "in full" on AirPods (HFP), he heard nothing, and within a minute the headset mic sent exact
/// zeros and his button dropped. The phone cannot see Bluetooth output loss, and the silent-mic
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
/// Also the audio session the reply played into (2026-11-23, second pass of the 1:18 AM silent
/// reply, where the output volume, port name and any change mid-reply were not logged): a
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

/// Push to Talk's claim on the session gone quiet (2026-11-23, 10:17 to 10:23 AM, build
/// 2611230218). A background press ended with the system activating the session again
/// (didActivate); 62 s later iOS dropped it (route to the AirPods' A2DP output with no input,
/// reason "unknown") and no didDeactivate came. VoiceCore still took the session for the
/// system's, so it never called setActive(true): every start in front waited for an input that
/// could not come (ENOINPUT every 10 s) until he relaunched the app 6 minutes later. An active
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
