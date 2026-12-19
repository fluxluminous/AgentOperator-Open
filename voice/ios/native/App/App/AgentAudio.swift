// AgentAudio.swift: native microphone capture and playback for the web client, so the
// iPhone app never depends on WebKit's handling of the audio session.
//
// Why (2026-11-09): WKWebView manages AVAudioSession for the page. WebKit's
// MediaSessionManagerCocoa::updateSessionState() recomputes a category on every media
// change (PlayAndRecord/videoChat while getUserMedia is live, Playback while an <audio>
// is audible or has played audibly, Ambient when nothing is left) and calls setCategory
// whenever the live session differs from it in category, mode, options or route-sharing
// policy. Every switch mutes capture. With the shell restoring playAndRecord/voiceChat the
// two fought (121 route events in under an hour on the phone, 2 Hz while in the background).
// There is no public WKWebViewConfiguration or Capacitor setting to stop it (WebKit's
// shouldManageAudioSessionCategory and categoryOverride are internal), so the page now
// uses no WebKit audio at all while the app is in the foreground: this engine captures
// and plays, and WebKit never sees a media session to manage.
//
// Background: WebKit suspends a page that is not playing WebKit media, so while the app
// is in the background the page hands playback back to <audio> elements. The page drives
// this with setOwner({native}).
//
// Background capture (2026-11-11, build after 2611091604): handing the audio to WebKit on
// every hide stopped a recording in progress (2026-11-10 21:40: hands-free, mid-sentence,
// he switched apps; WebKit's <audio> took the session as Playback, the route lost its input
// and the shell tore the engine down; 8 s of words never recorded). Before native audio the
// shell's getUserMedia capture kept running in the background and when locked. Now a page
// that knows about it (fvNative.capture.background) calls background({keep: true}) as it is
// hidden while the mic is live (hands-free listening, an utterance or a message being said):
// the engine keeps capturing and playing in the background (UIBackgroundModes audio, a
// session already recording), and every frame is also kept here (backlog, at most 5 min)
// because WebKit may freeze the page; on return the page drains the backlog (backlog({after:
// seq})) before live frames. Starting a recording from the background is still not allowed
// (only Push to Talk or CallKit can), and a page that never asks gets the old behavior.
//
// One AVAudioEngine:
//  - capture: input node with voice processing (echo cancellation against our own output),
//    converted to 16 kHz mono and sent to the page as 512-sample frames (32 ms, one Silero
//    frame), Int16 base64 in "frames" events, several frames per event (the input tap
//    delivers about 100 ms at a time on iOS).
//  - playback: one player node + time-pitch unit per page player id; play, pause, seek,
//    rate (pitch kept, 0.5x to 4x), volume, loop; "player" events (started, ended, error).
//  - the session is configured once at launch (AudioSessionGuard: playAndRecord, voiceChat,
//    defaultToSpeaker + allowBluetooth + allowBluetoothA2DP); the engine never changes
//    the category. Interruptions, media resets and configuration changes rebuild the
//    engine and continue from where playback was.
//
// Threads and app state (2026-11-09 15:14 freeze): the owner switched apps while an agent was
// thinking, came back, and the app froze until he force-quit it. The page became visible
// while UIKit still reported the app in the background with our session interrupted by the
// other app, asked for native audio, and the engine build (session activation, voice
// processing, engine start) ran on the main thread and never returned: no touches, no
// didBecomeActive, every plugin promise pending (play-stalled for minutes, the mic start
// timed out). Now:
//  - all engine and session calls run on NativeAudio.queue, never on main; a watchdog on
//    main reports a queue call running for 4 s as slow (native-audio-slow; a Bluetooth
//    headset start takes about 4.2 s) and one stuck for 12 s as hung (native-audio-hung,
//    native-audio-unhung when it returns); only while one is hung does the plugin refuse
//    calls at once (EHUNG) so the page plays through WebKit instead of waiting forever;
//  - the hardware is only started while the app is active; a build asked for before that
//    (capture start, play, owner native) waits and runs when the app becomes active
//    (resumeNow: session active, engine rebuilt if it stopped, was interrupted or waited,
//    players rescheduled), reported to the page as audioResumed / audioResumeFailed.
//
// VoiceCore (2026-11-11, "core" = voicecore, the default): one owner, engines that live as
// long as the app, the way calling apps do it. Measured on his phone: a cold press took 4.2 s
// typical (17.8 s slow), a warm one 65 to 102 ms; return from background and interruptions
// were the top failure causes. The legacy code below rebuilt the engine (and re-enabled
// voice processing) on every capture start or stop while a reply played, after 20 s idle,
// on every resume, category restore and page request. Now:
//  - the duplex engine (input with voice processing, tap, player nodes) is built once and
//    kept. Capture start and stop never rebuild it: a press opens the frame gate on a running
//    engine (warm) or starts the same engine again (idle policy below). Playback only
//    schedules player nodes; it never touches the input side.
//  - with the mic off, playback runs on a second, output-only engine (also kept), because a
//    running voice-processing engine always records (orange indicator). Capture on while a
//    reply plays moves the reply to the duplex engine (a switch, not a rebuild).
//  - idle policy (Mic off, nothing wanted): "pause" (default: the duplex engine is paused,
//    configured and prepared; iOS drops the indicator since the hardware stops), "stop"
//    (engine.stop(), resources released, same engine started again), "release" (the engine is
//    destroyed, the old cold start). Set by the page (configure, localStorage).
//  - one rebuild funnel (coreRebuild) with a reason, at least 2 s apart, only on evidence:
//    media services reset, a start or restart that throws, no input buffers while capturing
//    (frame watchdog: 6 s for a first buffer, 2 s after that; restart first, then rebuild),
//    a headset mode change. A configuration change restarts the same engine (the tap is
//    reinstalled if the input format changed). Every rebuild is logged (voicecore-rebuild)
//    and keeps the frame backlog and seq, so no words are lost.
//  - interruptions, route and configuration changes, background and foreground, media
//    reset: handled here, starting the same engine first.
//  - core = legacy (page switch fleetvoice.voiceCore = "off") runs the code as it was.
//  - Push to Talk: systemActivatedSession / systemDeactivatedSession (see the MARK).

import AVFoundation
import Capacitor
import UIKit

@objc(AgentAudioPlugin)
public class AgentAudioPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "AgentAudioPlugin"
    public let jsName = "AgentAudio"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "captureStart", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "captureStop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "restart", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resume", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setOwner", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "load", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "play", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pause", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "seek", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setRate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setVolume", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "position", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "background", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "backlog", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "configure", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "conversation", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "typing", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "alwaysOn", returnType: CAPPluginReturnPromise),
    ]

    /// The always-on mic and mute (OwnMic.swift): the page passes any of mode ("always" | "ptt"),
    /// input ("phone" | "headset"), muted (the talk-back button: mic and voice off). Answers the
    /// always-on mic's status ({mode, input, muted, want, phase, text, fallback, ringMs, ...});
    /// changes also come as "standby" events.
    @objc func alwaysOn(_ call: CAPPluginCall) {
        let mode = call.getString("mode"), input = call.getString("input"), muted = call.getBool("muted")
        let lock = call.getString("lock") // the audio lock (build 18): call | callSolo | callPlain | music | musicSolo
        let why = call.getString("why") ?? "page"
        let background = call.getBool("storeBackground") // a store copy: "Listen with the app closed" (StoreRules.micForegroundOnly)
        DispatchQueue.main.async {
            OwnMicLink.shared.configure(mode: mode, input: input, muted: muted, lock: lock, background: background, why: why)
            call.resolve(OwnMicLink.shared.status())
        }
    }

    /// The page's text field has focus (on: true) or lost it, was sent, or a press came (on:
    /// false): the call's I/O lets go of the mic so the keyboard's dictation can have it.
    @objc func typing(_ call: CAPPluginCall) {
        onAudio(call, "typing") { call in
            call.resolve(NativeAudio.shared.typing(on: call.getBool("on") ?? false, why: call.getString("why") ?? "page"))
        }
    }

    /// The page says the conversation is over (Mic off chosen: live false) or goes on (a reply
    /// is pending: live true). VoiceCore only.
    @objc func conversation(_ call: CAPPluginCall) {
        onAudio(call, "conversation") { call in
            call.resolve(NativeAudio.shared.conversation(live: call.getBool("live") ?? false, why: call.getString("why") ?? "page"))
        }
    }

    /// The page's switches (localStorage, read at its start): core "voicecore" | "legacy",
    /// idle "pause" | "stop" | "release", headset "hfp" | "echo" | "hq". Missing ones keep
    /// the last value (kept in UserDefaults; defaults voicecore, pause, hfp).
    @objc func configure(_ call: CAPPluginCall) {
        onAudio(call, "configure") { call in
            call.resolve(NativeAudio.shared.configure(core: call.getString("core"), idle: call.getString("idle"),
                                                      headset: call.getString("headset"), hold: call.getInt("hold"),
                                                      guardOn: call.getBool("guard"), live: call.getInt("live"),
                                                      typing: call.getString("typing")))
        }
    }

    override public func load() {
        NativeAudio.shared.emit = { [weak self] name, data in
            self?.notifyListeners(name, data: data)
        }
        NativeAudio.shared.start()
    }

    /// Engine and session work runs on NativeAudio's own queue, never on the main thread
    /// (2026-11-09 15:14: an engine start on the main thread right after a return from
    /// another app never returned; the whole app froze until the owner force-quit it). While a
    /// call on that queue is stuck, every call is refused at once (EHUNG) instead of waiting
    /// behind it, so the page can fall back to WebKit audio.
    private func onAudio(_ call: CAPPluginCall, _ op: String, _ body: @escaping (CAPPluginCall) -> Void) {
        if let h = NativeAudio.shared.hungOp {
            return call.reject("native audio is not responding (\(h))", "EHUNG")
        }
        NativeAudio.shared.async(op) { body(call) }
    }

    @objc func captureStart(_ call: CAPPluginCall) {
        onAudio(call, "captureStart") { call in
            NativeAudio.shared.captureStart { result in
                switch result {
                case .success(let info): call.resolve(info)
                case .failure(let err): call.reject(err.message, err.code)
                }
            }
        }
    }

    @objc func captureStop(_ call: CAPPluginCall) {
        onAudio(call, "captureStop") { call in
            NativeAudio.shared.captureStop(why: call.getString("why") ?? "page")
            call.resolve()
        }
    }

    @objc func restart(_ call: CAPPluginCall) {
        onAudio(call, "restart") { call in
            call.resolve(NativeAudio.shared.pageRestart(why: call.getString("why") ?? "restart"))
        }
    }

    /// The page saw playback stall (or came back to the foreground): make sure the session is
    /// active and the engine runs, and reschedule what should be playing. Rebuilds only an
    /// engine that is stale (stopped, interrupted, wrong input) unless the page passes
    /// force: true. It was always forced, so a play-stall kick also rebuilt a working mic;
    /// the page (rebuild funnel, 2026-11-10) asks only when status() says it is not running.
    @objc func resume(_ call: CAPPluginCall) {
        onAudio(call, "resume") { call in
            call.resolve(NativeAudio.shared.resumeNow(reason: "page: " + (call.getString("why") ?? "resume"), force: call.getBool("force") ?? false))
        }
    }

    /// The page is hidden while its mic is live: keep capturing in the background (keep:
    /// true, repeated every few seconds as a heartbeat), or stop keeping it (keep: false).
    @objc func background(_ call: CAPPluginCall) {
        onAudio(call, "background") { call in
            call.resolve(NativeAudio.shared.keepInBackground(call.getBool("keep") ?? false, why: call.getString("why") ?? ""))
        }
    }

    /// Frames captured while kept in the background, after seq `after`, oldest first, at
    /// most about 30 s per call ({frames: [{seq, t, n, pcm}], more, dropped}).
    @objc func backlog(_ call: CAPPluginCall) {
        onAudio(call, "backlog") { call in
            call.resolve(NativeAudio.shared.backlog(after: call.getInt("after") ?? 0))
        }
    }

    @objc func setOwner(_ call: CAPPluginCall) {
        onAudio(call, "setOwner") { call in
            NativeAudio.shared.setOwner(native: call.getBool("native") ?? true, why: call.getString("why") ?? "")
            call.resolve(NativeAudio.shared.status())
        }
    }

    @objc func load(_ call: CAPPluginCall) {
        guard let key = call.getString("key"), let b64 = call.getString("data"),
              let data = Data(base64Encoded: b64) else { return call.reject("load needs key and base64 data", "EINVAL") }
        if let h = NativeAudio.shared.hungOp { return call.reject("native audio is not responding (\(h))", "EHUNG") }
        // Decoding can take a moment for a long clip; keep it off the engine queue.
        NativeAudio.decodeQueue.async {
            do {
                let buf = try NativeAudio.decode(data)
                NativeAudio.shared.async("store") {
                    NativeAudio.shared.store(key: key, buffer: buf)
                    call.resolve(["duration": Double(buf.frameLength) / buf.format.sampleRate])
                }
            } catch {
                call.reject("could not decode audio: \(error.localizedDescription)", "EDECODE")
            }
        }
    }

    @objc func play(_ call: CAPPluginCall) {
        onAudio(call, "play") { call in
            guard let id = call.getString("id"), let key = call.getString("key") else { return call.reject("play needs id and key", "EINVAL") }
            // A page speech clip sounds only with the page's current grant (SpeechOwner.swift):
            // a page that lost the floor (or missed the revoke) cannot make a second voice.
            if call.getBool("speech") == true, !SpeechOwner.shared.pagePlay(id: id, grant: call.getInt("grant")) {
                return call.reject("another voice has the floor", "ENOTOWNER")
            }
            let r = NativeAudio.shared.play(id: id, key: key, at: call.getDouble("at") ?? 0,
                                            rate: Float(call.getDouble("rate") ?? 1), volume: Float(call.getDouble("volume") ?? 1),
                                            loop: call.getBool("loop") ?? false)
            switch r {
            case .success(let info): call.resolve(info)
            case .failure(let err): call.reject(err.message, err.code)
            }
        }
    }

    @objc func pause(_ call: CAPPluginCall) {
        onAudio(call, "pause") { call in call.resolve(NativeAudio.shared.pause(id: call.getString("id") ?? "")) }
    }

    @objc func seek(_ call: CAPPluginCall) {
        onAudio(call, "seek") { call in call.resolve(NativeAudio.shared.seek(id: call.getString("id") ?? "", to: call.getDouble("time") ?? 0)) }
    }

    @objc func setRate(_ call: CAPPluginCall) {
        onAudio(call, "setRate") { call in
            NativeAudio.shared.setRate(id: call.getString("id") ?? "", rate: Float(call.getDouble("rate") ?? 1))
            call.resolve()
        }
    }

    @objc func setVolume(_ call: CAPPluginCall) {
        onAudio(call, "setVolume") { call in
            NativeAudio.shared.setVolume(id: call.getString("id") ?? "", volume: Float(call.getDouble("volume") ?? 1))
            call.resolve()
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        onAudio(call, "stop") { call in
            NativeAudio.shared.stop(id: call.getString("id") ?? "")
            call.resolve()
        }
    }

    @objc func position(_ call: CAPPluginCall) {
        onAudio(call, "position") { call in call.resolve(NativeAudio.shared.positionInfo(id: call.getString("id") ?? "")) }
    }

    @objc func status(_ call: CAPPluginCall) {
        if let h = NativeAudio.shared.hungOp { return call.resolve(["hung": h]) }
        onAudio(call, "status") { call in call.resolve(NativeAudio.shared.status()) }
    }
}

struct NativeAudioError: Error {
    let message: String
    let code: String
}

/// One page player (an <audio> element's stand-in): its nodes, buffer and position.
private final class Slot {
    let id: String
    var key: String
    var buffer: AVAudioPCMBuffer
    var node: AVAudioPlayerNode?
    var pitch: AVAudioUnitTimePitch?
    var connectedFormat: AVAudioFormat?
    var startFrame: AVAudioFramePosition = 0 // where the scheduled audio starts in the buffer
    var rate: Float = 1
    var volume: Float = 1
    var loop = false
    var playing = false // wants to play (not paused, not ended)
    var token = 0 // bumps on every reschedule, so old completion callbacks are ignored

    init(id: String, key: String, buffer: AVAudioPCMBuffer) {
        self.id = id
        self.key = key
        self.buffer = buffer
    }

    var frames: AVAudioFramePosition { AVAudioFramePosition(buffer.frameLength) }
    var duration: Double { Double(buffer.frameLength) / buffer.format.sampleRate }
}

final class NativeAudio {
    static let shared = NativeAudio()
    static let decodeQueue = DispatchQueue(label: "agentaudio.decode")
    /// Every engine and session call, and all state below, lives on this queue (not main).
    let queue = DispatchQueue(label: "agentaudio.engine", qos: .userInitiated)
    private let procQueue = DispatchQueue(label: "agentaudio.capture")

    /// (event name, data) to the page: "frames", "player", "state", "stats". Main thread only.
    var emit: ((String, [String: Any]) -> Void)?

    private var engine: AVAudioEngine?
    private var engineHasInput = false
    private var vpEnabled = false
    private var inputFormatDesc = ""
    /// The page wants the mic (detector warm, listening or a hold).
    private(set) var captureWanted = false
    /// The page plays and records here (foreground). False: WebKit has the audio (background).
    private(set) var owned = false
    private var slots: [String: Slot] = [:]
    private var buffers: [String: AVAudioPCMBuffer] = [:]
    private var bufferOrder: [String] = []
    private var bufferBytes = 0
    private var observers: [NSObjectProtocol] = []
    private var rebuildWork: DispatchWorkItem?
    private var idleWork: DispatchWorkItem?
    private var lastBuild = Date.distantPast
    private var restartedSinceBuild = false
    private var tapFormat: AVAudioFormat?
    private var restartWork: DispatchWorkItem?
    private var recentRestarts: [Date] = []
    private var startWaiters: [(Result<[String: Any], NativeAudioError>) -> Void] = []

    // App phase (queue). The audio hardware is only started while the app is active: back
    // from another app, UIKit says "will enter foreground" and the page becomes visible while
    // the app is still in the background state, with our session interrupted by the other
    // app. Starting the engine then (2026-11-09 15:14:31, on the main thread) never returned.
    private var appActive = false
    private var appBackground = false
    /// Hardware work that waits for the app to be active (why it was asked for).
    private var deferred: String?
    /// iOS interrupted the session since the last build: the engine must be rebuilt on return.
    private var interruptedSinceBuild = false
    private var resumeWork: DispatchWorkItem?
    private var lastStartError: String?

    // Background capture (queue). keepBg: the page asked to keep the mic through the
    // background (see the header); frames go to the backlog as well as to the page.
    private var keepBg = false
    /// The hidden page keeps running with its mic (keepBg): it plays its own wait sounds then
    /// (StatusCues starts no thinking pad of its own). Read from the main thread, as status().
    var pageKeptAlive: Bool { keepBg }
    private var keepBgSince: Date?
    /// Last call from the page (the hidden page repeats background({keep: true}) every few
    /// seconds while it runs). A page frozen for keepBgMaxQuiet gets the old behavior.
    private var lastPageCall = Date()
    private static let keepBgMaxQuiet: TimeInterval = 600
    /// Kept: 5 min of 16 kHz mono. Not kept: the last 3 s, so frames sent just before the
    /// page asked (and maybe never delivered to a page that froze right after) are there too.
    private static let backlogKept = 16000 * 300
    private static let backlogTail = 16000 * 3
    private var backlogBuf = FrameBacklog(maxSamples: NativeAudio.backlogTail)
    /// The always-on mic's pre-roll (OwnMic.swift, 2026-11-19): the last 2.0 s of the running
    /// input (16 kHz mono Int16, at most 64000 bytes) in memory only, overwritten as it goes. A
    /// Bluetooth press starts its recording 0.5 s before the down (addFrameSink replayFromT), so
    /// the first word is not lost to the button's lag. Nothing of it is written, kept or sent
    /// without a press. 0 (muted, setting ptt, no always-on mic): off and emptied.
    private var preRoll = FrameBacklog(maxSamples: 0)
    private var bgCheck: DispatchSourceTimer?

    // Input route (queue). Back from the background or an interruption, iOS can take a moment
    // to give the session an input (2026-11-10: 15 failed returns, "no microphone input
    // available" right at app active; a retry half a second later worked). A build that needs
    // the mic waits for one, up to inputWaitMax, instead of failing.
    private var inputWaitSince: Date?
    private static let inputWaitMax: TimeInterval = 3
    /// A resume whose build waits for the input: reported when the build runs.
    private var pendingResume: String?

    // Hang watchdog (main thread reads, queue writes; under opLock).
    private let opLock = NSLock()
    private var opName: String?
    private var opSince: Date?
    private var hungName: String?
    private var slowName: String? // main only: the op reported slow (and maybe hung)
    private var slowSince: Date? // main only
    private var watchdog: Timer?
    /// A queue op running this long is reported slow (the page treats it as a start in
    /// progress); this long, hung (calls are refused with EHUNG until it returns).
    static let slowAfter: TimeInterval = 4
    static let hungAfter: TimeInterval = 12

    // Capture pipeline (procQueue only)
    private var converter: AVAudioConverter?
    private let outFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false)!
    private var pending: [Float] = []
    private var seq = 0
    private var lastSampleTime: AVAudioFramePosition = -1
    /// Set when an engine with input starts: (build start, why); the first tap buffer
    /// reports the time from the request to audio (native-capture-timing).
    private var firstBufFrom: (Date, String)?
    private var inflight = 0 // frame events dispatched, not yet sent

    // Stats (queue), reported every 10 s while capturing
    private var statFrames = 0
    private var statEvents = 0
    private var statDrops = 0 // frame events dropped because the page fell behind
    private var statGaps = 0 // discontinuities in the input timeline (audio iOS never gave us)
    private var statGapMs = 0.0
    private var statSince = Date()
    private var restarts = 0
    private var statFramesTotal = 0 // frames sent since launch (status, for tests)
    private var statsTimer: DispatchSourceTimer?
    /// Phase timings of the last engine build with input (queue): activation, voice
    /// processing, engine start, whole build, input wait.
    private var buildTiming: [String: Any] = [:]

    // VoiceCore state (queue unless noted). See the header and the VoiceCore MARK.
    enum Core: String { case voicecore, legacy }
    enum IdlePolicy: String { case pause, stop, release }
    static let coreKey = "voicecore_core"
    static let idleKey = "voicecore_idle"
    private(set) var core: Core = Core(rawValue: UserDefaults.standard.string(forKey: NativeAudio.coreKey) ?? "") ?? .voicecore
    private(set) var idlePolicy: IdlePolicy = IdlePolicy(rawValue: UserDefaults.standard.string(forKey: NativeAudio.idleKey) ?? "") ?? .pause
    var isCore: Bool { core == .voicecore }
    /// Input (voice processing, tap) plus player nodes: built once, kept.
    private var duplex: AVAudioEngine?
    /// Player nodes only (playback with the mic off): built once, kept.
    private var outEngine: AVAudioEngine?
    private var duplexBornAt: Date?
    private var duplexStarts = 0
    private var builds = 0 // AVAudioEngine objects made since launch (both cores)
    private var coreRebuilds = 0
    private var coreRestarts = 0
    private var lastRebuildAt = Date.distantPast
    private var lastRebuildReason = ""
    private var pendingRebuild: DispatchWorkItem?
    private var lastPress: [String: Any] = [:]
    private var inputSince = Date.distantPast // input buffers expected from here (an input start)
    private var stallStep = 0 // frame watchdog escalation: 1 restart, 2 rebuild, 3 told
    /// A Push to Talk transmission records on an engine of its own (PTTCapture): the input is its,
    /// so this core having no input buffers is expected, not a stall (setExternalCapture).
    private var externalCapture = false
    private var stallTimer: DispatchSourceTimer?
    private var interruptedAt: Date?
    private var configChanges = 0
    // The always-on mic (OwnMic.swift, 2026-11-19, the owner):
    // the duplex engine keeps its input running for presses away from the app, also with the mic
    // off in the page. Its frames go nowhere: not to the page, not to the backlog. Only the
    // pre-roll ring holds the last 2.0 s, and a press's frame sink (PTTCapture) the press itself.
    // The input is started only with the app in front (Apple forbids a start in the background);
    // once running it continues through the background and the lock screen. Its own session
    // (AudioSessionGuard.Standby: mixable, the iPhone's mic, a headset kept in A2DP) and no voice
    // processing apply only while nothing else needs the mic; switched only in front.
    private var standbyWanted = false
    private var standbyChoice: AudioSessionGuard.Standby = .phone
    /// The duplex engine was built for the always-on mic alone (no voice processing). Status only since build 18.
    private var duplexStandby = false
    /// The voice processing the duplex engine was built with (asked for, not what iOS gave): a lock
    /// with the other setting rebuilds it, once (build 18, the only deliberate rebuild besides mute).
    private var duplexVP = false
    /// Muted (mic and voice off, build 18): the plain playback session, no input, the duplex engine
    /// gone. Unmute builds it again (in front; in the background at the next return).
    private(set) var sessionMuted = false
    /// A clip of the shell's own (a pushed reply, a spoken name) played on the one engine: called on
    /// main when it ends (true: played to its end) or is stopped (false).
    private var clipDone: [String: (Bool) -> Void] = [:]
    /// The one engine can play now (any thread): VoiceCore, owned, not hung. Kept after each queue op.
    private var liveHintValue = false
    var engineHint: Bool { opLock.lock(); defer { opLock.unlock() }; return liveHintValue && hungName == nil }
    /// One start attempt in the background: an interruption ended with shouldResume (OwnMicLink).
    private var standbyBgTry = false
    private var standbyStarts = 0
    /// The always-on mic wants the input now (not while he types: the keyboard's dictation has it).
    private var standbyInput: Bool { isCore && standbyWanted && !typingNow }
    /// The duplex engine is the active one and runs (queue).
    private var duplexRunningNow: Bool { if let d = duplex, engine === d, d.isRunning { return true }; return false }
    /// Push to Talk: the system activates and deactivates the session (never setActive here).
    private(set) var systemOwnsSession = false
    private var systemSessionActive = false
    /// On-phone transcription and other native consumers: 16 kHz mono Int16 frames, the same
    /// ones the page gets (only while capture is wanted), on this queue, in seq order.
    private var frameSinks: [Int: (Data, Int, Double) -> Void] = [:]
    private var frameSinkSeq = 0
    // procQueue only
    private var lastTapAt = Date.distantPast
    private var tapsSinceStart = 0
    private var formatDrops = 0
    private var debugDropUntil = Date.distantPast
    private var press: (at: Date, path: String)?
    /// Silent input (procQueue): the last buffer with a sample of at least one 16-bit step
    /// (uptime s); self-test: zeros until, and every other buffer counted as sound.
    private var lastNonZeroUp = 0.0
    /// Reply-link telemetry (procQueue): input buffers seen, and those with no sample of one step.
    private var bufsSeen = 0
    private var zeroBufsSeen = 0
    private var debugZeroUntil = Date.distantPast
    private var debugAssumeSound = false
    // Silent input (queue): the ladder (MicRecoveryPure.swift) and what it changed.
    private var silent = SilentInputLadder(now: ProcessInfo.processInfo.systemUptime)
    #if targetEnvironment(simulator)
    private var silentGuard = false // the simulator's mic may be all zero: on only for its own test
    #else
    private var silentGuard = true
    #endif
    private var inputPreferenceSet = false // setPreferredInput by the ladder: cleared when idle
    // Never the phone's mic with a headset in use (V-068; HeadsetRoute in MicRecoveryPure.swift).
    // Queue: the route rule, its last answer, when the headset mic was last selected.
    private var headsetRoute = HeadsetRoute()
    private var routeChoice: HeadsetRoute.Choice = .phone
    private var lastHeadsetSelect = Date.distantPast
    /// Queue: capture starts held until the headset mic sounds (HeadsetWait), and their timer.
    private var soundWaiters: [(Result<[String: Any], NativeAudioError>) -> Void] = []
    private var soundWaitWork: DispatchWorkItem?
    private var soundWaitSince: Date?
    /// Queue: the duplex engine gone while the mic is wanted, in the background (MicRetry).
    private var micRetryWork: DispatchWorkItem?
    private var micRetryN = 0
    /// procQueue: frames held back from the page and every recording. holdDeaf: the headset
    /// mic is lost (its first buffer with sound releases it: zeros carry no words, so none are
    /// lost); holdPhoneMic: a headset is in use but the input is the phone's mic; soundSignal:
    /// a held start waits for the first buffer with sound.
    private var holdDeaf = false
    private var holdPhoneMic = false
    private var soundSignal = false
    // Interruption with no end (queue): checked every 2 s while the app is open.
    private var interruptPoll: DispatchSourceTimer?
    private var interruptRefusals = 0
    private var debugRefuseActivation = false // self-test: iOS refuses to give the session back
    /// What a waiting capture start waits for (StartLimit.failure); under opLock.
    private var startBlocker = ""

    // Headset rules (2026-11-11 AirPods handoff: his Macs took the AirPods seconds after the
    // app let the link go idle, and replies then played on the phone speaker for 17 minutes).
    // Queue only. Switches: routeGuard (fleetvoice.routeGuard), holdMinutes (fleetvoice.headsetHold).
    static let guardKey = "voicecore_route_guard"
    static let holdKey = "voicecore_hold_minutes"
    /// A headset output that turns into the speaker without the user asking pauses playback
    /// and holds the page (audioRouteLost); nothing starts on the speaker until a tap or the
    /// headset is back.
    private(set) var routeGuard = UserDefaults.standard.object(forKey: NativeAudio.guardKey) as? Bool ?? true
    /// Keep the headset link busy (the output engine renders silence; no mic, no indicator)
    /// between turns: always in the foreground, this many minutes in the background. 0 off,
    /// -1 also on the speaker (simulator test).
    private(set) var holdMinutes = UserDefaults.standard.object(forKey: NativeAudio.holdKey) as? Int ?? 0

    // Conversation live (2026-11-11, the owner): from a
    // turn the page reports (conversation {live: true}: a press, Hey, hands-free, an utterance)
    // until Mic off is chosen (conversation {live: false}) or liveMinutes pass with no turn (capture start or stop, a reply starting
    // or ending). While live the duplex engine runs continuously, gate closed between turns,
    // exactly as a VoIP call holds its voice-chat I/O: in the foreground, the background (page
    // keep) and locked. The mic indicator is on then, as in a call. Not live: the idle policy.
    static let liveKey = "voicecore_live_minutes"
    private(set) var liveMinutes = UserDefaults.standard.object(forKey: NativeAudio.liveKey) as? Int ?? 10
    private var lastTurn: Date?
    private var liveSaid = false

    // Typing (2026-11-11, the owner)
    // While the page's
    // text field has focus the duplex (voice-processing) engine stops: no input runs in this
    // process, so the keyboard's dictation can take the mic. The session stays active with the
    // same category (a category change costs a mute blip and re-picks the route); a reply plays
    // on the output engine (the "switch" path, position kept); in a live conversation with a
    // headset the output engine renders silence so the link stays with the phone (mode "on";
    // "nohold": no silence). The live clock waits while he types; a press, Push to Talk or the
    // field losing focus brings the mic back through coreEnsure (the same engine, no rebuild).
    // Mode: fleetvoice.typingMic ("on" default, "nohold", "off").
    static let typingKey = "voicecore_typing"
    enum TypingMode: String { case on, nohold, off }
    private(set) var typingMode = TypingMode(rawValue: UserDefaults.standard.string(forKey: NativeAudio.typingKey) ?? "") ?? .on
    private(set) var typingNow = false
    private var typingSince: Date?
    private var typingCycles = 0
    private var liveTimer: DispatchSourceTimer?
    private var lastRouteHadHeadset = false
    private var lastHeadsetDesc = ""
    // The headset rule's state is the one speaker gate's (SpeakerGate.swift, 2026-11-30).
    private var lastActivity = Date()
    private var backgroundSince: Date?
    private var holdTimer: DispatchSourceTimer?
    private var holding = false
    private var renderTimer: DispatchSourceTimer?
    private var sessionActive = false // set after setActive(true); never re-activated while active
    private var activations = 0 // setActive(true) calls by the core (status, tests)

    private init() {
        let nc = NotificationCenter.default
        observers.append(nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: nil) { [weak self] n in
            let type = (n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt).flatMap(AVAudioSession.InterruptionType.init)
            if type == .began { self?.async("interrupted") { self?.interruptionsSeen += 1; self?.interrupted() } }
            // "ended" is handled through AudioSessionGuard.resume (shouldResume or app active).
        })
        observers.append(nc.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: nil) { [weak self] _ in
            self?.async("media reset") {
                guard let self else { return }
                if self.isCore {
                    // Every engine died with the media server: forget them untouched, build anew.
                    self.sessionActive = false
                    self.coreForgetAll(stop: false)
                    self.rebuildWork?.cancel()
                    let w = DispatchWorkItem { [weak self] in self?.run("rebuild") { self?.rebuildWork = nil; self?.coreRebuild("media services reset") } }
                    self.rebuildWork = w
                    self.queue.asyncAfter(deadline: .now() + 0.5, execute: w)
                    return
                }
                self.forgetDeadEngine()
                self.scheduleRebuild(why: "media services reset", after: 0.5)
            }
        })
        observers.append(nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            self?.appBecameActive("app active")
        })
        observers.append(nc.addObserver(forName: AVAudioSession.silenceSecondaryAudioHintNotification, object: nil, queue: nil) { [weak self] n in
            // Other apps' primary audio stopped: an interruption with no end may be over.
            let raw = (n.userInfo?[AVAudioSessionSilenceSecondaryAudioHintTypeKey] as? UInt) ?? 0
            if AVAudioSession.SilenceSecondaryAudioHintType(rawValue: raw) == .end { self?.otherAudioStopped() }
        })
        if #available(iOS 17.0, *) {
            // A muted input looks like a deaf one (all zeros): logged, so the two can be told apart.
            observers.append(nc.addObserver(forName: AVAudioApplication.inputMuteStateChangeNotification, object: nil, queue: nil) { n in
                let muted = (n.userInfo?[AVAudioApplication.muteStateKey] as? NSNumber)?.boolValue ?? false
                DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-input-mute", ["muted": muted]) }
            })
        }
        observers.append(nc.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: nil) { [weak self] n in
            let raw = (n.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt) ?? 0
            let prev = n.userInfo?[AVAudioSessionRouteChangePreviousRouteKey] as? AVAudioSessionRouteDescription
            self?.async("route change") { self?.routeChanged(raw, prev) }
        })
        observers.append(nc.addObserver(forName: UIScene.didActivateNotification, object: nil, queue: .main) { [weak self] _ in
            self?.appBecameActive("scene active")
        })
        observers.append(nc.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
            self?.async("resign") { self?.appActive = false }
        })
        observers.append(nc.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
            self?.async("foreground") { self?.appBackground = false }
        })
        observers.append(nc.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            self?.async("background") {
                guard let self else { return }
                self.appActive = false
                self.appBackground = true
                self.backgroundSince = Date()
                self.resumeWork?.cancel()
                // A start that waited for the app to be active will not get it now.
                if !self.startWaiters.isEmpty {
                    self.finishWaiters(error: NativeAudioError(message: "app in background: the mic starts when it is open", code: "EBACKGROUND"))
                }
            }
            // The page hands audio to WebKit when it is hidden (setOwner false). If it was
            // suspended before it could, do not keep the mic open in the background, unless
            // the page asked to keep a live mic (background({keep: true})) and it still runs.
            self?.queue.asyncAfter(deadline: .now() + 3) {
                self?.run("background yield") {
                    guard let self, self.owned, self.appBackground else { return }
                    if self.isCore {
                        // One audio owner (build 18): native plays and records in the background too;
                        // WebKit never gets the audio (its <audio> would switch the session).
                        self.log("background: native audio stays the owner")
                        return
                    }
                    if self.standbyInput && self.duplexRunningNow && !self.keepBg {
                        // The always-on mic runs on: never handed over (a start in the background is not allowed).
                        self.log("background: the always-on mic keeps running")
                        return
                    }
                    if self.keepingCapture || (self.isCore && self.keepBg && self.conversationLive) {
                        self.log("background: capture kept (the page asked)")
                        self.startBgCheck()
                        return
                    }
                    self.log("background without a hand-off: native audio yields")
                    self.setOwner(native: false, why: "background (native timeout)")
                }
            }
        })
    }

    /// Queue only: the engine is running (the session is active; activating it again would
    /// only blip the mic).
    var engineRunningNow: Bool { engine?.isRunning ?? false }

    /// Main thread, once (the plugin's load): the app's state now, and the hang watchdog.
    func start() {
        let st = UIApplication.shared.applicationState
        async("app state") { [self] in
            appActive = st == .active
            appBackground = st == .background
        }
        guard watchdog == nil else { return }
        let t = Timer(timeInterval: 1, repeats: true) { [weak self] _ in self?.checkHung() }
        RunLoop.main.add(t, forMode: .common)
        watchdog = t
    }

    /// Main thread: the app (or its scene) became active. SceneDelegate calls this too, since
    /// on a return from the background the UIApplication notification did not always show.
    func appBecameActive(_ reason: String) {
        async("active") { [self] in
            appActive = true
            appBackground = false
            backgroundSince = nil
            stopBgCheck()
            // A headset taken while we were away shows up only now (no notification).
            if isCore { noteRoute(AVAudioSession.sharedInstance().currentRoute, prevHadHeadset: lastRouteHadHeadset, reason: "found on return", prev: nil) }
            scheduleResume(reason: reason)
        }
    }

    private func log(_ s: String) { CAPLog.print("AgentAudio: \(s)") }

    /// To the page, from any thread (Capacitor's listener table is touched on main only).
    private func send(_ name: String, _ data: [String: Any]) {
        tap?(name, data) // BgVoice.swift: its own players' ended/held (engine queue)
        DispatchQueue.main.async { self.emit?(name, data) }
    }

    /// Engine queue: every event the page gets, seen first by the shell's background voice
    /// (BgVoice.swift), which plays its own clips while the page is away.
    var tap: ((String, [String: Any]) -> Void)?
    /// BgVoice is speaking or waiting for a reply: a page silent that long is expected.
    var bgVoiceBusy = false

    private func state(_ type: String, _ extra: [String: Any] = [:]) {
        var d = extra
        d["type"] = type
        send("state", d)
    }

    // MARK: queue and hang watchdog

    /// Run body on the engine queue, tracked by the watchdog as `op`.
    func async(_ op: String, _ body: @escaping () -> Void) {
        queue.async { [self] in run(op, body) }
    }

    /// On the queue: mark `op` as running while body runs (the watchdog reads it).
    private func run(_ op: String, _ body: () -> Void) {
        opLock.lock(); opName = op; opSince = Date(); opLock.unlock()
        body()
        let hint = isCore && owned && (appActive || (engine?.isRunning ?? false)) // away, only an engine already running (a start there may be refused)
        opLock.lock(); opName = nil; opSince = nil; liveHintValue = hint; opLock.unlock()
    }

    /// The queue call that has been stuck for hungAfter (12 s) or more, if any (any thread).
    var hungOp: String? {
        opLock.lock(); defer { opLock.unlock() }
        return hungName
    }

    /// Main thread, every second. A queue call running slowAfter (4 s) is reported once as
    /// slow (native-audio-slow to the bridge; a "hung" state event with slow: true, which the
    /// page treats as a start still in progress). Still running at hungAfter (12 s): hung
    /// (native-audio-hung; plugin calls are refused with EHUNG from then on). When it
    /// returns: native-audio-unhung with how long it took, and an "unhung" state event.
    /// It was hung at 4 s, shorter than a Bluetooth headset start (about 4.2 s, 2026-11-10),
    /// so a slow start refused the reply's play and sent it to WebKit, whose category switch
    /// made the shell rebuild, another slow start: a loop (218 events, 22 min down).
    private func checkHung() {
        opLock.lock()
        let name = opName, since = opSince, hung = hungName
        opLock.unlock()
        let now = Date()
        let appState = UIApplication.shared.applicationState == .active ? "active" : "not-active"
        if let slow = slowName, since != slowSince {
            let ms = Int(now.timeIntervalSince(slowSince ?? now) * 1000)
            if hung != nil { opLock.lock(); hungName = nil; opLock.unlock() }
            slowName = nil
            slowSince = nil
            log("\(slow) returned after \(ms) ms")
            NativeEventLog.shared.send("native-audio-unhung", ["op": slow, "ms": ms, "wasHung": hung != nil])
            emit?("state", ["type": "unhung", "op": slow, "ms": ms])
        }
        guard let name, let since else { return }
        let age = now.timeIntervalSince(since)
        let ms = Int(age * 1000)
        if slowName == nil, age >= Self.slowAfter {
            slowName = name
            slowSince = since
            log("slow: \(name) running for \(ms) ms")
            NativeEventLog.shared.send("native-audio-slow", ["op": name, "ms": ms, "appState": appState])
            emit?("state", ["type": "hung", "op": name, "ms": ms, "slow": true])
        }
        if hung == nil, slowSince == since, age >= Self.hungAfter {
            opLock.lock(); hungName = name; opLock.unlock()
            log("hung in \(name) for \(ms) ms")
            NativeEventLog.shared.send("native-audio-hung", ["op": name, "ms": ms, "appState": appState])
            emit?("state", ["type": "hung", "op": name, "ms": ms, "slow": false])
        }
    }

    // MARK: return to the foreground

    /// Coalesce the active signals (scene, application, interruption ended) into one resume.
    private func scheduleResume(reason: String) {
        resumeWork?.cancel()
        let w = DispatchWorkItem { [weak self] in self?.run("resume") { _ = self?.resumeNow(reason: reason) } }
        resumeWork = w
        queue.asyncAfter(deadline: .now() + 0.15, execute: w)
    }

    /// Back in the foreground (or the page asked): the session is ours and active, the engine
    /// runs with what is needed (rebuilt if it stopped, was interrupted, its configuration
    /// changed or a build waited for the app to be active), players continue where they were.
    /// Emits "audioResumed" {rebuilt} or "audioResumeFailed" {error}. Queue only.
    func resumeNow(reason: String, force: Bool = false) -> [String: Any] {
        if isCore { return coreResume(reason: reason, force: force) }
        resumeWork?.cancel()
        resumeWork = nil
        let waited = deferred
        guard owned else { return ["owned": false, "appActive": appActive] }
        guard appActive else {
            deferred = deferred ?? "resume: \(reason)"
            return ["deferred": true, "appActive": false]
        }
        deferred = nil
        var rebuilt: [String] = []
        if !AudioSessionGuard.shared.isOurs {
            AudioSessionGuard.shared.configure(reason: "native resume: \(reason)")
            rebuilt.append("category")
        }
        let needInput = captureWanted
        let playing = slots.values.filter { $0.playing }.count
        var error: String?
        if needInput || playing > 0 {
            // An engine that stopped itself a moment ago (voice processing does that right
            // after its first start) has a restart on the way: not stale.
            let e = engine
            let restarting = restartWork != nil
            let stale = e == nil || engineHasInput != needInput || (e?.isRunning != true && !restarting)
            if stale || interruptedSinceBuild || force {
                rebuild(why: "resume: \(reason)")
                rebuilt.append("session")
                rebuilt.append("engine")
                if needInput { rebuilt.append("capture") }
                if playing > 0 { rebuilt.append("players") }
            }
            if inputWaitSince != nil && engine == nil {
                // Waiting for iOS to give the session an input: reported when the build runs.
                pendingResume = reason
                log("resume (\(reason)): waiting for the microphone input")
                return ["reason": reason, "rebuilt": rebuilt, "running": false, "input": false, "playing": playing,
                        "waited": waited ?? "", "waiting": "input"]
            }
            if engine == nil || (engine?.isRunning != true && restartWork == nil) { error = lastStartError ?? "engine not running" }
        } else {
            finishWaiters(error: nil)
        }
        var info: [String: Any] = ["reason": reason, "rebuilt": rebuilt, "running": engine?.isRunning ?? false,
                                   "input": engineHasInput, "playing": playing, "waited": waited ?? ""]
        if let error {
            info["error"] = error
            log("resume failed (\(reason)): \(error)")
            state("audioResumeFailed", info)
        } else {
            if !rebuilt.isEmpty { log("resumed (\(reason)): \(rebuilt.joined(separator: ","))") }
            state("audioResumed", info)
        }
        return info
    }

    // MARK: owner (foreground native, background WebKit)

    func setOwner(native: Bool, why: String) {
        if isCore { return coreSetOwner(native: native, why: why) }
        guard native != owned else {
            if native { ensureEngine(why: "owner again: \(why)") }
            return
        }
        owned = native
        DispatchQueue.main.async { AudioSessionGuard.shared.nativeOwned = native }
        log("owner \(native ? "native" : "webkit") (\(why))")
        if native {
            if appActive { AudioSessionGuard.shared.ensureOurs(reason: "native audio: \(why)") }
            ensureEngine(why: "foreground: \(why)")
        } else {
            if keepBg { log("background keep ends: owner webkit (\(why))") }
            keepBg = false // the backlog stays until the page drains it
            stopBgCheck()
            for s in slots.values { stopSlot(s) }
            teardown()
            deferred = nil
            if captureWanted { state("captureStopped", ["why": "background"]) }
        }
    }

    // MARK: background capture

    /// Capture is live and kept through the background (queue).
    private var keepingCapture: Bool {
        keepBg && owned && captureWanted && engineHasInput && engine != nil
    }

    /// Queue. The page, hidden with a live mic, keeps it running (true; repeated as a
    /// heartbeat), or lets go (false: the backlog is cleared; it has the frames).
    func keepInBackground(_ on: Bool, why: String) -> [String: Any] {
        lastPageCall = Date()
        if on != keepBg {
            keepBg = on
            keepBgSince = on ? Date() : nil
            if on { backlogBuf.resetDropped() } // count only what a kept capture loses
            log("keep capture in the background: \(on) (\(why)) running=\(engine?.isRunning ?? false) input=\(engineHasInput)")
            let d: [String: Any] = ["on": on, "why": why, "running": engine?.isRunning ?? false, "input": engineHasInput,
                                    "appState": appActive ? "active" : appBackground ? "background" : "inactive"]
            DispatchQueue.main.async { NativeEventLog.shared.send("native-bg-keep", d) }
            if on, appBackground, keepingCapture || conversationLive { startBgCheck() }
        }
        backlogBuf.maxSamples = keepBg ? Self.backlogKept : Self.backlogTail
        if !on {
            backlogBuf.clear() // the page has these frames
            stopBgCheck()
        }
        var r = status()
        r["keep"] = keepBg
        return r
    }

    /// Queue: frames kept since the page asked, after seq `after`, about 30 s per call.
    func backlog(after: Int) -> [String: Any] {
        lastPageCall = Date()
        let (entries, more) = backlogBuf.page(after: after, limit: 16000 * 30)
        return ["frames": entries.map { ["seq": $0.seq, "t": $0.t, "n": $0.n, "pcm": $0.pcm.base64EncodedString()] as [String: Any] },
                "more": more, "dropped": backlogBuf.dropped, "keep": keepBg, "capture": captureWanted,
                "running": engine?.isRunning ?? false]
    }

    /// While kept in the background: a line in the log every 30 s (frames still coming), and
    /// the old behavior (WebKit takes the audio, the mic stops) once the page has said nothing
    /// for keepBgMaxQuiet (a page frozen that long; the backlog keeps the last 5 minutes).
    private func startBgCheck() {
        guard bgCheck == nil else { return }
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + 30, repeating: 30)
        t.setEventHandler { [weak self] in
            self?.run("background check") {
                guard let self else { return }
                guard self.appBackground, self.keepBg else { return self.stopBgCheck() }
                let quiet = Date().timeIntervalSince(self.lastPageCall)
                self.log("background capture: running=\(self.engine?.isRunning ?? false) backlog \(self.backlogBuf.entries.count) events, \(self.backlogBuf.samples / 16) ms, dropped \(self.backlogBuf.dropped / 16) ms, page quiet \(Int(quiet)) s")
                if quiet > Self.keepBgMaxQuiet, !self.bgVoiceBusy {
                    DispatchQueue.main.async { NativeEventLog.shared.send("native-bg-keep-expired", ["quietS": Int(quiet)]) }
                    self.setOwner(native: false, why: "background keep expired")
                }
            }
        }
        t.resume()
        bgCheck = t
    }

    private func stopBgCheck() {
        bgCheck?.cancel()
        bgCheck = nil
    }

    // MARK: capture

    func captureStart(_ done: @escaping (Result<[String: Any], NativeAudioError>) -> Void) {
        let s = AVAudioSession.sharedInstance()
        switch s.recordPermission {
        case .denied:
            return done(.failure(NativeAudioError(message: "NotAllowedError: microphone permission denied", code: "EPERM")))
        case .undetermined:
            s.requestRecordPermission { granted in
                self.async("captureStart (permission)") {
                    if granted { self.captureStart(done) } else {
                        done(.failure(NativeAudioError(message: "NotAllowedError: microphone permission denied", code: "EPERM")))
                    }
                }
            }
            return
        default:
            break
        }
        let done = bounded(done) // answered within StartLimit.seconds, whatever the engine waits for
        if !owned {
            // In the background WebKit has the audio (replies keep playing there); the mic
            // waits for the app to come back.
            if appBackground {
                return done(.failure(NativeAudioError(message: "app in background: the mic starts when it is open", code: "EBACKGROUND")))
            }
            setOwner(native: true, why: "capture start")
        }
        if isCore { return coreCaptureStart(done) }
        captureWanted = true
        if engine != nil, engineHasInput { // running, or a restart is due in a moment
            if engine?.isRunning == false && restartWork == nil { restartSame(why: "capture start") }
            return done(.success(captureInfo()))
        }
        startWaiters.append(done)
        rebuild(why: "capture start") // waits for the app to be active if it is not yet
    }

    func captureStop(why: String) {
        guard captureWanted else { return }
        captureWanted = false
        state("captureStopped", ["why": why])
        if isCore {
            procQueue.sync { self.press = nil }
            if lastTurn != nil { lastTurn = Date() }
            // Playback goes on with the output engine; nothing playing: the idle policy.
            return coreEnsure("capture stop")
        }
        // Output only from here (or nothing): a fresh engine that never touches the input, so
        // the mic is really released (no orange dot).
        if slots.values.contains(where: { $0.playing }) { rebuild(why: "capture stop") } else { teardown() }
    }

    private func captureInfo() -> [String: Any] {
        ["sampleRate": 16000, "frameSamples": 512, "input": inputFormatDesc, "voiceProcessing": vpEnabled, "restarts": restarts,
         "core": core.rawValue]
    }

    // MARK: engine

    private func ensureEngine(why: String) {
        let needInput = owned && captureWanted
        let needOutput = owned && slots.values.contains { $0.playing }
        if !needInput && !needOutput { return }
        if let e = engine, e.isRunning, engineHasInput == needInput { return }
        rebuild(why: why)
    }

    private func scheduleRebuild(why: String, after: Double) {
        rebuildWork?.cancel()
        let w = DispatchWorkItem { [weak self] in self?.run("rebuild") { self?.rebuild(why: why) } }
        rebuildWork = w
        queue.asyncAfter(deadline: .now() + after, execute: w)
    }

    /// The engine died with the media services: drop it without touching it.
    private func forgetDeadEngine() {
        engine = nil
        engineHasInput = false
        procQueue.sync { self.converter = nil }
        for s in slots.values {
            if s.playing { s.token += 1 }
            s.node = nil
            s.pitch = nil
            s.connectedFormat = nil
        }
        stopStats()
    }

    /// Fresh engine for what is needed now; players continue from where they were.
    func rebuild(why: String) {
        rebuildWork?.cancel()
        let input = owned && captureWanted
        let output = owned && slots.values.contains { $0.playing }
        if (input || output) && !appActive {
            // Not active yet (back from another app, or a system sheet is up): leave the
            // hardware alone; resumeNow builds it when the app is active. Start waiters wait.
            if deferred == nil { log("waiting for the app to be active: \(why)") }
            deferred = why
            inputWaitSince = nil // the wait starts over once the app is active
            return
        }
        if !input { inputWaitSince = nil }
        let hadEngine = engine != nil
        let t0 = Date()
        for s in slots.values where s.playing { s.startFrame = currentFrame(s) }
        teardown()
        guard input || output else { return finishWaiters(error: owned ? nil : NativeAudioError(message: "audio is with WebKit (app in background)", code: "EBACKGROUND")) }
        deferred = nil
        interruptedSinceBuild = false
        lastStartError = nil
        let e = AVAudioEngine()
        builds += 1
        let tActive = Date()
        do {
            try SessionTrace.run("setActive(true)", who: "legacy.build", ["why": why]) { try AVAudioSession.sharedInstance().setActive(true) }
        } catch {
            lastStartError = "session: \(error.localizedDescription)"
            log("activate failed: \(error.localizedDescription)")
        }
        let activeMs = Int(Date().timeIntervalSince(tActive) * 1000)
        if input && !Self.inputRouteReady() && waitForInput(why) { return }
        let tVP = Date()
        var vpMs = 0
        if input {
            let inNode = e.inputNode
            do {
                try inNode.setVoiceProcessingEnabled(true)
                vpEnabled = true
            } catch {
                vpEnabled = false
                log("voice processing unavailable: \(error.localizedDescription)")
            }
            if vpEnabled, #available(iOS 17.0, *) {
                // Our own playback goes through this engine; never duck anything else.
                inNode.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: false, duckingLevel: .min)
            }
            vpMs = Int(Date().timeIntervalSince(tVP) * 1000)
            let fmt = inNode.outputFormat(forBus: 0)
            guard fmt.sampleRate > 0, fmt.channelCount > 0 else {
                log("no input format (\(fmt))")
                engine = nil
                if waitForInput(why) { return }
                lastStartError = "no microphone input available"
                return finishWaiters(error: NativeAudioError(message: "no microphone input available", code: "ENOINPUT"))
            }
            inputFormatDesc = "\(Int(fmt.sampleRate)) Hz \(fmt.channelCount) ch"
            tapFormat = fmt
            let conv = AVAudioConverter(from: fmt, to: outFormat)
            if fmt.channelCount > 1 { conv?.channelMap = [0] }
            procQueue.sync {
                self.converter = conv
                self.pending.removeAll(keepingCapacity: true)
                self.lastSampleTime = -1
            }
            inNode.installTap(onBus: 0, bufferSize: AVAudioFrameCount(fmt.sampleRate * 0.032), format: fmt) { [weak self] buf, when in
                self?.onInput(buf, when: when)
            }
        }
        _ = e.mainMixerNode // connects the mixer to the output
        for s in slots.values { attach(s, to: e) }
        let tStart = Date()
        if input { procQueue.sync { self.firstBufFrom = (t0, why) } }
        e.prepare()
        do {
            try e.start()
        } catch {
            inputWaitSince = nil
            log("engine start failed (\(why)): \(error.localizedDescription)")
            if input { e.inputNode.removeTap(onBus: 0) }
            engine = nil
            lastStartError = "engine start: \(error.localizedDescription)"
            return finishWaiters(error: NativeAudioError(message: "audio engine did not start: \(error.localizedDescription)", code: "ESTART"))
        }
        engine = e
        engineHasInput = input
        lastBuild = Date()
        restartedSinceBuild = false
        if input {
            buildTiming = ["why": why, "activeMs": activeMs, "vpMs": vpMs, "startMs": Int(Date().timeIntervalSince(tStart) * 1000),
                           "buildMs": Int(Date().timeIntervalSince(t0) * 1000), "inputWaitMs": inputWaitSince.map { Int(tActive.timeIntervalSince($0) * 1000) } ?? 0,
                           "inputs": AVAudioSession.sharedInstance().currentRoute.inputs.map { $0.portType.rawValue }.joined(separator: ",")]
        }
        if let since = inputWaitSince {
            log("input ready after \(Int(Date().timeIntervalSince(since) * 1000)) ms (\(why))")
            inputWaitSince = nil
        }
        observers.append(NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: e, queue: nil) { [weak self, weak e] _ in
            self?.async("configuration change") {
                guard let self, let e, e === self.engine else { return }
                // Starting an engine with voice processing posts one of these itself; an engine
                // that is still running needs nothing. One that stopped (route or format change)
                // is rebuilt, at most once a second.
                if e.isRunning { return }
                // The first one right after a build with voice processing is the engine's own
                // (it stops itself once): restart at once, it is on the mic start's critical
                // path (2026-11-11 simulator: about 100 ms of a 400 ms cold start). Later
                // ones (routes, formats) come in bursts: wait 0.1 s to take one.
                let sinceBuild = Date().timeIntervalSince(self.lastBuild)
                let own = sinceBuild < 1 && !self.restartedSinceBuild
                self.log("configuration change, engine stopped \(Int(sinceBuild * 1000)) ms after the build\(own ? " (its own, restart now)" : "")")
                self.restartWork?.cancel()
                let w = DispatchWorkItem { [weak self] in self?.run("restart") { self?.restartSame(why: "configuration change") } }
                self.restartWork = w
                self.queue.asyncAfter(deadline: .now() + (own ? 0 : 0.1), execute: w)
            }
        })
        for s in slots.values where s.playing { schedule(s) }
        if hadEngine || why.hasPrefix("configuration") || why.hasPrefix("media") || why.hasPrefix("interruption") || why.hasPrefix("page") || why.hasPrefix("resume") {
            restarts += 1
            state("engineRestarted", ["why": why, "restarts": restarts, "input": input])
        }
        log("engine running (\(why)) input=\(input) vp=\(vpEnabled) \(inputFormatDesc)")
        if input {
            startStats()
            state("captureStarted", captureInfo().merging(["why": why, "ms": Int(Date().timeIntervalSince(t0) * 1000)]) { a, _ in a })
            finishWaiters(error: nil)
        } else {
            finishWaiters(error: owned ? nil : NativeAudioError(message: "not owner", code: "EBACKGROUND"))
        }
    }

    /// The session reports an input and the route has one (queue).
    static func inputRouteReady() -> Bool {
        let s = AVAudioSession.sharedInstance()
        return s.isInputAvailable && !s.currentRoute.inputs.isEmpty
    }

    /// A build that needs the mic found no input yet. Retry every 0.25 s for up to
    /// inputWaitMax (start waiters keep waiting; a resume is reported when the build runs).
    /// False once the wait is over: the caller goes on and fails as before.
    private func waitForInput(_ why: String) -> Bool {
        let now = Date()
        if isCore, lapse.tick(ProcessInfo.processInfo.systemUptime, systemOwns: systemOwnsSession && systemSessionActive,
                              appActive: appActive, inputReady: Self.inputRouteReady()) {
            askReclaim(why)
        }
        if inputWaitSince == nil {
            inputWaitSince = now
            log("no microphone input yet (\(why)): waiting up to \(Int(Self.inputWaitMax)) s")
        }
        noteBlocker("input")
        let waited = now.timeIntervalSince(inputWaitSince ?? now)
        guard waited < Self.inputWaitMax else {
            log("still no microphone input after \(Int(waited * 1000)) ms (\(why))")
            let ms = Int(waited * 1000)
            DispatchQueue.main.async { NativeEventLog.shared.send("native-input-wait", ["ok": false, "ms": ms, "why": why]) }
            inputWaitSince = nil
            return false
        }
        rebuildWork?.cancel()
        let w = DispatchWorkItem { [weak self] in
            self?.run("rebuild (input wait)") {
                self?.rebuildWork = nil // done (the core's frame watchdog waits while one is due)
                if self?.isCore == true { self?.coreEnsure(why) } else { self?.rebuild(why: why) }
                self?.reportPendingResume()
            }
        }
        rebuildWork = w
        queue.asyncAfter(deadline: .now() + 0.25, execute: w)
        return true
    }

    /// A resume that waited for the input: say how it ended (audioResumed / audioResumeFailed).
    private func reportPendingResume() {
        guard let reason = pendingResume, inputWaitSince == nil else { return }
        pendingResume = nil
        let running = engine?.isRunning ?? false
        var info: [String: Any] = ["reason": reason, "rebuilt": ["session", "engine", "capture"], "running": running,
                                   "input": engineHasInput, "playing": slots.values.filter { $0.playing }.count, "waited": "input"]
        if engine == nil || (!running && restartWork == nil) {
            info["error"] = lastStartError ?? "engine not running"
            log("resume failed (\(reason)): \(info["error"] ?? "")")
            state("audioResumeFailed", info)
        } else {
            log("resumed (\(reason)) after waiting for the input")
            state("audioResumed", info)
        }
    }

    /// The engine stopped itself (a route or format change; enabling voice processing also
    /// causes one right after the first start). Start the same engine again, keeping the
    /// tap; rebuild only when the input format changed or the start fails.
    private func restartSame(why: String) {
        restartWork = nil
        guard let e = engine else { return rebuild(why: why) }
        if e.isRunning { return }
        // Not active: wait for it, except while capture is kept through the background (a
        // session already recording may restart its own engine; a failure waits as before).
        if !appActive && !(keepingCapture && !interruptedSinceBuild) {
            deferred = why
            return
        }
        let now = Date()
        recentRestarts = recentRestarts.filter { now.timeIntervalSince($0) < 10 } + [now]
        if recentRestarts.count > 6 { // something keeps stopping it: back off
            log("engine keeps stopping; retry in 2 s")
            restartWork?.cancel()
            let w = DispatchWorkItem { [weak self] in
                self?.run("restart (backoff)") { self?.recentRestarts.removeAll(); self?.rebuild(why: why + " (after backoff)") }
            }
            restartWork = w
            queue.asyncAfter(deadline: .now() + 2, execute: w)
            return
        }
        if engineHasInput, let tf = tapFormat {
            let fmt = e.inputNode.outputFormat(forBus: 0)
            if fmt.sampleRate != tf.sampleRate || fmt.channelCount != tf.channelCount {
                return rebuild(why: why + " (input format)")
            }
        }
        e.prepare()
        do {
            try e.start()
        } catch {
            log("restart failed (\(why)): \(error.localizedDescription); rebuilding")
            return rebuild(why: why)
        }
        for s in slots.values where s.playing { schedule(s) }
        restartedSinceBuild = true
        restarts += 1
        state("engineRestarted", ["why": why, "restarts": restarts, "input": engineHasInput, "same": true])
        log("engine restarted (\(why))")
    }

    private func finishWaiters(error: NativeAudioError?) {
        noteBlocker("")
        let w = startWaiters
        startWaiters.removeAll()
        for f in w {
            if let error { f(.failure(error)) } else if engine != nil && engineHasInput { f(.success(captureInfo())) } else {
                f(.failure(NativeAudioError(message: "microphone did not start", code: "ESTART")))
            }
        }
    }

    private func teardown() {
        restartWork?.cancel()
        restartWork = nil
        guard let e = engine else { return }
        engine = nil
        if engineHasInput { e.inputNode.removeTap(onBus: 0) }
        procQueue.sync { self.converter = nil } // a late tap block of the old engine is dropped
        for s in slots.values {
            s.token += 1
            if let n = s.node { n.stop(); e.detach(n) }
            if let p = s.pitch { e.detach(p) }
            s.node = nil
            s.pitch = nil
            s.connectedFormat = nil
        }
        e.stop()
        engineHasInput = false
        stopStats()
    }

    private func interrupted() {
        interruptedSinceBuild = true
        if isCore {
            interruptedAt = Date()
            sessionActive = false
            let d: [String: Any] = ["phase": "began", "running": engine?.isRunning ?? false, "capture": captureWanted,
                                    "playing": slots.values.filter { $0.playing }.count, "appState": appStateName,
                                    "otherAudio": AVAudioSession.sharedInstance().isOtherAudioPlaying]
            DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-interruption", d) }
            startInterruptPoll() // the end may never be announced
        }
        guard engine != nil else { return }
        log("interrupted")
        for s in slots.values where s.playing { s.startFrame = currentFrame(s) }
        state("interrupted")
        // iOS stopped the engine; it is rebuilt when the interruption ends (resume below).
    }

    /// AudioSessionGuard calls this (main thread) when an interruption ends or the app becomes
    /// active while held.
    func resumeAfterInterruption(reason: String) {
        async("interruption ended") { [self] in
            guard owned else { return }
            state("resumed", ["reason": reason])
            interruptedSinceBuild = true
            scheduleResume(reason: "interruption ended: \(reason)")
        }
    }

    /// AudioSessionGuard put our category back after something else changed it (main thread).
    func categoryRestored() {
        async("category restored") { [self] in
            guard owned else { return }
            if isCore { return coreCategoryRestored() }
            // An engine still running with the input it should have, on the same input format,
            // needs nothing (if the switch had stopped it, its configuration change restarts
            // it). It used to be rebuilt every time, one more slow Bluetooth start.
            if let e = engine, e.isRunning, engineHasInput == captureWanted, !engineHasInput || inputFormatUnchanged(e) {
                log("category restored: engine still running, no rebuild")
                return
            }
            scheduleRebuild(why: "configuration change (category restored)", after: 0.2)
        }
    }

    /// The input node still delivers the format the tap was installed for (queue).
    private func inputFormatUnchanged(_ e: AVAudioEngine) -> Bool {
        guard let tf = tapFormat else { return false }
        let f = e.inputNode.outputFormat(forBus: 0)
        return f.sampleRate == tf.sampleRate && f.channelCount == tf.channelCount
    }

    // MARK: capture pipeline

    private func onInput(_ buf: AVAudioPCMBuffer, when: AVAudioTime) {
        procQueue.async { [weak self] in
            guard let self else { return }
            let now = Date()
            if now < self.debugDropUntil { return } // self-test: a mic that delivers nothing
            self.lastTapAt = now
            self.tapsSinceStart += 1
            guard let conv = self.converter else { return }
            // A buffer in a format the tap was not set up for (a configuration change the
            // engine survived): counted, it used to vanish without a trace.
            guard conv.inputFormat == buf.format else { self.formatDrops += 1; return }
            if let p = self.press {
                self.press = nil
                let ms = Int(now.timeIntervalSince(p.at) * 1000)
                self.queue.async { self.pressDone(ms: ms, path: p.path) }
            }
            if let (t0, why) = self.firstBufFrom {
                self.firstBufFrom = nil
                let ms = Int(Date().timeIntervalSince(t0) * 1000)
                self.queue.async { self.firstBuffer(ms: ms, why: why) }
            }
            // A jump in the input timeline means audio iOS did not deliver.
            if when.isSampleTimeValid {
                if self.lastSampleTime >= 0 {
                    let gap = when.sampleTime - self.lastSampleTime
                    if gap > AVAudioFramePosition(buf.frameLength / 2) {
                        let ms = Double(gap) / buf.format.sampleRate * 1000
                        self.queue.async { self.statGaps += 1; self.statGapMs += ms }
                    }
                }
                self.lastSampleTime = when.sampleTime + AVAudioFramePosition(buf.frameLength)
            }
            let cap = AVAudioFrameCount(Double(buf.frameLength) * 16000 / buf.format.sampleRate) + 64
            guard let out = AVAudioPCMBuffer(pcmFormat: self.outFormat, frameCapacity: cap) else { return }
            var fed = false
            var err: NSError?
            conv.convert(to: out, error: &err) { _, status in
                if fed { status.pointee = .noDataNow; return nil }
                fed = true
                status.pointee = .haveData
                return buf
            }
            if err != nil || out.frameLength == 0 { return }
            if let ch = out.floatChannelData?[0] {
                let n = Int(out.frameLength)
                if now < self.debugZeroUntil { for i in 0..<n { ch[i] = 0 } } // self-test: a deaf mic
                // Digital silence check: any sample that is not zero in 16 bits is sound.
                var loud = self.debugAssumeSound && now >= self.debugZeroUntil
                if !loud { for i in 0..<n where abs(ch[i]) >= NativeAudio.oneStep { loud = true; break } }
                if loud { self.lastNonZeroUp = ProcessInfo.processInfo.systemUptime }
                self.bufsSeen += 1
                if !loud { self.zeroBufsSeen += 1 }
                // Never record silence from a lost headset mic, never the phone's mic while a
                // headset is in use (V-068): held back until the headset mic sounds.
                if self.holdDeaf && loud && !self.holdPhoneMic { self.holdDeaf = false }
                if self.holdDeaf || self.holdPhoneMic {
                    self.pending.removeAll(keepingCapacity: true)
                    return
                }
                if loud && self.soundSignal {
                    self.soundSignal = false
                    self.queue.async { self.headsetMicSounds() } // before this buffer's frames
                }
                self.pending.append(contentsOf: UnsafeBufferPointer(start: ch, count: n))
            }
            let whole = (self.pending.count / 512) * 512
            guard whole > 0 else { return }
            var i16 = [Int16](repeating: 0, count: whole)
            for i in 0..<whole {
                let v = max(-1, min(1, self.pending[i]))
                i16[i] = Int16(v * 32767)
            }
            self.pending.removeFirst(whole)
            // The Omi pendant's microphone is the talk mic and its frames arrive: the phone's (or
            // the headset's) are not passed on. The engine keeps running as it was (one audio
            // owner: no session or engine change for the pendant).
            if self.pendantTakes { return }
            let data = i16.withUnsafeBufferPointer { Data(buffer: $0) }
            self.seq += 1
            self.deliver(data, whole: whole, seq: self.seq, pendant: false)
        }
    }

    // MARK: the Omi pendant's microphone (OmiPendant.swift, 2026-11-21)

    /// procQueue: the talk mic setting says Pendant and a pendant is linked (OmiPendant).
    private var pendantWanted = false
    /// procQueue: decoded pendant samples not yet a whole 512-sample frame.
    private var pendantPending: [Int16] = []
    /// procQueue: when pendant audio last arrived (uptime s; 0 none since it went away).
    private var pendantLastUp = 0.0
    private var pendantFramesTotal = 0
    /// The pendant's audio counts as live this long after its last frame (it streams every 20 ms).
    static let pendantFreshS = 0.4

    /// procQueue: the pendant's frames replace the phone's now.
    private var pendantTakes: Bool {
        pendantWanted && pendantLastUp > 0 && ProcessInfo.processInfo.systemUptime - pendantLastUp < NativeAudio.pendantFreshS
    }

    /// Any thread: the pendant is the talk mic and its audio arrives (a press records from it).
    var pendantLive: Bool { procQueue.sync { pendantTakes } }

    /// Any thread (OmiPendant): Pendant chosen and a pendant linked, or not (emptied).
    func setPendant(wanted: Bool) {
        procQueue.async {
            self.pendantWanted = wanted
            if !wanted { self.pendantPending = []; self.pendantLastUp = 0 }
        }
    }

    /// Any thread (OmiPendant): the pendant's link went away; the phone's frames go on at once.
    func pendantGone() {
        procQueue.async { self.pendantPending = []; self.pendantLastUp = 0 }
    }

    /// Any thread (OmiPendant): decoded pendant audio, 16 kHz mono Int16. It goes where the
    /// phone's frames go (the page while it listens, a press's recording, the pre-roll ring), in
    /// the same 512-sample frames and the same sequence, while the pendant is the talk mic.
    func pendantPCM(_ samples: [Int16]) {
        procQueue.async { [weak self] in
            guard let self, self.pendantWanted, !samples.isEmpty else { return }
            self.pendantLastUp = ProcessInfo.processInfo.systemUptime
            self.pendantPending.append(contentsOf: samples)
            let whole = (self.pendantPending.count / 512) * 512
            guard whole > 0 else { return }
            let data = self.pendantPending.withUnsafeBufferPointer { Data(buffer: UnsafeBufferPointer(rebasing: $0[0..<whole])) }
            self.pendantPending.removeFirst(whole)
            self.pendantFramesTotal += whole / 512
            self.seq += 1
            self.deliver(data, whole: whole, seq: self.seq, pendant: true)
        }
    }

    /// procQueue: one frame (16 kHz Int16, `whole` samples) to the pre-roll, the press sinks and,
    /// while the page captures, the page and the backlog.
    private func deliver(_ data: Data, whole: Int, seq: Int, pendant: Bool) {
            if self.inflight > 30 { // about 3 s behind: drop rather than pile up
                self.queue.async { self.statDrops += whole / 512 }
                return
            }
            self.inflight += 1
            let t = Date().timeIntervalSince1970 * 1000
            self.queue.async {
                self.procQueue.async { self.inflight -= 1 }
                // The pendant needs no input of ours, only the mic not muted.
                guard pendant ? !self.sessionMuted : self.engineHasInput else { return }
                if self.preRoll.maxSamples > 0 { self.preRoll.append(.init(seq: seq, t: t, n: whole, pcm: data)) } // RAM, 2.0 s, overwritten
                // A press's recording (PTTCapture's sink) takes the frames whether or not the page
                // listens: the always-on mic's press. No sink, no press: nothing is taken.
                for f in self.frameSinks.values { f(data, seq, t) }
                // The page and the backlog only while the page's own capture is on (a listening
                // mode he chose, a hold): the always-on mic alone sends nothing anywhere.
                guard self.captureWanted else { return }
                self.statEvents += 1
                self.statFrames += whole / 512
                self.statFramesTotal += whole / 512
                self.backlogBuf.append(.init(seq: seq, t: t, n: whole, pcm: data)) // 3 s, or 5 min while kept
                self.send("frames", ["seq": seq, "t": t, "n": whole, "pcm": data.base64EncodedString()])
            }
    }

    /// Queue: the first audio of a build with input arrived. One event per build, straight
    /// to the bridge (native-capture-timing), so mic start time can be measured on the phone.
    private func firstBuffer(ms: Int, why: String) {
        var d = buildTiming
        d["firstBufMs"] = ms
        d["why"] = why
        d["appState"] = appActive ? "active" : appBackground ? "background" : "inactive"
        log("first audio \(ms) ms after the build began (\(why)): \(d)")
        DispatchQueue.main.async { NativeEventLog.shared.send("native-capture-timing", d) }
    }

    private func startStats() {
        statsTimer?.cancel()
        statSince = Date()
        statFrames = 0; statEvents = 0; statDrops = 0; statGaps = 0; statGapMs = 0
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + 10, repeating: 10)
        t.setEventHandler { [weak self] in self?.reportStats() }
        t.resume()
        statsTimer = t
    }

    private func stopStats() {
        if statsTimer != nil { reportStats() }
        statsTimer?.cancel()
        statsTimer = nil
    }

    private func reportStats() {
        let sec = max(0.001, Date().timeIntervalSince(statSince))
        send("stats", ["sec": (sec * 10).rounded() / 10, "frames": statFrames, "fps": (Double(statFrames) / sec * 10).rounded() / 10,
                        "events": statEvents, "drops": statDrops, "gaps": statGaps, "gapMs": Int(statGapMs),
                        "restarts": restarts, "vp": vpEnabled, "input": inputFormatDesc,
                        "core": core.rawValue, "builds": builds, "rebuilds": coreRebuilds,
                        "category": AVAudioSession.sharedInstance().category.rawValue.replacingOccurrences(of: "AVAudioSessionCategory", with: ""),
                        "mode": AVAudioSession.sharedInstance().mode.rawValue.replacingOccurrences(of: "AVAudioSessionMode", with: ""),
                        "categoryRestores": AudioSessionGuard.shared.nativeRestores])
        statSince = Date()
        statFrames = 0; statEvents = 0; statDrops = 0; statGaps = 0; statGapMs = 0
    }

    // MARK: playback

    static func decode(_ data: Data) throws -> AVAudioPCMBuffer {
        let ext: String
        if data.starts(with: Array("RIFF".utf8)) { ext = "wav" } else if data.starts(with: Array("OggS".utf8)) { ext = "ogg" } else if data.count > 8, data[4...7].elementsEqual(Array("ftyp".utf8)) { ext = "m4a" } else { ext = "mp3" }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("agentaudio-\(UUID().uuidString).\(ext)")
        try data.write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        let file = try AVAudioFile(forReading: url)
        guard let buf = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)) else {
            throw NativeAudioError(message: "no buffer", code: "EDECODE")
        }
        try file.read(into: buf)
        return buf
    }

    /// Queue: a clip is still loaded (BgVoice resumes the page's clip from its buffer).
    func hasBuffer(_ key: String) -> Bool { buffers[key] != nil }

    func store(key: String, buffer: AVAudioPCMBuffer) {
        if buffers[key] == nil {
            bufferOrder.append(key)
            bufferBytes += Int(buffer.frameLength) * Int(buffer.format.channelCount) * 4
        }
        buffers[key] = buffer
        // Keep the newest clips under about 96 MB and 24 entries; never one a player uses.
        let inUse = Set(slots.values.map { $0.key })
        for old in bufferOrder where bufferBytes > 96_000_000 || bufferOrder.count > 24 {
            guard old != key, !inUse.contains(old) else { continue }
            bufferOrder.removeAll { $0 == old }
            if let b = buffers.removeValue(forKey: old) { bufferBytes -= Int(b.frameLength) * Int(b.format.channelCount) * 4 }
        }
    }

    func play(id: String, key: String, at: Double, rate: Float, volume: Float, loop: Bool) -> Result<[String: Any], NativeAudioError> {
        guard owned else { return .failure(NativeAudioError(message: "audio is with WebKit (app in background)", code: "EBACKGROUND")) }
        guard let buf = buffers[key] else { return .failure(NativeAudioError(message: "not loaded", code: "EMISSING")) }
        let s: Slot
        if let old = slots[id] {
            s = old
            if s.key != key || s.buffer !== buf {
                s.key = key
                s.buffer = buf
            }
        } else {
            s = Slot(id: id, key: key, buffer: buf)
            slots[id] = s
        }
        s.rate = rate
        s.volume = volume
        s.loop = loop
        s.startFrame = AVAudioFramePosition(max(0, at) * buf.format.sampleRate)
        s.playing = true
        if isCore {
            lastActivity = Date()
            if lastTurn != nil { lastTurn = Date() } // a reply extends a live conversation; it never starts one
        }
        if isCore, !SpeakerGuard.shared.allows("voicecore:\(id)") {
            // The headset went away (not by his choice): never start a sound on the speaker
            // (SpeakerGate.swift; no expiry since 2026-11-30). The page holds (audioRouteLost) and
            // keeps it unheard; his choice (routeOK) or the headset coming back lets it play.
            s.playing = false
            log("play held: the headset went away \(Int(Date().timeIntervalSince1970 - SpeakerGuard.shared.heldAt)) s ago, output is the speaker")
            emitRouteLost(reason: "play on the speaker after the headset left", prev: lastHeadsetDesc, now: Self.routeName(AVAudioSession.sharedInstance().currentRoute))
            send("player", ["id": id, "type": "held", "reason": "headset"])
            return .success(["duration": s.duration, "held": true])
        }
        if isCore, engine?.isRunning != true {
            // Nothing running: the engine for what is wanted now (output only with the mic
            // off) starts and schedules every playing slot, this one included.
            coreEnsure("play")
            if engine?.isRunning != true && deferred == nil && inputWaitSince == nil {
                s.playing = false
                return .failure(NativeAudioError(message: "audio engine did not start", code: "ESTART"))
            }
        } else if let e = engine, e.isRunning {
            attach(s, to: e)
            schedule(s)
        } else if let e = engine {
            // Stopped for a moment (a configuration change): it is restarted shortly and
            // restartSame schedules every playing slot.
            attach(s, to: e)
            if restartWork == nil { restartSame(why: "play") }
        } else {
            rebuild(why: "play")
            // Waiting for the app to be active (back from another app): it starts then.
            if engine?.isRunning != true && deferred == nil && inputWaitSince == nil {
                s.playing = false
                return .failure(NativeAudioError(message: "audio engine did not start", code: "ESTART"))
            }
        }
        send("player", ["id": id, "type": "started", "duration": s.duration, "deferred": deferred != nil || inputWaitSince != nil])
        // Speech players only (the invariant check). Heard once its frames render (the render beat,
        // VoiceCore); the legacy engine has no beat: heard as it starts.
        SpeechOwner.shared.slot(id, on: true, heard: !isCore)
        return .success(["duration": s.duration])
    }

    private func attach(_ s: Slot, to e: AVAudioEngine) {
        if s.node != nil, s.connectedFormat == s.buffer.format { return }
        if let n = s.node { n.stop(); e.detach(n) }
        if let p = s.pitch { e.detach(p) }
        let n = AVAudioPlayerNode()
        let p = AVAudioUnitTimePitch()
        e.attach(n)
        e.attach(p)
        e.connect(n, to: p, format: s.buffer.format)
        e.connect(p, to: e.mainMixerNode, format: s.buffer.format)
        s.node = n
        s.pitch = p
        s.connectedFormat = s.buffer.format
    }

    private func schedule(_ s: Slot) {
        // A slot with no node on this engine (its first play restarted the paused current
        // engine: no switch, so coreSwitch attached nothing) gets one now. Without it the slot
        // counted as playing, rendered 0 frames and never ended, and the silent-mic guard took
        // the mic's zeros for our own playback (2026-11-12, LESSONS).
        if let e = engine, s.node == nil || s.connectedFormat != s.buffer.format { attach(s, to: e) }
        guard let n = s.node, let e = engine, e.isRunning else { return }
        s.token += 1
        let tok = s.token
        n.stop()
        s.pitch?.rate = max(1.0 / 32, min(32, s.rate))
        n.volume = s.volume
        let total = s.frames
        let from = s.loop ? (s.startFrame % max(1, total)) : max(0, min(s.startFrame, total))
        let ended: (AVAudioPlayerNodeCompletionCallbackType) -> Void = { [weak self, weak s] _ in
            self?.queue.async {
                guard let self, let s, s.token == tok, s.playing else { return }
                s.playing = false
                SpeechOwner.shared.rendered(s.id) // played back to its end (a clip shorter than a render beat)
                SpeechOwner.shared.slot(s.id, on: false)
                s.startFrame = s.frames
                if self.isCore, self.lastTurn != nil { self.lastTurn = Date() }
                self.send("player", ["id": s.id, "type": "ended"])
                if let d = self.clipDone.removeValue(forKey: s.id) { DispatchQueue.main.async { d(true) } }
                self.idleSoon()
            }
        }
        if s.loop {
            if from > 0, let head = Self.slice(s.buffer, from: from) { n.scheduleBuffer(head, at: nil, options: []) }
            n.scheduleBuffer(s.buffer, at: nil, options: [.loops])
        } else if from >= total {
            n.scheduleBuffer(Self.silence(s.buffer.format), at: nil, options: [], completionCallbackType: .dataPlayedBack, completionHandler: ended)
        } else if let part = from == 0 ? s.buffer : Self.slice(s.buffer, from: from) {
            n.scheduleBuffer(part, at: nil, options: [], completionCallbackType: .dataPlayedBack, completionHandler: ended)
        }
        s.startFrame = from
        n.play() // speaker-gate: exempt (schedule: only slots NativeAudio.play let start, gated there)
        if isCore { startRenderBeat() }
    }

    static func slice(_ b: AVAudioPCMBuffer, from: AVAudioFramePosition) -> AVAudioPCMBuffer? {
        let n = AVAudioFrameCount(max(0, AVAudioFramePosition(b.frameLength) - from))
        guard n > 0, let out = AVAudioPCMBuffer(pcmFormat: b.format, frameCapacity: n), let src = b.floatChannelData, let dst = out.floatChannelData else { return nil }
        for c in 0..<Int(b.format.channelCount) {
            dst[c].update(from: src[c].advanced(by: Int(from)), count: Int(n))
        }
        out.frameLength = n
        return out
    }

    static func silence(_ f: AVAudioFormat) -> AVAudioPCMBuffer {
        let b = AVAudioPCMBuffer(pcmFormat: f, frameCapacity: 1)!
        b.frameLength = 1
        return b
    }

    /// Position in the buffer, in frames.
    private func currentFrame(_ s: Slot) -> AVAudioFramePosition {
        guard s.playing, let n = s.node, let t = n.lastRenderTime, t.isSampleTimeValid || t.isHostTimeValid,
              let pt = n.playerTime(forNodeTime: t) else { return s.startFrame }
        let pos = s.startFrame + max(0, pt.sampleTime)
        return s.loop ? pos % max(1, s.frames) : min(pos, s.frames)
    }

    func pause(id: String) -> [String: Any] {
        guard let s = slots[id] else { return ["time": 0] }
        if s.playing {
            s.startFrame = currentFrame(s)
            s.playing = false
            s.token += 1
            s.node?.stop()
            SpeechOwner.shared.slot(id, on: false)
            idleSoon()
        }
        return ["time": Double(s.startFrame) / s.buffer.format.sampleRate]
    }

    /// A Bluetooth button's Stop speaking (ButtonLink.swift), also with the page frozen: every
    /// clip playing here pauses where it is; the page, once it runs, stops its own queue.
    /// done (on the queue, after the pause): how many were playing. Also a recording starting
    /// (VoiceBarge, ActionTalk.swift): his turn, every voice stops at once.
    func pauseAllPlayers(why: String, done: ((Int) -> Void)? = nil) {
        queue.async {
            let ids = self.slots.values.filter { $0.playing }.map { $0.id }
            for id in ids { _ = self.pause(id: id) }
            if !ids.isEmpty { self.log("paused \(ids.count) for \(why)") }
            done?(ids.count)
        }
    }

    func seek(id: String, to time: Double) -> [String: Any] {
        guard let s = slots[id] else { return ["time": 0] }
        s.startFrame = AVAudioFramePosition(max(0, time) * s.buffer.format.sampleRate)
        if s.playing { schedule(s) }
        return ["time": Double(s.startFrame) / s.buffer.format.sampleRate]
    }

    func setRate(id: String, rate: Float) {
        guard let s = slots[id] else { return }
        s.rate = rate
        s.pitch?.rate = max(1.0 / 32, min(32, rate))
    }

    func setVolume(id: String, volume: Float) {
        guard let s = slots[id] else { return }
        s.volume = volume
        s.node?.volume = volume
    }

    func stop(id: String) {
        guard let s = slots.removeValue(forKey: id) else { return }
        stopSlot(s)
        if let e = engine {
            if let n = s.node { e.detach(n) }
            if let p = s.pitch { e.detach(p) }
        }
        idleSoon()
    }

    private func stopSlot(_ s: Slot) {
        if s.playing { s.startFrame = currentFrame(s); SpeechOwner.shared.slot(s.id, on: false) }
        s.playing = false
        s.token += 1
        s.node?.stop()
    }

    func positionInfo(id: String) -> [String: Any] {
        guard let s = slots[id] else { return ["time": 0, "playing": false] }
        return ["time": Double(currentFrame(s)) / s.buffer.format.sampleRate, "duration": s.duration, "playing": s.playing]
    }

    /// With no capture and nothing playing, stop the engine after a while (battery).
    private func idleSoon() {
        idleWork?.cancel()
        let w = DispatchWorkItem { [weak self] in
            guard let self, !self.captureWanted, !self.slots.values.contains(where: { $0.playing }) else { return }
            if self.isCore {
                // The output engine stops (kept, not torn down); the duplex one already is.
                // Holding the headset link: it keeps rendering silence instead.
                self.run("idle pause") {
                    if self.holdWanted { _ = self.coreHold("idle") ; return }
                    if let o = self.outEngine, o === self.engine, o.isRunning { o.pause() }
                }
                return
            }
            self.run("idle teardown") { self.teardown() }
        }
        idleWork = w
        queue.asyncAfter(deadline: .now() + 20, execute: w)
    }

    func status() -> [String: Any] {
        let s = AVAudioSession.sharedInstance()
        return ["owned": owned, "capture": captureWanted, "running": engine?.isRunning ?? false, "input": engineHasInput,
                "appActive": appActive, "deferred": deferred ?? "", "keep": keepBg, "backlog": backlogBuf.entries.count,
                "waitingForInput": inputWaitSince != nil, "frames": statFramesTotal,
                "vp": vpEnabled, "restarts": restarts, "category": s.category.rawValue, "mode": s.mode.rawValue,
                "inputs": s.currentRoute.inputs.map { $0.portType.rawValue }, "outputs": s.currentRoute.outputs.map { $0.portType.rawValue },
                "core": core.rawValue, "idle": idlePolicy.rawValue, "headset": AudioSessionGuard.shared.profile.rawValue,
                "headsetActive": AudioSessionGuard.shared.activeProfile.rawValue,
                "builds": builds, "rebuilds": coreRebuilds, "coreRestarts": coreRestarts, "lastRebuild": lastRebuildReason,
                "engine": engine == nil ? "none" : engine === duplex ? "duplex" : engine === outEngine ? "output" : "legacy",
                "duplexStarts": duplexStarts, "lastPress": lastPress, "formatDrops": procQueue.sync { formatDrops },
                "configChanges": configChanges, "stallStep": stallStep, "externalCapture": externalCapture, "systemSession": systemOwnsSession,
                "hold": holdMinutes, "holding": holding, "guard": routeGuard, "routeHeld": SpeakerGuard.shared.holding, "speakerAccepted": SpeakerGuard.shared.accepted, "sessionActive": sessionActive, "activations": activations, "live": conversationLive, "liveMinutes": liveMinutes,
                "typing": typingNow, "typingMode": typingMode.rawValue, "typingCycles": typingCycles, "builtEngines": builds,
                "silentGuard": silentGuard, "silentStep": silent.step.rawValue, "phoneMic": false,
                "micOutage": silent.outage, "micRoute": routeChoice.name, "micRetries": silent.retries, "heldStarts": soundWaiters.count,
                "interrupted": interruptedAt != nil,
                "standby": standbyWanted, "standbyInput": standbyInput, "standbySession": "\(AudioSessionGuard.shared.standby)",
                "duplexStandby": duplexStandby, "standbyStarts": standbyStarts, "preRollMs": preRoll.maxSamples / 16,
                "preRollHeldMs": preRoll.samples / 16,
                "oneOwner": isCore, "lock": AudioSessionGuard.shared.lock.rawValue, "role": AudioSessionGuard.shared.role.rawValue,
                "shape": "\(AudioSessionGuard.shared.wanted)", "shapeNow": "\(AudioSessionGuard.current())", "duplexVP": duplexVP,
                "sessionMuted": sessionMuted, "sessionChanges": AudioSessionGuard.shared.ledger.changes,
                "configUnexpected": AudioSessionGuard.shared.ledger.unexpected, "audioArmed": AudioSessionGuard.shared.ledger.armed,
                "engineRebuilds": AudioSessionGuard.shared.ledger.rebuilds, "rebuildsUnexpected": AudioSessionGuard.shared.ledger.rebuildsUnexpected,
                "configReasons": AudioSessionGuard.shared.ledger.reasons, "engineBuilds": builds,
                "pendant": procQueue.sync { pendantTakes }, "pendantWanted": procQueue.sync { pendantWanted },
                "pendantFrames": procQueue.sync { pendantFramesTotal },
                "inputAgeMs": procQueue.sync { lastTapAt == .distantPast ? -1 : Int(Date().timeIntervalSince(lastTapAt) * 1000) },
                "lastTurnAgoS": lastTurn.map { Int(Date().timeIntervalSince($0)) } ?? -1]
    }

    private var appStateName: String { appActive ? "active" : appBackground ? "background" : "inactive" }

    // MARK: VoiceCore

    /// The page's switches (see the plugin's configure). Queue only.
    func configure(core c: String?, idle: String?, headset: String?, hold: Int? = nil, guardOn: Bool? = nil, live: Int? = nil,
                   typing t: String? = nil) -> [String: Any] {
        var changed: [String] = []
        if let m = t.flatMap(TypingMode.init(rawValue:)), m != typingMode {
            typingMode = m
            UserDefaults.standard.set(m.rawValue, forKey: Self.typingKey)
            changed.append("typing")
            if m == .off && typingNow { typingEnds("typing switch off") }
        }
        if let l = live, l >= 0, l != liveMinutes {
            liveMinutes = l
            UserDefaults.standard.set(l, forKey: Self.liveKey)
            changed.append("live")
            if isCore { updateLive("live minutes \(l)") ; coreEnsure("live minutes") }
        }
        if let h = hold, h != holdMinutes {
            holdMinutes = h
            UserDefaults.standard.set(h, forKey: Self.holdKey)
            changed.append("hold")
        }
        if let g = guardOn, g != routeGuard {
            routeGuard = g
            UserDefaults.standard.set(g, forKey: Self.guardKey)
            changed.append("guard")
        }
        if let i = idle.flatMap(IdlePolicy.init(rawValue:)), i != idlePolicy {
            idlePolicy = i
            UserDefaults.standard.set(i.rawValue, forKey: Self.idleKey)
            changed.append("idle")
            // Idle now: apply the new policy to the quiet duplex engine.
            if isCore, !captureWanted, let d = duplex, !d.isRunning, i == .release { coreDestroyDuplex("idle policy release") }
        }
        if let n = c.flatMap(Core.init(rawValue:)), n != core {
            // Let go of everything the other core built; build what is wanted the new way.
            for s in slots.values where s.playing { s.startFrame = currentFrame(s) }
            if isCore { coreForgetAll(stop: true) } else { teardown() }
            core = n
            UserDefaults.standard.set(n.rawValue, forKey: Self.coreKey)
            changed.append("core")
            AudioSessionGuard.shared.configure(reason: "core \(n.rawValue)") // legacy is always hfp
        }
        if let h = headset.flatMap(AudioSessionGuard.Profile.init(rawValue:)), h != AudioSessionGuard.shared.profile {
            AudioSessionGuard.shared.setProfile(h)
            changed.append("headset")
            // Voice processing on or off is part of the engine: the one rebuild with a reason.
            if isCore, duplex != nil { coreRebuild("headset mode \(h.rawValue)") }
        }
        if changed.contains("hold"), isCore, !captureWanted, !slots.values.contains(where: { $0.playing }) {
            if !coreHold("hold switch"), let o = outEngine, o === engine, o.isRunning, owned { o.pause() }
        }
        if changed.contains("core"), owned {
            if isCore { coreEnsure("core switch") } else { ensureEngine(why: "core switch") }
        }
        let g = AudioSessionGuard.shared
        let d: [String: Any] = ["core": core.rawValue, "idle": idlePolicy.rawValue, "headset": g.profile.rawValue,
                                "headsetActive": g.activeProfile.rawValue, "echoCancelAvailable": g.echoCancelAvailable,
                                "hold": holdMinutes, "guard": routeGuard, "live": liveMinutes, "typing": typingMode.rawValue,
                                "changed": changed.joined(separator: ",")]
        log("configure \(d)")
        // A page attaches (load or reload): say the conversation state now, not only on a
        // change, so a reloaded page knows a conversation is live (2026-11-11, background audio).
        if isCore { state("conversation", ["live": conversationLive, "why": "attach", "minutes": liveMinutes]) }
        if !changed.isEmpty || !configLogged {
            configLogged = true
            DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-config", d) }
        }
        return d
    }
    private var configLogged = false

    /// Native consumers of the capture (on-phone transcription): frames as the page gets them
    /// (16 kHz mono Int16 little-endian, 512-sample multiples, seq, t ms since 1970), called on
    /// the engine queue only while capture is wanted. Keep it quick (copy and hand off).
    /// Returns a token for removeFrameSink. Any thread.
    /// replayFromT (ms since 1970): first the pre-roll's frames from then on (the own mic's press),
    /// then live frames after the last of them, so nothing is doubled or skipped.
    @discardableResult
    func addFrameSink(replayFromT: Double? = nil, _ f: @escaping (_ pcm16: Data, _ seq: Int, _ t: Double) -> Void) -> Int {
        opLock.lock()
        frameSinkSeq += 1
        let token = frameSinkSeq
        opLock.unlock()
        queue.async {
            guard let from = replayFromT else { self.frameSinks[token] = f; return }
            var last = -1
            var n = 0
            for e in self.preRoll.entries where e.t >= from {
                f(e.pcm, e.seq, e.t)
                last = e.seq
                n += e.n
            }
            self.frameSinks[token] = last < 0 ? f : { pcm, seq, t in if PreRoll.takesLive(seq: seq, after: last) { f(pcm, seq, t) } }
            let d: [String: Any] = ["ms": n / 16, "held": self.preRoll.samples / 16, "armed": self.preRoll.maxSamples > 0]
            DispatchQueue.main.async { NativeEventLog.shared.send("ownmic-preroll", d) }
        }
        return token
    }

    /// Queue: the pre-roll ring (ms; 0 off and emptied). OwnMicLink sets it (StandbyPlan.ringMs).
    func setPreRoll(ms: Int) {
        preRoll.maxSamples = max(0, ms) * 16
        if ms <= 0 { preRoll.clear() }
    }

    func removeFrameSink(_ token: Int) {
        async("frame sink off") { [self] in
            frameSinks.removeValue(forKey: token)
            if lockRebuildWaiting && !pressOpenNow { coreEnsure("press over (lock change waited)") }
        }
    }

    /// Queue (OwnMicLink): the always-on mic on or off, with which input. The input starts only
    /// with the app in front; bgTry: one attempt in the background (an interruption ended with
    /// shouldResume; a mixable session may reactivate there, the input start may be refused).
    /// Returns status().
    @discardableResult
    func setStandby(_ on: Bool, input: AudioSessionGuard.Standby, why: String, bgTry: Bool = false) -> [String: Any] {
        let was = (standbyWanted, standbyChoice)
        standbyWanted = on
        standbyChoice = input == .off ? .phone : input
        if was != (standbyWanted, standbyChoice) {
            log("always-on mic \(on ? "wanted" : "not wanted") (\(standbyChoice), \(why))")
        }
        guard isCore else { return status() }
        if on && appActive && !owned {
            owned = true // one audio owner (build 18): armed in front, native has the audio from now on
            DispatchQueue.main.async { AudioSessionGuard.shared.nativeOwned = true }
        }
        if on && bgTry && !appActive {
            standbyBgTry = true
            if interruptedAt != nil && !systemOwnsSession {
                do {
                    try SessionTrace.run("setActive(true)", who: "voicecore.standby", ["why": why]) { try AVAudioSession.sharedInstance().setActive(true) }
                    sessionActive = true
                    activations += 1
                    interruptedAt = nil
                    interruptedSinceBuild = false
                    interruptRefusals = 0
                    stopInterruptPoll()
                } catch {
                    log("always-on mic: the session was not given back in the background: \(error.localizedDescription)")
                }
            }
        }
        let before = duplexStarts
        coreEnsure("always-on mic \(on ? "on" : "off"): \(why)")
        if duplexStarts > before && standbyInput { standbyStarts += 1 }
        standbyBgTry = false
        return status()
    }

    /// In front only: the one configuration in place (nothing happens when it is), and the duplex
    /// engine built with the voice processing the audio lock has. The page's listening and the
    /// always-on mic share both (build 18): no hand-off between them, so nothing changes at a press,
    /// a release, Mic off, typing or a reply. A lock picked in Settings rebuilds the engine once,
    /// never inside a press (it waits for the press to end). Queue.
    private func coreShape(_ why: String) {
        let g = AudioSessionGuard.shared
        let want = g.wanted
        let differs = AudioSessionGuard.current() != want
        let vpDiffers = duplex != nil && duplexVP != want.voiceProcessing
        guard differs || vpDiffers else { return g.configure(reason: why) } // in place: only the ledger's arming
        if pressOpenNow {
            if !lockRebuildWaiting { log("audio setup change during a press: it waits for the press to end (\(why))") }
            lockRebuildWaiting = true
            return
        }
        lockRebuildWaiting = false
        if differs {
            // The careful switch (forum 853278: with playback stopped and the session inactive first an
            // A2DP/HFP change took about 87 ms; with a unit still playing, 20 to 36 s of blocked calls).
            // Only ever for a deliberate change: unmute, a lock, a setting, the return after a fallback.
            for sl in slots.values where sl.playing { sl.startFrame = currentFrame(sl); sl.token += 1; sl.node?.stop() }
            if let d = duplex, d.isRunning { d.stop() }
            if let o = outEngine, o.isRunning { o.stop() }
            if sessionActive && !systemOwnsSession {
                do {
                    try SessionTrace.run("setActive(false)", who: "voicecore.shape", ["why": why]) {
                        try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
                    }
                } catch {
                    log("audio setup change: deactivate failed: \(error.localizedDescription)")
                }
                sessionActive = false
            }
            g.configure(reason: why)
        }
        if duplex != nil, duplexVP != want.voiceProcessing {
            coreDestroyDuplex("lock: voice processing \(want.voiceProcessing ? "on" : "off") (\(why))")
        }
        // coreEnsure goes on: the session activated again, the engine started, playing clips rescheduled.
    }
    private var lockRebuildWaiting = false
    /// A press records now (the page's hold or a native press's frame sink). Queue.
    private var pressOpenNow: Bool { !frameSinks.isEmpty || (captureWanted && procQueue.sync { press != nil }) }

    // MARK: mute (build 18): the mic stops entirely, speech is silenced, the headset is let go once

    /// Queue (OwnMicLink.setMuted). Muted: every voice stops, the duplex engine goes (the orange dot
    /// out), the session is deactivated once (iOS hands the headset back to other apps' audio; AirPods
    /// return to A2DP) and set to the plain playback session (so a sound that may still play while
    /// muted, as received, never takes the headset into HFP again). Unmuted in front: the lock's
    /// configuration, and the always-on mic builds again (OwnMicLink starts it). In the background:
    /// at the next return to the app (Apple forbids a mic start there).
    func setSessionMuted(_ m: Bool, why: String) {
        guard isCore, m != sessionMuted else { return }
        sessionMuted = m
        let g = AudioSessionGuard.shared
        g.muted = m
        if m {
            for sl in slots.values where sl.playing { stopSlot(sl); send("player", ["id": sl.id, "type": "ended", "muted": true]) }
            for (id, done) in clipDone { DispatchQueue.main.async { done(false) }; slots[id].map { stopSlot($0) } }
            clipDone.removeAll()
            if captureWanted { captureWanted = false; state("captureStopped", ["why": "muted"]) }
            coreDestroyDuplex("mute")
            if let o = outEngine { coreQuiet(o, why: "mute", hard: true) }
            if let o = outEngine, engine === o { coreDetachSlots(from: o); engine = nil; engineHasInput = false }
            if !systemOwnsSession && sessionActive {
                do {
                    try SessionTrace.run("setActive(false)", who: "voicecore.mute", ["why": why]) {
                        try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
                    }
                } catch {
                    log("mute: deactivate failed: \(error.localizedDescription)")
                }
                sessionActive = false
            }
            g.configure(reason: "mute: \(why)")
        } else if appActive {
            // With Push to Talk holding the session (setting ptt, the agent kept as the speaker) the
            // category is still ours to set; coreShape leaves its activation alone.
            coreShape("unmute: \(why)")
            coreEnsure("unmute: \(why)")
        } else {
            log("unmuted in the background: the session follows at the next return to the app")
        }
        let d: [String: Any] = ["muted": m, "why": why, "appState": appStateName, "shape": "\(g.wanted)"]
        DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-mute", d) }
    }

    // MARK: the shell's own clips on the one engine (build 18)

    /// Any thread: play `data` on VoiceCore's engine (a pushed reply, a spoken name, a cue). done on
    /// main: true when it played to its end, false when it could not play or was stopped. rate:
    /// 0.5 to 4, pitch kept.
    func playClip(id: String, data: Data, rate: Float = 1, volume: Float = 1, done: ((Bool) -> Void)? = nil) {
        guard let buf = try? Self.decode(data) else { DispatchQueue.main.async { done?(false) }; return }
        async("clip \(id)") { [self] in
            if let old = clipDone.removeValue(forKey: id) { DispatchQueue.main.async { old(false) } }
            let key = "clip-\(id)-\(data.count)-\(data.hashValue)"
            store(key: key, buffer: buf)
            if case .success(let info) = play(id: id, key: key, at: 0, rate: rate, volume: volume, loop: false), info["held"] as? Bool != true {
                if let done { clipDone[id] = done }
            } else {
                DispatchQueue.main.async { done?(false) }
            }
        }
    }

    /// Any thread: stop a clip of playClip (its done says false).
    func stopClip(id: String) {
        async("clip stop \(id)") { [self] in
            if let d = clipDone.removeValue(forKey: id) { DispatchQueue.main.async { d(false) } }
            stop(id: id)
        }
    }

    /// Session activation, unless the system owns the session (Push to Talk). Returns ms.
    private func activateSession() -> Int {
        guard !systemOwnsSession else { return 0 }
        // Already active (and not interrupted or reset since): activating again re-picks the
        // route, a 0.5 to 1.5 s blip on the speaker with an HFP headset (AirPods handoff).
        if sessionActive && interruptedAt == nil { return 0 }
        let t = Date()
        do {
            try SessionTrace.run("setActive(true)", who: "voicecore.activate", ["appActive": appActive]) { try AVAudioSession.sharedInstance().setActive(true) }
            sessionActive = true
            activations += 1
        } catch {
            lastStartError = "session: \(error.localizedDescription)"
            log("activate failed: \(error.localizedDescription)")
        }
        return Int(Date().timeIntervalSince(t) * 1000)
    }

    /// The page asked for a rebuild (its funnel saw no frames for a long time). A capture with
    /// frames flowing is never rebuilt ("alive"); one that is not running gets a start; a
    /// running one with no input goes through coreRebuild. Legacy: rebuild as before.
    func pageRestart(why: String) -> [String: Any] {
        guard isCore else {
            rebuild(why: "page: \(why)")
            return status()
        }
        let lastTap = procQueue.sync { lastTapAt }
        var verdict: String
        if !owned || !captureWanted {
            verdict = "idle"
        } else if let d = duplex, engine === d, d.isRunning, Date().timeIntervalSince(lastTap) < 1.5 {
            // Buffers flow, but all zero is not alive (2026-11-11: a deaf headset mic, refused
            // here five times): the silent-input ladder's next step, or why not.
            verdict = silentGuard ? silentPageAsked() : "alive"
        } else if let d = duplex, engine === d, d.isRunning {
            verdict = "rebuild"
            coreRebuild("page: \(why)")
        } else {
            verdict = "start"
            coreEnsure("page: \(why)")
        }
        log("page restart (\(why)): \(verdict)")
        let d: [String: Any] = ["why": why, "verdict": verdict]
        DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-page-restart", d) }
        var r = status()
        r["verdict"] = verdict
        return r
    }

    private func coreCaptureStart(_ done: @escaping (Result<[String: Any], NativeAudioError>) -> Void) {
        if sessionMuted { return done(.failure(NativeAudioError(message: "muted: the microphone is off", code: "EMUTED"))) }
        if typingNow { typingEnds("capture start") } // a press takes the mic back (the page says so first)
        let wasWanted = captureWanted
        if !wasWanted {
            // The page listens now: with the pendant as the talk mic, it buzzes once (OmiPendant).
            DispatchQueue.main.async { OmiPendant.shared.listening(why: "page") }
        }
        captureWanted = true
        lastActivity = Date()
        if lastTurn != nil { lastTurn = Date() } // extends a live conversation; only the page starts one
        updateLive("capture start")
        stallStep = 0 // a press tries again even after the watchdog gave up
        // Which mic may record (V-068): the headset's, selected again if the input is on the
        // phone's mic while a headset is in use. A headset that left the route ends an outage.
        let choice = routeCheck(select: true, restart: true)
        if !choice.headsetPresent, silent.headsetLeft() { silentAct(.headsetGone) }
        if !wasWanted {
            // A new capture: a fresh try. A lost headset mic is tried again now (warm engine).
            let a = silent.press(ProcessInfo.processInfo.systemUptime)
            if a != .none, let d = duplex, engine === d, d.isRunning { silentAct(a) }
        }
        let path: String
        if let d = duplex, engine === d, d.isRunning {
            path = "warm"
        } else if duplex == nil {
            path = "cold"
        } else if engine === outEngine, outEngine?.isRunning == true {
            path = "switch"
        } else {
            path = idlePolicy.rawValue
        }
        let at = Date()
        procQueue.sync { self.press = (at, path) }
        // The headset mic not known to work: answered when it sounds, or failed (HeadsetWait).
        let hold = HeadsetWait.hold(outage: silent.outage, choice: routeChoice)
        if path == "warm" { return hold ? holdForHeadset(done) : done(.success(captureInfo())) }
        if hold {
            startWaiters.append { [weak self] r in
                guard let self, case .success = r else { return done(r) }
                self.holdForHeadset(done)
            }
        } else {
            startWaiters.append(done)
        }
        coreEnsure("capture start")
    }

    // MARK: never the phone's mic with a headset in use (V-068, 2026-12-05)

    /// The route rule (HeadsetRoute) applied now. select: the input is on the phone's mic while
    /// the headset is in use and offers its mic: select it (at most every 5 s); restart: and
    /// restart a running duplex engine on it. Frames from the phone's mic are held back while
    /// a headset is in use. Every change of answer is logged (voicecore-mic-route). Queue.
    @discardableResult
    private func routeCheck(select: Bool, restart: Bool) -> HeadsetRoute.Choice {
        let s = AVAudioSession.sharedInstance()
        let route = s.currentRoute
        func port(_ p: AVAudioSessionPortDescription) -> HeadsetRoute.Port { .init(type: p.portType.rawValue, uid: p.uid, name: p.portName) }
        let hfpAllowed = s.categoryOptions.contains(.allowBluetooth) || s.mode == .voiceChat
        let c = headsetRoute.choose(outputs: route.outputs.map(port), current: route.inputs.map(port),
                                    available: (s.availableInputs ?? []).map(port), hfpAllowed: hfpAllowed)
        let held: Bool
        switch c { case .select, .wait: held = true; default: held = false }
        procQueue.sync {
            self.holdPhoneMic = held
            if c == .phone { self.holdDeaf = false } // no headset in use: nothing to hold for
        }
        if c != routeChoice {
            let d: [String: Any] = ["choice": c.name, "was": routeChoice.name, "input": Self.routeNames(route.inputs),
                                    "output": Self.routeNames(route.outputs),
                                    "available": Self.routeNames(s.availableInputs ?? []), "hfpAllowed": hfpAllowed,
                                    "outage": silent.outage, "capture": captureWanted, "appState": appStateName]
            routeChoice = c
            log("mic route: \(d)")
            DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-mic-route", d) }
        }
        if select, case .select(let uid) = c, Date().timeIntervalSince(lastHeadsetSelect) >= 5 {
            lastHeadsetSelect = Date()
            selectHeadset(uid, why: "route: input on the phone's mic with the headset in use", restart: restart)
        }
        return c
    }

    static func routeNames(_ ports: [AVAudioSessionPortDescription]) -> String {
        ports.map { "\($0.portType.rawValue):\($0.portName)" }.joined(separator: ",")
    }

    /// Select the headset's mic (setPreferredInput); restart: a running duplex engine starts
    /// again on it. Never while the system (Push to Talk) owns the session.
    @discardableResult
    private func selectHeadset(_ uid: String, why: String, restart: Bool) -> Bool {
        let s = AVAudioSession.sharedInstance()
        guard !systemOwnsSession, let p = s.availableInputs?.first(where: { $0.uid == uid }) else { return false }
        do {
            try SessionTrace.run("setPreferredInput(headset)", who: "voicecore.headset", ["why": why]) { try s.setPreferredInput(p) }
        } catch {
            log("select the headset mic failed: \(error.localizedDescription)")
            return false
        }
        inputPreferenceSet = true
        log("headset mic selected: \(p.portType.rawValue):\(p.portName) (\(why))")
        let d: [String: Any] = ["step": "selectHeadset", "why": why, "port": "\(p.portType.rawValue):\(p.portName)",
                                "input": Self.routeNames(s.currentRoute.inputs), "output": Self.routeNames(s.currentRoute.outputs),
                                "appState": appStateName]
        DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-mic-route", d) }
        if restart, let e = duplex, engine === e, e.isRunning {
            e.stop()
            coreRestart("headset mic selected")
        }
        return true
    }

    /// A capture start while the headset mic is not known to work: answered when it sounds
    /// (onInput's first buffer with sound), or failed after HeadsetWait.seconds with the
    /// existing start failure. Never answered on silence or on the phone's mic. Queue.
    private func holdForHeadset(_ done: @escaping (Result<[String: Any], NativeAudioError>) -> Void) {
        guard HeadsetWait.hold(outage: silent.outage, choice: routeChoice) else { return done(.success(captureInfo())) }
        soundWaiters.append(done)
        procQueue.sync { self.soundSignal = true }
        noteBlocker("input")
        guard soundWaitWork == nil else { return }
        soundWaitSince = Date()
        let r = AVAudioSession.sharedInstance().currentRoute
        let d: [String: Any] = ["phase": "wait", "choice": routeChoice.name, "outage": silent.outage, "retries": silent.retries,
                                "input": Self.routeNames(r.inputs), "output": Self.routeNames(r.outputs), "appState": appStateName]
        log("capture start held for the headset mic: \(d)")
        DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-mic-hold", d) }
        let w = DispatchWorkItem { [weak self] in self?.run("headset wait") { self?.headsetWaitOver() } }
        soundWaitWork = w
        queue.asyncAfter(deadline: .now() + HeadsetWait.seconds, execute: w)
    }

    /// The headset mic sounded (procQueue saw a buffer with sound, not held back): held starts
    /// are answered, before that buffer's frames reach the page. Queue.
    private func headsetMicSounds() {
        soundWaitWork?.cancel()
        soundWaitWork = nil
        guard !soundWaiters.isEmpty else { return }
        let w = soundWaiters
        soundWaiters.removeAll()
        noteBlocker("")
        let ms = soundWaitSince.map { Int(Date().timeIntervalSince($0) * 1000) } ?? 0
        soundWaitSince = nil
        let d: [String: Any] = ["phase": "sound", "ms": ms, "starts": w.count, "choice": routeChoice.name,
                                "input": Self.routeNames(AVAudioSession.sharedInstance().currentRoute.inputs), "appState": appStateName]
        log("headset mic sounds after \(ms) ms: \(w.count) held start(s) answered")
        DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-mic-hold", d) }
        let info = captureInfo()
        for f in w { f(.success(info)) }
    }

    /// No sound from the headset mic in time: this recording fails (the page's existing
    /// "no microphone input available"); the outage and its retries go on. Queue.
    private func headsetWaitOver() {
        soundWaitWork = nil
        soundWaitSince = nil
        guard !soundWaiters.isEmpty else { return }
        let w = soundWaiters
        soundWaiters.removeAll()
        procQueue.sync { self.soundSignal = false }
        let f = HeadsetWait.failure
        let r = AVAudioSession.sharedInstance().currentRoute
        let d: [String: Any] = ["step": "gaveUpRecording", "ms": Int(HeadsetWait.seconds * 1000), "starts": w.count,
                                "choice": routeChoice.name, "outage": silent.outage, "retries": silent.retries,
                                "input": Self.routeNames(r.inputs), "output": Self.routeNames(r.outputs), "appState": appStateName]
        log("gave up for this recording: \(d)")
        DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-silent", d) }
        for x in w { x(.failure(NativeAudioError(message: f.message, code: f.code))) }
    }

    /// The duplex engine is gone (a start that failed) while the mic is still wanted and the
    /// app is in the background: build it again on MicRetry's backoff instead of waiting for
    /// the app to open (2026-12-05 1:17 PM: 163 s). In front the page's own retries run. Queue.
    private func scheduleMicRetry(_ reason: String) {
        guard isCore, !appActive, (owned && captureWanted) || standbyInput, micRetryWork == nil,
              micRetryN < MicRetry.maxTries else { return }
        let n = micRetryN
        micRetryN += 1
        let delay = MicRetry.delay(n)
        let w = DispatchWorkItem { [weak self] in
            self?.run("mic retry") {
                guard let self else { return }
                self.micRetryWork = nil
                let wanted = (self.owned && self.captureWanted) || self.standbyInput
                guard wanted, !self.duplexRunningNow else { self.micRetryN = 0; return }
                let r = AVAudioSession.sharedInstance().currentRoute
                let d: [String: Any] = ["n": n + 1, "reason": reason, "delayS": delay, "appState": self.appStateName,
                                        "input": Self.routeNames(r.inputs), "output": Self.routeNames(r.outputs)]
                self.log("mic retry: \(d)")
                DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-mic-retry", d) }
                self.coreEnsure("mic retry \(n + 1): \(reason)")
                if self.duplexRunningNow { self.micRetryN = 0 } else { self.scheduleMicRetry(reason) }
            }
        }
        micRetryWork = w
        queue.asyncAfter(deadline: .now() + delay, execute: w)
    }

    /// Queue: the first input buffer after a capture start (press to first buffer).
    private func pressDone(ms: Int, path: String) {
        let d: [String: Any] = ["path": path, "ms": ms, "idle": idlePolicy.rawValue, "lock": AudioSessionGuard.shared.lock.rawValue,
                                "inputs": AVAudioSession.sharedInstance().currentRoute.inputs.map { $0.portType.rawValue }.joined(separator: ","),
                                "appState": appStateName, "engineAgeS": duplexBornAt.map { Int(Date().timeIntervalSince($0)) } ?? -1]
        lastPress = d
        log("press to first buffer \(ms) ms (\(path))")
        DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-press", d) }
    }

    /// Make the engine that is needed now the active one and running: the duplex engine while
    /// the mic is wanted, the output engine for playback with the mic off. Builds only an
    /// engine that does not exist; nothing wanted: the idle policy. Queue only.
    func coreEnsure(_ why: String, allowRebuild: Bool = true) {
        let pageInput = owned && (captureWanted || (conversationLive && !typingNow)) // live: the call's I/O keeps running (not while he types)
        let standbyIn = standbyInput // the always-on mic (OwnMic.swift)
        let input = pageInput || standbyIn
        let output = owned && slots.values.contains { $0.playing }
        if !input { inputWaitSince = nil }
        // The always-on mic alone has its own session (mixable, the iPhone's mic); the page's
        // listening has the one it always had. Only in front, and only when the input is wanted
        // (nothing wanted: the session is left as it is, so muting never stops his music).
        if (input || output) && appActive && !systemOwnsSession && !sessionMuted { coreShape(why) }
        guard input || output else { return coreIdle(why) }
        let systemActive = systemOwnsSession && systemSessionActive
        // The always-on mic already running in the background goes on (nothing is started).
        let standbyRuns = standbyIn && (duplexRunningNow || standbyBgTry)
        guard appActive || keepBg || systemActive || standbyRuns else {
            // Back from another app or a system sheet: the hardware waits for the app to be
            // active (resumeNow starts it then). Start waiters wait (StartLimit answers them).
            if deferred == nil { log("waiting for the app to be active: \(why)") }
            deferred = why
            inputWaitSince = nil
            noteBlocker("background")
            return
        }
        if systemOwnsSession && !systemSessionActive {
            deferred = why
            noteBlocker("system session")
            return
        }
        if interruptedAt != nil {
            // An interruption that never said it ended (iOS does not always send "ended"): a
            // start takes the audio back now if iOS allows it; refused, the start is answered
            // at once ("another app or a call has the audio"), not left to hang.
            let pressed = !startWaiters.isEmpty
            guard checkInterruption(pressed ? .press : .poll) else {
                deferred = why
                if pressed && appActive {
                    finishWaiters(error: NativeAudioError(message: StartLimit.failure("interrupted").message, code: "EINTERRUPTED"))
                } else {
                    noteBlocker("interrupted")
                }
                return
            }
        }
        deferred = nil
        var fresh = false
        let e: AVAudioEngine
        if input {
            if duplex == nil {
                guard coreBuildDuplex(why) else { return } // waiting for an input, or failed (waiters told)
                fresh = true
            }
            guard let d = duplex else { return }
            e = d
        } else {
            if outEngine == nil {
                let o = AVAudioEngine()
                builds += 1
                _ = o.mainMixerNode
                observeConfigChange(o)
                outEngine = o
                log("output engine built (\(why))")
            }
            guard let o = outEngine else { return }
            e = o
        }
        let switched = coreSwitch(to: e, why)
        switch coreStart(e, why) {
        case .failed(let err):
            if e === outEngine {
                coreDropOutput()
                if allowRebuild { return coreEnsure(why, allowRebuild: false) }
            } else if allowRebuild && !fresh {
                return coreRebuild("start failed (\(why)): \(err)")
            } else {
                coreDestroyDuplex("start failed")
                scheduleMicRetry("start failed") // background: build again by itself (MicRetry)
            }
            lastStartError = "engine start: \(err)"
            return finishWaiters(error: NativeAudioError(message: "audio engine did not start: \(err)", code: "ESTART"))
        case .waiting:
            return
        case .started:
            for s in slots.values where s.playing { schedule(s) }
        case .running:
            if switched { for s in slots.values where s.playing { schedule(s) } }
        }
        if input { finishWaiters(error: nil) }
    }

    /// Nothing wanted: the duplex engine goes quiet now (idle policy: the mic indicator goes
    /// off), the output engine pauses after 20 s.
    private func coreIdle(_ why: String) {
        if inputPreferenceSet { clearInputPreference("idle: \(why)") } // the headset mic again next time
        if !startWaiters.isEmpty { // stopped before it started
            finishWaiters(error: owned ? NativeAudioError(message: "microphone did not start", code: "ESTART")
                : NativeAudioError(message: "audio is with WebKit (app in background)", code: "EBACKGROUND"))
        }
        if coreHold(why) { return } // headset link kept busy with silence (no mic)
        guard let e = engine else { return }
        if e === duplex { coreQuiet(e, why: why) } else { idleSoon() }
    }

    /// Stop an engine without rebuilding it. Duplex: the idle policy (hard: at least a full
    /// stop, the background hand-off gives WebKit the hardware).
    private func coreQuiet(_ e: AVAudioEngine, why: String, hard: Bool = false) {
        restartWork?.cancel()
        restartWork = nil
        if e === duplex {
            stopStats()
            stopStallWatch()
            switch idlePolicy {
            case .release: coreDestroyDuplex("idle: \(why)")
            case .stop: e.stop()
            case .pause: if hard { e.stop() } else if e.isRunning { e.pause() }
            }
        } else if hard {
            e.stop()
        } else if e.isRunning {
            e.pause()
        }
    }

    /// Make `e` the active engine: playing slots move over at their position. True if it moved.
    @discardableResult
    private func coreSwitch(to e: AVAudioEngine, _ why: String) -> Bool {
        if engine === e { return false }
        if let old = engine {
            if old === outEngine { holding = false } // the output engine is in use, or quiet now
            coreDetachSlots(from: old)
            coreQuiet(old, why: "switch (\(why))")
            log("switch to the \(e === duplex ? "duplex" : "output") engine (\(why))")
        }
        engine = e
        engineHasInput = e === duplex
        for s in slots.values { attach(s, to: e) }
        return true
    }

    private func coreDetachSlots(from e: AVAudioEngine) {
        for s in slots.values {
            if s.playing { s.startFrame = currentFrame(s) }
            s.token += 1
            if let n = s.node { n.stop(); e.detach(n) }
            if let p = s.pitch { e.detach(p) }
            s.node = nil
            s.pitch = nil
            s.connectedFormat = nil
        }
    }

    private enum StartResult { case running, started, failed(String), waiting }

    /// Start `e` if it is not running (the same engine: no voice processing toggle, no new
    /// tap unless the input format changed). Queue only.
    private func coreStart(_ e: AVAudioEngine, _ why: String) -> StartResult {
        if e.isRunning { return .running }
        restartWork?.cancel()
        restartWork = nil
        let t0 = Date()
        _ = activateSession()
        let isDuplex = e === duplex
        if isDuplex {
            routeCheck(select: true, restart: false) // the headset's mic, never the phone's with a headset in use
            if !Self.inputRouteReady() && waitForInput(why) { return .waiting }
            let fmt = e.inputNode.outputFormat(forBus: 0)
            guard fmt.sampleRate > 0, fmt.channelCount > 0 else {
                if waitForInput(why) { return .waiting }
                return .failed("no microphone input available")
            }
            if !inputFormatUnchanged(e) { coreInstallTap(e, fmt, why: "input format changed (\(why))") }
            let firstStart = duplexStarts == 0 // native-capture-timing once per engine (presses: voicecore-press)
            procQueue.sync {
                if firstStart { self.firstBufFrom = (t0, why) }
                self.tapsSinceStart = 0
                self.lastSampleTime = -1 // the time the input was off is not audio iOS lost
            }
        }
        e.prepare()
        do {
            try e.start()
        } catch {
            log("engine start failed (\(why)): \(error.localizedDescription)")
            return .failed(error.localizedDescription)
        }
        if isDuplex {
            duplexStarts += 1
            micRetryN = 0
            inputSince = Date()
            silent.inputStarted(ProcessInfo.processInfo.systemUptime)
            lastBuild = Date() // the voice-processing stop right after a start is restarted at once
            restartedSinceBuild = false
            if let since = inputWaitSince {
                log("input ready after \(Int(Date().timeIntervalSince(since) * 1000)) ms (\(why))")
                inputWaitSince = nil
            }
            startStats()
            startStallWatch()
            if captureWanted {
                state("captureStarted", captureInfo().merging(["why": why, "ms": Int(Date().timeIntervalSince(t0) * 1000), "start": duplexStarts == 1 ? "cold" : "same"]) { a, _ in a })
            }
        }
        log("\(isDuplex ? "duplex" : "output") engine running (\(why)) \(Int(Date().timeIntervalSince(t0) * 1000)) ms")
        return .started
    }

    /// Build the duplex engine (cold): input with voice processing (per headset mode), the tap,
    /// the mixer. Started by coreStart. False: waiting for an input, or failed (waiters told).
    private func coreBuildDuplex(_ why: String) -> Bool {
        let t0 = Date()
        let activeMs = activateSession()
        if !Self.inputRouteReady() && waitForInput(why) { return false }
        let e = AVAudioEngine()
        builds += 1
        let inNode = e.inputNode
        let tVP = Date()
        if AudioSessionGuard.shared.wantsVoiceProcessing {
            do {
                try inNode.setVoiceProcessingEnabled(true)
                vpEnabled = true
            } catch {
                vpEnabled = false
                log("voice processing unavailable: \(error.localizedDescription)")
            }
            if vpEnabled, #available(iOS 17.0, *) {
                inNode.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: false, duckingLevel: .min)
            }
        } else {
            vpEnabled = false // echo-cancelled input from the session (headset mode echo or hq)
        }
        let vpMs = Int(Date().timeIntervalSince(tVP) * 1000)
        let fmt = inNode.outputFormat(forBus: 0)
        guard fmt.sampleRate > 0, fmt.channelCount > 0 else {
            log("no input format (\(fmt))")
            if waitForInput(why) { return false }
            lastStartError = "no microphone input available"
            finishWaiters(error: NativeAudioError(message: "no microphone input available", code: "ENOINPUT"))
            scheduleMicRetry("no input")
            return false
        }
        tapFormat = nil
        coreInstallTap(e, fmt, why: "build")
        _ = e.mainMixerNode
        observeConfigChange(e)
        duplexVP = AudioSessionGuard.shared.wantsVoiceProcessing
        duplexStandby = !duplexVP
        duplex = e
        duplexBornAt = Date()
        duplexStarts = 0
        buildTiming = ["why": why, "activeMs": activeMs, "vpMs": vpMs, "buildMs": Int(Date().timeIntervalSince(t0) * 1000),
                       "inputWaitMs": inputWaitSince.map { Int(Date().timeIntervalSince($0) * 1000) } ?? 0,
                       "inputs": AVAudioSession.sharedInstance().currentRoute.inputs.map { $0.portType.rawValue }.joined(separator: ","),
                       "core": core.rawValue]
        log("duplex engine built (\(why)) vp=\(vpEnabled) \(inputFormatDesc), engine #\(builds)")
        return true
    }

    private func coreInstallTap(_ e: AVAudioEngine, _ fmt: AVAudioFormat, why: String) {
        let inNode = e.inputNode
        if tapFormat != nil { inNode.removeTap(onBus: 0) }
        if tapFormat != nil { log("tap reinstalled: \(why) (\(inputFormatDesc) -> \(Int(fmt.sampleRate)) Hz \(fmt.channelCount) ch)") }
        inputFormatDesc = "\(Int(fmt.sampleRate)) Hz \(fmt.channelCount) ch"
        tapFormat = fmt
        let conv = AVAudioConverter(from: fmt, to: outFormat)
        if fmt.channelCount > 1 { conv?.channelMap = [0] }
        procQueue.sync {
            self.converter = conv
            self.lastSampleTime = -1 // pending samples are already 16 kHz: kept
        }
        inNode.installTap(onBus: 0, bufferSize: AVAudioFrameCount(fmt.sampleRate * 0.032), format: fmt) { [weak self] buf, when in
            self?.onInput(buf, when: when)
        }
    }

    private func observeConfigChange(_ e: AVAudioEngine) {
        observers.append(NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: e, queue: nil) { [weak self, weak e] _ in
            self?.async("configuration change") {
                guard let self, let e else { return }
                self.coreConfigChange(e)
            }
        })
    }

    /// iOS stopped (and uninitialized) an engine: a route or format change, or voice
    /// processing right after a start. The same engine is started again; the tap follows a
    /// new input format. An engine not in use is checked at its next start.
    private func coreConfigChange(_ e: AVAudioEngine) {
        guard isCore, e === duplex || e === outEngine else { return }
        configChanges += 1
        if e.isRunning { return }
        if interruptedAt != nil { return } // the interruption's end starts it (coreResume)
        if e === outEngine, e === engine, holding, !captureWanted {
            // The silent hold stopped (WebKit's category in the background, a route change):
            // start it again where it is allowed (a running session may restart its output).
            do { try e.start(); log("hold restarted after a configuration change") } catch { log("hold restart failed: \(error.localizedDescription)") }
            return
        }
        let inUse = e === engine && ((owned && ((e === duplex && captureWanted) || slots.values.contains { $0.playing }))
            || (e === duplex && standbyInput)) // the always-on mic: restarted (in the background it may be refused)
        guard inUse else { return }
        let sinceStart = Date().timeIntervalSince(lastBuild)
        let own = e === duplex && sinceStart < 1 && !restartedSinceBuild
        log("configuration change, \(e === duplex ? "duplex" : "output") engine stopped \(Int(sinceStart * 1000)) ms after its start\(own ? " (voice processing, restart now)" : "")")
        restartWork?.cancel()
        let w = DispatchWorkItem { [weak self] in self?.run("restart") { self?.coreRestart(own ? "voice processing" : "configuration change") } }
        restartWork = w
        queue.asyncAfter(deadline: .now() + (own ? 0 : 0.1), execute: w)
    }

    /// Start the active engine again (it stopped). A failed start goes to coreRebuild.
    private func coreRestart(_ reason: String) {
        restartWork = nil
        guard let e = engine else { return coreEnsure(reason) }
        if e.isRunning { return }
        guard (appActive || keepBg || (systemOwnsSession && systemSessionActive) || (standbyInput && e === duplex)) && interruptedAt == nil else {
            deferred = reason
            return
        }
        let now = Date()
        // Voice processing stops the engine once after every start: that is not "keeps stopping"
        // (20 quick presses would otherwise look like a loop).
        if reason != "voice processing" { recentRestarts = recentRestarts.filter { now.timeIntervalSince($0) < 10 } + [now] }
        if recentRestarts.count > 6 { // something keeps stopping it
            log("engine keeps stopping; rebuild in 2 s")
            let w = DispatchWorkItem { [weak self] in
                self?.run("restart (backoff)") { self?.recentRestarts.removeAll(); self?.coreRebuild("keeps stopping (\(reason))") }
            }
            restartWork = w
            queue.asyncAfter(deadline: .now() + 2, execute: w)
            return
        }
        switch coreStart(e, reason) {
        case .failed(let err):
            if e === outEngine {
                coreDropOutput()
                coreEnsure(reason, allowRebuild: false)
            } else {
                coreRebuild("restart failed (\(reason)): \(err)")
            }
        case .waiting, .running:
            break
        case .started:
            for s in slots.values where s.playing { schedule(s) }
            restartedSinceBuild = true
            coreRestarts += 1
            restarts += 1
            state("engineRestarted", ["why": reason, "restarts": restarts, "input": engineHasInput, "same": true])
            if reason != "voice processing" {
                let d: [String: Any] = ["reason": reason, "n": coreRestarts, "capture": captureWanted, "appState": appStateName]
                DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-restart", d) }
            }
        }
    }

    /// THE way the core replaces its duplex engine, only on evidence (media services reset, a
    /// start or restart that threw, no input buffers while capturing, a headset mode change,
    /// the page after 10 s without frames). One at a time (serial queue), at least 2 s apart
    /// (a media reset goes at once); the backlog and seq are kept, so no words are lost.
    func coreRebuild(_ reason: String) {
        pendingRebuild?.cancel()
        pendingRebuild = nil
        let gap = Date().timeIntervalSince(lastRebuildAt)
        if gap < 2 && !reason.hasPrefix("media") {
            log("rebuild spaced (\(reason))")
            let w = DispatchWorkItem { [weak self] in
                self?.run("rebuild (spaced)") { self?.pendingRebuild = nil; self?.coreRebuild(reason) }
            }
            pendingRebuild = w
            queue.asyncAfter(deadline: .now() + 2 - gap, execute: w)
            return
        }
        lastRebuildAt = Date()
        coreRebuilds += 1
        restarts += 1
        lastRebuildReason = reason
        let alive = duplexBornAt.map { Int(Date().timeIntervalSince($0)) } ?? -1
        log("REBUILD #\(coreRebuilds) (\(reason)), the engine lived \(alive) s")
        let d: [String: Any] = ["reason": reason, "n": coreRebuilds, "aliveS": alive, "capture": captureWanted,
                                "playing": slots.values.filter { $0.playing }.count, "appState": appStateName]
        DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-rebuild", d) }
        coreDestroyDuplex("rebuild: \(reason)")
        coreEnsure("rebuild: \(reason)", allowRebuild: false)
        state("engineRestarted", ["why": "rebuild: \(reason)", "restarts": restarts, "input": engineHasInput])
    }

    /// The duplex engine goes away for good (a rebuild, the release policy, a failed build).
    private func coreDestroyDuplex(_ reason: String) {
        guard let e = duplex else { return }
        if engine === e {
            coreDetachSlots(from: e)
            engine = nil
            engineHasInput = false
        }
        stopStats()
        stopStallWatch()
        if tapFormat != nil { e.inputNode.removeTap(onBus: 0) }
        e.stop()
        procQueue.sync { self.converter = nil } // a late tap block of this engine is dropped
        tapFormat = nil
        duplex = nil
        let alive = duplexBornAt.map { Int(Date().timeIntervalSince($0)) } ?? -1
        let why = reason.hasPrefix("rebuild: ") ? String(reason.dropFirst(9)) : reason
        let led = AudioSessionGuard.shared.noteRebuild(why)
        let d: [String: Any] = ["reason": reason, "aliveS": alive, "starts": duplexStarts, "expected": led.ok, "n": led.n,
                                "unexpected": led.unexpected, "lock": AudioSessionGuard.shared.lock.rawValue]
        log("duplex engine ended (\(reason)) after \(alive) s, \(duplexStarts) starts")
        DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-engine-end", d) }
        duplexBornAt = nil
    }

    private func coreDropOutput() {
        guard let o = outEngine else { return }
        if engine === o {
            coreDetachSlots(from: o)
            engine = nil
        }
        o.stop()
        outEngine = nil
    }

    /// Forget every engine (a core switch: stop: true; a media reset: the engines are dead,
    /// do not touch them).
    func coreForgetAll(stop: Bool) {
        for s in slots.values {
            if s.playing { s.token += 1 }
            s.node = nil
            s.pitch = nil
            s.connectedFormat = nil
        }
        if stop {
            if let d = duplex {
                if tapFormat != nil { d.inputNode.removeTap(onBus: 0) }
                d.stop()
            }
            outEngine?.stop()
        }
        engine = nil
        engineHasInput = false
        duplex = nil
        outEngine = nil
        tapFormat = nil
        duplexBornAt = nil
        restartWork?.cancel()
        restartWork = nil
        procQueue.sync { self.converter = nil }
        stopStats()
        stopStallWatch()
    }

    private func coreSetOwner(native: Bool, why: String) {
        if !native && owned {
            // One audio owner (build 18): an older page still hands its audio to WebKit when hidden.
            // Native stays the owner (engines, session and players kept); the page's own <audio> is
            // its business. A page of build 18 never asks (fvNative.capture.oneOwner).
            log("owner kept native (the page asked for WebKit: \(why))")
            let d: [String: Any] = ["why": why, "appState": appStateName]
            DispatchQueue.main.async { NativeEventLog.shared.send("native-owner-kept", d) }
            return
        }
        guard native != owned else {
            if native { coreEnsure("owner again: \(why)") }
            return
        }
        owned = native
        DispatchQueue.main.async { AudioSessionGuard.shared.nativeOwned = native }
        log("owner \(native ? "native" : "webkit") (\(why))")
        if native {
            if appActive { AudioSessionGuard.shared.ensureOurs(reason: "native audio: \(why)") }
            coreEnsure("foreground: \(why)")
        } else {
            if keepBg { log("background keep ends: owner webkit (\(why))") }
            keepBg = false // the backlog stays until the page drains it
            stopBgCheck()
            for s in slots.values { stopSlot(s) }
            // WebKit gets the hardware: both engines stop, kept for the return (no rebuild).
            if captureWanted { state("captureStopped", ["why": "background"]) }
            deferred = nil
            if standbyInput, let d = duplex, duplexRunningNow {
                // The always-on mic runs on through the background (it could not be started
                // again there); only playback goes to WebKit.
                coreDetachSlots(from: d)
                if let o = outEngine { coreQuiet(o, why: "background", hard: true) }
                log("background: WebKit has playback, the always-on mic keeps running")
                return
            }
            if coreHold("background") { // the mic stops; the headset link stays busy (silence)
                if let d = duplex { coreQuiet(d, why: "background", hard: true) }
                return
            }
            if let d = duplex { coreQuiet(d, why: "background", hard: true) }
            if let o = outEngine { coreQuiet(o, why: "background", hard: true) }
            sessionActive = false // WebKit takes the session from here
        }
    }

    private func coreCategoryRestored() {
        if let e = engine, e.isRunning, e !== duplex || inputFormatUnchanged(e) {
            log("category restored: engine still running, nothing to do")
            return
        }
        if let e = engine, e.isRunning {
            // Running on an input format the tap was not made for: restart with the tap moved.
            e.stop()
            return coreRestart("category restored (input format)")
        }
        coreEnsure("category restored")
    }

    /// Back in the foreground, an interruption over, or the page asked: the session is ours,
    /// the engines needed now run (the same ones, started again), players continue where they
    /// were. force: a start that does not give a running engine is rebuilt.
    private func coreResume(reason: String, force: Bool) -> [String: Any] {
        resumeWork?.cancel()
        resumeWork = nil
        let waited = deferred
        guard owned || standbyInput else { return ["owned": false, "appActive": appActive] }
        guard appActive || (systemOwnsSession && systemSessionActive) else {
            deferred = deferred ?? "resume: \(reason)"
            return ["deferred": true, "appActive": false]
        }
        var rebuilt: [String] = []
        if !sessionMuted && !systemOwnsSession && !AudioSessionGuard.shared.isOurs {
            coreShape("native resume: \(reason)") // the careful switch (unmuted or a lock picked while away)
            rebuilt.append("category")
        } else if sessionMuted && !AudioSessionGuard.shared.isOurs {
            AudioSessionGuard.shared.configure(reason: "native resume: \(reason)")
            rebuilt.append("category")
        }
        let wasInterrupted = interruptedAt
        if wasInterrupted != nil {
            // Ended (shouldResume), or back in front with no end ever said: check, do not assume.
            if !checkInterruption(.foreground, fromResume: true) {
                let info: [String: Any] = ["reason": reason, "rebuilt": [String](), "running": false, "input": engineHasInput,
                                           "playing": slots.values.filter { $0.playing }.count, "waited": waited ?? "",
                                           "error": StartLimit.failure("interrupted").message]
                log("resume (\(reason)): still interrupted")
                if !startWaiters.isEmpty { finishWaiters(error: NativeAudioError(message: StartLimit.failure("interrupted").message, code: "EINTERRUPTED")) }
                state("audioResumeFailed", info)
                return info
            }
        }
        interruptedAt = nil
        interruptedSinceBuild = false
        let needInput = captureWanted || standbyInput
        let playing = slots.values.filter { $0.playing }.count
        let before = (coreRebuilds, duplexStarts, builds)
        var error: String?
        if needInput || playing > 0 {
            coreEnsure("resume: \(reason)")
            if force && engine?.isRunning != true && inputWaitSince == nil && restartWork == nil {
                coreRebuild("resume (forced): \(reason)")
            }
            if coreRebuilds > before.0 || builds > before.2 { rebuilt.append("engine") } else if duplexStarts > before.1 { rebuilt.append("restart") }
            if needInput { rebuilt.append("capture") }
            if playing > 0 { rebuilt.append("players") }
            if inputWaitSince != nil && engine?.isRunning != true {
                pendingResume = reason
                log("resume (\(reason)): waiting for the microphone input")
                return ["reason": reason, "rebuilt": rebuilt, "running": false, "input": false, "playing": playing,
                        "waited": waited ?? "", "waiting": "input"]
            }
            if engine?.isRunning != true && restartWork == nil && pendingRebuild == nil { error = lastStartError ?? "engine not running" }
        } else {
            finishWaiters(error: nil)
        }
        if let at = wasInterrupted {
            let d: [String: Any] = ["phase": "ended", "ms": Int(Date().timeIntervalSince(at) * 1000), "reason": reason,
                                    "running": engine?.isRunning ?? false, "rebuilt": coreRebuilds > before.0, "capture": needInput,
                                    "playing": playing]
            DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-interruption", d) }
        }
        var info: [String: Any] = ["reason": reason, "rebuilt": rebuilt, "running": engine?.isRunning ?? false,
                                   "input": engineHasInput, "playing": playing, "waited": waited ?? ""]
        if let error {
            info["error"] = error
            log("resume failed (\(reason)): \(error)")
            state("audioResumeFailed", info)
        } else {
            if !rebuilt.isEmpty { log("resumed (\(reason)): \(rebuilt.joined(separator: ","))") }
            state("audioResumed", info)
        }
        return info
    }

    // Frame watchdog (core): capture wanted and the app able to record, but no input buffer
    // for 6 s after a start (a Bluetooth HFP start takes about 4.2 s) or 2 s once buffers
    // came: restart the same engine; still nothing (6 s): rebuild; still nothing: tell the
    // page ("stalled") and wait. Buffers coming back reset it. A press tries again.
    private func startStallWatch() {
        guard stallTimer == nil else { return }
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + 1, repeating: 1)
        t.setEventHandler { [weak self] in self?.run("stall check") { self?.checkRoute(); self?.checkStall(); self?.checkSilent(); self?.meterReplyLink() } }
        t.resume()
        stallTimer = t
    }

    private func stopStallWatch() {
        stallTimer?.cancel()
        stallTimer = nil
    }

    private func checkStall() {
        // The page's capture, or the always-on mic in front (in the background a restart would be
        // a recording start: a dead always-on mic there waits for the app; presses use Push to Talk).
        guard isCore, !externalCapture, (captureWanted && owned) || (standbyInput && appActive), let d = duplex, engine === d,
              appActive || keepBg || (systemOwnsSession && systemSessionActive),
              restartWork == nil, pendingRebuild == nil, rebuildWork == nil, inputWaitSince == nil, interruptedAt == nil else { return }
        let (lastTap, taps) = procQueue.sync { (lastTapAt, tapsSinceStart) }
        let since = max(lastTap, inputSince)
        let quiet = Date().timeIntervalSince(since)
        let limit: TimeInterval = taps == 0 ? 6 : 2
        if quiet < limit {
            if stallStep > 0, taps > 0, lastTap > inputSince {
                log("input buffers back (watchdog step \(stallStep))")
                let s = stallStep
                DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-stall", ["step": "recovered", "after": s]) }
                stallStep = 0
            }
            return
        }
        guard stallStep < 3 else { return }
        stallStep += 1
        let ms = Int(quiet * 1000)
        let running = d.isRunning
        log("no input buffers for \(ms) ms (running=\(running), first=\(taps == 0)): watchdog step \(stallStep)")
        let step = ["", "restart", "rebuild", "stalled"][stallStep]
        let ev: [String: Any] = ["step": step, "ms": ms, "running": running, "first": taps == 0, "appState": appStateName]
        DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-stall", ev) }
        switch stallStep {
        case 1:
            if d.isRunning { d.stop() }
            coreRestart("no input \(ms) ms")
            inputSince = Date()
        case 2:
            coreRebuild("no input \(ms) ms")
        default:
            state("stalled", ["ms": ms])
        }
    }

    // MARK: conversation live (call parity)

    /// A conversation is live: the duplex engine holds its voice-chat I/O like a call.
    var conversationLive: Bool {
        guard isCore, liveMinutes > 0, let t = lastTurn else { return false }
        if typingNow { return true } // the clock waits while he types (it restarts when typing ends)
        if slots.values.contains(where: { $0.playing }) { return true } // a reply playing always counts
        return Date().timeIntervalSince(t) < Double(liveMinutes) * 60
    }

    /// Queue: the page ended the conversation (Mic off chosen) or keeps it going (a reply is
    /// pending). Ending it lets the idle policy turn the mic off now.
    func conversation(live: Bool, why: String) -> [String: Any] {
        lastTurn = live ? Date() : nil // live: a press, Hey, hands-free or an utterance (page)
        updateLive(why)
        if isCore { coreEnsure("conversation \(live ? "goes on" : "over"): \(why)") }
        var r = status()
        r["live"] = conversationLive
        return r
    }

    /// Queue: the page's text field has focus (on) or not (blur, send, a press). On: the duplex
    /// engine stops (idle policy; no input in the process), a reply moves to the output engine,
    /// a live conversation with a headset holds the link with silence. Off: what is wanted runs
    /// again (the same engines). Mode off: nothing changes (the page then uses its own path).
    func typing(on: Bool, why: String) -> [String: Any] {
        guard isCore, typingMode != .off else {
            var r = status()
            r["typingOff"] = true
            return r
        }
        if on && !typingNow {
            typingNow = true
            typingSince = Date()
            typingCycles += 1
            sayTyping(why)
            coreEnsure("typing: \(why)")
        } else if !on && typingNow {
            typingEnds(why)
            coreEnsure("typing over: \(why)")
        }
        return status()
    }

    /// Typing is over (the page, a capture start, Push to Talk, the switch). The live clock
    /// starts again now (typing counted as a turn). The caller runs coreEnsure. A dictation
    /// that interrupted the session and never said it ended: resumed here (the page's own
    /// resume follows audioResumed), so the reply or the mic does not wait for the app to cycle.
    private func typingEnds(_ why: String) {
        guard typingNow else { return }
        typingNow = false
        if lastTurn != nil { lastTurn = Date() }
        sayTyping(why)
        typingSince = nil
        DispatchQueue.main.async {
            if AudioSessionGuard.shared.held { AudioSessionGuard.shared.resume(reason: "typing over") }
        }
    }

    private func sayTyping(_ why: String) {
        let ms = typingSince.map { Int(Date().timeIntervalSince($0) * 1000) } ?? 0
        log("typing \(typingNow ? "starts" : "ends") (\(why))")
        state("typing", ["on": typingNow, "why": why])
        let d: [String: Any] = ["on": typingNow, "why": why, "ms": typingNow ? 0 : ms, "live": lastTurn != nil,
                                "playing": slots.values.filter { $0.playing }.count, "mode": typingMode.rawValue,
                                "route": Self.routeName(AVAudioSession.sharedInstance().currentRoute), "appState": appStateName]
        DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-typing", d) }
    }

    /// Push to Talk began a transmission (any thread): typing is over, the mic is his voice's.
    func endTypingForTransmission() {
        async("typing over: push to talk") { [self] in
            guard typingNow else { return }
            typingEnds("push to talk")
            coreEnsure("typing over: push to talk")
        }
    }

    /// Say a change of conversationLive (page state "conversation", bridge voicecore-conversation)
    /// and check every 15 s while live, so a quiet conversation ends by itself.
    private func updateLive(_ why: String) {
        let live = conversationLive
        if live != liveSaid {
            liveSaid = live
            log("conversation \(live ? "live" : "over") (\(why))")
            state("conversation", ["live": live, "why": why, "minutes": liveMinutes])
            let d: [String: Any] = ["live": live, "why": why, "minutes": liveMinutes, "appState": appStateName]
            DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-conversation", d) }
        }
        if live, liveTimer == nil {
            let t = DispatchSource.makeTimerSource(queue: queue)
            t.schedule(deadline: .now() + 15, repeating: 15)
            t.setEventHandler { [weak self] in
                self?.run("conversation check") {
                    guard let self else { return }
                    if !self.conversationLive {
                        self.liveTimer?.cancel()
                        self.liveTimer = nil
                        self.updateLive("quiet \(self.liveMinutes) min")
                        self.coreEnsure("conversation over")
                    }
                }
            }
            t.resume()
            liveTimer = t
        }
    }

    // MARK: headset rules (route guard, link hold, render heartbeat)

    static let headphonePorts: Set<AVAudioSession.Port> = [
        .headphones, .bluetoothA2DP, .bluetoothHFP, .bluetoothLE, .usbAudio, .lineOut, .airPlay, .carAudio,
    ]
    static func hasHeadset(_ r: AVAudioSessionRouteDescription) -> Bool { r.outputs.contains { headphonePorts.contains($0.portType) } }
    static func speakerOnly(_ r: AVAudioSessionRouteDescription) -> Bool {
        !r.outputs.isEmpty && r.outputs.allSatisfy { $0.portType == .builtInSpeaker || $0.portType == .builtInReceiver }
    }
    static func routeName(_ r: AVAudioSessionRouteDescription?) -> String {
        guard let r else { return "?" }
        return r.outputs.map { "\($0.portType.rawValue):\($0.portName)" }.joined(separator: "+")
    }
    static func describe(_ r: AVAudioSessionRouteDescription?) -> [String: Any] {
        guard let r else { return [:] }
        let f: (AVAudioSessionPortDescription) -> [String: String] = { ["type": $0.portType.rawValue, "name": $0.portName, "uid": $0.uid] }
        return ["outs": r.outputs.map(f), "ins": r.inputs.map(f)]
    }
    static func reasonName(_ raw: UInt) -> String {
        switch AVAudioSession.RouteChangeReason(rawValue: raw) {
        case .newDeviceAvailable?: return "new device"
        case .oldDeviceUnavailable?: return "device gone"
        case .categoryChange?: return "category change"
        case .override?: return "override"
        case .wakeFromSleep?: return "wake"
        case .noSuitableRouteForCategory?: return "no route"
        case .routeConfigurationChange?: return "route config"
        default: return "route change \(raw)"
        }
    }

    /// The page's guard is on (main thread reads it: AudioSessionGuard leaves the route-lost
    /// hold to this owner).
    var routeGuardOn: Bool { isCore && routeGuard }

    /// Every route notification (no burst collapsing): to the bridge, then the headset rule.
    private func routeChanged(_ raw: UInt, _ prev: AVAudioSessionRouteDescription?) {
        routeNotesSeen += 1
        let s = AVAudioSession.sharedInstance()
        let now = s.currentRoute
        let reason = Self.reasonName(raw)
        let d: [String: Any] = ["reason": reason, "prev": Self.describe(prev), "now": Self.describe(now), "appState": appStateName,
                                "core": core.rawValue, "engine": engine == nil ? "none" : engine === duplex ? "duplex" : "output",
                                "running": engine?.isRunning ?? false, "playing": slots.values.filter { $0.playing }.count,
                                "capture": captureWanted, "holding": holding, "msSinceStart": Int(Date().timeIntervalSince(lastBuild) * 1000),
                                "volume": s.outputVolume, "otherAudio": s.isOtherAudioPlaying]
        DispatchQueue.main.async { NativeEventLog.shared.send("route-change", d) }
        noteRoute(now, prevHadHeadset: prev.map(Self.hasHeadset) ?? lastRouteHadHeadset, reason: reason, prev: prev)
        if isCore, interruptedAt != nil { checkInterruption(.route) } // the other app let go of the route
    }

    /// The headset rule: headset to speaker without his asking pauses and holds; the headset
    /// back within 30 s releases the hold.
    private func noteRoute(_ now: AVAudioSessionRouteDescription, prevHadHeadset: Bool, reason: String, prev: AVAudioSessionRouteDescription?) {
        let headsetNow = Self.hasHeadset(now)
        defer { lastRouteHadHeadset = headsetNow }
        let heldAt = SpeakerGuard.shared.heldAt
        let change = SpeakerGuard.shared.route(now, headsetBefore: prevHadHeadset, guardOn: isCore && routeGuard, reason: reason)
        if headsetNow {
            lastHeadsetDesc = Self.routeName(now)
            if case .release = change {
                let back = Date().timeIntervalSince1970 - heldAt < 30
                log("headset back (\(lastHeadsetDesc)) \(back ? "within 30 s: hold released" : "")")
                if back { DispatchQueue.main.async { AudioSessionGuard.shared.emit?("audioRouteBack", ["now": Self.routeName(now)]) } }
            }
            if holdWanted, !captureWanted, !slots.values.contains(where: { $0.playing }) { _ = coreHold("headset connected") }
            return
        }
        guard change == .hold else { return }
        var paused = 0
        for s in slots.values where s.playing {
            s.startFrame = currentFrame(s)
            s.playing = false
            s.token += 1
            s.node?.stop()
            paused += 1
        }
        let prevName = prev.map { Self.routeName($0) } ?? lastHeadsetDesc
        log("headset left without being asked (\(reason)): \(prevName) -> \(Self.routeName(now)); \(paused) paused")
        emitRouteLost(reason: reason, prev: prevName, now: Self.routeName(now), paused: paused)
    }

    private func emitRouteLost(reason: String, prev: String, now: String, paused: Int = 0) {
        let d: [String: Any] = ["reason": reason, "previous": prev, "now": now, "paused": paused, "native": true, "appState": appStateName]
        DispatchQueue.main.async {
            AudioSessionGuard.shared.emit?("audioRouteLost", d)
            NativeEventLog.shared.send("voicecore-headset-lost", d)
        }
    }

    /// The page's hold was released by a tap (fvNative._release): playing on the speaker is
    /// now his choice. Main thread.
    func speakerChosen() {
        async("speaker chosen") { [self] in
            if SpeakerGuard.shared.holding { log("speaker chosen (his choice released the hold)") }
            SpeakerGuard.shared.choose("phone")
        }
    }

    /// Hold the headset link now: in the foreground whenever a headset is the output, in the
    /// background for holdMinutes after the app left (or the last turn). -1: also the speaker.
    private var holdWanted: Bool {
        guard isCore, !systemOwnsSession, interruptedAt == nil else { return false }
        // Typing in a live conversation: the call's I/O is off for the keyboard's dictation; a
        // headset keeps its link with silence (no mic), as between turns with headsetHold.
        if typingNow && typingMode == .on && lastTurn != nil && liveMinutes > 0 {
            return holdMinutes == -1 || Self.hasHeadset(AVAudioSession.sharedInstance().currentRoute) // -1: the speaker too (tests)
        }
        guard holdMinutes != 0, !conversationLive else { return false }
        if holdMinutes > 0 && !Self.hasHeadset(AVAudioSession.sharedInstance().currentRoute) { return false }
        if appActive || backgroundSince == nil { return true }
        let since = max(backgroundSince ?? Date(), lastActivity)
        return Date().timeIntervalSince(since) < Double(abs(holdMinutes)) * 60
    }

    /// The output engine renders silence (no mic, no indicator) so the headset never goes idle
    /// between turns, and a Mac's automatic switching cannot take it (an idle phone loses the
    /// AirPods within seconds; a phone in a call keeps them). True if holding.
    private func coreHold(_ why: String) -> Bool {
        guard holdWanted else { return false }
        if outEngine == nil {
            let o = AVAudioEngine()
            builds += 1
            _ = o.mainMixerNode
            observeConfigChange(o)
            outEngine = o
        }
        guard let o = outEngine else { return false }
        coreSwitch(to: o, "hold: \(why)")
        if !o.isRunning {
            _ = activateSession()
            o.prepare()
            do { try o.start() } catch {
                log("hold failed (\(why)): \(error.localizedDescription)")
                return false
            }
        }
        if !holding {
            holding = true
            log("holding the headset link (\(why)), \(Self.routeName(AVAudioSession.sharedInstance().currentRoute))")
            let d: [String: Any] = ["on": true, "why": why, "route": Self.routeName(AVAudioSession.sharedInstance().currentRoute), "appState": appStateName]
            DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-hold", d) }
        }
        startHoldCheck()
        return true
    }

    /// Every 30 s while holding: let go once it is no longer wanted (time is up in the
    /// background, the headset left, the switch went off).
    private func startHoldCheck() {
        guard holdTimer == nil else { return }
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + 30, repeating: 30)
        t.setEventHandler { [weak self] in
            self?.run("hold check") {
                guard let self else { return }
                let busy = self.captureWanted || self.slots.values.contains { $0.playing }
                if busy && self.holding { self.holding = false } // in use: not a hold any more
                if !busy, self.holding, !self.holdWanted {
                    self.holding = false
                    if let o = self.outEngine, o === self.engine, o.isRunning { o.pause() }
                    self.log("hold ends")
                    DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-hold", ["on": false]) }
                }
                if !self.holding && !busy { self.holdTimer?.cancel(); self.holdTimer = nil }
            }
        }
        t.resume()
        holdTimer = t
    }

    /// While a slot plays: player {type: "rendering", id, frames, port} every 0.5 s, frames
    /// from the node's render clock, so the page shows "speaking" only while audio comes out.
    private func startRenderBeat() {
        guard renderTimer == nil else { return }
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + 0.5, repeating: 0.5)
        t.setEventHandler { [weak self] in
            guard let self else { return }
            let playing = self.slots.values.filter { $0.playing }
            if playing.isEmpty {
                self.renderTimer?.cancel()
                self.renderTimer = nil
                return
            }
            let route = AVAudioSession.sharedInstance().currentRoute
            let port = route.outputs.first?.portType.rawValue ?? ""
            let running = self.engine?.isRunning ?? false
            for s in playing {
                let frame = self.currentFrame(s)
                self.send("player", ["id": s.id, "type": "rendering", "frames": Int(frame), "running": running,
                                     "port": port, "headset": Self.hasHeadset(route)])
                // Its frames moved since it was scheduled: a speech player is heard (SpeechOwner rule 7).
                if running, frame > s.startFrame { SpeechOwner.shared.rendered(s.id) }
            }
        }
        t.resume()
        renderTimer = t
    }

    // MARK: Push to Talk hook points (2026-11-11; not wired yet)
    // With PTChannelManager the system activates and deactivates the audio session, including
    // in the background and locked. Wire the delegate like this:
    //   channelManager(_:didActivate:)   -> NativeAudio.shared.systemActivatedSession()   (wired)
    //   channelManager(_:didDeactivate:) -> NativeAudio.shared.systemDeactivatedSession() (wired)
    //   leaving the channel              -> NativeAudio.shared.systemReleasedSession()
    // Both are called from PushToTalkLink.activated / deactivated (real and simulated driver).
    // PTTCapture takes VoiceCore's frames through addFrameSink when the page's mic is live.
    // While the system owns the session the core never calls setActive, and AudioSessionGuard
    // skips its activations.

    /// The system activated the session (PTT didActivate, wired in PushToTalkLink.activated):
    /// from now until it deactivates it nothing here calls setActive, and the core may run
    /// even with the app in the background. The transmission itself is captured by PTTCapture
    /// (VoiceCore's frames through addFrameSink when the page's mic is live, else its own
    /// engine), so nothing is started here.
    func systemActivatedSession() {
        async("system session active") { [self] in
            systemOwnsSession = true
            systemSessionActive = true
            sessionActive = true
            log("session activated by the system")
            let d: [String: Any] = ["phase": "activated", "appState": appStateName, "running": engine?.isRunning ?? false]
            DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-system-session", d) }
        }
    }

    /// The system deactivated the session (PTT didDeactivate, PushToTalkLink.deactivated): iOS
    /// stopped our I/O with it. The engines are kept; the app owns the session again, and
    /// starts what is wanted where it may (the app active), activating the session itself.
    func systemDeactivatedSession() {
        async("system session inactive") { [self] in
            guard systemOwnsSession else { return }
            systemOwnsSession = false
            systemSessionActive = false
            sessionActive = false
            log("session deactivated by the system")
            let d: [String: Any] = ["phase": "deactivated", "appState": appStateName]
            DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-system-session", d) }
            guard isCore else { return }
            for s in slots.values where s.playing { s.startFrame = currentFrame(s) }
            if let e = engine, !(standbyInput && e === duplex && e.isRunning), !e.isRunning || !appActive {
                coreQuiet(e, why: "system session inactive", hard: true)
            }
            if appActive { coreEnsure("system session ended") }
        }
    }

    /// PTTCapture started (true) or stopped (false) a transmission's own engine. While it records,
    /// the frame watchdog and the silent-input guard leave this core's engine alone: a restart of
    /// the voice-processing engine inside a transmission took about 4.3 s and cost the recording
    /// about 2.8 s of his words, every time it ran (client.log 2026-11-18: 5:05, 7:24, 10:25 PM on
    /// build 2611170012 and 11:06 PM on 2611181450; presses without the restart lost about 0.1 s).
    /// At the end the watchdog starts counting afresh (2 s grace before a restart).
    func setExternalCapture(_ on: Bool) {
        async("external capture") { [self] in
            guard externalCapture != on else { return }
            externalCapture = on
            if !on { inputSince = Date() }
            log(on ? "a transmission records on its own engine: watchdog paused" : "transmission recording ended: watchdog on")
        }
    }

    /// Push to Talk's claim lapsed (SystemSessionLapse, MicRecoveryPure.swift): in front, the
    /// system's session has had no input for SystemSessionLapse.afterSec and no didDeactivate
    /// came. Checked on main (no transmission), then the app owns the session again: the input
    /// wait's next try shapes it (the lock's configuration, AirPods mic kept) and activates it.
    private var lapse = SystemSessionLapse()
    private func askReclaim(_ why: String) {
        DispatchQueue.main.async { [weak self] in
            let transmitting = PushToTalkLink.shared.transmitting
            self?.async("system session lapsed") { [weak self] in
                guard let self, SystemSessionLapse.reclaim(transmitting: transmitting, systemOwns: self.systemOwnsSession, appActive: self.appActive) else { return }
                self.systemOwnsSession = false
                self.systemSessionActive = false
                self.sessionActive = false
                self.log("the system's session has no input and no deactivation came: the app takes it back (\(why))")
                let r = AVAudioSession.sharedInstance().currentRoute
                let d: [String: Any] = ["phase": "lapsed", "why": why, "appState": self.appStateName,
                                        "ins": r.inputs.map { $0.portType.rawValue }, "outs": r.outputs.map { $0.portType.rawValue },
                                        "category": AVAudioSession.sharedInstance().category.rawValue]
                DispatchQueue.main.async {
                    NativeEventLog.shared.send("voicecore-system-session", d)
                    PushToTalkLink.shared.sessionLapsed()
                }
                if self.rebuildWork == nil, self.appActive { self.coreEnsure("system session lapsed") }
            }
        }
    }

    /// Push to Talk is over (channel left): the app owns the session again.
    func systemReleasedSession() {
        async("system session released") { [self] in
            guard systemOwnsSession else { return }
            systemOwnsSession = false
            sessionActive = false
            systemSessionActive = false
            if isCore { coreEnsure("app session again") }
        }
    }

    // MARK: interruption with no end (2026-11-12; decisions in MicRecoveryPure.swift)
    // Nov 11: another app took the audio and "ended" never came; a capture start then hung
    // until the page gave up (12 s), and once the mic came back only after his tap. Now the
    // session is checked again, truthfully, on a talk request, on return to the foreground, on
    // a route change, when other apps' audio stops and every 2 s while the app is open; a
    // capture start that cannot have the audio is answered at once, and every start within
    // StartLimit.seconds.

    /// Queue. True when not interrupted (any more). A decision to take the session back calls
    /// setActive(true): refused, still interrupted. fromResume: coreResume reports the end.
    @discardableResult
    private func checkInterruption(_ t: InterruptionCheck.Trigger, fromResume: Bool = false) -> Bool {
        guard let at = interruptedAt else { return true }
        let s = AVAudioSession.sharedInstance()
        let needInput = owned && (captureWanted || (conversationLive && !typingNow))
        let facts = InterruptionCheck.Facts(interrupted: true, appActive: appActive,
                                            wanted: needInput || (owned && slots.values.contains { $0.playing }),
                                            otherAudio: s.isOtherAudioPlaying, inputAvailable: Self.inputRouteReady(), needInput: needInput)
        let decision = InterruptionCheck.decide(t, facts)
        switch decision {
        case .nothing:
            return true
        case .wait:
            return false
        case .forget:
            log("interruption with no end: nothing needs the audio now, the next start activates (\(t.rawValue))")
        case .reactivate:
            if !systemOwnsSession {
                do {
                    if debugRefuseActivation { throw NativeAudioError(message: "simulated: insufficient priority", code: "ESIM") }
                    try SessionTrace.run("setActive(true)", who: "voicecore.interruption", ["how": t.rawValue]) { try s.setActive(true) }
                    sessionActive = true
                    activations += 1
                } catch {
                    interruptRefusals += 1
                    let msg = (error as? NativeAudioError)?.message ?? error.localizedDescription
                    log("still interrupted (\(t.rawValue)): \(msg)")
                    if interruptRefusals == 1 || t == .press {
                        let d: [String: Any] = ["phase": "still", "how": t.rawValue, "error": msg, "otherAudio": facts.otherAudio,
                                                "ms": Int(Date().timeIntervalSince(at) * 1000), "appState": appStateName]
                        DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-interruption", d) }
                    }
                    return false
                }
            }
        }
        interruptedAt = nil
        interruptedSinceBuild = false
        interruptRefusals = 0
        stopInterruptPoll()
        if fromResume { return true } // coreResume logs the end and starts what is wanted
        let d: [String: Any] = ["phase": "ended", "how": t.rawValue, "ms": Int(Date().timeIntervalSince(at) * 1000),
                                "activated": decision == .reactivate, "capture": captureWanted, "appState": appStateName]
        log("interruption over without an end notice (\(t.rawValue), \(d["ms"] ?? 0) ms)")
        DispatchQueue.main.async {
            NativeEventLog.shared.send("voicecore-interruption", d)
            // The page's hold (audioInterrupted) ends the usual way: audioResumed.
            AudioSessionGuard.shared.resume(reason: "interruption over (\(t.rawValue))")
        }
        if t != .press { scheduleResume(reason: "interruption over (\(t.rawValue))") } // a press starts it itself
        return true
    }

    /// Every 2 s while interrupted and the app is open (Apple: the end may never arrive).
    private func startInterruptPoll() {
        guard interruptPoll == nil else { return }
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + 2, repeating: 2)
        t.setEventHandler { [weak self] in
            self?.run("interruption check") {
                guard let self else { return }
                guard let at = self.interruptedAt, Date().timeIntervalSince(at) < 1800 else { return self.stopInterruptPoll() }
                if self.appActive { self.checkInterruption(.poll) }
            }
        }
        t.resume()
        interruptPoll = t
    }

    private func stopInterruptPoll() {
        interruptPoll?.cancel()
        interruptPoll = nil
    }

    /// Main thread: other apps' primary audio stopped (the secondary-audio hint ended).
    func otherAudioStopped() {
        async("other audio stopped") { [self] in
            if isCore, interruptedAt != nil { checkInterruption(.hintEnded) }
        }
    }

    /// What a waiting capture start waits for (read by its time limit on another thread).
    private func noteBlocker(_ b: String) {
        opLock.lock(); startBlocker = b; opLock.unlock()
    }

    /// A capture start's answer, at most once: from the engine, or after StartLimit.seconds
    /// with what it was waiting for, even if the engine queue is stuck.
    private func bounded(_ done: @escaping (Result<[String: Any], NativeAudioError>) -> Void) -> (Result<[String: Any], NativeAudioError>) -> Void {
        final class Once: @unchecked Sendable {
            let lock = NSLock()
            var fired = false
            func first() -> Bool { lock.lock(); defer { lock.unlock() }; if fired { return false }; fired = true; return true }
        }
        let once = Once()
        let t0 = Date()
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + StartLimit.seconds) { [weak self] in
            guard let self, once.first() else { return }
            self.opLock.lock()
            let blocker = self.hungName.map { "hung:\($0)" } ?? self.startBlocker
            self.opLock.unlock()
            let f = StartLimit.failure(blocker)
            CAPLog.print("AgentAudio: capture start answered after \(Int(StartLimit.seconds)) s: \(f.message)")
            let d: [String: Any] = ["blocker": blocker, "code": f.code, "ms": Int(Date().timeIntervalSince(t0) * 1000)]
            DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-start-limit", d) }
            done(.failure(NativeAudioError(message: f.message, code: f.code)))
        }
        return { r in if once.first() { done(r) } }
    }

    // MARK: silent input (2026-11-12; decisions in MicRecoveryPure.swift)
    // Buffers that keep coming but hold nothing but zeros while the page has the mic: his
    // Bluetooth hands-free mic did that for 10 to 15 s, five times on Nov 11. Climb once per
    // episode: restart the input node of the same engine (input route selected again), rebuild
    // (at most once a minute; a headset only in front). On the phone's own mic it then says it
    // gave up. A headset is never swapped for the phone's mic (V-068, 2026-12-05): the headset
    // mic is lost (the failure cue once per outage, frames held back so nothing records
    // silence, the page told "stalled") and tried again on a backoff until it sounds or the
    // headset leaves the route. The backlog and seq survive every step, so nothing already
    // captured is lost. The page hears it as engineRestarted / captureStarted / audioRoute /
    // stalled (its existing events) plus a silentInput state; the bridge as voicecore-silent.

    /// Float sample size that is not zero in 16 bits (the page's frames).
    static let oneStep: Float = 1.0 / 32767

    /// Once a second with the frame watchdog (queue), while the duplex engine runs: the route
    /// rule (V-068), so frames from the phone's mic are held back while a headset is in use and
    /// the headset's mic is selected again while the page captures.
    private func checkRoute() {
        guard isCore, let d = duplex, engine === d, d.isRunning else { return }
        routeCheck(select: owned && captureWanted, restart: true)
    }

    /// Once a second with the frame watchdog (queue).
    private func checkSilent() {
        guard isCore, !externalCapture, silentGuard, owned, let d = duplex, engine === d, d.isRunning,
              appActive || keepBg || (systemOwnsSession && systemSessionActive),
              restartWork == nil, pendingRebuild == nil, rebuildWork == nil, inputWaitSince == nil, interruptedAt == nil else { return }
        let now = ProcessInfo.processInfo.systemUptime
        let (nz, lastTap) = procQueue.sync { (lastNonZeroUp, lastTapAt) }
        // The phone's mic sounding while a headset is in use is no proof of the headset's mic.
        let onHeadsetOrPhone = routeChoice == .headset || routeChoice == .phone
        if nz > 0 && onHeadsetOrPhone { silent.sound(nz) }
        // Voice processing cancels our own playback to silence: not a deaf mic.
        if bgVoiceBusy || slots.values.contains(where: { $0.playing }) { silent.sound(now, mic: false) }
        // No buffers at all is the frame watchdog's case (checkStall), not this one.
        guard Date().timeIntervalSince(lastTap) < 1 else { return }
        let m = inputMuted()
        silentAct(silent.tick(now, capturing: captureWanted, headsetInput: routeChoice.headsetPresent, muted: m.app || m.vp,
                              hfp: Self.hfpInput(), canRebuild: appActive))
    }

    // Reply link (2026-11-23; telemetry only, ReplyLinkMeter in MicRecoveryPure.swift): how
    // much of each reply, and of the 10 s after it, the mic was exact zeros. Nothing acts on it.
    private var replyLink = ReplyLinkMeter()
    private var replyLinkSeen = (bufs: 0, zero: 0)
    /// Route notifications and interruptions (began) since launch (queue): the meter counts
    /// those while a reply is on the floor.
    private var routeNotesSeen = 0
    private var interruptionsSeen = 0

    /// Once a second with the frame watchdog (queue), while the duplex engine runs.
    private func meterReplyLink() {
        let (b, z) = procQueue.sync { (bufsSeen, zeroBufsSeen) }
        let db = max(0, b - replyLinkSeen.bufs)
        let dz = max(0, z - replyLinkSeen.zero)
        replyLinkSeen = (b, z)
        let r = SpeechOwner.shared.replyNow()
        let running = duplexRunningNow
        let m = inputMuted()
        let s = AVAudioSession.sharedInstance()
        let route = s.currentRoute
        let out = route.outputs.map { $0.portType.rawValue }.joined(separator: ",")
        // The session it plays into, read only while a reply is on the floor or watched after.
        var audio: ReplyLinkMeter.Audio?
        if r != nil || replyLink.report != nil {
            audio = ReplyLinkMeter.Audio(volume: Double(s.outputVolume), out: out,
                                         outName: route.outputs.map { $0.portName }.joined(separator: ","),
                                         input: route.inputs.map { $0.portType.rawValue }.joined(separator: ","),
                                         inName: route.inputs.map { $0.portName }.joined(separator: ","),
                                         rate: s.sampleRate, otherAudio: s.isOtherAudioPlaying,
                                         silenceHint: s.secondaryAudioShouldBeSilencedHint)
        }
        let t = ReplyLinkMeter.Tick(now: ProcessInfo.processInfo.systemUptime, reply: r?.reply, sounding: r?.sounding ?? false,
                                    bufs: running ? db : 0, zeroBufs: running ? dz : 0, hfp: Self.hfpInput(), output: out,
                                    muted: m.app || m.vp, audio: audio, routeNotes: routeNotesSeen, interruptions: interruptionsSeen)
        guard let rep = replyLink.tick(t) else { return }
        var d = rep.fields
        d["appState"] = appStateName
        log("reply link: \(d)")
        DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-reply-link", d) }
    }

    /// pageRestart while buffers flow: "silent" (a step taken now), "muted", "recovering" (an
    /// episode is under way) or "alive" (there is sound).
    private func silentPageAsked() -> String {
        let now = ProcessInfo.processInfo.systemUptime
        let nz = procQueue.sync { lastNonZeroUp }
        if nz > 0 && (routeChoice == .headset || routeChoice == .phone) { silent.sound(nz) }
        let m = inputMuted()
        let hfp = Self.hfpInput()
        if m.app || m.vp, silent.silentFor(now) >= silent.zeroLimit(hfp: hfp) { return "muted" }
        let a = silent.pageAsked(now, headsetInput: routeChoice.headsetPresent, muted: false, hfp: hfp)
        if a != .none {
            silentAct(a)
            return "silent"
        }
        return silent.step == .none ? "alive" : "recovering"
    }

    private func silentAct(_ a: SilentInputLadder.Action) {
        var d: [String: Any] = [:]
        switch a {
        case .none:
            return
        case .muted:
            d = ["step": "muted"]
        case .restart(let ms):
            d = ["step": "restart", "ms": ms]
            if let r = reselectInput() { d["reselected"] = r }
            if let e = duplex, e.isRunning { e.stop() }
            coreRestart("silent input \(ms) ms")
        case .rebuild(let ms):
            d = ["step": "rebuild", "ms": ms]
            coreRebuild("silent input \(ms) ms")
        case .lost(let ms, let cue):
            // Never the phone's mic: frames held back (no silence recorded), the page told
            // (its existing "stalled"), the existing failure cue once per outage.
            d = ["step": "lost", "ms": ms, "cue": cue]
            procQueue.sync { self.holdDeaf = true }
            state("stalled", ["ms": ms, "silent": true])
            if cue { DispatchQueue.main.async { ButtonLink.shared.micLostCue() } }
        case .retry(let n, let rebuild, let ms):
            d = ["step": "retry", "n": n, "rebuild": rebuild, "ms": ms]
            procQueue.sync { self.holdDeaf = true }
            if rebuild {
                coreRebuild("headset mic retry \(n)")
            } else {
                if let r = reselectInput() { d["reselected"] = r }
                if let e = duplex, e.isRunning { e.stop() }
                coreRestart("headset mic retry \(n)")
            }
        case .headsetGone:
            // The route has no headset now (case closed, another device): the phone's mic is right.
            d = ["step": "headsetGone"]
            procQueue.sync { self.holdDeaf = false }
        case .giveUp(let ms):
            d = ["step": "gaveUp", "ms": ms]
            state("stalled", ["ms": ms, "silent": true])
        case .recovered(let after, let ms):
            d = ["step": "recovered", "after": "\(after)", "ms": ms]
        }
        let s = AVAudioSession.sharedInstance()
        let m = inputMuted()
        d["input"] = Self.routeNames(s.currentRoute.inputs)
        d["output"] = Self.routeNames(s.currentRoute.outputs)
        d["dataSource"] = s.inputDataSource?.dataSourceName ?? ""
        d["appMuted"] = m.app
        d["vpMuted"] = m.vp
        d["otherAudio"] = s.isOtherAudioPlaying
        d["phoneMic"] = false // never since 2026-12-05 (V-068)
        d["route"] = routeChoice.name
        d["outage"] = silent.outage
        d["retries"] = silent.retries
        d["appState"] = appStateName
        log("silent input: \(d)")
        state("silentInput", d)
        let ev = d
        DispatchQueue.main.async { NativeEventLog.shared.send("voicecore-silent", ev) }
    }

    /// The input is the phone's own mic (or there is none).
    static func builtInInput() -> Bool {
        AVAudioSession.sharedInstance().currentRoute.inputs.allSatisfy { $0.portType == .builtInMic }
    }

    /// The input is a Bluetooth hands-free headset (AirPods in a call-style session): its
    /// zeros in plain quiet are not a deaf mic, so the silent ladder waits longer.
    static func hfpInput() -> Bool {
        AVAudioSession.sharedInstance().currentRoute.inputs.contains { $0.portType == .bluetoothHFP }
    }

    /// Queue. VoiceCore's voice processing as a cue meets it (listen-cue-out telemetry): vp on a
    /// running duplex engine, and that input node's ducking of other audio ("min" since
    /// 2026-11-09: what does not go through this engine is barely turned down). "none": no
    /// voice processing runs, so nothing is ducked by it.
    func voiceProcessingInfo() -> [String: Any] {
        guard vpEnabled, let d = duplex, d.isRunning else { return ["vp": false, "ducking": "none"] }
        var duck = "unknown"
        if #available(iOS 17.0, *) {
            let c = d.inputNode.voiceProcessingOtherAudioDuckingConfiguration
            switch c.duckingLevel {
            case .min: duck = "min"
            case .mid: duck = "mid"
            case .max: duck = "max"
            default: duck = "default"
            }
            if c.enableAdvancedDucking.boolValue { duck += "+advanced" }
        }
        return ["vp": true, "ducking": duck]
    }

    /// Muted by the user: the whole app's input (iOS 17, e.g. a headset mute gesture) or the
    /// voice-processing input. Never repaired, only reported.
    private func inputMuted() -> (app: Bool, vp: Bool) {
        var app = false
        if #available(iOS 17.0, *) { app = AVAudioApplication.shared.isInputMuted }
        var vp = false
        if vpEnabled, let d = duplex { vp = d.inputNode.isVoiceProcessingInputMuted }
        return (app, vp)
    }

    /// Select the headset input again (the first step, and every retry): the current one, or,
    /// when the input sits on the phone's mic while the headset is in use, the headset's mic.
    /// Never the phone's mic. Returns its type, or nil.
    private func reselectInput() -> String? {
        let s = AVAudioSession.sharedInstance()
        guard !systemOwnsSession else { return nil }
        var port: AVAudioSessionPortDescription?
        if let cur = s.currentRoute.inputs.first, cur.portType != .builtInMic {
            port = s.availableInputs?.first(where: { $0.uid == cur.uid })
        } else if case .select(let uid) = routeChoice {
            port = s.availableInputs?.first(where: { $0.uid == uid })
        }
        guard let port else { return nil }
        do {
            try SessionTrace.run("setPreferredInput(headset)", who: "voicecore.reselect") { try s.setPreferredInput(port) }
            inputPreferenceSet = true
            return port.portType.rawValue
        } catch {
            log("select input again failed: \(error.localizedDescription)")
            return nil
        }
    }

    /// Nothing wanted any more: iOS picks the input again (the headset, if it is there).
    private func clearInputPreference(_ why: String) {
        inputPreferenceSet = false
        do { try SessionTrace.run("setPreferredInput(nil)", who: "voicecore.clear", ["why": why]) { try AVAudioSession.sharedInstance().setPreferredInput(nil) } } catch {
            log("clear input preference failed: \(error.localizedDescription)")
        }
        log("input preference cleared (\(why))")
    }

    // MARK: self-test hooks (simulator only: SelfTestLog under FV_SELFTEST_JS)

    func debugSimulate(_ what: String) {
        async("simulate \(what)") { [self] in
            log("simulate \(what)")
            if what.hasPrefix("stall:") {
                let sec = Double(what.dropFirst(6)) ?? 3
                procQueue.sync { self.debugDropUntil = Date().addingTimeInterval(sec) }
            } else if what.hasPrefix("zero:") {
                // A deaf mic: buffers keep coming, every sample zero, for this many seconds.
                let sec = Double(what.dropFirst(5)) ?? 6
                procQueue.sync { self.debugZeroUntil = Date().addingTimeInterval(sec) }
            } else if what.hasPrefix("refuseActivation:") {
                // iOS keeps the session with the other app (a call): taking it back is refused.
                debugRefuseActivation = what.hasSuffix("on")
            } else if what == "routeChange" {
                // A route notification (as when the other app lets go of the route).
                NotificationCenter.default.post(name: AVAudioSession.routeChangeNotification, object: AVAudioSession.sharedInstance(),
                                                userInfo: [AVAudioSessionRouteChangeReasonKey: AVAudioSession.RouteChangeReason.routeConfigurationChange.rawValue])
            } else if what.hasPrefix("silentGuard:") {
                // silentGuard:on|off, and assumeSound (the simulator's own mic may be all zero).
                silentGuard = what.hasSuffix("on")
                let assume = silentGuard
                procQueue.sync { self.debugAssumeSound = assume }
                silent.reset(ProcessInfo.processInfo.systemUptime)
            } else if what == "configChange" {
                // What iOS does on a route or format change: the engine stops, then says so.
                guard let e = engine else { return }
                e.stop()
                NotificationCenter.default.post(name: .AVAudioEngineConfigurationChange, object: e)
            } else if what == "mediaReset" {
                duplex?.stop()
                outEngine?.stop()
                engine?.stop()
                NotificationCenter.default.post(name: AVAudioSession.mediaServicesWereResetNotification, object: AVAudioSession.sharedInstance())
            } else if what == "headsetLost" {
                // As if the route had been a headset and is now the speaker (a Mac took it).
                lastHeadsetDesc = "BluetoothA2DPOutput:Simulated AirPods"
                noteRoute(AVAudioSession.sharedInstance().currentRoute, prevHadHeadset: true, reason: "simulated", prev: nil)
            } else if what == "headsetBack" {
                SpeakerGuard.shared.simulateHeadsetBack() // as noteRoute does when the headset is the output again
                DispatchQueue.main.async { AudioSessionGuard.shared.emit?("audioRouteBack", ["now": "simulated"]) }
            } else if what == "interruptionBegan" {
                // iOS stops the engine before it says so.
                engine?.stop()
                NotificationCenter.default.post(name: AVAudioSession.interruptionNotification, object: AVAudioSession.sharedInstance(),
                                                userInfo: [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue])
            }
        }
    }
}

// MARK: backlog (pure; ios/scripts/test-backlog.sh compiles this part on its own)
// BEGIN FrameBacklog
/// Frames kept while capture runs in the background, oldest dropped past maxSamples.
struct FrameBacklog {
    struct Entry {
        let seq: Int
        let t: Double
        let n: Int // samples
        let pcm: Data
    }

    var maxSamples: Int
    private(set) var entries: [Entry] = []
    private(set) var samples = 0
    private(set) var dropped = 0 // samples dropped as the oldest

    init(maxSamples: Int) { self.maxSamples = maxSamples }

    mutating func append(_ e: Entry) {
        entries.append(e)
        samples += e.n
        var cut = 0
        while samples > maxSamples, cut < entries.count - 1 {
            samples -= entries[cut].n
            dropped += entries[cut].n
            cut += 1
        }
        if cut > 0 { entries.removeFirst(cut) }
    }

    /// Entries with seq > after, oldest first, up to `limit` samples (always at least one);
    /// more: entries after these remain.
    func page(after: Int, limit: Int) -> (entries: [Entry], more: Bool) {
        guard let start = entries.firstIndex(where: { $0.seq > after }) else { return ([], false) }
        var out: [Entry] = []
        var n = 0
        var i = start
        while i < entries.count, out.isEmpty || n + entries[i].n <= limit {
            out.append(entries[i])
            n += entries[i].n
            i += 1
        }
        return (out, i < entries.count)
    }

    mutating func resetDropped() { dropped = 0 }

    mutating func clear() {
        entries.removeAll()
        samples = 0
        dropped = 0
    }
}
// END FrameBacklog
