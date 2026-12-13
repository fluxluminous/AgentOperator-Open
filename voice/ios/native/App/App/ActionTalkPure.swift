// ActionTalkPure.swift: the pure logic of the Action button talk control (ActionTalk.swift).
// Foundation only, so scripts/test-actionbutton.sh compiles it with a test main on macOS.
//
// The iPhone's Action button gives one trigger. The Shortcut it runs calls our intent once
// per press; this file turns the presses into meanings by their spacing:
//   idle                         -> start recording            "recording"
//   recording, gap > window      -> stop and send               "sent"
//   recording, gap <= window     -> double press: discard       "cancelled"
//   just cancelled, gap <= window-> triple press                "flashlight" (the Shortcut toggles it)
//   just sent or just toggled the flashlight, gap <= window -> "ignored" (a bounce, or a press
//                                   that raced an automatic send: never a new recording)
// gap = time since the previous press, or since a recording ended by itself (auto send).

import Foundation

enum ActionOutcome: String {
    case recording, sent, cancelled, flashlight, ignored, failed
    case selected // the press cycle: an action slot is selected; it runs when no further press comes
}

/// The Lock Screen control (ActionTalkControl.swift) taps through the same machine. Only a failed
/// start becomes an error iOS shows (text on screen, after the failure cue); a third quick tap
/// ("flashlight" for the Shortcut) has no meaning for the control and does nothing.
enum TalkControlPure {
    static func message(for outcome: ActionOutcome) -> String? {
        outcome == .failed ? "Could not start recording. Open Agent Operator and tap Talk again." : nil
    }
}

struct ActionPressMachine {
    var windowMs: Double
    private(set) var recording = false
    private(set) var last: ActionOutcome?
    private(set) var lastAt: Double? // ms: the previous press, or the automatic end of a recording
    private(set) var burst = 0       // presses in the current burst (each within the window of the one before)

    init(windowMs: Double = 1500) { self.windowMs = windowMs }

    /// One press at `now` (ms). Returns what it means, the press number in its burst and the
    /// gap to the previous press (nil for the first ever).
    mutating func press(at now: Double) -> (outcome: ActionOutcome, n: Int, gapMs: Double?) {
        let gap = lastAt.map { now - $0 }
        let quick = gap.map { $0 >= 0 && $0 <= windowMs } ?? false
        burst = quick ? burst + 1 : 1
        lastAt = now
        let out: ActionOutcome
        if recording {
            out = quick ? .cancelled : .sent
            recording = false
        } else if quick && last == .cancelled {
            out = .flashlight
        } else if quick && (last == .sent || last == .flashlight || last == .ignored) {
            out = .ignored
        } else {
            out = .recording
            recording = true
        }
        last = out
        return (out, burst, gap)
    }

    /// The recording ended by itself (end of speech with auto send, the length cap): a press
    /// right after it is not taken as the start of a new one.
    mutating func endedBySelf(at now: Double) {
        guard recording else { return }
        recording = false
        last = .sent
        lastAt = now
    }

    /// Starting failed (mic refused, busy): back to idle; the next press tries again.
    mutating func startFailed() {
        recording = false
        last = .failed
    }

    /// The separate intents (Start talking, Stop and send, Cancel) and the page: set the state
    /// directly. They do not take part in the timing.
    mutating func force(recording on: Bool, outcome: ActionOutcome, at now: Double) {
        recording = on
        last = outcome
        lastAt = now
        burst = 0
    }
}

/// End of speech for the auto send option, on the recording's own levels (peak dBFS per
/// chunk of about 30 to 100 ms). Speech: louder than the quiet floor by a margin for a
/// while. End: after speech, quiet for silenceMs. No speech at all within noSpeechMs: give up.
struct EndOfSpeech {
    var silenceMs: Double = 1000
    var noSpeechMs: Double = 8000
    var marginDb: Float = 14
    var minSpeechMs: Double = 250
    var minLevelDb: Float = -50 // a speech chunk is at least this loud

    private(set) var floorDb: Float = 0
    private var floorSet = false
    private(set) var speechMs: Double = 0
    private(set) var quietMs: Double = 0
    private(set) var elapsedMs: Double = 0
    private(set) var heardSpeech = false

    init(silenceMs: Double = 1000, noSpeechMs: Double = 8000) {
        self.silenceMs = silenceMs
        self.noSpeechMs = noSpeechMs
    }

    enum Verdict: Equatable { case going, ended, noSpeech }

    /// One chunk: its peak level and length. The floor follows the quietest recent level.
    mutating func feed(levelDb: Float, ms: Double) -> Verdict {
        elapsedMs += ms
        if !floorSet { floorDb = levelDb; floorSet = true }
        // The floor drops at once to a quieter level and rises slowly (2 dB a second).
        floorDb = levelDb < floorDb ? levelDb : floorDb + Float(2 * ms / 1000)
        let loud = levelDb >= max(minLevelDb, floorDb + marginDb)
        if loud {
            speechMs += ms
            quietMs = 0
            if speechMs >= minSpeechMs { heardSpeech = true }
        } else {
            quietMs += ms
            if !heardSpeech { speechMs = max(0, speechMs - ms / 2) } // a click is not speech
        }
        if heardSpeech && quietMs >= silenceMs { return .ended }
        if !heardSpeech && elapsedMs >= noSpeechMs { return .noSpeech }
        return .going
    }
}

/// How a recording ends. First phone test (2026-11-11): the App Shortcut "Start talking" on the
/// Action button had no end at all (auto send off by default, a second press ignored, the app
/// coming to the front changed nothing): it ran to the 5 min cap. Now every recording has a
/// guaranteed end, and each end is logged as action-end {why, ms, sent}.
enum ActionEndPolicy {
    /// Intents that only start ("Start talking", Siri "Talk to <agent>") always end by themselves
    /// at the end of speech; the toggle intents (Talk button, Lock Screen control) by the setting.
    static func autoEnd(via: String, setting: Bool) -> Bool { setting || via == "start-intent" || via == "siri" }

    /// The hard cap: start-only intents 60 s, a press 120 s (settings; the watchdog enforces it).
    static func capSeconds(via: String, _ s: ActionSettings) -> Double {
        via == "start-intent" || via == "siri" ? min(s.autoCapSeconds, s.maxSeconds) : s.maxSeconds
    }

    /// The quiet that ends it: start-only intents 1.6 s, a press 2.5 s (settings).
    static func silenceMs(via: String, _ s: ActionSettings) -> Double {
        via == "start-intent" || via == "siri" ? s.silenceMs : s.pressSilenceMs
    }

    /// A start-only intent pressed again goes through the press machine: a later press stops and
    /// sends, a quick one cancels. A third quick press means nothing here (no flashlight step).
    static func startMeaning(_ o: ActionOutcome) -> ActionOutcome { o == .flashlight ? .ignored : o }

    /// No audio at all for this long: the frames stopped (engine gone). End it, send what is there.
    static let stallSeconds: Double = 10

    enum Watch: Equatable { case ok, cap, stalled, noSpeech }

    /// The watchdog, about once a second, while a recording is open. waitingS: a recording that
    /// ends by itself and has heard no speech yet gives up after this long by the clock too (the
    /// end of speech counts audio time, which runs late when frames arrive late).
    static func watch(ageS: Double, capS: Double, sinceAudioS: Double, waitingS: Double? = nil) -> Watch {
        if ageS >= capS { return .cap }
        if sinceAudioS >= stallSeconds { return .stalled }
        if let w = waitingS, ageS >= w + 0.5 { return .noSpeech }
        return .ok
    }

    enum Cue: Equatable { case sent, cancelled, failed }

    /// What an end means: sent when kept and not discarded; an error that kept nothing is a failure
    /// (never silent); anything else dropped (cancel, no speech, too short) is cancelled.
    static func ending(discard: Bool, kept: Bool, why: String) -> (outcome: ActionOutcome, cue: Cue) {
        if !discard && kept { return (.sent, .sent) }
        return (.cancelled, why == "error" ? .failed : .cancelled)
    }
}

/// The page's three state sounds, played natively while the page is away (the owner, 2026-11-11:
/// [the owner's words, omitted]).
/// One loop at a time, as the page's arbiter (statesound.js): listening > sending > thinking;
/// nothing over a spoken reply, with talk-back muted, or with the app in front (the page plays
/// its own). Listening has its own off switch (fleetvoice.listenSound); sending and thinking
/// follow the wait sounds switch.
enum ActionLoop: String { case none, listening, sending, thinking }

struct ActionSoundState: Equatable {
    var away = false
    var recording = false
    var sending = false
    var thinking = false
    var replySpeaking = false
    var listenOn = true
    var waitOn = true
    var muted = false

    var loop: ActionLoop {
        guard away, !muted, !replySpeaking else { return .none }
        if recording { return listenOn ? .listening : .none }
        if sending { return waitOn ? .sending : .none }
        if thinking { return waitOn ? .thinking : .none }
        return .none
    }

    /// The sending chime's times after the stop (s): the page's schedule, 0.4, 4.9, then every 8 s.
    static func chimeAt(_ i: Int) -> Double { i == 0 ? 0.4 : 4.9 + 8 * Double(i - 1) }
}

/// The target's name said at the start (the owner: [the owner's words, omitted]
/// ). Capture starts at once (no delay for his first word). Through headphones or
/// AirPods the name cannot reach the microphone: nothing is muted, his first word is kept even
/// over the name. On the phone's speaker the recording is muted (zeros, not cut) for the clip
/// plus a short tail, so the name never lands in his message and never counts as speech for
/// the end of speech; words over the name itself are muted too.
enum ActionAnnounce {
    static let tailMs: Double = 150
    static let maxMs: Double = 2500
    static func muteMs(clipMs: Double, privateOutput: Bool = false) -> Double {
        clipMs > 0 && !privateOutput ? min(clipMs + tailMs, maxMs) : 0
    }

    /// The listening sound starts once the name is over, muted or not.
    static func listenAfterMs(clipMs: Double) -> Double { clipMs > 0 ? min(clipMs + tailMs, maxMs) : 0 }

    /// Output only he hears (AVAudioSession port type names): wired or Bluetooth headphones.
    /// The phone's speaker, its receiver, AirPlay, a car or anything unknown is not.
    static func privateOutput(_ ports: [String]) -> Bool {
        let own: Set<String> = ["Headphones", "BluetoothA2DPOutput", "BluetoothHFP", "BluetoothLE", "USBAudio"]
        return !ports.isEmpty && ports.allSatisfy { own.contains($0) }
    }
}

/// The sending chime between the stop and "delivered" when the page, not the app, sends the
/// recording (it runs under a live conversation, also hidden). Armed for BgVoice the page is
/// silent, so the app keeps chiming until the page is done; otherwise the page plays its own.
enum ActionPageSend {
    static func keepChime(phase: String, pageSilent: Bool) -> Bool { phase == "claimed" && pageSilent }
}

// MARK: - a message's status sounds while the page is away (StatusCues, ActionTalk.swift)

/// The owner (2026-11-18 to 19): [the owner's words, omitted]
///
/// The page's sound is the
/// canonical one. Away from the page the app plays the same file (ios/www/cues, rendered from the
/// page's own code: make-action-sounds.mjs, soundmeaning.test.mjs) under the page's own rules:
///   sending    the soft ting-ting from release until delivered (sendcues.js: 0.4 s, 4.9 s, then
///              every 8 s, none after 2 min; statesound.js: wait sounds on, talk-back not muted,
///              never into his recording or over speech). A confirm-only send has none.
///   shh        a confirm-only send, at its send (app.js sendText: wait sounds on)
///   retry      the first failed post of a message, once (send_retry: wait sounds on, not muted)
///   delivered  the terminal has it (app.js onDelivered "received": wait sounds on; talk-back
///              mute does not silence it in the app either)
///   failed     failed for good (onFailed "send_failed": force, so wait sounds off still plays
///              it; talk-back muted does not)
///   done       a confirm-only send's reply ended (the quiet done cue "typed": force; not muted)
/// Nothing heard (no voice, empty words) is the press sounds' (btn_nothing, ButtonLink) or, for
/// empty words, silence: the page plays nothing for an empty transcript either (app.js
/// handleUtteranceInner outcome "empty").
enum StatusMeaning: String, CaseIterable {
    case sending, shh, retry, delivered, failed, done

    /// The bundled file: the page's palette cue of that name, at the page's level.
    var file: String {
        switch self {
        case .sending: return "sending"
        case .shh: return "shh"
        case .retry: return "send_retry"
        case .delivered: return "received"
        case .failed: return "send_failed"
        case .done: return "typed"
        }
    }

    /// The meaning of a page cue name (the page hands its own over while hidden); nil: not a status cue.
    static func of(file: String) -> StatusMeaning? { allCases.first { $0.file == file } }

    /// Would the page play it now? waitOn: the wait sounds switch; muted: talk-back muted;
    /// busy: he is being recorded or a reply is being said (only the ticks and the retry wait for that).
    func allowed(waitOn: Bool, muted: Bool, busy: Bool = false) -> Bool {
        switch self {
        case .sending, .retry: return waitOn && !muted && !busy
        case .shh, .delivered: return waitOn
        case .failed, .done: return !muted
        }
    }
}

/// Which status sounds the app plays for a message it sends itself while the page is away. The
/// Action button keeps its own (ActionSounds: its sent cue, the ticks until sent, its thinking
/// while its own reply speaker waits); BgVoice, armed for the session, plays the thinking sound
/// (adoptNativeTurn). Delivered, failed, shh and done are this file's for every source.
enum StatusPlan {
    static func ticks(source: String, quiet: Bool) -> Bool { !quiet && source != "action" }
    static func thinks(source: String, quiet: Bool, bgvoice: Bool) -> Bool { !quiet && source != "action" && !bgvoice }
    /// The thinking loop as the page (statesound.js): wait sounds on, talk-back not muted.
    static func thinkingAllowed(waitOn: Bool, muted: Bool) -> Bool { waitOn && !muted }
    /// The page's cap on the thinking sound (app.js THINK_CAP_MS) and on the ticks (SEND_SCHEDULE.capMs).
    static let thinkCapS: Double = 180
    static let tickCapS: Double = 120
    /// The tick times after release (s), the page's schedule; nil past the 2 min cap.
    static func tickAt(_ i: Int) -> Double? {
        let t = ActionSoundState.chimeAt(i)
        return t < tickCapS ? t : nil
    }
    /// The first tick, when it may not sound when due (speech, a recording), waits its turn until
    /// the 5 s mark (sendcues.js settleMs); a later one that may not sound is skipped.
    static let firstTickWaitS: Double = 5
    /// What the bridge's delivery state (delivery.py) means here.
    enum Outcome: Equatable { case pending, delivered, failed }
    static func outcome(_ state: String?) -> Outcome? {
        switch state {
        case "queued", "typing", "posting": return .pending
        case "delivered": return .delivered
        case "failed": return .failed
        default: return nil
        }
    }
    /// A sound may start only on an output that is already live: VoiceCore's engine, Push to
    /// Talk's session (a transmission, or the agent kept as the speaker), or the Action button's
    /// own session. Never an activation of our own from the background: the session is not
    /// mixable, so that would stop his music or podcast.
    static func canSound(engine: Bool, pttSession: Bool, actionSession: Bool) -> Bool { engine || pttSession || actionSession }
    /// The delivery poll while a message waits, by its age (s): every 1 s for the ticks' 2 min
    /// (iOS's background time covers about that); after that only while the app is kept running
    /// (the always-on mic, OwnMic.swift), every 5 s up to 30 min, so a message the terminal holds
    /// longer still gets its received or failed sound away from the app, as it would in the app.
    /// nil: no more polling for it.
    static let pollCapS: Double = 1800
    static func pollEvery(ageS: Double, appKeptAlive: Bool) -> Double? {
        if ageS < tickCapS { return 1 }
        return appKeptAlive && ageS < pollCapS ? 5 : nil
    }
}

/// Each status sound once per message, across the page (hidden, it hands its cues over) and the
/// app: "<meaning>:<key>" (key: the message id, the uid of a recording; a turn id for done).
struct StatusLedger {
    private(set) var played: [String: Double] = [:] // id -> when (s)
    static let keepS: Double = 1800
    static let maxN = 400

    /// True the first time (and remembered); false when it already played.
    mutating func first(_ m: StatusMeaning, key: String, now: Double) -> Bool {
        played = played.filter { now - $0.value < Self.keepS }
        let id = "\(m.rawValue):\(key)"
        if played[id] != nil { return false }
        if played.count >= Self.maxN, let old = played.min(by: { $0.value < $1.value }) { played[old.key] = nil }
        played[id] = now
        return true
    }

    /// The meanings already played for this key (the page skips them when it shows the message later).
    func cued(_ key: String) -> [String] {
        played.keys.compactMap { id -> String? in
            guard let cut = id.firstIndex(of: ":"), id[id.index(after: cut)...] == key else { return nil }
            return StatusMeaning(rawValue: String(id[..<cut]))?.file
        }.sorted()
    }
}

/// Is there a voice in the recording? (the owner, 2026-11-11: an accidental press in his workshop
/// recorded shop noise, which was transcribed into nonsense and sent.) Loudness cannot tell: a
/// shop is loud. A voice is periodic at a pitch that moves: each 30 ms frame (every 15 ms, at
/// 8 kHz: every other sample pair averaged) is "voiced" when its normalized autocorrelation has
/// a peak of 0.5 or more at a lag of 80 to 400 Hz, after a pre-emphasis that takes the rumble
/// out. Not a voice: a tone above that range (it repeats inside the lag too), and a run of 200 ms
/// or more whose pitch stays within 1 sample, or a whole recording whose pitch stays within 10%
/// (a hum, a motor, a saw, a beep: a voice moves more, even in one word). speechMs = the voiced time. Measured with macOS voices:
/// a 2.5 s sentence 1.7 s (1.1 s at -46 dBFS peak, 1.2 s in shop noise), "Yes." 150 ms; pink
/// and white noise at -20 dBFS, a hum with a whine and bangs, a wobbling saw tone, noise and
/// tone blips: 0 ms. No model, no download: about 1.5% of one core while recording.
struct SpeechGate {
    static let frame = 240, hop = 120      // 30 ms frames every 15 ms at 8 kHz
    static let minLag = 20, maxLag = 100   // 400 Hz down to 80 Hz
    var voicedAt: Float = 0.5
    var minRmsDb: Float = -75
    var toneMs: Double = 200
    var toneSpread = 1

    private var buf: [Float] = []
    private var prev: Float = 0
    private var odd: Float?
    private var corr = [Float](repeating: 0, count: SpeechGate.maxLag + 1)
    private var voicedMs: Double = 0
    private var lags = [Int](repeating: 0, count: SpeechGate.maxLag + 1) // voiced frames by pitch lag
    private var runMs: Double = 0
    private var runMin = 0, runMax = 0
    private var runLags: [Int] = []

    /// 16 kHz Int16 samples, any chunk size, in order.
    mutating func feed(_ pcm16: Data) {
        pcm16.withUnsafeBytes { raw in
            for v in raw.bindMemory(to: Int16.self) {
                let s = Float(Int16(littleEndian: v)) / 32768
                guard let first = odd else { odd = s; continue }
                odd = nil
                let x = (first + s) / 2 // 16 kHz to 8 kHz
                buf.append(x - 0.8 * prev)
                prev = x
            }
        }
        var at = 0
        while buf.count - at >= Self.frame + Self.maxLag {
            analyze(at)
            at += Self.hop
        }
        if at > 0 { buf.removeFirst(at) }
    }

    private mutating func analyze(_ o: Int) {
        let n = Self.frame
        var best: Float = 0
        var bestLag = 0
        buf.withUnsafeBufferPointer { b in
            var e0: Float = 0
            for i in 0..<n { e0 += b[o + i] * b[o + i] }
            guard e0 > 0, 10 * log10(e0 / Float(n)) >= minRmsDb else { return }
            for lag in (Self.minLag / 3)...Self.maxLag {
                var c: Float = 0, e1: Float = 0
                for i in 0..<n {
                    let y = b[o + i + lag]
                    c += b[o + i] * y
                    e1 += y * y
                }
                let v = e1 > 0 ? c / (e0 * e1).squareRoot() : 0
                corr[lag] = v
                if lag >= Self.minLag && v > best { best = v; bestLag = lag }
            }
        }
        var voiced = best >= voicedAt
        if voiced { // the pitch period: the shortest lag that is as good, not one of its multiples
            for lag in Self.minLag..<bestLag where corr[lag] >= best - 0.08 { bestLag = lag; break }
            for d in [2, 3] { // a tone above the voice range repeats inside the lag too
                let l = bestLag / d
                if l >= Self.minLag / 3, l < Self.minLag, corr[l] >= best - 0.05 { voiced = false }
            }
        }
        guard voiced else { return endRun() }
        if runMs == 0 { runMin = bestLag; runMax = bestLag; runLags = [] }
        runLags.append(bestLag)
        runMin = min(runMin, bestLag)
        runMax = max(runMax, bestLag)
        runMs += Double(Self.hop) / 8
    }

    private mutating func endRun() {
        if runMs > 0, !(runMs >= toneMs && runMax - runMin <= toneSpread) {
            voicedMs += runMs
            for l in runLags { lags[l] += 1 }
        }
        runMs = 0
    }

    /// The voiced time so far (ms), the open run included; 0 when 200 ms or more of it all sits
    /// at one pitch: the middle 85% of the voiced frames within 10% of their median lag (at least
    /// 2 samples), octaves folded together (a hum is found at its period or twice it).
    mutating func finish() -> Double {
        endRun()
        var fold = [Int](repeating: 0, count: 2 * Self.maxLag + 1)
        for (lag, c) in lags.enumerated() where c > 0 {
            var l = lag
            while l < Self.maxLag / 2 { l *= 2 }
            fold[l] += c
        }
        let n = fold.reduce(0, +)
        guard n >= 14 else { return voicedMs } // too little to judge its pitch
        func at(_ q: Double) -> Int {
            var left = Int((Double(n - 1) * q).rounded())
            for (lag, c) in fold.enumerated() { if left < c { return lag }; left -= c }
            return Self.maxLag
        }
        let lo = at(0.075), hi = at(0.925), mid = at(0.5)
        return Double(hi - lo) <= max(2, 0.1 * Double(mid)) ? 0 : voicedMs
    }
}

/// Accidental presses (the owner: "that's something that's going to happen a lot"). What happens to
/// a recording that ended and would be sent:
///  - discard: no voice in it (SpeechGate under gateMinSpeechMs, or under 2.5% of the clip):
///    never transcribed, the cancel cue.
///  - hold: a voice, but little of it or a very short clip: the send waits undoMs, and a press
///    in that time takes it back (the cancel cue). The sent cue has already played.
///  - send: everything else, at once (no added delay for a normal message).
/// A transcript that is empty or a known noise word of the speech-to-text is discarded too.
enum ActionGuard {
    enum Verdict: Equatable { case send, hold(ms: Double), discard(why: String) }

    static func verdict(speechMs: Double, clipMs: Double, _ s: ActionSettings) -> Verdict {
        guard s.ignoreAccidental else { return .send }
        // A voice for at least minSpeechMs, and for 2.5% of a long clip (scraps of a hum add up).
        if speechMs < max(s.gateMinSpeechMs, 0.025 * clipMs) { return .discard(why: "low-speech") }
        if s.undoMs > 0, speechMs < s.doubtSpeechMs || clipMs < s.doubtClipMs { return .hold(ms: s.undoMs) }
        return .send
    }

    /// The page's list (web/noise.js HALLUCINATIONS): what speech-to-text makes of noise.
    static let noiseWords: Set<String> = [
        "thank you", "thank you so much", "thanks for watching", "thank you for watching", "please subscribe",
        "subscribe", "you", "bye", "uh", "um", "hmm", "mm", "mhm", "huh", "oh", "ah", "music", "applause",
        "laughter", "noise", "silence", "the end", "so",
    ]

    static func noiseText(_ text: String) -> Bool {
        let c = text.lowercased().replacingOccurrences(of: "[\\[\\]()*.,!?'\"’]", with: " ", options: .regularExpression)
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespaces)
        return c.isEmpty || noiseWords.contains(c)
    }
}

/// The Action button settings, as the page sets them and the intent reads them (UserDefaults).
struct ActionSettings: Equatable {
    var windowMs: Double = 1500
    // A talk started by a press (the Action button, the Lock Screen control) stays open and
    // listening until the next press (default since 2026-11-12, the owner: [the owner's words, omitted]
    //
    // ). Settings > Action button > "Sends by itself after a pause" turns autoSend on:
    // it then also ends at the end of speech (pressSilenceMs of quiet). The page sends endTalk
    // ("press" | "pause"), and autoSendPress for older shells.
    var autoSend = false
    var pressSilenceMs: Double = 2500
    var target = "screen" // screen | operator | last (resolved by the page into sid/name)
    var sid: String?
    var name: String?
    var silenceMs: Double = 1600 // quiet after speech before an auto end (first phone test: 1 s was too eager)
    var maxSeconds: Double = 120 // cap for a recording started by a press
    var autoCapSeconds: Double = 60 // cap for a recording that ends by itself
    var replyAloud = true
    var listenSound = true   // fleetvoice.listenSound
    var waitSounds = true    // the page's wait sounds switch (sending, thinking)
    var talkBack = true      // talk-back not muted
    var cueLevelDb: Double = -24 // the page's cue level (the bundled sounds are made at -24)
    // The loops by route and driving mode (CueLoud, SpeakerGatePure.swift; the page's cueplan.js).
    var driving = false               // driving mode as the page last knew it
    var cueLouderThinkingDb: Double?  // hidden tunables; nil: CueLoud's defaults
    var cueLouderListeningDb: Double?
    var pauseForNav: String?          // the pause for navigation directions (NavPause.swift): driving, always, off; nil: driving
    // Accidental presses (ActionGuard): Settings > Action button > Ignore accidental presses.
    var ignoreAccidental = true
    var gateMinSpeechMs: Double = 75  // less voiced time than this: no one spoke (one short word has 75 to 200)
    var undoMs: Double = 3000         // a doubtful send waits this long; a press takes it back
    var doubtSpeechMs: Double = 600   // doubtful: under this much voice,
    var doubtClipMs: Double = 1500    // or a clip this short

    static let windowRange: ClosedRange<Double> = 500...4000

    /// Player volume for the bundled state sounds at the page's level (they are made at -24 dB;
    /// a player cannot go over 1).
    var soundVolume: Float { Float(min(1, pow(10, (cueLevelDb + 24) / 20))) }

    /// From the page's plain object; missing keys keep their value. Bad values are clamped.
    mutating func apply(_ d: [String: Any]) {
        if let w = (d["windowMs"] as? NSNumber)?.doubleValue { windowMs = min(max(w, Self.windowRange.lowerBound), Self.windowRange.upperBound) }
        // "autoSendPress" (new page): the setting. The old page's "autoSend" was false by default,
        // so only its explicit true is taken.
        if let e = d["endTalk"] as? String, e == "press" || e == "pause" { autoSend = e == "pause" }
        else if let a = d["autoSendPress"] as? Bool { autoSend = a }
        if let s = (d["pressSilenceMs"] as? NSNumber)?.doubleValue { pressSilenceMs = min(max(s, 400), 6000) }
        if let t = d["target"] as? String, ["screen", "operator", "last"].contains(t) { target = t }
        if let s = d["sid"] as? String { sid = s.isEmpty ? nil : s }
        if let n = d["name"] as? String { name = n.isEmpty ? nil : n }
        if let s = (d["silenceMs"] as? NSNumber)?.doubleValue { silenceMs = min(max(s, 400), 4000) }
        if let m = (d["maxSeconds"] as? NSNumber)?.doubleValue { maxSeconds = min(max(m, 10), 900) }
        if let m = (d["autoCapSeconds"] as? NSNumber)?.doubleValue { autoCapSeconds = min(max(m, 10), 900) }
        if let r = d["replyAloud"] as? Bool { replyAloud = r }
        if let b = d["listenSound"] as? Bool { listenSound = b }
        if let b = d["waitSounds"] as? Bool { waitSounds = b }
        if let b = d["talkBack"] as? Bool { talkBack = b }
        if let l = (d["cueLevelDb"] as? NSNumber)?.doubleValue { cueLevelDb = min(max(l, -60), 0) }
        if let b = d["driving"] as? Bool { driving = b }
        // Sent as a number or null (unset: CueLoud's default; CueLoud.plan clamps).
        if let raw = d["cueLouderThinkingDb"] { cueLouderThinkingDb = (raw as? NSNumber)?.doubleValue }
        if let raw = d["cueLouderListeningDb"] { cueLouderListeningDb = (raw as? NSNumber)?.doubleValue }
        if let raw = d["pauseForNav"] { pauseForNav = raw as? String } // a string, or null (unset: driving)
        if let b = d["ignoreAccidental"] as? Bool { ignoreAccidental = b }
        if let m = (d["gateMinSpeechMs"] as? NSNumber)?.doubleValue { gateMinSpeechMs = min(max(m, 30), 3000) }
        if let m = (d["undoMs"] as? NSNumber)?.doubleValue { undoMs = min(max(m, 0), 10000) }
        if let m = (d["doubtSpeechMs"] as? NSNumber)?.doubleValue { doubtSpeechMs = min(max(m, 0), 5000) }
        if let m = (d["doubtClipMs"] as? NSNumber)?.doubleValue { doubtClipMs = min(max(m, 0), 10000) }
    }

    var plain: [String: Any] {
        var d: [String: Any] = ["windowMs": windowMs, "autoSend": autoSend, "endTalk": autoSend ? "pause" : "press", "pressSilenceMs": pressSilenceMs, "target": target, "silenceMs": silenceMs,
                                "maxSeconds": maxSeconds, "autoCapSeconds": autoCapSeconds, "replyAloud": replyAloud,
                                "listenSound": listenSound, "waitSounds": waitSounds, "talkBack": talkBack, "cueLevelDb": cueLevelDb,
                                "ignoreAccidental": ignoreAccidental, "gateMinSpeechMs": gateMinSpeechMs, "undoMs": undoMs,
                                "doubtSpeechMs": doubtSpeechMs, "doubtClipMs": doubtClipMs, "driving": driving]
        if let v = cueLouderThinkingDb { d["cueLouderThinkingDb"] = v }
        if let v = cueLouderListeningDb { d["cueLouderListeningDb"] = v }
        if let v = pauseForNav { d["pauseForNav"] = v }
        if let sid { d["sid"] = sid }
        if let name { d["name"] = name }
        return d
    }
}

/// The reply, split for speech: code and markup out, sentences grouped into chunks of at
/// most maxChunk characters, at most maxTotal characters in all (a long reply is read on
/// the screen; the rest is said to be there).
enum ReplyChunks {
    static func clean(_ s: String) -> String {
        s.replacingOccurrences(of: "```[\\s\\S]*?```", with: " ", options: .regularExpression)
            .replacingOccurrences(of: "\\[([^\\]]+)\\]\\([^)]*\\)", with: "$1", options: .regularExpression)
            .replacingOccurrences(of: "[*_`#>|]", with: "", options: .regularExpression)
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func split(_ text: String, maxChunk: Int = 280, maxTotal: Int = 1500) -> (chunks: [String], cut: Bool) {
        let t = clean(text)
        guard !t.isEmpty else { return ([], false) }
        var sentences: [String] = []
        var cur = ""
        for ch in t {
            cur.append(ch)
            if ".!?".contains(ch) {
                sentences.append(cur.trimmingCharacters(in: .whitespaces))
                cur = ""
            }
        }
        let tail = cur.trimmingCharacters(in: .whitespaces)
        if !tail.isEmpty { sentences.append(tail) }
        var chunks: [String] = []
        var total = 0
        var cut = false
        var buf = ""
        func flush() { if !buf.isEmpty { chunks.append(buf); buf = "" } }
        for var s in sentences {
            if total + s.count > maxTotal { cut = true; break }
            total += s.count
            while s.count > maxChunk { // one very long sentence: hard split at a space
                flush()
                let head = String(s.prefix(maxChunk))
                let at = head.lastIndex(of: " ") ?? head.endIndex
                chunks.append(String(head[..<at]))
                s = String(s[at...]).trimmingCharacters(in: .whitespaces)
            }
            if buf.count + s.count + 1 > maxChunk { flush() }
            buf = buf.isEmpty ? s : buf + " " + s
        }
        flush()
        return (chunks, cut)
    }
}
