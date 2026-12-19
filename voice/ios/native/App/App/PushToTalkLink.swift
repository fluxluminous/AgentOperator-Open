// PushToTalkLink.swift: Apple's Push to Talk (PushToTalk framework) for Agent Operator, so a
// press with the phone locked in a pocket reaches his agent (2026-11-11). No switch since
// 2026-11-12: the channel is joined whenever something can use it (a Bluetooth button saved as
// his, or the old switch was on), at launch and right after a button is paired
// (LockTalkWant). An internal kill flag (ptt_path_on, from the bridge's lockTalkPath setting
// through the page) turns the path off; leaving the channel from the system UI is his "no"
// until he retries in Settings or pairs a button.
//
// How it works:
//  - One channel, named after the target session ("Operator" by default). Joining needs the
//    app in front and a tap (the switch). iOS keeps the channel across launches and reboots;
//    the manager is created at every launch while the switch is on (AppDelegate), as Apple
//    requires, and the restoration delegate gives the name back.
//  - A transmission starts from the system Talk button (Lock Screen, Dynamic Island), a wired
//    or CarPlay play/pause button (accessory events), or the app (talk()). iOS plays its own
//    start and end tones and activates the audio session itself (didActivate): only then is
//    the mic opened, and we never call setActive for it.
//  - Capture: if the page's native mic (AgentAudio) is already running with input, its frames
//    are taken (no second engine on the input); otherwise a small engine of our own records.
//    Either way every sample goes to a WAV file on disk at once, so the words survive a frozen
//    page, a crash or a dead network.
//  - Delivery: with the app in front, the page takes the recording (claim) and sends it the
//    normal way (same uid, pending bubble, delivery states, sending ticks, spoken reply). In the
//    background or locked, or when the page does not answer within 2.5 s, this file sends it
//    itself: words on the phone (NativeTranscriber, 2026-12-17) posted as text to api/stt, then POST api/sessions/{sid}/send with message_id = uid, the same id
//    the page would use, so the bridge never types it twice. Retries with backoff while the app
//    has time, and again at every launch, foreground and transmission. The page later shows
//    what was sent natively (bubble plus delivery ticks) and acknowledges it (done).
//  - Reply while locked (experiment): with no push server, after a native send with the app
//    in the background we keep a background task (about 25 s), poll the session, and if the
//    reply is ready in time, mark the agent as the active speaker (setActiveRemoteParticipant)
//    and play its first sentences through api/tts. Whether iOS allows that without a push is
//    what telemetry (ptt-reply) will tell. A pushtotalk APNs push from the bridge is the real
//    fix: PTTReplyPush.swift (2026-11-12); the watcher runs only when the bridge has no key.
//  - One stable route (2026-11-12, PTTHold): iOS deactivates the session about 2 s after every
//    transmission. An idle phone lets a Mac that shares the AirPods take them (automatic
//    switching: seen in the Mac's Bluetooth log, a browser there asked for them every second
//    and won the moment this phone went idle). So when a transmission ends the agent is made
//    the channel's active speaker at once (Apple: stop, then the participant, is batched
//    without deactivating the session) and stays it until nothing has happened for
//    ptt_hold_s seconds (default 600; 0: off, the old behaviour). The session stays active
//    the allowed way (the system's own activation) and the AirPods stay on the call profile.
//    A press under the kept speaker clears it first (nil), then asks for its transmission and
//    records only after iOS hands the session over (PTTPress, 2026-11-12 evening: begun under
//    the speaker, iOS muted the app's input for the whole press, 5 of 5 presses silent). A
//    capture that stays digital silence is restarted within the same press, once.
// Telemetry (no words) straight to the bridge: ptt-join, ptt-leave, ptt-begin {source},
// ptt-session {phase}, ptt-hold {op}, session-trace (every Push to Talk call and callback),
// ptt-audio-active, ptt-end {ms}, ptt-sent {path}, ptt-fail {reason}, ptt-reply.
// Simulator: PushToTalk does not exist there (PTInstantiationError invalidPlatform). With
// FV_PTT_SIM=1 in the environment a simulated channel drives the same code (selftest only).

import AVFoundation
import Capacitor
import Network
import PushToTalk
import UIKit

// MARK: settings

enum LockTalkSettings {
    static let enabledKey = "ptt_enabled"
    static let sidKey = "ptt_target_sid"
    static let nameKey = "ptt_target_name"
    static let channelKey = "ptt_channel_uuid"
    static let defaultName = "Operator"

    static let pathKey = "ptt_path_on"     // the internal kill flag: default on, never shown
    static let leftKey = "ptt_user_left"   // he left the channel from the system UI
    static let buttonsKey = "button_devices" // ButtonStore.key: buttons saved as his
    static let holdKey = "ptt_hold_s"      // PTTHold: seconds the agent stays the speaker after the last use; 0 off

    static var holdSeconds: Double {
        get { PTTHold.clamp(UserDefaults.standard.object(forKey: holdKey) as? Double ?? PTTHold.defaultSeconds) }
        set { UserDefaults.standard.set(PTTHold.clamp(newValue), forKey: holdKey) }
    }

    static let cueKey = "ptt_cue_mode" // PTTCueMode: how a locked press's capture engine plays the listening cue
    static var cueMode: PTTCueMode {
        get { PTTCueMode(rawValue: UserDefaults.standard.string(forKey: cueKey) ?? "") ?? .standard }
        set { UserDefaults.standard.set(newValue.rawValue, forKey: cueKey) }
    }

    static let toneGainKey = "ptt_tone_gain_db" // PTTTone: plain gain on the listening tone in a transmission (lockListenGainDb)
    static var toneGainDb: Double {
        get { PTTTone.clampGainDb(UserDefaults.standard.object(forKey: toneGainKey) as? Double ?? 0) }
        set { UserDefaults.standard.set(PTTTone.clampGainDb(newValue), forKey: toneGainKey) }
    }

    /// The lock screen talk path is wanted now (LockTalkWant). The setter is the old switch
    /// (an older page still calls setEnabled).
    static var enabled: Bool {
        get { LockTalkWant.wanted(pathOn: pathOn, userLeft: userLeft, legacySwitch: legacySwitch, buttons: buttonCount) }
        set { UserDefaults.standard.set(newValue, forKey: enabledKey); if newValue { userLeft = false } }
    }
    static var legacySwitch: Bool { UserDefaults.standard.bool(forKey: enabledKey) }
    static var pathOn: Bool {
        get { UserDefaults.standard.object(forKey: pathKey) as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: pathKey) }
    }
    static var userLeft: Bool {
        get { UserDefaults.standard.bool(forKey: leftKey) }
        set { UserDefaults.standard.set(newValue, forKey: leftKey) }
    }
    static var buttonCount: Int {
        UserDefaults.standard.data(forKey: buttonsKey).flatMap { (try? JSONSerialization.jsonObject(with: $0)) as? [Any] }?.count ?? 0
    }
    static var targetSid: String? {
        get { UserDefaults.standard.string(forKey: sidKey).flatMap { $0.isEmpty ? nil : $0 } }
        set { UserDefaults.standard.set(newValue ?? "", forKey: sidKey) }
    }
    static var targetName: String {
        get { UserDefaults.standard.string(forKey: nameKey).flatMap { $0.isEmpty ? nil : $0 } ?? defaultName }
        set { UserDefaults.standard.set(newValue, forKey: nameKey) }
    }
    /// One channel id for this install, made once.
    static var channelUUID: UUID {
        if let s = UserDefaults.standard.string(forKey: channelKey), let u = UUID(uuidString: s) { return u }
        let u = UUID()
        UserDefaults.standard.set(u.uuidString, forKey: channelKey)
        return u
    }
    /// Selftest only: a simulated channel (the simulator has no PushToTalk).
    static var simulated: Bool { ProcessInfo.processInfo.environment["FV_PTT_SIM"] == "1" }
}

// MARK: driver (Apple's channel manager, or a simulated one for the selftest)

protocol PTTDriver: AnyObject {
    var kind: String { get }
    var activeChannel: UUID? { get }
    func start(_ done: @escaping (String?) -> Void)
    func join(_ uuid: UUID, name: String)
    func leave(_ uuid: UUID)
    func setName(_ uuid: UUID, name: String)
    func begin(_ uuid: UUID)
    func stop(_ uuid: UUID)
    func setRemote(_ uuid: UUID, name: String?, done: @escaping (String?) -> Void)
    func setDuplex(_ uuid: UUID, full: Bool, done: @escaping (String?) -> Void)
}

final class ApplePTTDriver: NSObject, PTTDriver, PTChannelManagerDelegate, PTChannelRestorationDelegate {
    let kind = "apple"
    private var manager: PTChannelManager?
    private weak var link: PushToTalkLink?
    init(link: PushToTalkLink) { self.link = link }

    var activeChannel: UUID? { manager?.activeChannelUUID }

    func start(_ done: @escaping (String?) -> Void) {
        PTChannelManager.channelManager(delegate: self, restorationDelegate: self) { [weak self] m, error in
            DispatchQueue.main.async {
                if let error { return done(Self.describe(error)) }
                self?.manager = m
                done(m == nil ? "no manager" : nil)
            }
        }
    }

    func join(_ uuid: UUID, name: String) {
        SessionTrace.note("requestJoinChannel", who: "ptt.call")
        manager?.requestJoinChannel(channelUUID: uuid, descriptor: PTChannelDescriptor(name: name, image: nil))
    }

    func leave(_ uuid: UUID) {
        SessionTrace.note("leaveChannel", who: "ptt.call")
        manager?.leaveChannel(channelUUID: uuid)
    }

    func setName(_ uuid: UUID, name: String) {
        manager?.setChannelDescriptor(PTChannelDescriptor(name: name, image: nil), channelUUID: uuid) { [weak self] e in
            if let e { self?.main { self?.link?.failed("descriptor", Self.describe(e)) } }
        }
    }

    func begin(_ uuid: UUID) {
        SessionTrace.note("requestBeginTransmitting", who: "ptt.call")
        manager?.requestBeginTransmitting(channelUUID: uuid)
    }

    func stop(_ uuid: UUID) {
        SessionTrace.note("stopTransmitting", who: "ptt.call")
        manager?.stopTransmitting(channelUUID: uuid)
    }

    func setRemote(_ uuid: UUID, name: String?, done: @escaping (String?) -> Void) {
        guard let m = manager else { return done("no manager") }
        let op = name == nil ? "setActiveRemoteParticipant(nil)" : "setActiveRemoteParticipant(agent)"
        let t0 = Date()
        SessionTrace.note(op, who: "ptt.call")
        m.setActiveRemoteParticipant(name.map { PTParticipant(name: $0, image: nil) }, channelUUID: uuid) { e in
            SessionTrace.note(op, who: "ptt.done", error: e, ms: Int(Date().timeIntervalSince(t0) * 1000),
                              e.map { ["why": Self.describe($0)] } ?? [:])
            DispatchQueue.main.async { done(e.map(Self.describe)) }
        }
    }

    func setDuplex(_ uuid: UUID, full: Bool, done: @escaping (String?) -> Void) {
        guard let m = manager else { return done("no manager") }
        let op = full ? "setTransmissionMode(fullDuplex)" : "setTransmissionMode(halfDuplex)"
        m.setTransmissionMode(full ? .fullDuplex : .halfDuplex, channelUUID: uuid) { e in
            SessionTrace.note(op, who: "ptt.done", error: e, e.map { ["why": Self.describe($0)] } ?? [:])
            DispatchQueue.main.async { done(e.map(Self.describe)) }
        }
    }

    private func main(_ f: @escaping () -> Void) { Thread.isMainThread ? f() : DispatchQueue.main.async(execute: f) }

    // PTChannelManagerDelegate
    func channelManager(_ m: PTChannelManager, didJoinChannel uuid: UUID, reason: PTChannelJoinReason) {
        SessionTrace.note("didJoinChannel", who: "ptt.cb", ["reason": reason == .channelRestoration ? "restored" : "joined"])
        m.setServiceStatus(.ready, channelUUID: uuid) { _ in }
        // The transmission mode is set by the link (applyDuplex: full duplex while the hold is on).
        if #available(iOS 17.0, *) {
            // Wired headset, CarPlay and classic Bluetooth play/pause start and end a transmission.
            m.setAccessoryButtonEventsEnabled(true, channelUUID: uuid) { _ in }
        }
        main { self.link?.joined(uuid, reason: reason == .channelRestoration ? "restored" : "joined") }
    }

    func channelManager(_ m: PTChannelManager, didLeaveChannel uuid: UUID, reason: PTChannelLeaveReason) {
        let r = ["unknown", "user", "app", "system"]
        let name = r.indices.contains(reason.rawValue) ? r[reason.rawValue] : "\(reason.rawValue)"
        SessionTrace.note("didLeaveChannel", who: "ptt.cb", ["reason": name])
        main { self.link?.left(uuid, reason: name) }
    }

    func channelManager(_ m: PTChannelManager, channelUUID: UUID, didBeginTransmittingFrom source: PTChannelTransmitRequestSource) {
        let s: String
        switch source {
        case .userRequest: s = "system"
        case .developerRequest: s = "app"
        case .handsfreeButton: s = "accessory"
        default: s = "unknown"
        }
        SessionTrace.note("didBeginTransmitting", who: "ptt.cb", ["source": s])
        main { self.link?.began(source: s) }
    }

    func channelManager(_ m: PTChannelManager, channelUUID: UUID, didEndTransmittingFrom source: PTChannelTransmitRequestSource) {
        SessionTrace.note("didEndTransmitting", who: "ptt.cb", ["source": source.rawValue])
        main { self.link?.ended() }
    }

    func channelManager(_ m: PTChannelManager, receivedEphemeralPushToken token: Data) {
        // The bridge's push sender needs it (replies on a locked phone, PTTReplyPush.swift). Never logged.
        main {
            self.link?.pushToken = token
            PTTReplyPush.shared.tokenChanged(token)
        }
    }

    func incomingPushResult(channelManager: PTChannelManager, channelUUID: UUID, pushPayload: [String: Any]) -> PTPushResult {
        // The bridge pushed: the reply to his Lock Screen message is ready. The agent is the
        // speaker now (iOS activates the session); PTTReplyPush fetches and plays it, or lets go.
        let p = PTTPushPayload.parse(pushPayload, fallbackName: LockTalkSettings.targetName)
        SessionTrace.note("incomingPush", who: "ptt.cb", ["test": p.test])
        DispatchQueue.main.async {
            PushToTalkLink.shared.pushSetsSpeaker()
            PTTReplyPush.shared.incoming(p)
        }
        return .activeRemoteParticipant(PTParticipant(name: p.speaker, image: nil))
    }

    func channelManager(_ m: PTChannelManager, didActivate session: AVAudioSession) {
        SessionTrace.note("didActivate", who: "ptt.cb")
        main { self.link?.activated() }
    }

    func channelManager(_ m: PTChannelManager, didDeactivate session: AVAudioSession) {
        SessionTrace.note("didDeactivate", who: "ptt.cb")
        main { self.link?.deactivated() }
    }

    func channelManager(_ m: PTChannelManager, failedToJoinChannel uuid: UUID, error: Error) {
        SessionTrace.note("failedToJoin", who: "ptt.cb", error: error, ["why": Self.describe(error)])
        main { self.link?.failed("join", Self.describe(error)) }
    }

    func channelManager(_ m: PTChannelManager, failedToLeaveChannel uuid: UUID, error: Error) {
        SessionTrace.note("failedToLeave", who: "ptt.cb", error: error, ["why": Self.describe(error)])
        main { self.link?.failed("leave", Self.describe(error)) }
    }

    func channelManager(_ m: PTChannelManager, failedToBeginTransmittingInChannel uuid: UUID, error: Error) {
        SessionTrace.note("failedToBegin", who: "ptt.cb", error: error, ["why": Self.describe(error)])
        main { self.link?.failed("begin", Self.describe(error)) }
    }

    func channelManager(_ m: PTChannelManager, failedToStopTransmittingInChannel uuid: UUID, error: Error) {
        SessionTrace.note("failedToStop", who: "ptt.cb", error: error, ["why": Self.describe(error)])
        main { self.link?.failed("stop", Self.describe(error)) }
    }

    // PTChannelRestorationDelegate: quick, no network (Apple).
    func channelDescriptor(restoredChannelUUID uuid: UUID) -> PTChannelDescriptor {
        PTChannelDescriptor(name: LockTalkSettings.targetName, image: nil)
    }

    static func describe(_ e: Error) -> String {
        let n = e as NSError
        if n.domain == PTChannelError.errorDomain, let c = PTChannelError.Code(rawValue: n.code) {
            let names: [PTChannelError.Code: String] = [
                .unknown: "unknown", .channelNotFound: "channelNotFound", .channelLimitReached: "channelLimitReached",
                .callActive: "callActive", .transmissionInProgress: "transmissionInProgress",
                .transmissionNotFound: "transmissionNotFound", .appNotForeground: "appNotForeground",
                .deviceManagementRestriction: "deviceManagementRestriction", .screenTimeRestriction: "screenTimeRestriction",
                .transmissionNotAllowed: "transmissionNotAllowed",
            ]
            return names[c] ?? "channel-\(n.code)"
        }
        if n.domain == PTInstantiationError.errorDomain, let c = PTInstantiationError.Code(rawValue: n.code) {
            let names: [PTInstantiationError.Code: String] = [
                .unknown: "unknown", .invalidPlatform: "invalidPlatform",
                .missingBackgroundMode: "missingBackgroundMode", .missingPushServerEnvironment: "missingPushServerEnvironment",
                .missingEntitlement: "missingEntitlement", .instantiationAlreadyInProgress: "instantiationAlreadyInProgress",
            ]
            return names[c] ?? "instantiation-\(n.code)"
        }
        return "\(n.domain)-\(n.code)"
    }
}

/// The simulator has no PushToTalk: this stands in for the system so the selftest drives the
/// same link, capture and delivery code. The session is activated here, as iOS would.
final class SimulatedPTTDriver: PTTDriver {
    let kind = "simulated"
    private weak var link: PushToTalkLink?
    private(set) var activeChannel: UUID?
    init(link: PushToTalkLink) { self.link = link }

    func start(_ done: @escaping (String?) -> Void) { DispatchQueue.main.async { done(nil) } }
    func join(_ uuid: UUID, name: String) {
        activeChannel = uuid
        DispatchQueue.main.async { self.link?.joined(uuid, reason: "joined") }
    }
    func leave(_ uuid: UUID) {
        activeChannel = nil
        DispatchQueue.main.async { self.link?.left(uuid, reason: "app") }
    }
    func setName(_ uuid: UUID, name: String) {}
    func begin(_ uuid: UUID) { simulateBegin(source: "app") }
    func stop(_ uuid: UUID) {
        if ignoreStops > 0 { ignoreStops -= 1; return } // selftest: iOS does not end it (the stuck case)
        simulateEnd()
    }
    /// Selftest: the next n stops are not answered (as iOS at 1:44 AM 2026-11-19).
    var ignoreStops = 0
    // As iOS: the session is active while he transmits or a speaker is set; a speaker set
    // right after the stop keeps it (no deactivation in between); activation is told once.
    private var remote = false
    private var transmitting = false
    private var live = false
    private(set) var fullDuplex = false

    func setRemote(_ uuid: UUID, name: String?, done: @escaping (String?) -> Void) {
        DispatchQueue.main.async {
            self.remote = name != nil
            done(nil)
            if name != nil { self.activate() } else { self.settle() }
        }
    }

    func setDuplex(_ uuid: UUID, full: Bool, done: @escaping (String?) -> Void) {
        fullDuplex = full
        DispatchQueue.main.async { done(nil) }
    }

    func simulateBegin(source: String) {
        DispatchQueue.main.async {
            if self.remote && !self.fullDuplex { // half duplex: no transmission while the agent speaks
                self.link?.failed("begin", "transmissionNotAllowed")
                return
            }
            self.transmitting = true
            self.link?.began(source: source)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { self.activate() }
        }
    }

    func simulateEnd() {
        DispatchQueue.main.async {
            self.transmitting = false
            self.link?.ended()
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { self.settle() }
        }
    }

    private func activate() {
        guard !live else { return }
        live = true
        try? AVAudioSession.sharedInstance().setActive(true)
        link?.activated()
    }

    private func settle() {
        guard live, !remote, !transmitting else { return }
        live = false
        link?.deactivated()
    }
}

// MARK: the link

final class PushToTalkLink {
    static let shared = PushToTalkLink()

    /// To the page (PushToTalk plugin "ptt" events). Main thread.
    var emit: ((String, [String: Any]) -> Void)?
    var pushToken: Data?
    let store = PTTStore()
    private let capture = PTTCapture()
    private var driver: PTTDriver?
    private var driverStarting = false
    private var afterStart: [() -> Void] = []
    private(set) var state = "off" // off, starting, ready, joined, error
    private(set) var lastError: String?
    private var isJoined = false
    private var wantJoin = false
    private var joinRefused = false // a join failed (permission declined): no auto join until Retry or a pairing

    struct Transmission {
        let uid: String
        let sid: String?
        let name: String
        let source: String
        let beganAt: Date
        var activatedAt: Date?
        var capturing = false
        var quiet = false   // a Bluetooth button's silent send: confirm only, no reply spoken
        var discard = false // cancelled or a quick press: nothing is kept
        var sawActivation = false   // didActivate since the begin
        var sawDeactivation = false // didDeactivate since the begin (the last one's, late)
        /// The app asked iOS to stop it (his release, a cancel, a restart). After that nothing may
        /// restart it: 1:44:02 AM 2026-11-19 a dead check that came 182 ms after the release
        /// restarted it, the new transmission had no press left to end it and ran for minutes,
        /// and every later press only queued behind it (PTTPress.orphan).
        var stopAsked = false
        /// Ended for being left open (no button held, an orphan): kept as "stale", never sent.
        var staleWhy: String?
    }
    private var tx: Transmission?
    private var pendingSource: String? // a begin the app asked for (talk(), BLE) before the system confirms

    // One stable route (PTTHold): the agent kept as the channel's active speaker between
    // transmissions, so iOS keeps the session (and the AirPods) with this app.
    /// iOS has the channel's session active now (between didActivate and didDeactivate). Main thread.
    private(set) var sessionLive = false
    private var sessionLiveAt: Date?
    private var holding = false       // iOS was told the agent speaks, and not yet that it stopped
    private var replySpeaker = false  // a reply speaker (push or watcher) set it and has not let go
    private var lastUse = Date.distantPast
    private var holdTimer: DispatchWorkItem?
    private var duplexFull = false    // iOS confirmed full duplex: a press may transmit while the agent is the speaker
    private var holdBlocked = false   // a begin was refused under the hold: no hold until the next join or setting
    private var beginRetried = false
    private var beginAfterEnd = false  // a button press came while the last transmission was still ending
    private var restarted = false      // this press restarted its dead transmission once (PTTPress)
    private var restarting = false     // between that stop and the new begin

    // Bluetooth talk button hooks (ButtonLink.swift). buttonObserver: ("live", {uid, capture})
    // once the mic records, ("fail", {op, reason}) when a transmission cannot begin or record.
    var buttonObserver: ((String, [String: Any]) -> Void)?
    private var pendingQuiet = false
    private var stopWanted = false    // released before iOS confirmed the begin: stop as soon as it does
    private var discardWanted = false
    var joined: Bool { isJoined && driver != nil }

    // Delivery
    private var pageSeenAt = Date.distantPast
    private var inflight: Set<String> = []
    private var timers: [String: DispatchWorkItem] = [:]
    private var observers: [NSObjectProtocol] = []
    private let reply = PTTReplyWatcher()
    // Service back (2026-11-13, driving): what waited goes now, not at the end of its backoff
    // (up to 60 s) or at the next time the app comes to the front.
    private var pathMonitor: NWPathMonitor?
    private var pathUp = true

    static let pageGrace: TimeInterval = 2.5

    private init() {}

    /// Supported here: a real device (the framework), or the simulated channel in a selftest.
    var supported: Bool {
        #if targetEnvironment(simulator)
        return LockTalkSettings.simulated
        #else
        return StoreRules.applePushToTalk(store: ShellSettings.storeBuild) // a store copy has no Push to Talk entitlement
        #endif
    }

    // MARK: launch and switch

    /// AppDelegate.didFinishLaunching: Apple wants the manager made at every launch while a
    /// channel may exist, or the system tears the channel down.
    func launch() {
        let nc = NotificationCenter.default
        observers.append(nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            self?.retryAll(why: "active")
            self?.sync(why: "active") // joins only with the app in front
        })
        NativeEventLog.shared.ensureBaseURL()
        let m = NWPathMonitor()
        m.pathUpdateHandler = { [weak self] path in
            let up = path.status == .satisfied
            DispatchQueue.main.async {
                guard let self else { return }
                let was = self.pathUp
                self.pathUp = up
                if up && !was { self.retryAll(why: "network") }
            }
        }
        m.start(queue: DispatchQueue.global(qos: .utility))
        pathMonitor = m
        PTTReplyPush.shared.launch() // replies pushed by the bridge (token, await, playback)
        store.recoverInterrupted()
        if LockTalkSettings.enabled && supported { startDriver { } }
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in self?.retryAll(why: "launch") }
    }

    private func startDriver(_ then: @escaping () -> Void) {
        if driver != nil && !driverStarting { return then() }
        afterStart.append(then)
        guard !driverStarting else { return }
        driverStarting = true
        state = "starting"
        let d: PTTDriver = LockTalkSettings.simulated ? SimulatedPTTDriver(link: self) : ApplePTTDriver(link: self)
        driver = d
        d.start { [weak self] err in
            guard let self else { return }
            self.driverStarting = false
            if let err {
                self.driver = nil
                self.state = "error"
                self.lastError = err
                PushToTalkLink.tele("ptt-fail", ["reason": "manager-\(err)"])
                self.emitState()
            } else {
                self.state = "ready"
                self.lastError = nil
                if let active = d.activeChannel {
                    // The system kept the channel (restored at launch).
                    self.isJoined = true
                    self.state = "joined"
                    if !LockTalkSettings.enabled { d.leave(active) } else { self.applyDuplex() }
                }
                self.emitState()
            }
            let waiting = self.afterStart
            self.afterStart = []
            waiting.forEach { $0() }
        }
    }

    /// The switch. On: make the manager and join (the app is in front; this is his tap). Off: leave.
    func setEnabled(_ on: Bool, sid: String?, name: String?) {
        if let name, !name.isEmpty { LockTalkSettings.targetName = name }
        if sid != nil { LockTalkSettings.targetSid = sid }
        LockTalkSettings.enabled = on
        guard supported else { return }
        PTTReplyPush.shared.enabledChanged(on)
        if on {
            wantJoin = true
            startDriver { [weak self] in
                guard let self, let d = self.driver, LockTalkSettings.enabled else { return }
                if self.isJoined { self.wantJoin = false; return self.emitState() }
                d.join(LockTalkSettings.channelUUID, name: LockTalkSettings.targetName)
            }
        } else {
            wantJoin = false
            if let d = driver, let ch = d.activeChannel ?? (isJoined ? LockTalkSettings.channelUUID : nil) { d.leave(ch) }
            emitState()
        }
    }

    /// Join when wanted and possible (the app in front), leave when not wanted any more. No
    /// switch: called when the app becomes active, after a button is paired or forgotten, on
    /// the kill flag and on his Retry. Main thread.
    func sync(why: String) {
        guard supported else { return }
        let want = LockTalkSettings.enabled
        if !want {
            wantJoin = false
            if let d = driver, let ch = d.activeChannel ?? (isJoined ? LockTalkSettings.channelUUID : nil) {
                PushToTalkLink.tele("ptt-auto", ["op": "leave", "why": why])
                d.leave(ch)
            }
            return emitState()
        }
        let active = UIApplication.shared.applicationState == .active
        guard LockTalkWant.shouldJoin(wanted: want, joined: isJoined, joining: wantJoin || joinRefused, appActive: active) else {
            return emitState()
        }
        PushToTalkLink.tele("ptt-auto", ["op": "join", "why": why])
        wantJoin = true
        startDriver { [weak self] in
            guard let self, let d = self.driver, LockTalkSettings.enabled else { self?.wantJoin = false; return }
            if self.isJoined { self.wantJoin = false; return self.emitState() }
            d.join(LockTalkSettings.channelUUID, name: LockTalkSettings.targetName)
        }
    }

    /// A button was just saved as his: the path is wanted (his "no" from the system UI is
    /// over: pairing is asking again), joined now; iOS asks its permission here the first time.
    func buttonPaired() {
        LockTalkSettings.userLeft = false
        joinRefused = false
        sync(why: "button paired")
    }

    /// Settings' Retry: his "no" is over, join again.
    func retry() {
        LockTalkSettings.userLeft = false
        joinRefused = false
        lastError = nil
        if state == "error" { state = driver == nil ? "off" : "ready" }
        sync(why: "retry")
    }

    /// The internal kill flag (the page passes the bridge's lockTalkPath).
    func setPath(_ on: Bool) {
        guard on != LockTalkSettings.pathOn else { return }
        LockTalkSettings.pathOn = on
        PushToTalkLink.tele("ptt-path", ["on": on])
        PTTReplyPush.shared.enabledChanged(LockTalkSettings.enabled)
        sync(why: on ? "path on" : "path off")
    }

    /// The selected session changed: the channel shows its name, and presses go to it.
    func setTarget(sid: String?, name: String?) {
        let n = (name?.isEmpty == false ? name! : LockTalkSettings.defaultName)
        let changed = n != LockTalkSettings.targetName
        LockTalkSettings.targetSid = sid
        LockTalkSettings.targetName = n
        if changed, isJoined, let d = driver { d.setName(d.activeChannel ?? LockTalkSettings.channelUUID, name: n) }
    }

    /// The app's own talk button, a Bluetooth button (or a test). The system's Talk button
    /// needs no call. quiet: confirm only. discard (on release): nothing is kept. false: not
    /// joined (on), or nothing to stop (off).
    @discardableResult
    func talk(_ on: Bool, source: String = "app", quiet: Bool = false, discard: Bool = false) -> Bool {
        guard driver != nil, isJoined else { return false }
        if on && source == "ble" && PTTTapGate.gateMs > 0 && tx == nil && !beginAfterEnd {
            // The tap gate (build 18, PTTTapGate): a button's press asks for its transmission only once
            // it has been held gateMs. A quick tap never opens and closes a transmission, so it never
            // moves the headset between profiles (the 11:02 AM wedge: three taps, three flips).
            gateWork?.cancel()
            pendingSource = source
            pendingQuiet = quiet
            let w = DispatchWorkItem { [weak self] in
                guard let self, self.gateWork != nil else { return }
                self.gateWork = nil
                _ = self.talkNow(true, source: source, quiet: quiet)
            }
            gateWork = w
            gateAt = Date()
            DispatchQueue.main.asyncAfter(deadline: .now() + PTTTapGate.gateMs / 1000, execute: w)
            return true
        }
        if !on, let g = gateWork {
            g.cancel()
            gateWork = nil
            pendingSource = nil
            PushToTalkLink.tele("ptt-tap-gated", ["heldMs": Int(Date().timeIntervalSince(gateAt) * 1000), "appState": Self.appState()])
            return true
        }
        return talkNow(on, source: source, quiet: quiet, discard: discard)
    }
    private var gateWork: DispatchWorkItem?
    private var gateAt = Date()

    private func talkNow(_ on: Bool, source: String, quiet: Bool, discard: Bool = false) -> Bool {
        guard let d = driver, isJoined else { return false }
        let ch = d.activeChannel ?? LockTalkSettings.channelUUID
        if on {
            pendingSource = source
            pendingQuiet = quiet
            stopWanted = false
            discardWanted = false
            restarted = false
            restarting = false
            // A button's multi-press: the previous press's transmission is still ending. Begin
            // again once it has (ended/deactivated), so this press gets its own transmission.
            if let t = tx {
                if PTTPress.orphan(source: t.source, stopAsked: t.stopAsked) {
                    // Nobody holds it (no stop was ever asked): it would never end and this press
                    // would wait behind it for good. It ends unsent; this press begins after it.
                    PushToTalkLink.tele("ptt-orphan", ["source": t.source, "ageMs": Int(Date().timeIntervalSince(t.beganAt) * 1000),
                                                       "capturing": t.capturing, "appState": Self.appState()])
                    tx?.staleWhy = "the mic was left open after a release"
                    tx?.stopAsked = true
                    stopTone(why: "orphan")
                    d.stop(ch)
                    watchEnd(t.uid)
                }
                beginAfterEnd = true
                return true
            }
            // The agent is kept as the speaker: a transmission begun under it records silence
            // (PTTPress). Clear it first, then ask; iOS then hands the session over as usual.
            if PTTPress.yieldFirst(holding: holding, replySpeaker: replySpeaker) {
                yieldSpeaker(why: "press") { [weak self] in
                    guard let self, self.pendingSource != nil, self.tx == nil else { return }
                    d.begin(ch)
                }
                return true
            }
            d.begin(ch)
        } else {
            stopTone(why: discard ? "cancel" : "release") // the listening tone ends at the release, not at iOS's end
            if beginAfterEnd {
                // That press was short too, or it ended while its dead transmission restarted.
                beginAfterEnd = false
                pendingSource = nil
                if restarting { restarting = false; buttonObserver?("dead", ["reason": "the microphone gave no sound; press again"]) }
                return true
            }
            if discard { discardWanted = true; tx?.discard = true }
            if tx == nil {
                guard pendingSource != nil else { return false }
                stopWanted = true // iOS has not begun yet: began() stops it
                return true
            }
            tx?.stopAsked = true // released: no dead check may restart it now
            d.stop(ch)
            if let u = tx?.uid { watchEnd(u) }
            holdStart(why: "stop") // right behind the stop: iOS batches the two, the session never goes idle
        }
        return true
    }

    // MARK: one stable route (PTTHold)

    private func nowMs() -> Double { Date().timeIntervalSince1970 * 1000 }

    /// The hold may be used: on, and iOS confirmed full duplex (else a press would be refused).
    private var holdReady: Bool { PTTHold.ready(seconds: LockTalkSettings.holdSeconds, fullDuplex: duplexFull, blocked: holdBlocked) }

    private var holdWanted: Bool {
        holdReady && PTTHold.keep(seconds: LockTalkSettings.holdSeconds, joined: isJoined, lastUseMs: lastUse.timeIntervalSince1970 * 1000, nowMs: nowMs())
    }

    /// The channel's transmission mode follows the hold setting. Joined, restored, or the setting changed.
    private func applyDuplex() {
        guard let d = driver, isJoined else { return }
        let full = PTTHold.fullDuplex(seconds: LockTalkSettings.holdSeconds)
        holdBlocked = false
        if !full { duplexFull = false }
        d.setDuplex(d.activeChannel ?? LockTalkSettings.channelUUID, full: full) { [weak self] err in
            guard let self else { return }
            self.duplexFull = full && err == nil
            PushToTalkLink.tele("ptt-hold", ["op": "duplex", "full": full, "err": err ?? ""])
            self.emitState()
        }
    }

    /// A transmission ended (or is ending): the agent becomes, or stays, the active speaker.
    private func holdStart(why: String, retry: Bool = true) {
        lastUse = Date()
        guard holdWanted, let d = driver else { return }
        armHoldTimer()
        if holding && sessionLive { return } // kept already: nothing to tell iOS
        holding = true
        let t0 = Date(), wasLive = sessionLive
        d.setRemote(d.activeChannel ?? LockTalkSettings.channelUUID, name: LockTalkSettings.targetName) { [weak self] err in
            guard let self else { return }
            PushToTalkLink.tele("ptt-hold", ["op": "set", "why": why, "err": err ?? "", "ms": Int(Date().timeIntervalSince(t0) * 1000),
                                             "wasLive": wasLive, "live": self.sessionLive, "appState": Self.appState()])
            if err != nil {
                // Refused (still transmitting, say): once more shortly; ended() also asks.
                self.holding = false
                if retry {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in
                        guard let self, !self.holding, self.tx == nil else { return }
                        self.holdStart(why: "retry", retry: false)
                    }
                }
                return
            }
            if self.sessionLive && self.tx == nil { self.announceSession() }
        }
    }

    private func armHoldTimer() {
        holdTimer?.cancel()
        let ms = PTTHold.remainingMs(seconds: LockTalkSettings.holdSeconds, lastUseMs: lastUse.timeIntervalSince1970 * 1000, nowMs: nowMs())
        guard ms > 0 else { return }
        let w = DispatchWorkItem { [weak self] in self?.holdCheck() }
        holdTimer = w
        DispatchQueue.main.asyncAfter(deadline: .now() + ms / 1000 + 0.05, execute: w)
    }

    /// The hold's time is up (or the setting changed): let the speaker go unless something runs.
    private func holdCheck() {
        guard holding else { return }
        // VoiceCore running on this session (the app in front, or its mic kept in the
        // background) counts as use: letting go would stop it, and it would hold the session anyway.
        NativeAudio.shared.queue.async {
            let core = NativeAudio.shared.engineRunningNow
            DispatchQueue.main.async { [weak self] in
                guard let self, self.holding else { return }
                if PTTHold.inUse(transmitting: self.tx != nil || self.pendingSource != nil, replySpeaker: self.replySpeaker, coreRunning: core) {
                    self.lastUse = Date()
                }
                if self.holdWanted { return self.armHoldTimer() }
                self.holdEnd(why: LockTalkSettings.holdSeconds > 0 ? "idle" : "off")
            }
        }
    }

    private func holdEnd(why: String) {
        holdTimer?.cancel()
        holdTimer = nil
        guard holding else { return }
        holding = false
        let liveMs = sessionLiveAt.map { Int(Date().timeIntervalSince($0) * 1000) } ?? -1
        PushToTalkLink.tele("ptt-hold", ["op": "clear", "why": why, "liveMs": liveMs, "live": sessionLive, "appState": Self.appState()])
        guard let d = driver, isJoined else { return }
        d.setRemote(d.activeChannel ?? LockTalkSettings.channelUUID, name: nil) { _ in }
    }

    /// A press comes while the agent is the speaker (kept, or a reply): the speaker goes first
    /// (nil), as Apple's receive-then-transmit order has it, and `then` asks for the
    /// transmission. The hold stays on: the agent is set again right behind this press's stop.
    private func yieldSpeaker(why: String, then: (() -> Void)? = nil) {
        holdTimer?.cancel()
        holdTimer = nil
        let wasHolding = holding, wasReply = replySpeaker
        holding = false
        replySpeaker = false
        guard let d = driver, isJoined else { then?(); return }
        let t0 = Date()
        d.setRemote(d.activeChannel ?? LockTalkSettings.channelUUID, name: nil) { [weak self] err in
            guard let self else { return }
            PushToTalkLink.tele("ptt-hold", ["op": "yield", "why": why, "err": err ?? "", "ms": Int(Date().timeIntervalSince(t0) * 1000),
                                             "holding": wasHolding, "reply": wasReply, "live": self.sessionLive, "appState": Self.appState()])
            then?()
        }
    }

    /// A pushed reply made the agent the speaker (incomingPushResult): iOS keeps the session.
    func pushSetsSpeaker() {
        replySpeaker = true
        if holdReady { holding = true; lastUse = Date(); armHoldTimer() }
    }

    /// The session is active with nobody transmitting: a reply waiting for it may play. Sent on
    /// activation, and where no activation will come because the session never went idle.
    private func announceSession() {
        if PTTReplyPush.shared.sessionActivated() { return } // a pushed reply plays now
        reply.sessionActivated() // a reply being played to him (setActiveRemoteParticipant)
    }

    /// The page passes the bridge's lockTalkHoldSec (seconds; 0: off, the old half duplex way).
    func setHold(seconds: Double) {
        let s = PTTHold.clamp(seconds)
        guard s != LockTalkSettings.holdSeconds else { return }
        LockTalkSettings.holdSeconds = s
        PushToTalkLink.tele("ptt-hold", ["op": "setting", "seconds": s])
        if !PTTHold.fullDuplex(seconds: s) { holdEnd(why: "off") } // the speaker goes before half duplex
        applyDuplex()
        holdCheck()
        emitState()
    }

    /// The page passes the bridge's lockCueMode (PTTCueMode) and lockListenGainDb (PTTTone); the
    /// next press uses them.
    func setCue(mode: String, toneGainDb: Double? = nil) {
        var changed = false
        if let m = PTTCueMode(rawValue: mode), m != LockTalkSettings.cueMode {
            LockTalkSettings.cueMode = m
            PushToTalkLink.tele("ptt-cue-mode", ["mode": m.rawValue])
            changed = true
        }
        if let g = toneGainDb, PTTTone.clampGainDb(g) != LockTalkSettings.toneGainDb {
            LockTalkSettings.toneGainDb = g
            PushToTalkLink.tele("ptt-tone-gain", ["db": LockTalkSettings.toneGainDb])
            changed = true
        }
        if changed { emitState() }
    }

    /// A button's Cancel: the transmission in progress ends unsent; otherwise the newest
    /// recording not yet with the bridge (under 30 s old) is deleted. A send already posted
    /// cannot be undone. Returns what was discarded.
    @discardableResult
    func discard(why: String) -> String {
        if tx != nil || pendingSource != nil {
            talk(false, discard: true)
            PushToTalkLink.tele("ptt-discard", ["why": why, "what": "transmission"])
            return "transmission"
        }
        let now = Date().timeIntervalSince1970 * 1000
        guard let it = store.all().last(where: { ["recorded", "uploading", "transcribed"].contains($0.state) && now - $0.created < 30000 }) else { return "nothing" }
        timers[it.uid]?.cancel()
        store.delete(it.uid) // an upload in flight finds it gone and stops before sending
        PushToTalkLink.tele("ptt-discard", ["why": why, "what": it.state])
        emit?("ptt", ["type": "discarded", "uid": it.uid])
        return it.state
    }

    /// A button's Stop speaking: the reply experiment (locked) and a pushed reply stop.
    func stopReply(why: String) {
        reply.cancel(why: why)
        PTTReplyPush.shared.cancel(why: why)
    }

    /// Another button's "Send silently" (NativeDictation, ButtonLink.swift): the recording in
    /// progress, a transmission or the app's own (the Action button), ends quiet: confirm only,
    /// its reply not spoken. Call it right before ending the recording.
    func markQuiet() {
        tx?.quiet = true
        external?.quiet = true
        if pendingSource != nil { pendingQuiet = true }
    }

    /// The app's own recording (the Action button) was marked quiet: its reply is not spoken.
    var externalQuiet: Bool { external?.quiet ?? false }

    func status() -> [String: Any] {
        var s: [String: Any] = [
            "supported": supported, "enabled": LockTalkSettings.enabled, "state": state, "joined": isJoined,
            "auto": true, "pathOn": LockTalkSettings.pathOn, "userLeft": LockTalkSettings.userLeft, "buttons": LockTalkSettings.buttonCount,
            "transmitting": tx != nil, "target": LockTalkSettings.targetName, "driver": driver?.kind ?? "none",
            "pending": store.all().filter { $0.state != "sent" }.count, "version": 1,
            "holdS": LockTalkSettings.holdSeconds, "cueMode": LockTalkSettings.cueMode.rawValue, "holding": holding, "sessionLive": sessionLive, "fullDuplex": duplexFull,
            "lastMutedMs": lastMutedMs, "lastPeakDb": lastPeakDb, "lastSpeechMs": lastSpeechMs, "listenLoop": capture.listenLoopPlaying || tonePlaying,
            "tone": tone?.how ?? "none", "toneGainDb": LockTalkSettings.toneGainDb,
        ]
        if let e = lastError { s["error"] = e }
        if let sid = LockTalkSettings.targetSid { s["sid"] = sid }
        s["replyPush"] = PTTReplyPush.shared.isRegistered // the bridge has this phone's push token
        return s
    }

    private func emitState() { emit?("ptt", ["type": "state", "status": status()]) }

    // MARK: Action button (ActionTalk.swift): a recording the app starts itself, no channel

    /// A native send succeeded (main thread): the Action button speaks the reply of its own.
    var sentObserver: ((PTTItem) -> Void)?
    /// The page took a recording ("claimed") or is done with it ("sent", "handled"). Main thread.
    var pageObserver: ((String, PTTItem) -> Void)?
    /// How much of the last recording's start was written as silence (ms): the spoken name.
    private(set) var lastMutedMs = 0
    /// The last recording's voiced time (ms) and what the accidental press guard made of it.
    private(set) var lastSpeechMs = 0
    private(set) var lastPeakDb = -120 // the last recording's peak (dBFS), for the selftest
    private(set) var lastVerdict = ActionGuard.Verdict.send
    /// A recording was thrown away as an accidental press (main thread): (item, why).
    var discardObserver: ((PTTItem, String) -> Void)?
    /// Doubtful sends waiting out their undo time: uid -> until (ms).
    private var undoHeld: [String: Double] = [:]

    #if targetEnvironment(simulator)
    func simulateAudio(_ pcm: Data?) { capture.simAudio = pcm }
    #endif

    /// A press inside the undo time of a doubtful send: it is taken back. False: nothing waiting.
    func undo(_ uid: String) -> Bool {
        guard let until = undoHeld.removeValue(forKey: uid), Date().timeIntervalSince1970 * 1000 < until,
              let it = store.load(uid), it.state == "recorded", !inflight.contains(uid) else { return false }
        timers[uid]?.cancel()
        store.delete(uid)
        PushToTalkLink.tele("action-discard", ["why": "undo", "speechMs": it.speechMs ?? -1, "clipMs": it.ms, "source": it.source])
        StatusCues.on { $0.dropped(uid: uid) }
        emit?("ptt", ["type": "discarded", "uid": uid])
        return true
    }

    /// Thrown away as an accidental press: nothing is sent; whoever started it plays the cancel cue.
    private func discardGuarded(_ it: PTTItem, why: String, detail: String) {
        store.delete(it.uid)
        PushToTalkLink.tele("action-discard", ["why": why, "speechMs": it.speechMs ?? -1, "clipMs": it.ms, "source": it.source, "by": detail])
        let gone = it.uid
        StatusCues.on { $0.dropped(uid: gone) }
        emit?("ptt", ["type": "discarded", "uid": it.uid])
        discardObserver?(it, why)
    }
    /// A Push to Talk transmission is starting or running.
    var transmitting: Bool { tx != nil || pendingSource != nil }
    private var external: Transmission?
    var externalUid: String? { external?.uid }
    /// A talk as NativeTalk's sweep sees it (main thread): "live" while it records, its stored
    /// state after, nil when the store has it no more.
    func talkState(_ uid: String) -> String? {
        if tx?.uid == uid || external?.uid == uid { return "live" }
        return store.load(uid)?.state
    }

    /// Start recording now into the same store as a transmission (the audio session is the
    /// caller's business). useFrames: take VoiceCore's frames (its engine has the input).
    /// onLevel: (peak dBFS, ms) per chunk, on the capture queue. Main thread.
    /// quiet: a Bluetooth button's silent send. preRollFromT (ms since 1970, frames only): the
    /// recording starts with VoiceCore's frames from then on (OwnMicLink: the moment before the press).
    func externalBegin(source: String, sid: String?, name: String, useFrames: Bool, quiet: Bool = false, preRollFromT: Double? = nil,
                       onLevel: ((Float, Double) -> Void)? = nil) throws -> (uid: String, capture: String) {
        guard tx == nil, pendingSource == nil, external == nil else { throw PTTFail(why: "busy") }
        var t = Transmission(uid: UUID().uuidString.lowercased(), sid: sid, name: name, source: source, beganAt: Date())
        t.activatedAt = t.beganAt
        t.capturing = true
        t.quiet = quiet
        store.save(PTTItem(uid: t.uid, sid: sid, name: name, created: t.beganAt.timeIntervalSince1970 * 1000, ms: 0,
                           source: source, state: "recording"))
        capture.onLevel = onLevel
        do {
            let how = try capture.start(to: store.wavURL(t.uid), useFrames: useFrames, preRollFromT: preRollFromT)
            external = t
            reply.cancel(why: "new recording")
            NativeAudio.shared.endTypingForTransmission()
            emit?("ptt", ["type": "begin", "uid": t.uid, "source": source, "sid": sid ?? ""])
            return (t.uid, how)
        } catch {
            capture.onLevel = nil
            store.delete(t.uid)
            throw error
        }
    }

    /// The Action button's spoken name plays now: the first `ms` of the recording are silence.
    func externalMute(ms: Double) { if external != nil, ms > 0 { capture.mute(ms: ms) } }

    /// A button's listening cue plays now: the next `ms` of this transmission's recording are
    /// silence (also when the recording starts a moment later).
    func cueMute(ms: Double) { if (tx ?? external) != nil, ms > 0 { capture.mute(ms: ms) } }

    /// The transmission records and iOS no longer holds the app's input muted
    /// (AVAudioApplication.isInputMuted false; it holds it about a second after didActivate).
    /// Thirteenth build: the twelfth looked for a first non-zero sample, which came while iOS
    /// still reported the input muted (11:50 PM presses, micAfterActiveMs 0 with inputMuted true).
    /// Main thread.
    func micLive() -> Bool {
        guard let t = tx ?? external, t.capturing else { return false } // external: the own mic (OwnMicLink)
        return !Self.inputMutedBySystem()
    }

    /// The listening cue through this transmission's own capture engine (the one that holds the
    /// input in the Push to Talk session), at `volume`. False: the recording takes VoiceCore's
    /// frames or has not started; the caller plays it on VoiceCore's engine or a player. Main thread.
    /// loop: the listening loop after the cue (PTTCapture.playCue), at loopGain.
    /// The loop means "the mic is truly open" (the owner, 2026-11-18): when the cue's gate let the cue
    /// go at its cap with iOS still holding the input, the loop waits for the input (loopWhenLive).
    func playCueOnCapture(_ buf: AVAudioPCMBuffer, volume: Float, loop: AVAudioPCMBuffer? = nil, loopGain: Float = 1,
                          report: @escaping ([String: Any]) -> Void) -> Bool {
        guard let t = tx ?? external, t.capturing, !t.stopAsked else { return false }
        let live = micLive()
        let now = live && loop != nil && tone == nil
        guard capture.playCue(buf, volume: volume, loop: now ? loop : nil, loopGain: loopGain, report: report) else { return false }
        let cueMs = Double(buf.frameLength) / buf.format.sampleRate * 1000
        if now, let l = loop {
            toneStarted(uid: t.uid, how: "capture", loop: l, gain: loopGain, signal: toneSignal, afterCueMs: cueMs)
        } else if let l = loop {
            toneWhenLive(l, gain: loopGain, signal: toneSignal, notBefore: Date().addingTimeInterval(cueMs / 1000))
        }
        return true
    }

    // MARK: the listening tone (sixteenth build, 2026-11-19)
    //
    // Build 15 played the in-app listening loop only on a transmission's own capture engine
    // (capture "engine"). Every press made with the page's mic live in the background records
    // VoiceCore's frames (capture "frames"), and there the loop was never started: only the
    // bloop played, on VoiceCore's engine. Now the loop follows the bloop on whichever engine
    // records (the capture engine's node, else a VoiceCore slot: its voice processing keeps it
    // out of the recording), as soon as iOS has given this press the input, and it stops at the
    // release, a cancel, a failure or the end, whichever comes first. Same samples and level as
    // the page's (state_listening.wav, the page's 1 s linear fade-in). Telemetry: tone-start
    // {afterBeginMs, signal, route, level, how}, tone-stop {why, playedMs}.

    /// What opened the cue's gate for this press (ButtonLink, before the cue): for tone-start.
    var toneSignal = ""
    private var tone: (uid: String, how: String, at: Date, signal: String)?
    private var toneGen = 0           // bumps on every stop: a pending start that sees another gen gives up
    private var toneWaiting = false   // a start waits for the input (no tone-stop line without one)
    private var tonePlayer: AVAudioPlayer?
    private static let toneSlot = "ptt-listen-tone"

    /// Main thread: the tone once this press's input is live (unmuted PTTCueGate.micSteadyMs) and
    /// not before `notBefore` (the end of the bloop); nothing if it stops or ends first.
    func toneWhenLive(_ l: AVAudioPCMBuffer, gain: Float, signal: String, notBefore: Date) {
        guard let t = tx ?? external, !t.stopAsked, tone == nil else { return }
        toneWaiting = true
        toneWait(l, gain: gain, signal: signal, uid: t.uid, gen: toneGen, notBefore: notBefore, since: nil)
    }

    private func toneWait(_ l: AVAudioPCMBuffer, gain: Float, signal: String, uid: String, gen: Int, notBefore: Date, since: Date?) {
        let delay = max(PTTCueGate.pollMs / 1000, notBefore.timeIntervalSinceNow)
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self, gen == self.toneGen, let t = self.tx ?? self.external, t.uid == uid else { return }
            let live = t.capturing && self.micLive()
            let s = live ? (since ?? Date()) : nil
            switch PTTTone.step(capturing: t.capturing, stopAsked: t.stopAsked, playing: self.tone != nil,
                                unmutedForMs: s.map { Date().timeIntervalSince($0) * 1000 }) {
            case .never: return
            case .wait: return self.toneWait(l, gain: gain, signal: signal, uid: uid, gen: gen, notBefore: notBefore, since: s)
            case .start: break
            }
            let late = Date().timeIntervalSince(notBefore) > 0.25 // waited on the mic after the bloop
            if self.capture.playLoop(l, gain: gain) {
                self.toneStarted(uid: uid, how: "capture", loop: l, gain: gain, signal: signal, afterCueMs: 0, late: late)
            } else {
                self.toneOnEngine(l, gain: gain, signal: signal, uid: uid, late: late)
            }
        }
    }

    /// Main thread: the tone on VoiceCore's engine (the recording takes its frames), faded in over
    /// 1 s with the slot's volume (the page's linear ramp); a plain looping player when no engine runs.
    private func toneOnEngine(_ l: AVAudioPCMBuffer, gain: Float, signal: String, uid: String, late: Bool) {
        let gen = toneGen
        let slot = Self.toneSlot
        tone = (uid, "pending", Date(), signal) // held while the queue answers: no second start
        NativeAudio.shared.async("listen tone") {
            let na = NativeAudio.shared
            var engine = false
            if ActionOut.engineReady {
                na.store(key: slot, buffer: l)
                if case .success(let info) = na.play(id: slot, key: slot, at: 0, rate: 1, volume: 0, loop: true),
                   info["held"] as? Bool != true {
                    engine = true
                    for i in 1...PTTTone.fadeSteps { // 1 s linear fade-in, as cues.js
                        na.queue.asyncAfter(deadline: .now() + PTTTone.fadeS * Double(i) / Double(PTTTone.fadeSteps)) {
                            na.setVolume(id: slot, volume: gain * Float(i) / Float(PTTTone.fadeSteps))
                        }
                    }
                }
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                guard gen == self.toneGen, let t = self.tx ?? self.external, t.uid == uid, !t.stopAsked else {
                    if engine { NativeAudio.shared.async("listen tone stop") { NativeAudio.shared.stop(id: slot) } }
                    if self.tone?.how == "pending" { self.tone = nil }
                    return
                }
                self.tone = nil
                if engine {
                    self.toneStarted(uid: uid, how: "engine", loop: l, gain: gain, signal: signal, afterCueMs: 0, late: late)
                } else if SpeakerGuard.shared.allows("ptt-tone"), let url = ActionOut.bundled("state_listening"), let p = try? AVAudioPlayer(contentsOf: url) {
                    p.numberOfLoops = -1
                    p.volume = 0
                    p.play()
                    p.setVolume(gain, fadeDuration: PTTTone.fadeS)
                    self.tonePlayer = p
                    self.toneStarted(uid: uid, how: "player", loop: l, gain: gain, signal: signal, afterCueMs: 0, late: late)
                }
            }
        }
    }

    private func toneStarted(uid: String, how: String, loop: AVAudioPCMBuffer, gain: Float, signal: String, afterCueMs: Double, late: Bool = false) {
        let at = Date().addingTimeInterval(afterCueMs / 1000) // the capture node plays it right after the bloop
        tone = (uid, how, at, signal)
        toneWaiting = false
        let began = (tx ?? external)?.beganAt ?? at
        PushToTalkLink.tele("tone-start", ["afterBeginMs": Int(at.timeIntervalSince(began) * 1000), "signal": signal, "how": how,
                                           "late": late, "route": AVAudioSession.sharedInstance().currentRoute.outputs.first?.portType.rawValue ?? "none",
                                           "level": PTTTone.levelDb(peak: PTTCapture.peak(loop), gain: gain), "gain": Double(gain), "gainDb": LockTalkSettings.toneGainDb,
                                           "inputMuted": Self.inputMutedBySystem(), "appState": Self.appState()])
    }

    /// The tone given to the cue on VoiceCore's engine (ActionCues.listen, the recording takes its frames).
    func toneAfterEngineCue(_ l: AVAudioPCMBuffer, gain: Float, cueMs: Double) {
        guard let t = tx ?? external, !t.stopAsked, tone == nil else { return }
        toneWhenLive(l, gain: gain, signal: toneSignal, notBefore: Date().addingTimeInterval(cueMs / 1000))
    }

    /// Main thread: the tone stops now (release, cancel, failure, restart, end). Idempotent.
    func stopTone(why: String) {
        toneGen += 1
        let waited = toneWaiting
        toneWaiting = false
        guard let t = tone else {
            if waited { PushToTalkLink.tele("tone-stop", ["why": why, "playedMs": 0, "started": false, "appState": Self.appState()]) }
            return
        }
        tone = nil
        switch t.how {
        case "capture": capture.stopLoop()
        case "player": tonePlayer?.stop(); tonePlayer = nil
        default: NativeAudio.shared.async("listen tone stop") { NativeAudio.shared.stop(id: Self.toneSlot) }
        }
        PushToTalkLink.tele("tone-stop", ["why": why, "how": t.how, "playedMs": max(0, Int(Date().timeIntervalSince(t.at) * 1000)),
                                          "signal": t.signal, "appState": Self.appState()])
    }

    var tonePlaying: Bool { tone != nil && tone?.how != "pending" }

    /// Selftest only: the next recordings use an engine of their own even when VoiceCore has the
    /// input (the background case on the phone), so the simulator plays the cue on it.
    private(set) var forceOwnEngine = false

    /// Stop the recording the app started. discard: nothing is kept. Returns true when it
    /// was kept and goes out (page or native send), false when dropped (discarded, too short).
    @discardableResult
    /// stale: closed by the app, not by his release (left open, a call, the mic went away): kept
    /// for him to look at, never sent (OwnMicLink; the same rule as a transmission left open).
    func externalEnd(discard: Bool, why: String, stale: String? = nil) -> Bool {
        guard var t = external else { return false }
        external = nil
        if discard { t.discard = true }
        if let stale, !discard { t.staleWhy = stale }
        finishCapture(t, why: why)
        capture.onLevel = nil
        return !t.discard && store.load(t.uid) != nil
    }

    // MARK: driver events (main thread)

    func joined(_ uuid: UUID, reason: String) {
        isJoined = true
        wantJoin = false
        joinRefused = false
        state = "joined"
        lastError = nil
        PushToTalkLink.tele("ptt-join", ["reason": reason, "driver": driver?.kind ?? "?"])
        if !LockTalkSettings.enabled { driver?.leave(uuid) } else { applyDuplex() }
        emitState()
    }

    func left(_ uuid: UUID, reason: String) {
        NativeAudio.shared.systemReleasedSession() // VoiceCore: the app owns its session again
        isJoined = false
        holdTimer?.cancel()
        holdTimer = nil
        holding = false
        replySpeaker = false
        sessionLive = false
        duplexFull = false
        state = driver == nil ? "off" : "ready"
        PushToTalkLink.tele("ptt-leave", ["reason": reason])
        // Left from the system UI: his "no", kept until he retries or pairs a button.
        if reason == "user" || reason == "system" {
            LockTalkSettings.userLeft = true
            PTTReplyPush.shared.enabledChanged(false)
        }
        emitState()
    }

    func failed(_ op: String, _ reason: String) {
        lastError = "\(op): \(reason)"
        if op == "begin" || op == "capture" { stopTone(why: "failed") }
        PushToTalkLink.tele("ptt-fail", ["reason": "\(op)-\(reason)", "appState": Self.appState(), "holding": holding])
        if op == "begin", holding, let d = driver {
            // The kept speaker stood in the way of his transmission (full duplex not in force
            // after all): his press comes first. Let the speaker go, no hold until the next
            // join, and begin once more if the app asked (the button is still his to release).
            holdBlocked = true
            holdEnd(why: "begin refused: \(reason)")
            if pendingSource != nil && !beginRetried {
                beginRetried = true
                let ch = d.activeChannel ?? LockTalkSettings.channelUUID
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
                    guard let self, self.pendingSource != nil, self.tx == nil else { return }
                    PushToTalkLink.tele("ptt-begin-retry", ["why": reason])
                    d.begin(ch)
                }
                return
            }
        }
        if op == "begin" { beginRetried = false }
        if op == "begin" { pendingSource = nil; pendingQuiet = false; stopWanted = false; discardWanted = false }
        if op == "begin" || op == "capture" { buttonObserver?("fail", ["op": op, "reason": reason]) }
        if op == "join" { wantJoin = false; joinRefused = true; state = "ready" }
        emit?("ptt", ["type": "failed", "op": op, "reason": reason])
        emitState()
    }

    func began(source: String) {
        let mine = source == "app"
        let src = mine ? (pendingSource ?? "app") : source
        pendingSource = nil
        if let e = external { external = nil; finishCapture(e, why: "ptt begin"); capture.onLevel = nil } // one capture at a time
        var t = Transmission(uid: UUID().uuidString.lowercased(), sid: LockTalkSettings.targetSid, name: LockTalkSettings.targetName,
                             source: src, beganAt: Date())
        t.quiet = mine && pendingQuiet
        t.discard = mine && discardWanted
        let stopNow = mine && stopWanted
        pendingQuiet = false
        discardWanted = false
        stopWanted = false
        tx = t
        beginRetried = false
        restarting = false
        lastUse = Date()
        // Begun by iOS itself (the Lock Screen Talk button, an accessory) under the kept speaker:
        // the speaker goes now, and the capture waits for the hand-over like any other.
        let underSpeaker = PTTPress.yieldFirst(holding: holding, replySpeaker: replySpeaker)
        if underSpeaker { yieldSpeaker(why: "began under speaker") }
        if stopNow { DispatchQueue.main.async { [weak self] in self?.talk(false) } } // released before iOS began
        // Muted means the mic is off (OwnMic.swift, MutedPress): a transmission iOS began itself
        // (the Lock Screen Talk button, an accessory) ends at once, nothing kept. The app's own
        // requests never begin while muted (ButtonLink and the Action button refuse first).
        if !mine, MutedPress.refuses(muted: OwnMicLink.muted) {
            tx?.discard = true
            PushToTalkLink.tele("ptt-muted", ["source": src, "appState": Self.appState()])
            ButtonCue.muted()
            DispatchQueue.main.async { [weak self] in _ = self?.talk(false, discard: true) }
        }
        reply.cancel(why: "new transmission") // his turn now
        PTTReplyPush.shared.cancel(why: "new transmission")
        // Every voice stops, as a hold on the in-app mic; a reply a Bluetooth press holds paused
        // keeps its place (its fate follows this recording: OwnMicLink.followHeld, rule G).
        VoiceBarge.now(why: "ptt-\(src)", keepHeld: src == "ble" && NowPlayingLink.shared.replyState == .paused)
        retryAll(why: "transmission") // the app has time now: older recordings not yet sent go too
        NativeAudio.shared.endTypingForTransmission() // a transmission takes the mic back from the keyboard
        PushToTalkLink.tele("ptt-begin", ["source": src, "appState": Self.appState(), "uid": t.uid,
                                          "holding": underSpeaker, "live": sessionLive, "restart": restarted])
        emit?("ptt", ["type": "begin", "uid": t.uid, "source": src, "sid": t.sid ?? ""])
        // Never record at the begin: under a kept speaker that was pure silence (PTTPress).
        // didActivate starts the capture; if the session simply stays active with neither an
        // activation nor a deactivation, Apple's full duplex rule applies and it starts later.
        waitForActivation(t.uid)
        watchOpen(t.uid, from: t.beganAt, unheldSince: nil)
        // lockCueMode "begin" (Apple DTS, forum 775256): the engine is set up and started here,
        // in didBeginTransmitting. If iOS will not start it before the activation, didActivate
        // starts it as before. Never under the kept speaker (that recorded silence, PTTPress).
        if LockTalkSettings.cueMode.startAtBegin && !underSpeaker && !stopNow { startCapture(early: true) }
    }

    /// No hand-over came while the session stayed active: Apple's full duplex case (no
    /// didActivate when the session is already active). Record then; the dead check guards it.
    private func waitForActivation(_ uid: String) {
        DispatchQueue.main.asyncAfter(deadline: .now() + PTTPress.noActivationMs / 1000) { [weak self] in
            guard let self, let t = self.tx, t.uid == uid else { return }
            let since = Date().timeIntervalSince(t.beganAt) * 1000
            guard PTTPress.captureWithoutActivation(sinceBeginMs: since, sessionLive: self.sessionLive,
                                                    activated: t.sawActivation, deactivated: t.sawDeactivation) else { return }
            PushToTalkLink.tele("ptt-capture-noactivation", ["afterBeginMs": Int(since), "appState": Self.appState(), "early": t.capturing])
            if t.capturing { // started at the begin: no activation will come, the gate and the dead check start now
                self.buttonObserver?("active", ["uid": t.uid, "how": "noactivation"])
                return self.watchDead(t.uid, from: Date())
            }
            self.startCapture(how: "noactivation")
        }
    }

    /// iOS activated the session: the mic may open now (also in the background).
    func activated() {
        let was = sessionLive
        sessionLive = true
        if !was { sessionLiveAt = Date() }
        NativeAudio.shared.systemActivatedSession() // VoiceCore: the system owns the session now
        PushToTalkLink.tele("ptt-session", ["phase": "activated", "tx": tx != nil, "holding": holding, "again": was,
                                            "sinceUseMs": Int(Date().timeIntervalSince(lastUse) * 1000), "appState": Self.appState()])
        if tx == nil { return announceSession() }
        tx?.sawActivation = true
        if let t = tx, t.capturing { // started at the begin (lockCueMode "begin"): the cue's gate and the dead check start now
            buttonObserver?("active", ["uid": t.uid, "how": "activation"])
            watchDead(t.uid, from: Date())
            return
        }
        startCapture(how: "activation")
    }

    /// The session is active and a transmission runs: record it (once). how: what said so
    /// (activation, noactivation), for the cue's gate and tone-start.
    private func startCapture(early: Bool = false, how activeHow: String = "activation") {
        guard var t = tx, !t.capturing else { return }
        t.activatedAt = Date()
        t.capturing = true
        tx = t
        if !early { buttonObserver?("active", ["uid": t.uid, "how": activeHow]) } // the button's listening cue may follow (PTTCueGate)
        // VoiceCore's frame watchdog pauses from here, not only once our engine runs: 1:44:01 AM
        // 2026-11-19 our engine took 4.1 s to start and the watchdog restarted VoiceCore inside
        // that window (route overridden to the speaker, input muted). Back on below if the
        // recording takes VoiceCore's frames (then VoiceCore must keep them coming).
        if !early { NativeAudio.shared.setExternalCapture(true) }
        let item = PTTItem(uid: t.uid, sid: t.sid, name: t.name, created: t.beganAt.timeIntervalSince1970 * 1000,
                           ms: 0, source: t.source, state: "recording")
        store.save(item)
        let url = store.wavURL(t.uid)
        let ms = Int(Date().timeIntervalSince(t.beganAt) * 1000)
        let mode = LockTalkSettings.cueMode
        Self.nativeMicLive { [weak self] live in
            guard let self, let cur = self.tx, cur.uid == t.uid else { return }
            do {
                self.capture.mode = mode
                let how = try self.capture.start(to: url, useFrames: live && !self.forceOwnEngine)
                if how == "frames" { NativeAudio.shared.setExternalCapture(false) }
                self.buttonObserver?("live", ["uid": t.uid, "capture": how])
                PushToTalkLink.tele("ptt-audio-active", ["afterBeginMs": ms, "capture": how, "appState": Self.appState(),
                                                                "inputMuted": Self.inputMutedBySystem(), "restart": self.restarted,
                                                                "mode": mode.rawValue, "vp": self.capture.vp, "early": early,
                                                                "inputs": AVAudioSession.sharedInstance().currentRoute.inputs.map { $0.portType.rawValue }.joined(separator: ",")])
                // Started at the begin: the dead check counts from the activation (iOS holds the input till then).
                if !early || self.tx?.sawActivation == true { self.watchDead(t.uid, from: Date()) }
            } catch where early {
                // Not before the activation: didActivate starts it (the recording never pays).
                PushToTalkLink.tele("ptt-capture-early", ["ok": false, "err": error.localizedDescription, "appState": Self.appState()])
                self.tx?.capturing = false
                if self.tx?.sawActivation == true { self.startCapture() } // the activation came meanwhile
            } catch {
                NativeAudio.shared.setExternalCapture(false)
                self.stopTone(why: "failed")
                PushToTalkLink.tele("ptt-fail", ["reason": "capture-\(error.localizedDescription)"])
                self.emit?("ptt", ["type": "failed", "op": "capture", "reason": error.localizedDescription])
                self.buttonObserver?("fail", ["op": "capture", "reason": error.localizedDescription])
            }
        }
    }

    /// Every 0.5 s for the first seconds of a capture: still nothing but digital silence (the
    /// 17:30 to 17:33 presses: input muted by iOS for 22 and 31 s) restarts the transmission in
    /// the same press, once, instead of recording silence until the release.
    private func watchDead(_ uid: String, from: Date) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
            guard let self, let t = self.tx, t.uid == uid, t.capturing, !t.discard, !t.stopAsked else { return }
            let ms = Date().timeIntervalSince(from) * 1000
            let sound = self.capture.heardSound()
            let muted = Self.inputMutedBySystem()
            let hfp = AVAudioSession.sharedInstance().currentRoute.inputs.contains { $0.portType == .bluetoothHFP }
            if PTTPress.restart(sinceCaptureMs: ms, sound: sound, inputMuted: muted, hfp: hfp, restarted: self.restarted, released: t.stopAsked) {
                return self.restartDead(t, afterMs: Int(ms), muted: muted, hfp: hfp)
            }
            if !sound && ms < PTTPress.lastCheckMs { self.watchDead(uid, from: from) }
        }
    }

    /// The press goes on with a new transmission: this one is stopped and dropped quietly, the
    /// kept speaker is off until the next join or setting (it is the suspect), and the new
    /// begin waits for iOS's own activation like the first press after idle.
    private func restartDead(_ t: Transmission, afterMs: Int, muted: Bool, hfp: Bool) {
        guard let d = driver, isJoined, !t.stopAsked, tx?.stopAsked != true else { return } // released meanwhile: his release ends it
        stopTone(why: "restart")
        restarted = true
        restarting = true
        holdBlocked = true
        PushToTalkLink.tele("ptt-restart", ["afterMs": afterMs, "inputMuted": muted, "hfp": hfp, "source": t.source,
                                            "live": sessionLive, "appState": Self.appState()])
        tx?.discard = true
        tx?.stopAsked = true
        pendingSource = t.source
        pendingQuiet = t.quiet
        beginAfterEnd = true // ended() begins it again (beginWaiting)
        d.stop(d.activeChannel ?? LockTalkSettings.channelUUID)
        watchEnd(t.uid)
    }

    /// A stop was asked: iOS must end it (didEndTransmitting). It usually does in 0.1 to 2.6 s
    /// (client.log 2026-11-19). If not, the stop is asked again at PTTPress.endRetryMs, and at
    /// PTTPress.endForceMs the app ends it on its own side (his words kept unless it was
    /// discarded) and a press waiting behind it begins: never a transmission that does not end.
    private func watchEnd(_ uid: String) {
        for (ms, force) in [(PTTPress.endRetryMs, false), (PTTPress.endForceMs, true)] {
            DispatchQueue.main.asyncAfter(deadline: .now() + ms / 1000) { [weak self] in
                guard let self, let t = self.tx, t.uid == uid, t.stopAsked else { return }
                PushToTalkLink.tele("ptt-stuck", ["afterStopMs": Int(ms), "force": force, "capturing": t.capturing,
                                                  "waiting": self.beginAfterEnd, "appState": Self.appState()])
                guard force else {
                    if let d = self.driver, self.isJoined { d.stop(d.activeChannel ?? LockTalkSettings.channelUUID) }
                    return
                }
                self.tx = nil
                self.forcedEndAt = Date()
                self.finishCapture(t, why: "stuck")
                self.beginWaiting()
            }
        }
    }

    /// A button's press is held, by source ("ble": ButtonLink's talk); nil: not known for this
    /// source (the system UI, the app's own button), only the time cap applies. Main thread.
    var pressHeld: ((String) -> Bool?)?

    /// Every second while a transmission runs: one no button holds (2 s grace) ends now and is
    /// kept unsent ("stale"); any transmission ends at PTTPress.maxOpenMs. Privacy and battery:
    /// a microphone never stays open after a release (1:44 to 1:57 AM 2026-11-19: 13 minutes).
    private func watchOpen(_ uid: String, from: Date, unheldSince: Date?) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in
            guard let self, let t = self.tx, t.uid == uid, !t.stopAsked else { return }
            let held = self.pressHeld?(t.source)
            let since = held == false ? (unheldSince ?? Date()) : nil
            guard let why = PTTPress.openCheck(ageMs: Date().timeIntervalSince(from) * 1000,
                                               unheldMs: since.map { Date().timeIntervalSince($0) * 1000 }) else {
                return self.watchOpen(uid, from: from, unheldSince: since)
            }
            self.endOpen(why: why, held: held)
        }
    }

    private func endOpen(why: String, held: Bool?) {
        guard let d = driver, isJoined, let t = tx else { return }
        PushToTalkLink.tele("ptt-open-ended", ["why": why, "held": held.map { $0 ? "yes" : "no" } ?? "unknown", "source": t.source,
                                               "ageMs": Int(Date().timeIntervalSince(t.beganAt) * 1000), "capturing": t.capturing,
                                               "appState": Self.appState()])
        // Not held: not his to send. Held past the cap: his words, sent as a release would.
        if held != true || why == "unheld" { tx?.staleWhy = "the mic was left open" }
        tx?.stopAsked = true
        stopTone(why: why)
        d.stop(d.activeChannel ?? LockTalkSettings.channelUUID)
        holdStart(why: "stop")
        watchEnd(t.uid)
    }

    /// The page's Put back on a kept recording: its words from the Mac (never sent). done:
    /// {ok, text} or {ok: false, error}. Main thread.
    func staleWords(_ uid: String, _ done: @escaping ([String: Any]) -> Void) {
        guard let it = store.load(uid), it.state == "stale" else { return done(["ok": false, "error": "gone"]) }
        if let t = it.text { return done(["ok": true, "text": t]) }
        guard let base = NativeEventLog.shared.baseURL, let wav = try? Data(contentsOf: store.wavURL(uid)), wav.count > 44 else {
            return done(["ok": false, "error": "audio-missing"])
        }
        // mode "stale": no wake matching, no session; the bridge only transcribes.
        // Transcribed on the phone only (2026-12-17); nothing is sent for a stale recording.
        PTTHTTP.phoneStt(base: base, wav: wav, meta: ["uid": uid, "mode": "stale", "source": it.source]) { r in
            DispatchQueue.main.async {
                switch r {
                case .failure(let f): done(["ok": false, "error": f.why])
                case .success(let text):
                    if var cur = self.store.load(uid) { cur.text = text; self.store.save(cur) }
                    PushToTalkLink.tele("ptt-stale-words", ["chars": text.count, "audioMs": it.ms])
                    done(["ok": true, "text": text])
                }
            }
        }
    }

    /// When the app last ended a transmission on its own side (watchEnd): iOS's late
    /// didEndTransmitting for that one must not end the press that began after it.
    private var forcedEndAt: Date?

    func ended() {
        if let f = forcedEndAt, PTTPress.staleEnd(sinceForcedMs: Date().timeIntervalSince(f) * 1000, stopAsked: tx?.stopAsked ?? true) {
            forcedEndAt = nil
            PushToTalkLink.tele("ptt-end-stale", ["appState": Self.appState()])
            return
        }
        forcedEndAt = nil
        guard let t = tx else { return }
        tx = nil
        finishCapture(t, why: "end")
        // Ended from the system UI, or the speaker could not be set behind the stop: now.
        holdStart(why: "ended")
        if sessionLive && holding { announceSession() } // no new activation will come for a reply
        beginWaiting()
    }

    /// A press that came while the last transmission was ending begins now.
    private func beginWaiting() {
        guard beginAfterEnd else { return }
        beginAfterEnd = false
        guard let d = driver, isJoined else { return }
        PushToTalkLink.tele("ptt-begin-after-end", [:])
        d.begin(d.activeChannel ?? LockTalkSettings.channelUUID)
    }

    func deactivated() {
        let liveMs = sessionLiveAt.map { Int(Date().timeIntervalSince($0) * 1000) } ?? -1
        sessionLive = false
        sessionLiveAt = nil
        let stale = tx.map { PTTHold.staleDeactivation(capturing: $0.capturing) } ?? false
        let sinceCaptureMs = tx?.activatedAt.map { Date().timeIntervalSince($0) * 1000 } ?? -1
        let handOver = tx.map { PTTHold.handOverDeactivation(capturing: $0.capturing, activated: $0.sawActivation, sinceCaptureMs: sinceCaptureMs) } ?? false
        PushToTalkLink.tele("ptt-session", ["phase": "deactivated", "tx": tx != nil, "holding": holding, "stale": stale, "liveMs": liveMs,
                                            "handOver": handOver, "sinceCaptureMs": Int(sinceCaptureMs),
                                            "sinceUseMs": Int(Date().timeIntervalSince(lastUse) * 1000), "appState": Self.appState()])
        // A press right behind the last transmission: this deactivation is the last one's
        // (iOS sends it about 2 s late); the new transmission waits for its own activation.
        if let t = tx, !stale, !handOver { tx = nil; finishCapture(t, why: "deactivated"); beginWaiting() }
        if stale { tx?.sawDeactivation = true }
        if handOver, let t = tx { handOverCapture(t) }
        reply.sessionDeactivated()
        PTTReplyPush.shared.sessionDeactivated()
        NativeAudio.shared.systemDeactivatedSession() // VoiceCore: the app's own session again
    }

    /// iOS's hand-over came just after the capture started without one (PTTHold.handOverDeactivation):
    /// the capture so far is dropped (nothing yet) and the press waits for the activation that
    /// follows, which records it as usual. If none comes within PTTPress.handOverWaitMs the
    /// audio really went: the press ends as before ("deactivated", the one refusal cue).
    private func handOverCapture(_ t: Transmission) {
        _ = capture.stop()
        NativeAudio.shared.setExternalCapture(false)
        tx?.capturing = false
        tx?.activatedAt = nil
        tx?.sawDeactivation = true
        PushToTalkLink.tele("ptt-handover", ["uid": t.uid, "appState": Self.appState()])
        DispatchQueue.main.asyncAfter(deadline: .now() + PTTPress.handOverWaitMs / 1000) { [weak self] in
            guard let self, let n = self.tx, n.uid == t.uid, !n.capturing, !n.stopAsked else { return }
            PushToTalkLink.tele("ptt-handover-lost", ["uid": t.uid, "appState": Self.appState()])
            self.tx = nil
            self.finishCapture(n, why: "deactivated")
            self.beginWaiting()
        }
    }

    /// VoiceCore found the system's session gone with no didDeactivate (SystemSessionLapse) and
    /// took it back: it is not live for the channel any more, so the next press waits for its
    /// own activation instead of recording at PTTPress.noActivationMs. Main thread.
    func sessionLapsed() {
        guard tx == nil, sessionLive else { return }
        let liveMs = sessionLiveAt.map { Int(Date().timeIntervalSince($0) * 1000) } ?? -1
        sessionLive = false
        sessionLiveAt = nil
        PushToTalkLink.tele("ptt-session", ["phase": "lapsed", "liveMs": liveMs, "holding": holding, "appState": Self.appState()])
    }

    private func finishCapture(_ t: Transmission, why: String) {
        stopTone(why: why) // most often stopped at the release already
        let r = capture.stop()
        NativeAudio.shared.setExternalCapture(false)
        lastMutedMs = r.muted / 16
        lastSpeechMs = r.speechMs
        lastPeakDb = r.peakDb
        lastVerdict = .send
        let ms = Int(Date().timeIntervalSince(t.beganAt) * 1000)
        PushToTalkLink.tele("ptt-end", ["ms": ms, "audioMs": r.samples / 16, "peakDb": r.peakDb, "why": why, "appState": Self.appState()])
        // A slipped finger's earlier parts (HoldBackGate join) wait for this recording: the next
        // "ble" one to finish that is not itself owed to the join.
        let joins = t.source == "ble" && holdGate.owed == 0 && !holdGate.carried.isEmpty
        if let w = t.staleWhy, !t.discard {
            // Left open: kept for him to look at, never sent and never a press's refusal cue.
            guard var item = store.load(t.uid), r.samples >= 16000 / 4 else {
                if joins { holdCarried(.send) }
                holdDropped(t)
                store.delete(t.uid)
                emit?("ptt", ["type": "end", "uid": t.uid, "ms": ms, "kept": false])
                return
            }
            item.ms = r.samples / 16
            item.peakDb = r.peakDb
            item.speechMs = r.speechMs
            item.state = "stale"
            item.staleWhy = w
            store.save(item)
            if joins { holdCarried(.send) } // left open: never sent, but the parts before it go
            holdDropped(t)
            PushToTalkLink.tele("ptt-stale", ["why": w, "audioMs": item.ms, "openMs": ms, "speechMs": r.speechMs, "appState": Self.appState()])
            emit?("ptt", ["type": "stale", "uid": t.uid, "ms": item.ms, "why": w])
            return
        }
        if let dead = PTTCaptureCheck.dead(source: t.source, why: why, discard: t.discard, capturing: t.capturing, samples: r.samples, peakDb: r.peakDb) {
            // A button's press that recorded nothing: it says so (ButtonLink.fail, the one refusal cue).
            PushToTalkLink.tele("ptt-dead", ["why": why, "audioMs": r.samples / 16, "peakDb": r.peakDb, "appState": Self.appState()])
            buttonObserver?("dead", ["reason": dead])
        }
        guard var item = store.load(t.uid), !t.discard else {
            if t.discard { store.delete(t.uid) } // a button's Cancel or quick press
            // Cancelled while it carried a slipped finger's parts: the whole message goes.
            if joins { holdCarried(t.discard ? .cancel : .send) }
            holdDropped(t)
            emit?("ptt", ["type": "end", "uid": t.uid, "ms": ms, "kept": false])
            return
        }
        if r.samples < 16000 / 4 {
            // Under a quarter second (a slip of the thumb, or no audio): nothing to send.
            if joins { holdCarried(.send) } // the parts before it go alone
            holdDropped(t)
            store.delete(t.uid)
            if t.capturing { PushToTalkLink.tele("ptt-fail", ["reason": r.samples == 0 ? "no-audio" : "too-short"]) }
            emit?("ptt", ["type": "end", "uid": t.uid, "ms": ms, "kept": false])
            return
        }
        item.ms = r.samples / 16
        item.peakDb = r.peakDb
        item.state = "recorded"
        item.speechMs = r.speechMs
        if t.quiet { item.quiet = true }
        if joins { holdJoinParts(into: &item) }
        // Accidental presses (ActionGuard): the Action button, Siri, the Lock Screen control ("action")
        // and Bluetooth buttons ("ble"). No voice in it: thrown away, never transcribed. A doubtful
        // one (little voice, very short) waits its undo time before anyone may send it.
        let guarded = t.source == "action" || t.source == "ble"
        let verdict = guarded ? ActionGuard.verdict(speechMs: Double(item.speechMs ?? r.speechMs), clipMs: Double(item.ms), ActionStore.load()) : .send
        lastVerdict = verdict
        if case .discard(let w) = verdict {
            holdDropped(t)
            emit?("ptt", ["type": "end", "uid": t.uid, "ms": ms, "kept": false])
            return discardGuarded(item, why: w, detail: "voice")
        }
        var holdMs = 0.0
        if case .hold(let h) = verdict, t.source == "action" { // the undo press is the Action button's
            holdMs = h
            let until = Date().timeIntervalSince1970 * 1000 + h
            item.nextTry = until
            undoHeld[t.uid] = until
        }
        store.save(item)
        let uid = t.uid, sid = t.sid ?? "", clipMs = item.ms
        // Kept: it goes (after the Action button's undo time, if doubtful), silently, or not at all.
        let release: (HoldBackGate.Verdict) -> Void = { [weak self] verdict in
            guard let self, var cur = self.store.load(uid) else { return } // taken back meanwhile
            if verdict == .cancel {
                // Two taps after the release (or a side key's Cancel): deleted, never sent (the cue
                // was played as the taps decided).
                self.store.delete(uid)
                PushToTalkLink.tele("ptt-discard", ["why": "hold-back", "what": "recorded"])
                StatusCues.on { $0.dropped(uid: uid) }
                self.emit?("ptt", ["type": "discarded", "uid": uid])
                return
            }
            if verdict == .quiet && cur.quiet != true { cur.quiet = true; self.store.save(cur) }
            let quiet = cur.quiet == true
            // Away from the app: one speaker for the reply (ReplySpeech). BgVoice armed for this
            // session adopts the new turn; otherwise the sender's own speaker (action or ptt).
            if UIApplication.shared.applicationState != .active, !quiet, !sid.isEmpty {
                let who = ReplySpeech.shared.assign(sid: sid, from: t.source == "action" ? "action" : "ptt")
                PushToTalkLink.tele("reply-owner", ["owner": who, "source": t.source]) // BgVoice adopts the turn once sent
            }
            // Away from the app the page's sending ticks start now, here (StatusCues), until delivered.
            let keptSource = cur.source
            StatusCues.on { $0.kept(uid: uid, sid: sid, source: keptSource, quiet: quiet) }
            let go = { [weak self] in
                guard let self, self.store.load(uid) != nil else { return } // taken back meanwhile
                self.undoHeld[uid] = nil
                self.emit?("ptt", ["type": "recording", "uid": uid, "ms": clipMs, "sid": sid])
                self.deliver(uid, why: "end")
            }
            if holdMs > 0 { DispatchQueue.main.asyncAfter(deadline: .now() + holdMs / 1000 + 0.02, execute: go) } else { go() }
        }
        // A Bluetooth button's release with the page frozen holds it back a moment (holdBackOpen):
        // the taps after the release (or a side key) decide it, or it goes when the window closes.
        if t.source == "ble", holdGate.takes(at: nowMs()) {
            holdReleases[uid] = release
            PushToTalkLink.tele("ptt-holdback", ["act": "held", "leftMs": Int((holdGate.deadline ?? nowMs()) - nowMs()), "appState": Self.appState()])
            holdApply(holdGate.attach(uid, at: nowMs()))
            holdArm()
            return
        }
        release(.send)
    }

    // MARK: hold-back (a Bluetooth button's talk released with the page frozen; holdback.js)

    private var holdGate = HoldBackGate()
    private var holdReleases: [String: (HoldBackGate.Verdict) -> Void] = [:]
    private var holdBackWork: DispatchWorkItem?

    /// ButtonLink, a talk's release (the page frozen): the recording it ends waits ms (the page's
    /// buttonHoldBackSec; 0: it goes at once). An older one still waiting goes now.
    func holdBackOpen(ms: Double) {
        if let a = holdGate.open(at: nowMs(), ms: ms) { holdApply(a) }
        holdReleases = holdReleases.filter { $0.key == holdGate.uid || holdGate.carried.contains($0.key) }
        holdArm()
    }

    /// A slipped finger (the first press inside the window, held; ButtonRunner afterJoin): the
    /// held message is not released, it goes on in the talk beginning now. False: nothing held
    /// (gone, decided or no window): that talk is a message of its own.
    @discardableResult
    func holdBackJoin() -> Bool {
        guard let a = holdGate.decide(.join, at: nowMs()) else { return false }
        PushToTalkLink.tele("ptt-holdback", ["act": "join", "carried": holdGate.carried.count, "owed": holdGate.owed])
        holdApply(a)
        holdArm()
        return true
    }

    /// The parts a join carries go in front of this recording: one clip, one message. Their
    /// items are deleted (never sent on their own). Main thread.
    private func holdJoinParts(into item: inout PTTItem) {
        let parts = holdGate.takeCarried()
        guard !parts.isEmpty else { return }
        var pcm = Data()
        var ms = 0, speech = 0, peak = item.peakDb ?? -120, quiet = item.quiet == true
        for id in parts {
            holdReleases[id] = nil
            if let w = try? Data(contentsOf: store.wavURL(id)), w.count > 44 { pcm.append(w.subdata(in: 44..<w.count)) }
            if let p = store.load(id) {
                ms += p.ms
                speech += p.speechMs ?? 0
                peak = max(peak, p.peakDb ?? -120)
                quiet = quiet || p.quiet == true
            }
            store.delete(id)
        }
        let url = store.wavURL(item.uid)
        if let own = try? Data(contentsOf: url), own.count >= 44 {
            pcm.append(own.subdata(in: 44..<own.count))
            var out = WavWriter.header(dataBytes: pcm.count / 2 * 2, rate: 16000)
            out.append(pcm.prefix(pcm.count / 2 * 2))
            try? out.write(to: url, options: .atomic)
        }
        item.ms += ms
        item.speechMs = (item.speechMs ?? 0) + speech
        item.peakDb = peak
        if quiet { item.quiet = true }
        PushToTalkLink.tele("ptt-joined", ["parts": parts.count + 1, "audioMs": item.ms, "carriedMs": ms, "appState": Self.appState()])
    }

    /// The recording the parts were joined into ended without them: cancelled (all of it goes)
    /// or nothing recorded (they go alone). Owed parts get the same when they finish.
    private func holdCarried(_ v: HoldBackGate.Verdict) {
        let parts = holdGate.settleCarried(v)
        PushToTalkLink.tele("ptt-holdback", ["act": "carried", "verdict": v.rawValue, "parts": parts.count])
        for id in parts { holdReleases.removeValue(forKey: id)?(v) }
    }

    /// A "ble" recording the gate would take ended without being kept (discarded, too short,
    /// cancelled, left open): nothing of it waits, so a join after it cannot strand the next
    /// message (HoldBackGate.dropped).
    private func holdDropped(_ t: Transmission) {
        guard t.source == "ble", holdGate.takes(at: nowMs()) else { return }
        holdGate.dropped(at: nowMs())
        PushToTalkLink.tele("ptt-holdback", ["act": "dropped", "owed": holdGate.owed, "carried": holdGate.carried.count])
        holdArm()
    }

    /// A tap began inside the window: held until its taps decide (at most 3 s more).
    func holdBackExtend() {
        if holdGate.extend(at: nowMs()) { PushToTalkLink.tele("ptt-holdback", ["act": "extend"]) }
        holdArm()
    }

    /// A verdict on the held message. False: nothing held any more (gone, or never held).
    @discardableResult
    func holdBackDecide(_ v: HoldBackGate.Verdict) -> Bool {
        guard let a = holdGate.decide(v, at: nowMs()) else { return false }
        PushToTalkLink.tele("ptt-holdback", ["act": v.rawValue, "waiting": a == .wait])
        holdApply(a)
        holdArm()
        return true
    }

    /// A message held back now: Cancel and Send silently still reach it.
    var heldBack: Bool { holdGate.reachable(at: nowMs()) }

    private func holdApply(_ a: HoldBackGate.Act) {
        guard case .release(let uid, let v) = a, let go = holdReleases.removeValue(forKey: uid) else { return }
        PushToTalkLink.tele("ptt-holdback", ["act": "release", "verdict": v.rawValue, "appState": Self.appState()])
        go(v)
    }

    private func holdArm() {
        holdBackWork?.cancel()
        holdBackWork = nil
        guard let d = holdGate.deadline else { return }
        let w = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.holdBackWork = nil
            if let a = self.holdGate.tick(at: self.nowMs()) { self.holdApply(a) }
            self.holdArm()
        }
        holdBackWork = w
        DispatchQueue.main.asyncAfter(deadline: .now() + max(0.01, (d - nowMs()) / 1000), execute: w)
    }

    // MARK: delivery

    func pageSeen() {
        guard Date() >= deafUntil else { return }
        pageSeenAt = Date()
        // The page answers in front: its own status sounds from now (StatusCues stops its own).
        if UIApplication.shared.applicationState == .active { StatusCues.on { $0.pageInFront() } }
    }
    /// The page gets the first chance only in the foreground: a page that took a recording in the
    /// background could be frozen mid-send (his words would wait for the unlock). Locked or in the
    /// background, this side always sends.
    private var pageAlive: Bool {
        Date() >= deafUntil && Date().timeIntervalSince(pageSeenAt) < 5 && UIApplication.shared.applicationState == .active
    }
    /// Selftest only: act as if the page were frozen (no events to it, its calls not counted).
    private var deafUntil = Date.distantPast
    var pageDeaf: Bool { Date() < deafUntil }

    func retryAll(why: String) {
        for var it in store.all() where !inflight.contains(it.uid) {
            if why == "network", it.nextTry != nil, PTTOrder.unsent.contains(it.state) {
                it.nextTry = nil // service is back: no more waiting out the backoff
                store.save(it)
            }
            deliver(it.uid, why: why)
        }
    }

    func deliver(_ uid: String, why: String) {
        guard var it = store.load(uid) else { return }
        let now = Date().timeIntervalSince1970 * 1000
        let action = PTTPolicy.next(state: it.state, created: it.created, offeredAt: it.offeredAt, sentAt: it.sentAt,
                                    nextTry: it.nextTry, inflight: inflight.contains(uid), pageAlive: pageAlive, now: now,
                                    graceMs: Self.pageGrace * 1000, claimedAt: it.claimedAt)
        switch action {
        case .offerPage:
            it.offeredAt = now
            store.save(it)
            emit?("ptt", ["type": "offer", "uid": uid, "sid": it.sid ?? "", "ms": it.ms])
            schedule(uid, after: Self.pageGrace + 0.1)
        case .wait(let ms):
            schedule(uid, after: ms / 1000)
        case .sendNative:
            // An older recording of the same session still unsent goes first (in order).
            let entries = store.all().map { PTTOrder.Entry(uid: $0.uid, sid: $0.sid, created: $0.created, state: $0.state) }
            if let older = PTTOrder.waitsFor(uid: uid, all: entries) {
                PushToTalkLink.tele("ptt-order-wait", ["older": String(older.prefix(8))])
                schedule(uid, after: 3)
                return
            }
            sendNative(uid)
        case .expire:
            store.delete(uid)
        case .none:
            break
        }
    }

    private func schedule(_ uid: String, after s: Double) {
        timers[uid]?.cancel()
        let w = DispatchWorkItem { [weak self] in
            self?.timers[uid] = nil
            self?.deliver(uid, why: "timer")
        }
        timers[uid] = w
        DispatchQueue.main.asyncAfter(deadline: .now() + max(0.05, s), execute: w)
    }

    /// Transcribe and send from here (the page is frozen or gone). Same message id as the page.
    private func sendNative(_ uid: String) {
        guard var it = store.load(uid), !inflight.contains(uid) else { return }
        guard let base = NativeEventLog.shared.baseURL else { return }
        inflight.insert(uid)
        it.attempts += 1
        store.save(it)
        var bg = UIBackgroundTaskIdentifier.invalid
        bg = UIApplication.shared.beginBackgroundTask(withName: "ptt-send") { [weak self] in
            // Out of time: the recording stays on disk and goes at the next chance.
            self?.inflight.remove(uid)
            if bg != .invalid { UIApplication.shared.endBackgroundTask(bg); bg = .invalid }
        }
        let t0 = Date()
        let finish: (PTTItem, String?) -> Void = { [weak self] item, fail in
            guard let self else { return }
            self.inflight.remove(uid)
            var item = item
            if let fail {
                item.error = fail
                if PTTHTTP.isFinal(fail) {
                    item.state = "failed"
                    self.store.save(item)
                    self.emit?("ptt", ["type": "failed", "uid": uid, "op": "send", "reason": fail])
                    StatusCues.on { $0.failed(uid) } // failed for good: the page's bwomp
                } else {
                    if item.state == "transcribed" { StatusCues.on { $0.retrying(uid: uid) } } // the post failed: the stumble, once
                    item.nextTry = Date().timeIntervalSince1970 * 1000 + PTTPolicy.backoffMs(item.attempts)
                    self.store.save(item)
                    self.schedule(uid, after: PTTPolicy.backoffMs(item.attempts) / 1000)
                }
                PushToTalkLink.tele("ptt-fail", ["reason": "native-\(fail)", "attempt": item.attempts, "appState": Self.appState()])
            }
            if bg != .invalid { UIApplication.shared.endBackgroundTask(bg); bg = .invalid }
        }
        let doSend: (PTTItem) -> Void = { [weak self] item in
            guard let self else { return }
            guard let sid = item.sid, !sid.isEmpty else { return finish(item, "no-session") }
            var item = item
            item.state = "sending"
            self.store.save(item)
            let src = item.source, quiet = item.quiet == true
            StatusCues.on { $0.posting(uid: uid, sid: sid, source: src, quiet: quiet) } // a confirm-only send: its shh
            PTTHTTP.send(base: base, sid: sid, text: item.text ?? "", uid: uid) { r in
                DispatchQueue.main.async {
                    guard var cur = self.store.load(uid) else { return finish(item, nil) }
                    switch r {
                    case .failure(let f):
                        cur.state = "transcribed"
                        finish(cur, f.why)
                    case .success(let answer):
                        let turnId = answer.turn
                        cur.state = "sent"
                        cur.turnId = turnId
                        cur.sentAt = Date().timeIntervalSince1970 * 1000
                        cur.path = "native"
                        cur.error = nil
                        self.store.save(cur)
                        // His message went: replies of this session from before it are old for every
                        // general control away from the page (the owner, 2026-12-03; ButtonLink.noteSent).
                        ButtonLink.noteSent(sid: sid)
                        self.store.deleteWav(uid) // the bridge has the words; the record waits for the page
                        // The one reply speaker (ReplySpeech): BgVoice armed for this session takes the new
                        // turn now (after the sending chime, its thinking sound until the reply).
                        let adopted = UIApplication.shared.applicationState != .active && ReplySpeech.shared.holder(sid) == "bgvoice"
                        if adopted {
                            BgVoice.shared.adoptNativeTurn(sid: sid, quietTurn: cur.quiet == true ? turnId : nil)
                        }
                        // Delivered now (the received tick, then the thinking pad), or watched until it is.
                        let src = cur.source, quiet = cur.quiet == true
                        // His words went out: the speaker is his choice now (SpeakerGate rule 3),
                        // unless they were recorded before the headset left.
                        SpeakerGuard.shared.choose("voice", saidAt: cur.created / 1000)
                        StatusCues.on { $0.sent(uid: uid, sid: sid, source: src, quiet: quiet, state: answer.state) }
                        ButtonLink.watchThinking() // a PineTime shows the agent working
                        PushToTalkLink.tele("ptt-sent", ["path": "native", "ms": Int(Date().timeIntervalSince(t0) * 1000),
                                                                "attempts": cur.attempts, "appState": Self.appState()])
                        // adopted: BgVoice's re-arm for this turn already stopped a reply it held paused; a
                        // held-reply stop now would cancel the new turn's plan (its reply never said locked).
                        self.emit?("ptt", ["type": "sent", "uid": uid, "sid": sid, "adopted": adopted])
                        finish(cur, nil)
                        self.sentObserver?(cur)
                        self.retryAll(why: "next") // a newer one of this session waiting its turn goes now
                        // Confirm only: no reply spoken. The Action button speaks its own (ActionReply); BgVoice may own it.
                        // Talk-back muted on the page (ActionStore talkBack, 2026-11-17): no reply spoken.
                        if UIApplication.shared.applicationState != .active && cur.quiet != true && cur.source != "action"
                            && ReplySpeech.shared.holder(sid) != "bgvoice" && ActionStore.load().talkBack {
                            // The bridge pushes the reply when it is ready (PTTReplyPush); without a key
                            // there (or no token yet) the 25 s watcher, as before.
                            let sentAt = Date(), name = cur.name, turn = cur.turnId ?? ""
                            let viaPush = {
                                PTTReplyPush.shared.awaitReply(sid: sid, turnId: turn, name: name) { pushed in
                                    if !pushed { self.reply.watch(base: base, sid: sid, name: name, sentAt: sentAt, link: self, turn: turn) }
                                }
                            }
                            // The always-on mic is live (OwnMic.swift): the app keeps running, so it asks
                            // for the reply itself and plays it on its own session. A push would make iOS
                            // activate a Push to Talk session, and its end would stop the always-on mic.
                            if OwnMicLink.shared.speaksRepliesItself {
                                PTTReplyPush.shared.awaitOwn(sid: sid, turnId: turn, name: name) { polling in if !polling { viaPush() } }
                            } else {
                                viaPush()
                            }
                        }
                    }
                }
            }
        }
        if it.state == "transcribed", it.text != nil { return doSend(it) }
        guard let wav = try? Data(contentsOf: store.wavURL(uid)) else {
            inflight.remove(uid)
            it.state = "failed"
            it.error = "audio-missing"
            store.save(it)
            PushToTalkLink.tele("ptt-fail", ["reason": "audio-missing"])
            StatusCues.on { $0.failed(uid) }
            if bg != .invalid { UIApplication.shared.endBackgroundTask(bg) }
            return
        }
        it.state = "uploading"
        store.save(it)
        let meta: [String: Any] = ["uid": uid, "session_id": it.sid ?? "", "mode": "ptt", "source": it.source]
        // The words are made on the phone, only they go to the bridge (2026-12-17; before: the WAV to api/stt).
        PTTHTTP.phoneStt(base: base, wav: wav, meta: meta) { r in
            DispatchQueue.main.async {
                guard var cur = self.store.load(uid) else { return finish(it, nil) }
                switch r {
                case .failure(let f):
                    cur.state = "recorded"
                    finish(cur, f.why)
                case .success(let text):
                    let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
                    if words.isEmpty {
                        self.store.delete(uid)
                        PushToTalkLink.tele("ptt-fail", ["reason": "empty"])
                        self.emit?("ptt", ["type": "failed", "uid": uid, "op": "stt", "reason": "empty"])
                        StatusCues.on { $0.dropped(uid: uid) } // silence, as the page for an empty transcript
                        self.inflight.remove(uid)
                        if bg != .invalid { UIApplication.shared.endBackgroundTask(bg); bg = .invalid }
                        return
                    }
                    // What speech-to-text makes of noise ("Thank you.", "you"): not a message.
                    if cur.source == "action" || cur.source == "ble", ActionStore.load().ignoreAccidental, ActionGuard.noiseText(words) {
                        self.discardGuarded(cur, why: "low-speech", detail: "words")
                        self.inflight.remove(uid)
                        if bg != .invalid { UIApplication.shared.endBackgroundTask(bg); bg = .invalid }
                        return
                    }
                    cur.text = words
                    cur.state = "transcribed"
                    self.store.save(cur)
                    doSend(cur)
                }
            }
        }
    }

    // MARK: page calls

    /// The page takes a recording to send itself. Refused while this file is sending it.
    func claim(_ uid: String) -> [String: Any] {
        pageSeen()
        guard var it = store.load(uid) else { return ["ok": false, "state": "gone"] }
        if let until = undoHeld[uid], Date().timeIntervalSince1970 * 1000 < until { return ["ok": false, "state": "held"] }
        guard !inflight.contains(uid), ["recorded", "failed", "claimed", "transcribed"].contains(it.state),
              let wav = try? Data(contentsOf: store.wavURL(uid)), wav.count > 44 else {
            return ["ok": false, "state": it.state, "text": it.text ?? ""]
        }
        timers[uid]?.cancel()
        it.state = "claimed"
        it.claimedAt = Date().timeIntervalSince1970 * 1000
        store.save(it)
        pageObserver?("claimed", it)
        let silent = it.sid.map { ReplySpeech.shared.holder($0) == "bgvoice" } ?? false
        StatusCues.on { $0.claimed(uid: uid, pageSilent: silent) }
        return ["ok": true, "uid": uid, "sid": it.sid ?? "", "ms": it.ms, "sampleRate": 16000, "source": it.source, "quiet": it.quiet == true,
                "pcm": wav.subdata(in: 44..<wav.count).base64EncodedString()]
    }

    /// The page has it (sent, or decided it was not a message), or has shown a native send.
    func done(_ uid: String, outcome: String) {
        pageSeen()
        guard let it = store.load(uid) else { return }
        if it.state == "claimed" && outcome == "sent" {
            PushToTalkLink.tele("ptt-sent", ["path": "page", "appState": Self.appState()])
            // The page sent it while away (it runs under a live conversation): BgVoice, armed for
            // this session, takes the new turn as after a native send (the page says nothing then).
            if UIApplication.shared.applicationState != .active, let sid = it.sid, ReplySpeech.shared.holder(sid) == "bgvoice" {
                BgVoice.shared.adoptNativeTurn(sid: sid)
            }
        }
        if it.state == "claimed" { pageObserver?(outcome == "sent" ? "sent" : "handled", it) }
        NativeTalk.shared.pageDone(uid) // his message went (or was not one): speech held for the talk may start
        StatusCues.on { $0.pageDone(uid: uid) }
        timers[uid]?.cancel()
        store.delete(uid)
    }

    /// The page will not send it (another session is open): send it from here now.
    func release(_ uid: String) {
        pageSeen()
        guard var it = store.load(uid) else { return }
        if it.state == "claimed" { it.state = "recorded" }
        it.offeredAt = 1 // offered and declined
        store.save(it)
        deliver(uid, why: "released")
    }

    func pendingList() -> [[String: Any]] {
        pageSeen()
        return store.all().map { it in
            var d: [String: Any] = ["uid": it.uid, "sid": it.sid ?? "", "name": it.name, "state": it.state, "created": it.created,
                                    "ms": it.ms, "source": it.source, "inflight": inflight.contains(it.uid), "quiet": it.quiet == true]
            if let t = it.text { d["text"] = t }
            if let t = it.turnId { d["turnId"] = t }
            if let t = it.sentAt { d["sentAt"] = t }
            if let e = it.error { d["error"] = e }
            if let w = it.staleWhy { d["staleWhy"] = w }
            // Status sounds the app already played for it away from the page (the page skips them).
            let cued = MainActor.assumeIsolated { StatusCues.shared.cued(it.uid) }
            if !cued.isEmpty { d["cued"] = cued }
            return d
        }
    }

    /// Selftest only (simulated channel): what the system Talk button would do.
    func simulate(_ op: String, seconds: Double = 0) -> Bool {
        guard let d = driver as? SimulatedPTTDriver, isJoined else { return false }
        if op == "deaf" {
            deafUntil = Date().addingTimeInterval(seconds)
            pageSeenAt = .distantPast
            return true
        }
        if op == "ownEngine" { forceOwnEngine = seconds > 0; return true }
        if op == "quiet" { markQuiet(); return true } // a button's silent send (selftest)
        if op == "inputMuted" {
            #if targetEnvironment(simulator)
            Self.simInputMutedUntil = Date().addingTimeInterval(seconds)
            #endif
            return true
        }
        // The 1:44 AM state by hand: a button's transmission that no press holds (what the dead
        // check's restart after a release began), and iOS not answering stops.
        if op == "orphan" { pendingSource = "ble"; d.begin(d.activeChannel ?? LockTalkSettings.channelUUID); return true }
        if op == "ignoreStop" { d.ignoreStops = Int(seconds); return true }
        if op == "lateEnd" { ended(); return true } // iOS's didEndTransmitting for one the app already ended
        if op == "begin" { d.simulateBegin(source: "system") } else { d.simulateEnd() }
        return true
    }

    /// A reply speaker (PTTReplyPush, PTTReplyWatcher) makes the agent the channel's speaker, or
    /// lets go (nil). While the hold is wanted the agent stays the speaker and iOS is told nothing.
    func setRemote(_ name: String?, done: @escaping (String?) -> Void) {
        guard let d = driver, isJoined else { return done("not joined") }
        let ch = d.activeChannel ?? LockTalkSettings.channelUUID
        lastUse = Date()
        if let name {
            replySpeaker = true
            if holdReady { holding = true; armHoldTimer() }
            d.setRemote(ch, name: name) { [weak self] err in
                done(err)
                guard let self else { return }
                if err != nil { self.replySpeaker = false; return }
                if self.sessionLive && self.tx == nil { self.announceSession() } // active already: no activation comes
            }
            return
        }
        replySpeaker = false
        if holding && holdWanted {
            PushToTalkLink.tele("ptt-hold", ["op": "keep", "why": "reply over", "live": sessionLive, "appState": Self.appState()])
            armHoldTimer()
            return done(nil)
        }
        holdTimer?.cancel()
        holdTimer = nil
        holding = false
        d.setRemote(ch, name: nil, done: done)
    }

    // MARK: helpers

    /// Telemetry (no words) straight to the bridge, and the device console.
    static func tele(_ ev: String, _ d: [String: Any] = [:]) {
        CAPLog.print("PushToTalk: \(ev) \(d.map { "\($0.key)=\($0.value)" }.sorted().joined(separator: " "))")
        NativeEventLog.shared.send(ev, d)
        if ev.hasPrefix("action-") { ActionRing.shared.add(ev, d) }
    }

    /// iOS muted the app's input (AVAudioApplication, iOS 17): every sample reads zero.
    #if targetEnvironment(simulator)
    /// Selftest only: iOS holding the input (as after didActivate on the phone) until then.
    static var simInputMutedUntil: Date?
    #endif

    static func inputMutedBySystem() -> Bool {
        #if targetEnvironment(simulator)
        if let u = simInputMutedUntil, Date() < u { return true }
        #endif
        if #available(iOS 17.0, *) { return AVAudioApplication.shared.isInputMuted }
        return false
    }

    static func appState() -> String {
        switch UIApplication.shared.applicationState {
        case .active: return "active"
        case .inactive: return "inactive"
        default: return "background"
        }
    }

    /// The page's native mic (AgentAudio) is running with input now: take its frames instead of
    /// opening the input a second time. Asked on its queue; no answer in 0.3 s counts as no.
    static func nativeMicLive(_ done: @escaping (Bool) -> Void) {
        var answered = false
        NativeAudio.shared.queue.async {
            let s = NativeAudio.shared.status()
            let live = (s["running"] as? Bool ?? false) && (s["input"] as? Bool ?? false) && (s["capture"] as? Bool ?? false)
            DispatchQueue.main.async { if !answered { answered = true; done(live) } }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { if !answered { answered = true; done(false) } }
    }
}

// MARK: capture

/// Records one transmission to a WAV file: from AgentAudio's frames when its engine already has
/// the input, else from an engine of its own (no voice processing, never setActive). Its own
/// engine also carries the listening cue (a player node on its mixer): 11:50 PM 2026-11-16, the
/// cue on a separate AVAudioPlayer was rendered (position 38 ms) but not heard on AirPods in HFP
/// while this engine held the input; audio of the engine that records goes out with it.
final class PTTCapture {
    private let q = DispatchQueue(label: "ptt.capture")
    private var engine: AVAudioEngine?
    private var cueNode: AVAudioPlayerNode?
    /// The listening cue's format (ptt_listen.wav: 22050 Hz mono, palette.js RATE); any other is converted.
    static let cueFormat = AVAudioFormat(standardFormatWithSampleRate: 22050, channels: 1)!
    private var converter: AVAudioConverter?
    private let outFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false)!
    private var writer: WavWriter?
    private var sinkToken: Int?
    private var peak: Float = 0
    private var muteUntil = 0 // up to this sample the recording is written as silence (the Action button's spoken name)
    private var muted = 0     // samples written as silence
    private var gate = SpeechGate() // is there a voice in it (accidental presses, ActionGuard)
    #if targetEnvironment(simulator)
    /// Simulator checks only: these samples stand in for the microphone's, in real time.
    var simAudio: Data?
    private var simAt = 0
    #endif
    /// (peak dBFS of the chunk, its length in ms), on the capture queue (the Action button's end of speech).
    var onLevel: ((Float, Double) -> Void)?

    /// The next `ms` of this recording are written as silence (and level -120): what plays then
    /// (the agent's name, the listening cue) never lands in the message. Capture itself is not
    /// delayed. Asked before the recording starts (the cue plays first): what is left of the
    /// window when it starts is silent.
    func mute(ms: Double) {
        let until = Date().addingTimeInterval(ms / 1000)
        q.async {
            if let w = self.writer { self.muteUntil = max(self.muteUntil, w.samples + Int(ms * 16)) } else { self.muteFirstUntil = until }
        }
    }
    private var muteFirstUntil: Date? // a mute asked before the recording started (capture queue)

    /// Main thread. Returns how it captures ("frames" or "engine").
    func start(to url: URL, useFrames: Bool, preRollFromT: Double? = nil) throws -> String {
        let w = try WavWriter(url: url, sampleRate: 16000)
        q.sync {
            writer = w; peak = 0; muted = 0; gate = SpeechGate(); resetSim()
            muteUntil = muteFirstUntil.map { max(0, Int($0.timeIntervalSinceNow * 16000)) } ?? 0
            muteFirstUntil = nil
        }
        if useFrames {
            // VoiceCore's frame sink: the same 16 kHz Int16 frames the page gets, in order.
            sinkToken = NativeAudio.shared.addFrameSink(replayFromT: preRollFromT) { [weak self] pcm16, _, _ in self?.append(pcm16) }
            return "frames"
        }
        do {
            try startEngine(withCue: true)
        } catch {
            // An output the engine could not start with must never cost the recording: input only.
            PushToTalkLink.tele("ptt-capture-cue-off", ["err": error.localizedDescription])
            do { try startEngine(withCue: false) } catch {
                q.sync { writer = nil }
                throw error
            }
        }
        // The input is this engine's now: VoiceCore must not restart its own under it (Job C,
        // 2026-11-18: each such restart cost about 2.8 s of the recording).
        NativeAudio.shared.setExternalCapture(true)
        return "engine"
    }

    /// Main thread. The capture engine: the input tapped, and (withCue) a player node on the
    /// mixer for the listening cue, connected before the start.
    private func startEngine(withCue: Bool) throws {
        let e = AVAudioEngine()
        let input = e.inputNode
        var vpOn = false
        if mode.voiceProcessing {
            // Before the format is read and before the start (it changes both). Refused: on without it.
            do {
                try input.setVoiceProcessingEnabled(true)
                vpOn = true
                if #available(iOS 17.0, *) {
                    input.voiceProcessingOtherAudioDuckingConfiguration =
                        AVAudioVoiceProcessingOtherAudioDuckingConfiguration(enableAdvancedDucking: false, duckingLevel: .min)
                }
            } catch {
                PushToTalkLink.tele("ptt-capture-vp-off", ["err": error.localizedDescription, "mode": mode.rawValue])
            }
        }
        let fmt = input.outputFormat(forBus: 0)
        guard fmt.sampleRate > 0, fmt.channelCount > 0 else {
            throw NSError(domain: "ptt", code: 1, userInfo: [NSLocalizedDescriptionKey: "no microphone input"])
        }
        let conv = AVAudioConverter(from: fmt, to: outFormat)
        if fmt.channelCount > 1 { conv?.channelMap = [0] }
        q.sync { converter = conv }
        var node: AVAudioPlayerNode?
        if withCue {
            let n = AVAudioPlayerNode()
            e.attach(n)
            e.connect(n, to: e.mainMixerNode, format: Self.cueFormat)
            node = n
            // The probe's output side: what the mixer hands to the output, as it is pulled.
            let mf = e.mainMixerNode.outputFormat(forBus: 0)
            e.mainMixerNode.installTap(onBus: 0, bufferSize: 1024, format: mf) { [weak self] buf, _ in
                self?.probeOut(buf)
            }
        }
        input.installTap(onBus: 0, bufferSize: AVAudioFrameCount(fmt.sampleRate * 0.05), format: fmt) { [weak self] buf, _ in
            self?.onInput(buf)
        }
        e.prepare()
        do { try e.start() } catch {
            input.removeTap(onBus: 0)
            if withCue { e.mainMixerNode.removeTap(onBus: 0) }
            e.stop()
            throw error
        }
        engine = e
        cueNode = node
        vp = vpOn
    }

    // MARK: the probe (listen-cue-probe, 2026-11-18)

    /// Main thread: the engine's mode for the next start (LockTalkSettings.cueMode at the begin).
    var mode: PTTCueMode = .standard
    private(set) var vp = false
    private var probeAt: Date?            // the cue's play call (capture queue)
    private var probeOutS: [(Double, Double, Int)] = []
    private var probeMicS: [(Double, Double)] = []
    private var micRing: [(Date, Double)] = [] // the last input chunks' raw peaks (capture queue)

    /// Render thread: one buffer the mixer gave the output, kept only around a cue.
    private func probeOut(_ buf: AVAudioPCMBuffer) {
        let p = Self.peak(buf)
        let n = Int(buf.frameLength)
        let now = Date()
        q.async { [self] in
            guard let at = probeAt else { return }
            let ms = now.timeIntervalSince(at) * 1000
            if ms <= PTTCueProbe.afterMs { probeOutS.append((ms, PTTCueProbe.db(p), n)) }
        }
    }

    /// Capture queue: the raw input peak of one chunk (before the recording's mute).
    private func probeMic(_ peak: Float) {
        let now = Date()
        let db = PTTCueProbe.db(peak)
        if let at = probeAt {
            let ms = now.timeIntervalSince(at) * 1000
            if ms <= PTTCueProbe.afterMs { probeMicS.append((ms, db)) }
        } else {
            micRing.append((now, db))
            if micRing.count > 12 { micRing.removeFirst(micRing.count - 12) }
        }
    }

    static func peak(_ buf: AVAudioPCMBuffer) -> Float {
        guard let ch = buf.floatChannelData?[0] else { return 0 }
        var p: Float = 0
        for i in 0..<Int(buf.frameLength) { p = max(p, abs(ch[i])) }
        return p
    }

    /// Main thread: the cue was just scheduled; afterMs later the probe's line goes out.
    private func probeStart(cueMs: Int) {
        let at = Date()
        q.async { [self] in
            probeAt = at
            probeOutS = []
            probeMicS = micRing.map { ($0.0.timeIntervalSince(at) * 1000, $0.1) }.filter { $0.0 >= -PTTCueProbe.beforeMs }
            micRing = []
        }
        let s = AVAudioSession.sharedInstance()
        let route = s.currentRoute.outputs.first?.portType.rawValue ?? "none"
        let at0: [String: Any] = ["mode": mode.rawValue, "vp": vp, "route": route, "cueMs": cueMs,
                                  "volume": Double(s.outputVolume), "ioBufferMs": Int((s.ioBufferDuration * 1000).rounded()),
                                  "outLatencyMs": Int((s.outputLatency * 1000).rounded()), "rate": Int(s.sampleRate),
                                  "inputMuted": PushToTalkLink.inputMutedBySystem()]
        DispatchQueue.main.asyncAfter(deadline: .now() + PTTCueProbe.afterMs / 1000 + 0.05) { [weak self] in
            guard let self else { return }
            var pos = -1
            if let n = self.cueNode, let rt = n.lastRenderTime, let pt = n.playerTime(forNodeTime: rt) {
                pos = Int(Double(pt.sampleTime) / pt.sampleRate * 1000)
            }
            let running = self.engine?.isRunning ?? false
            let speaker = (AVAudioSession.sharedInstance().currentRoute.outputs.first?.portType == .builtInSpeaker)
            let vp = self.vp
            let s2 = AVAudioSession.sharedInstance()
            let after: [String: Any] = ["positionLaterMs": pos, "running": running, "volumeLater": Double(s2.outputVolume),
                                        "routeLater": s2.currentRoute.outputs.first?.portType.rawValue ?? "none"]
            self.q.async {
                let sum = PTTCueProbe.summary(out: self.probeOutS, mic: self.probeMicS, speaker: speaker, vp: vp)
                let trace: [String: Any] = ["outTrace": self.probeOutS.prefix(40).map { [Int($0.0), Int($0.1.rounded())] },
                                            "micTrace": self.probeMicS.prefix(40).map { [Int($0.0), Int($0.1.rounded())] }]
                self.probeAt = nil
                self.probeOutS = []
                self.probeMicS = []
                let line = at0.merging(after) { a, _ in a }.merging(sum) { a, _ in a }.merging(trace) { a, _ in a }
                DispatchQueue.main.async {
                    PushToTalkLink.tele("listen-cue-probe", line.merging(["appState": PushToTalkLink.appState()]) { a, _ in a })
                }
            }
        }
    }

    /// Main thread. The listening cue on this engine's player node at `volume` (1: full). False:
    /// no engine of its own running (frames, not started, or no node). report: how "capture", ok,
    /// playing, durMs, nodeVolume, mixerVolume, vp, ducking, then 80 ms later positionMs (frames
    /// the node rendered, the leading silence included) and playingLater.
    /// loop (2026-11-18, the owner): the page's
    /// listening loop (state_listening.wav, the same samples as in the app) right after the cue,
    /// faded in over its first second as the page's is, at `loopGain`, until the transmission ends
    /// (stop() stops the node). In the app it plays while the mic takes his voice; here it starts
    /// only once iOS has given the input (the cue's gate), so it says the mic is truly open.
    func playCue(_ buf: AVAudioPCMBuffer, volume: Float, loop: AVAudioPCMBuffer? = nil, loopGain: Float = 1,
                 report: @escaping ([String: Any]) -> Void) -> Bool {
        // The speaker gate (SpeakerGate.swift); the callers' fallbacks ask it too.
        guard SpeakerGuard.shared.allows("ptt-tone") else { return false }
        guard let e = engine, e.isRunning, let n = cueNode, let b = Self.inCueFormat(buf) else { return false }
        n.volume = volume
        n.stop() // a cue still queued from an earlier press: this one replaces it
        n.scheduleBuffer(b, at: nil, options: [], completionHandler: nil)
        loopOn = false
        var looping = false
        if let l = loop, let parts = Self.listenLoop(l, gain: loopGain / max(volume, 0.0001)) {
            n.scheduleBuffer(parts.first, at: nil, options: [], completionHandler: nil)
            n.scheduleBuffer(parts.rest, at: nil, options: .loops, completionHandler: nil)
            looping = true
            loopOn = true
        }
        n.play()
        let first: [String: Any] = ["how": "capture", "ok": n.isPlaying, "playing": n.isPlaying,
                                    "durMs": Int(Double(b.frameLength) / b.format.sampleRate * 1000),
                                    "nodeVolume": Double(n.volume), "mixerVolume": Double(e.mainMixerNode.outputVolume),
                                    "vp": vp, "ducking": vp ? "min" : "none", "mode": mode.rawValue, "listenLoop": looping]
        probeStart(cueMs: Int(Double(b.frameLength) / b.format.sampleRate * 1000))
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { [weak n] in
            var pos = -1
            if let n, let rt = n.lastRenderTime, let pt = n.playerTime(forNodeTime: rt) {
                pos = Int(Double(pt.sampleTime) / pt.sampleRate * 1000)
            }
            report(first.merging(["positionMs": pos, "playingLater": n?.isPlaying ?? false]) { a, _ in a })
        }
        return true
    }

    /// Main thread: the listening loop is scheduled on the running capture engine's node (until stop()).
    private var loopOn = false
    var listenLoopPlaying: Bool { loopOn && (cueNode?.isPlaying ?? false) && (engine?.isRunning ?? false) }

    /// Main thread. The listening loop alone, after whatever the node still plays (the cue), at
    /// `gain`: for a cue that went before iOS gave the input (PushToTalkLink.loopWhenLive).
    func playLoop(_ loop: AVAudioPCMBuffer, gain: Float) -> Bool {
        guard SpeakerGuard.shared.allows("ptt-tone") else { return false }
        guard !loopOn, let e = engine, e.isRunning, let n = cueNode,
              let parts = Self.listenLoop(loop, gain: gain / max(n.volume, 0.0001)) else { return false }
        n.scheduleBuffer(parts.first, at: nil, options: [], completionHandler: nil)
        n.scheduleBuffer(parts.rest, at: nil, options: .loops, completionHandler: nil)
        if !n.isPlaying { n.play() }
        loopOn = true
        return true
    }

    /// Main thread. The listening tone stops now (the release): the node goes quiet, the engine
    /// keeps recording until the transmission ends.
    func stopLoop() {
        guard loopOn || (cueNode?.isPlaying ?? false) else { return }
        cueNode?.stop()
        loopOn = false
    }

    /// The listening loop in the cue node's format, times `gain`: the first period faded in over
    /// 1 s (the page's FADE_IN_S, a linear ramp as cues.js bake), then the plain period to loop.
    static func listenLoop(_ src: AVAudioPCMBuffer, gain: Float) -> (first: AVAudioPCMBuffer, rest: AVAudioPCMBuffer)? {
        // Fresh buffers: inCueFormat hands back the source itself when it is already in the format.
        guard let conv = inCueFormat(src), conv.frameLength > 0, let c = conv.floatChannelData?[0],
              let rest = AVAudioPCMBuffer(pcmFormat: conv.format, frameCapacity: conv.frameLength),
              let first = AVAudioPCMBuffer(pcmFormat: conv.format, frameCapacity: conv.frameLength),
              let r = rest.floatChannelData?[0], let f = first.floatChannelData?[0] else { return nil }
        let n = Int(conv.frameLength)
        let fade = Int(conv.format.sampleRate * 1.0)
        for i in 0..<n {
            r[i] = c[i] * gain
            f[i] = i < fade ? r[i] * Float(i) / Float(fade) : r[i]
        }
        rest.frameLength = conv.frameLength
        first.frameLength = conv.frameLength
        return (first, rest)
    }

    /// The listening tone louder by a plain gain (lockListenGainDb, PTTTone.gainFactor): the same
    /// samples times one number, so pitch and character stay; the source itself when no gain.
    static func amplified(_ src: AVAudioPCMBuffer, db: Double) -> AVAudioPCMBuffer {
        let k = PTTTone.gainFactor(db: db, peak: peak(src))
        guard k > 1, let c = src.floatChannelData, let out = AVAudioPCMBuffer(pcmFormat: src.format, frameCapacity: src.frameLength),
              let o = out.floatChannelData else { return src }
        for ch in 0..<Int(src.format.channelCount) {
            for i in 0..<Int(src.frameLength) { o[ch][i] = c[ch][i] * k }
        }
        out.frameLength = src.frameLength
        return out
    }

    /// The cue in the node's connection format (scheduling another one raises an exception).
    static func inCueFormat(_ buf: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        if buf.format.isEqual(cueFormat) { return buf }
        guard buf.frameLength > 0, let conv = AVAudioConverter(from: buf.format, to: cueFormat) else { return nil }
        let cap = AVAudioFrameCount(Double(buf.frameLength) * cueFormat.sampleRate / buf.format.sampleRate) + 256
        guard let out = AVAudioPCMBuffer(pcmFormat: cueFormat, frameCapacity: cap) else { return nil }
        var fed = false
        var err: NSError?
        conv.convert(to: out, error: &err) { _, status in
            if fed { status.pointee = .endOfStream; return nil }
            fed = true
            status.pointee = .haveData
            return buf
        }
        return err == nil && out.frameLength > 0 && out.format.isEqual(cueFormat) ? out : nil
    }

    /// A sample of at least one 16-bit step has been written since start (not digital silence).
    func heardSound() -> Bool { q.sync { peak > 0 } }

    private func resetSim() {
        #if targetEnvironment(simulator)
        simAt = 0
        #endif
    }

    /// Main thread. Closes the file; (samples written, peak dBFS, samples written as silence, voiced ms).
    func stop() -> (samples: Int, peakDb: Int, muted: Int, speechMs: Int) {
        if let t = sinkToken {
            NativeAudio.shared.removeFrameSink(t)
            sinkToken = nil
        }
        if let e = engine {
            if cueNode != nil { e.mainMixerNode.removeTap(onBus: 0) }
            cueNode?.stop() // the listening cue and the listening loop after it
            cueNode = nil
            loopOn = false
            vp = false
            e.inputNode.removeTap(onBus: 0)
            e.stop()
            engine = nil
            NativeAudio.shared.setExternalCapture(false)
        }
        var n = 0
        var p: Float = 0
        var m = 0
        var sp = 0.0
        q.sync {
            n = writer?.samples ?? 0
            writer?.close()
            writer = nil
            converter = nil
            p = peak
            m = muted
            sp = gate.finish()
        }
        return (n, p > 0 ? Int((20 * log10(p)).rounded()) : -120, m, Int(sp))
    }

    private func append(_ int16: Data) {
        q.async { [self] in write(int16) }
    }

    /// Capture queue: one chunk of 16 kHz Int16, the muted start zeroed.
    private func write(_ chunk: Data) {
        guard let w = writer else { return }
        var chunk = chunk
        #if targetEnvironment(simulator)
        if let sim = simAudio { // the same number of samples from the stand-in clip, silence after it
            let from = min(simAt, sim.count), to = min(simAt + chunk.count, sim.count)
            chunk = sim.subdata(in: from..<to) + Data(count: chunk.count - (to - from))
            simAt += chunk.count
        }
        #endif
        let (int16, n) = PTTMute.apply(chunk, written: w.samples, until: muteUntil)
        muted += n
        gate.feed(int16)
        var cp: Float = 0
        int16.withUnsafeBytes { raw in
            for v in raw.bindMemory(to: Int16.self) { cp = max(cp, abs(Float(v)) / 32768) }
        }
        peak = max(peak, cp)
        w.append(int16)
        onLevel?(cp > 0 ? 20 * log10(cp) : -120, Double(int16.count / 2) / 16)
    }

    private func onInput(_ buf: AVAudioPCMBuffer) {
        let raw = Self.peak(buf)
        q.async { [self] in
            guard let conv = converter, writer != nil, conv.inputFormat == buf.format else { return }
            probeMic(raw)
            let cap = AVAudioFrameCount(Double(buf.frameLength) * 16000 / buf.format.sampleRate) + 64
            guard let out = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: cap) else { return }
            var fed = false
            var err: NSError?
            conv.convert(to: out, error: &err) { _, status in
                if fed { status.pointee = .noDataNow; return nil }
                fed = true
                status.pointee = .haveData
                return buf
            }
            guard err == nil, out.frameLength > 0, let ch = out.floatChannelData?[0] else { return }
            var i16 = [Int16](repeating: 0, count: Int(out.frameLength))
            for i in 0..<Int(out.frameLength) { i16[i] = Int16(max(-1, min(1, ch[i])) * 32767) }
            write(i16.withUnsafeBufferPointer { Data(buffer: $0) })
        }
    }
}

// MARK: HTTP to the bridge (the same endpoints the page uses)

struct PTTFail: Error { let why: String }

enum PTTHTTP {
    /// "http-4xx" is final (the bridge refused); anything else is tried again.
    static func isFinal(_ why: String) -> Bool {
        if why == "no-session" { return true }
        guard why.hasPrefix("http-"), let code = Int(why.dropFirst(5)) else { return false }
        return code >= 400 && code < 500 && code != 408 && code != 429
    }

    private static func run(_ r: URLRequest, body: Data? = nil, _ done: @escaping (Result<Data, PTTFail>) -> Void) {
        let handler: (Data?, URLResponse?, Error?) -> Void = { data, resp, err in
            if let err { return done(.failure(PTTFail(why: "offline-\((err as NSError).code)"))) }
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            guard (200..<300).contains(code) else { return done(.failure(PTTFail(why: "http-\(code)"))) }
            done(.success(data ?? Data()))
        }
        if let body { URLSession.shared.uploadTask(with: r, from: body, completionHandler: handler).resume() }
        else { URLSession.shared.dataTask(with: r, completionHandler: handler).resume() }
    }

    /// A recording's words, made on the phone only (2026-12-17, NativeTranscriber.localText), then
    /// only the text goes to the bridge's api/stt (its text path since 2026-11-11: the same wake,
    /// Push to Talk wake and relay matching as for audio). Words that are empty go nowhere.
    /// Failures: "phone-stt-loading" (no engine ready yet) or "phone-stt-failed", both tried again
    /// later (not final); the recording itself never leaves the phone. Logs ptt-stt.
    static func phoneStt(base: URL, wav: Data, meta: [String: Any], _ done: @escaping (Result<String, PTTFail>) -> Void) {
        let uid = meta["uid"] as? String ?? ""
        let audioMs = max(0, wav.count - 44) / 32
        let mode = meta["mode"] as? String ?? ""
        Task {
            let got: (text: String, engine: String, ms: Int, waitMs: Int)
            do {
                got = try await NativeTranscriber.shared.localText(wav: wav, uid: uid)
            } catch {
                let code = (error as? SttError)?.code ?? "EFAILED"
                let why = code == "ENOTREADY" ? "phone-stt-loading" : "phone-stt-failed"
                DispatchQueue.main.async {
                    PushToTalkLink.tele("ptt-stt", ["ok": false, "why": why, "mode": mode, "audioMs": audioMs,
                                                    "err": String(describing: error).prefix(120).description])
                }
                return done(.failure(PTTFail(why: why)))
            }
            let words = got.text.trimmingCharacters(in: .whitespacesAndNewlines)
            DispatchQueue.main.async {
                PushToTalkLink.tele("ptt-stt", ["ok": true, "where": "phone", "engine": got.engine, "ms": got.ms, "waitMs": got.waitMs,
                                                "mode": mode, "audioMs": audioMs, "chars": words.count])
            }
            if words.isEmpty || mode == "stale" { return done(.success(words)) } // nothing to match, or only the words were asked
            sttText(base: base, text: words, engine: got.engine, meta: meta) { r in
                switch r {
                case .success(let t): done(.success(t.isEmpty ? words : t))
                case .failure(let f): done(.failure(f))
                }
            }
        }
    }

    /// The bridge's text path of api/stt: words transcribed on the phone, no audio.
    static func sttText(base: URL, text: String, engine: String, meta: [String: Any], _ done: @escaping (Result<String, PTTFail>) -> Void) {
        guard let url = URL(string: "api/stt", relativeTo: base) else { return done(.failure(PTTFail(why: "bad-url"))) }
        let boundary = "ptt-\(UUID().uuidString)"
        var body = Data()
        func field(_ name: String, _ value: String) {
            body.append(Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(name)\"\r\n\r\n\(value)\r\n".utf8))
        }
        field("text", text)
        field("engine", engine)
        if let m = try? JSONSerialization.data(withJSONObject: meta), let s = String(data: m, encoding: .utf8) { field("meta", s) }
        body.append(Data("--\(boundary)--\r\n".utf8))
        var r = URLRequest(url: url, timeoutInterval: 15)
        r.httpMethod = "POST"
        r.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        r.setValue(NativeEventLog.shared.userAgent, forHTTPHeaderField: "User-Agent")
        run(r, body: body) { res in
            switch res {
            case .failure(let e): done(.failure(e))
            case .success(let d):
                if let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any] { done(.success(j["text"] as? String ?? "")) }
                else { done(.success(String(data: d, encoding: .utf8) ?? "")) }
            }
        }
    }

    /// The 202 answer: the turn id and the message's delivery state then (delivery.py: queued,
    /// typing, delivered, failed; nil from an older bridge).
    static func send(base: URL, sid: String, text: String, uid: String, _ done: @escaping (Result<(turn: String, state: String?), PTTFail>) -> Void) {
        let path = "api/sessions/\(sid.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? sid)/send"
        guard let url = URL(string: path, relativeTo: base),
              let body = try? JSONSerialization.data(withJSONObject: ["text": text, "utterance_id": uid, "message_id": uid]) else {
            return done(.failure(PTTFail(why: "bad-url")))
        }
        // F-149: the paired device token when the phone holds one (PTTSendRequest); none: as before.
        let r = PTTSendRequest.make(url: url, body: body, userAgent: NativeEventLog.shared.userAgent, deviceToken: PTTAuth.get())
        run(r) { res in
            switch res {
            case .failure(let e): done(.failure(e))
            case .success(let d):
                let j = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any]
                done(.success((j?["turn_id"] as? String ?? "", j?["state"] as? String)))
            }
        }
    }

    static func getJSON(base: URL, _ path: String, timeout: TimeInterval = 6, _ done: @escaping (Any?) -> Void) {
        guard let url = URL(string: path, relativeTo: base) else { return done(nil) }
        var r = URLRequest(url: url, timeoutInterval: timeout)
        r.setValue(NativeEventLog.shared.userAgent, forHTTPHeaderField: "User-Agent")
        run(r) { res in
            if case .success(let d) = res { done(try? JSONSerialization.jsonObject(with: d)) } else { done(nil) }
        }
    }

    /// A clip the shell speaks (an agent's name, a slot word, an Action button or Push to Talk
    /// reply): made on the phone only since 2026-12-17 (NativeSpeaker.localClip); until then the
    /// bridge's api/tts. base is no longer used (kept so the callers read as before). path: who
    /// asks, logged with the clip (tts-native) or its failure (tts-phone-only-failed). done(nil):
    /// the phone could not make it; every caller already treats nil as no clip.
    static func tts(base: URL, text: String, voice: String?, speed: Double?, path: String = "native", _ done: @escaping (Data?) -> Void) {
        NativeSpeaker.localClip(text: text, voice: voice, speed: speed, path: path, done: done)
    }
}

// MARK: reply while locked (experiment, no push server)

/// After a native send with the app in the background: poll the session for the reply while a
/// background task lasts (about 25 s), then ask iOS to let the agent "speak" on the channel
/// (setActiveRemoteParticipant) and play the first sentences when it activates the session.
final class PTTReplyWatcher: NSObject, AVAudioPlayerDelegate {
    private var bg = UIBackgroundTaskIdentifier.invalid
    private var token = 0
    private var player: AVAudioPlayer?
    private var audio: Data?
    private var startedAt = Date()
    private weak var link: PushToTalkLink?
    private var sid: String? // the session whose reply this speaker holds (ReplySpeech)
    private var turn = "" // the reply's turn (at most once per device: SpeechOwner)
    private var floor: Int?
    static let maxWait: TimeInterval = 25

    func cancel(why: String) {
        guard bg != .invalid || audio != nil || player != nil else { return }
        token += 1
        let speaking = audio != nil || player != nil
        if player?.isPlaying == true { SpeechOwner.shared.sound("ptt", on: false) }
        player?.stop()
        player = nil
        audio = nil
        if let f = floor { floor = nil; SpeechOwner.shared.release(f, who: "ptt", why: why) }
        if speaking { link?.setRemote(nil) { _ in } }
        report(spoken: false, why: why)
    }

    func watch(base: URL, sid: String, name: String, sentAt: Date, link: PushToTalkLink, turn: String = "") {
        cancel(why: "replaced")
        token += 1
        let my = token
        self.link = link
        self.sid = sid
        self.turn = turn
        startedAt = Date()
        bg = UIApplication.shared.beginBackgroundTask(withName: "ptt-reply") { [weak self] in self?.cancel(why: "no-time") }
        var sawBusy = false
        func poll() {
            guard my == token else { return }
            let waited = Date().timeIntervalSince(startedAt)
            let left = UIApplication.shared.backgroundTimeRemaining
            if waited > Self.maxWait || left < 4 { return cancel(why: "timeout") }
            PTTHTTP.getJSON(base: base, "api/sessions") { rows in
                DispatchQueue.main.async {
                    guard my == self.token else { return }
                    let row = (rows as? [[String: Any]])?.first { ($0["session_id"] as? String) == sid }
                    let busy = (row?["status"] as? String) == "busy" || (row?["state"] as? String) == "working"
                    if busy { sawBusy = true }
                    if busy || (!sawBusy && waited < 5) {
                        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { poll() }
                        return
                    }
                    self.fetchReply(base: base, sid: sid, name: name, sentAt: sentAt, my: my, retry: poll)
                }
            }
        }
        poll()
    }

    private func fetchReply(base: URL, sid: String, name: String, sentAt: Date, my: Int, retry: @escaping () -> Void) {
        PTTHTTP.getJSON(base: base, "api/sessions/\(sid)/transcript?limit=6") { list in
            DispatchQueue.main.async {
                guard my == self.token else { return }
                let iso = ISO8601DateFormatter()
                iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
                let iso2 = ISO8601DateFormatter()
                let rows = (list as? [[String: Any]]) ?? []
                let reply = rows.last { r in
                    guard (r["role"] as? String) == "assistant", let ts = r["ts"] as? String,
                          let d = iso.date(from: ts) ?? iso2.date(from: ts) else { return false }
                    return d > sentAt.addingTimeInterval(-5) && !((r["text"] as? String) ?? "").isEmpty
                }
                guard let text = reply?["text"] as? String else {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { retry() }
                    return
                }
                ButtonLink.watchReply(Self.firstSentences(text, max: 120)) // a PineTime buzzes and shows it
                self.speak(base: base, sid: sid, name: name, text: Self.firstSentences(text), my: my)
            }
        }
    }

    private func speak(base: URL, sid: String, name: String, text: String, my: Int) {
        PTTHTTP.getJSON(base: base, "api/sessions/\(sid)/voice", timeout: 4) { v in
            let j = v as? [String: Any]
            PTTHTTP.tts(base: base, text: text, voice: j?["voice"] as? String, speed: j?["speed"] as? Double, path: "native-ptt-locked") { data in
                DispatchQueue.main.async {
                    guard my == self.token else { return }
                    guard let data else { return self.cancel(why: "tts-failed") }
                    self.audio = data
                    self.link?.setRemote(name) { err in
                        if let err { self.audio = nil; self.cancel(why: "participant-\(err)") }
                        // else: iOS activates the session (sessionActivated) and we play.
                    }
                }
            }
        }
    }

    func sessionActivated() {
        guard let data = audio else { return }
        audio = nil
        if let s = sid, !ReplySpeech.shared.mayPlay("ptt", sid: s) { // another speaker has this reply
            link?.setRemote(nil) { _ in }
            return report(spoken: false, why: "bgvoice-speaks")
        }
        // The speech floor (SpeechOwner.swift): there is little time, so no waiting: another
        // voice speaking, or this reply said already, and it is not said here.
        let my = token
        SpeechOwner.shared.claim(SpeechClaim(who: "ptt", kind: .reply, sid: sid ?? "", turn: turn)) { ans in
            guard my == self.token else {
                if case .go(let t) = ans { SpeechOwner.shared.release(t, who: "ptt", why: "late") }
                return
            }
            guard case .go(let t) = ans, SpeechOwner.shared.holds("ptt", t) else {
                self.link?.setRemote(nil) { _ in }
                return self.report(spoken: false, why: "floor")
            }
            self.floor = t
            // The speaker gate (SpeakerGate.swift): his headset went away, not his choice.
            guard SpeakerGuard.shared.allows("ptt-reply") else {
                self.link?.setRemote(nil) { _ in }
                return self.report(spoken: false, why: "speaker held")
            }
            do {
                let p = try AVAudioPlayer(data: data)
                p.delegate = self
                self.player = p
                p.play()
                SpeechOwner.shared.sound("ptt", on: true)
            } catch {
                self.link?.setRemote(nil) { _ in }
                self.cancel(why: "play-\(error.localizedDescription)")
            }
        }
    }

    func sessionDeactivated() {
        if player != nil { SpeechOwner.shared.sound("ptt", on: false); player?.stop(); player = nil; report(spoken: true, why: "deactivated") }
    }

    func audioPlayerDidFinishPlaying(_ p: AVAudioPlayer, successfully ok: Bool) {
        DispatchQueue.main.async {
            SpeechOwner.shared.sound("ptt", on: false)
            if let f = self.floor { self.floor = nil; SpeechOwner.shared.release(f, who: "ptt", why: "played") }
            self.player = nil
            self.link?.setRemote(nil) { _ in }
            self.report(spoken: ok, why: ok ? "played" : "play-error")
        }
    }

    private func report(spoken: Bool, why: String) {
        PushToTalkLink.tele("ptt-reply", ["spoken": spoken, "why": why, "waitedMs": Int(Date().timeIntervalSince(startedAt) * 1000)])
        if bg != .invalid { UIApplication.shared.endBackgroundTask(bg); bg = .invalid }
    }

    /// The first sentences, up to about 300 characters (there is little time).
    static func firstSentences(_ s: String, max: Int = 300) -> String {
        let t = s.replacingOccurrences(of: "```[\\s\\S]*?```", with: " ", options: .regularExpression)
            .replacingOccurrences(of: "[*_`#>]", with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if t.count <= max { return t }
        let head = String(t.prefix(max))
        if let r = head.range(of: "[.!?](\\s|$)", options: [.regularExpression, .backwards]) { return String(head[..<r.upperBound]).trimmingCharacters(in: .whitespaces) }
        return head
    }
}

// MARK: plugin (Capacitor.Plugins.PushToTalk)

@objc(PushToTalkPlugin)
public class PushToTalkPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PushToTalkPlugin"
    public let jsName = "PushToTalk"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setEnabled", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setTarget", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "talk", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "hello", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pending", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "claim", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "staleWords", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "done", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "release", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "simulate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setAuth", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "retry", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setPath", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setHold", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setCue", returnType: CAPPluginReturnPromise),
    ]
    private var link: PushToTalkLink { PushToTalkLink.shared }

    override public func load() {
        link.emit = { [weak self] name, data in
            // A reply a Bluetooth hold kept paused waits on its recording's fate (OwnMic HeldTalkWait),
            // with the page frozen too.
            if name == "ptt" { OwnMicLink.shared.talkEvent(data); NativeTalk.shared.event(data) } // BgVoice holds new speech while a talk is open
            if PushToTalkLink.shared.pageDeaf { return } // selftest: a frozen page gets nothing
            self?.notifyListeners(name, data: data)
        }
    }

    private func onMain(_ call: CAPPluginCall, _ body: @escaping (CAPPluginCall) -> Void) {
        DispatchQueue.main.async { body(call) }
    }

    @objc func status(_ call: CAPPluginCall) {
        onMain(call) { c in self.link.pageSeen(); c.resolve(self.link.status()) }
    }

    @objc func setEnabled(_ call: CAPPluginCall) {
        onMain(call) { c in
            self.link.setEnabled(c.getBool("on") ?? false, sid: c.getString("sid"), name: c.getString("name"))
            c.resolve(self.link.status())
        }
    }

    /// Settings' Retry (no switch): join again, his earlier "no" forgotten.
    @objc func retry(_ call: CAPPluginCall) {
        onMain(call) { c in self.link.retry(); c.resolve(self.link.status()) }
    }

    /// {on}: the internal kill flag (the bridge's lockTalkPath setting, default on). Not in the UI.
    @objc func setPath(_ call: CAPPluginCall) {
        onMain(call) { c in self.link.setPath(c.getBool("on") ?? true); c.resolve(self.link.status()) }
    }

    /// {seconds}: how long the agent stays the channel's speaker after the last use (PTTHold;
    /// the bridge's lockTalkHoldSec, default 600, 0 off). Not in the UI.
    @objc func setHold(_ call: CAPPluginCall) {
        onMain(call) { c in self.link.setHold(seconds: c.getDouble("seconds") ?? PTTHold.defaultSeconds); c.resolve(self.link.status()) }
    }

    /// {mode}: how a locked press's engine plays the listening cue (PTTCueMode; the bridge's
    /// lockCueMode, default vp). Not in the UI.
    @objc func setCue(_ call: CAPPluginCall) {
        onMain(call) { c in self.link.setCue(mode: c.getString("mode") ?? "", toneGainDb: c.getDouble("toneGainDb")); c.resolve(self.link.status()) }
    }

    @objc func setTarget(_ call: CAPPluginCall) {
        onMain(call) { c in
            self.link.setTarget(sid: c.getString("sid"), name: c.getString("name"))
            c.resolve(self.link.status())
        }
    }

    @objc func talk(_ call: CAPPluginCall) {
        onMain(call) { c in self.link.talk(c.getBool("on") ?? false); c.resolve() }
    }

    @objc func hello(_ call: CAPPluginCall) {
        onMain(call) { c in self.link.pageSeen(); c.resolve(["pending": self.link.store.all().count]) }
    }

    @objc func pending(_ call: CAPPluginCall) {
        onMain(call) { c in c.resolve(["items": self.link.pendingList()]) }
    }

    @objc func claim(_ call: CAPPluginCall) {
        onMain(call) { c in c.resolve(self.link.claim(c.getString("uid") ?? "")) }
    }

    @objc func done(_ call: CAPPluginCall) {
        onMain(call) { c in self.link.done(c.getString("uid") ?? "", outcome: c.getString("outcome") ?? ""); c.resolve() }
    }

    @objc func release(_ call: CAPPluginCall) {
        onMain(call) { c in self.link.release(c.getString("uid") ?? ""); c.resolve() }
    }

    /// A kept ("stale") recording's words, transcribed on the Mac and never sent: {ok, text}.
    @objc func staleWords(_ call: CAPPluginCall) {
        onMain(call) { c in self.link.staleWords(c.getString("uid") ?? "") { r in c.resolve(r) } }
    }

    /// The paired device token (approvals.js) for the app's own calls while the page is frozen
    /// (PTTReplyPush: push token, await). Kept in the Keychain; "" forgets it.
    @objc func setAuth(_ call: CAPPluginCall) {
        onMain(call) { c in
            PTTAuth.set(c.getString("token"))
            PTTReplyPush.shared.authChanged()
            c.resolve(["replyPush": PTTReplyPush.shared.isRegistered])
        }
    }

    @objc func simulate(_ call: CAPPluginCall) {
        onMain(call) { c in c.resolve(["ok": self.link.simulate(c.getString("op") ?? "", seconds: c.getDouble("seconds") ?? 0)]) }
    }
}

// BEGIN PTTPure (ios/scripts/test-ptt.sh compiles from here to the end on its own)
// MARK: store, policy and WAV file (pure Foundation)

import Foundation

/// The native send's request (POST api/sessions/{sid}/send), built here so test-ptt.sh can check it.
/// F-149 (2026-12-12): it carries "Authorization: Device <token>", the paired device token the
/// phone already holds (PTTAuth), exactly as the page does on the same route (voice/web/api.js
/// pairedAuth), so the bridge records the press as from a paired device. Log only on the bridge:
/// an unknown token is never refused (sendorigin.py). No token, a blank one, or one that is not a
/// plain printable header value: the request is byte for byte the one sent before F-149, with no
/// Authorization header. Never a new way for a send to fail.
enum PTTSendRequest {
    /// "Device <token>", or nil when no header should be sent.
    static func deviceAuth(_ token: String?) -> String? {
        let t = (token ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty, t.count <= 512, t.unicodeScalars.allSatisfy({ $0.value >= 0x21 && $0.value <= 0x7E }) else { return nil }
        return "Device \(t)"
    }

    static func make(url: URL, body: Data, userAgent: String, deviceToken: String?) -> URLRequest {
        var r = URLRequest(url: url, timeoutInterval: 20)
        r.httpMethod = "POST"
        r.httpBody = body
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        if let auth = deviceAuth(deviceToken) { r.setValue(auth, forHTTPHeaderField: "Authorization") }
        return r
    }
}

/// Lock screen talk without a switch (2026-11-12): whether the Push to Talk channel is wanted,
/// and whether to join it now.
enum LockTalkWant {
    /// pathOn: the internal kill flag. userLeft: he left the channel from the system UI.
    /// legacySwitch: the old switch was on. buttons: Bluetooth buttons saved as his.
    static func wanted(pathOn: Bool, userLeft: Bool, legacySwitch: Bool, buttons: Int) -> Bool {
        pathOn && !userLeft && (legacySwitch || buttons > 0)
    }

    /// iOS joins a channel only with the app in front; one join at a time.
    static func shouldJoin(wanted: Bool, joined: Bool, joining: Bool, appActive: Bool) -> Bool {
        wanted && !joined && !joining && appActive
    }
}

/// One stable route (2026-11-12). iOS deactivates the audio session about 2 s after every
/// transmission; the idle phone then loses the AirPods to a Mac that shares them. Keeping the
/// agent as the channel's active speaker keeps the session (the system's own activation, as
/// Apple wants it) until nothing has happened for `seconds`.
enum PTTHold {
    static let defaultSeconds = 600.0
    static let maxSeconds = 3600.0

    static func clamp(_ s: Double) -> Double { s.isFinite ? min(max(s, 0), maxSeconds) : defaultSeconds }

    /// The agent stays (or becomes) the speaker: the hold is on, the channel joined, and the
    /// last use (a transmission, a reply) is younger than `seconds`.
    static func keep(seconds: Double, joined: Bool, lastUseMs: Double, nowMs: Double) -> Bool {
        seconds > 0 && joined && nowMs - lastUseMs < seconds * 1000
    }

    /// Until the hold runs out (ms); 0: it has, or it is off.
    static func remainingMs(seconds: Double, lastUseMs: Double, nowMs: Double) -> Double {
        seconds > 0 ? max(0, lastUseMs + seconds * 1000 - nowMs) : 0
    }

    /// Something still needs the session: the hold's clock starts over.
    static func inUse(transmitting: Bool, replySpeaker: Bool, coreRunning: Bool) -> Bool {
        transmitting || replySpeaker || coreRunning
    }

    /// Half duplex refuses a transmission while a speaker is set: the hold needs full duplex.
    static func fullDuplex(seconds: Double) -> Bool { seconds > 0 }

    /// The hold may be used: on, iOS confirmed full duplex, and no press was refused under it.
    static func ready(seconds: Double, fullDuplex: Bool, blocked: Bool) -> Bool { seconds > 0 && fullDuplex && !blocked }

    /// A deactivation while a transmission has not started recording belongs to the one
    /// before it (iOS sends it about 2 s after the end): the new transmission lives on.
    static func staleDeactivation(capturing: Bool) -> Bool { !capturing }

    /// A deactivation that is iOS handing the session over to a transmission whose capture began
    /// a moment ago without an activation (PTTPress.captureWithoutActivation at 2.5 s): 10:17:24 AM
    /// 2026-11-23 the hand-over came 29 ms after that start (2.57 s after the begin; 0.9 and 1.9 s
    /// on the two presses before it) and the press ended "audio taken away" with 0 ms recorded,
    /// though iOS activated the session again 3 ms later. Such a capture waits for that activation.
    static let handOverMs = 1000.0
    static func handOverDeactivation(capturing: Bool, activated: Bool, sinceCaptureMs: Double) -> Bool {
        capturing && !activated && sinceCaptureMs >= 0 && sinceCaptureMs < handOverMs
    }

    /// AVAudioSession.RouteChangeReason by name (session-trace).
    static func routeReason(_ raw: UInt) -> String {
        let names = ["unknown", "new device", "device gone", "category change", "override", "5", "wake", "no route", "route config"]
        return raw < UInt(names.count) ? names[Int(raw)] : "\(raw)"
    }
}

/// A press while the agent is kept as the channel's speaker (2026-11-12, build 2611121654, phone
/// locked, AirPods). Beginning a transmission under the kept speaker (full duplex, session
/// already active, no didActivate) gave pure silence on every one of 5 presses: iOS muted the
/// app's input (AVAudioApplication input mute on at the begin, off only after the stop), played
/// no begin tone and never unmuted. The first press of the run, with no speaker set, went
/// through the normal begin (tone, didActivate, input unmuted) and recorded. So a press clears
/// the speaker first, asks for its transmission, and records only once iOS has handed the
/// session over; a capture that stays dead is restarted within the same press.
enum PTTPress {
    /// No activation and no deactivation this long after the begin, the session still active:
    /// iOS treats it as the full duplex case (no didActivate comes), and the begin is the hand-over.
    static let noActivationMs = 2500.0
    /// After a hand-over deactivation (PTTHold.handOverDeactivation) the activation follows in
    /// 3 ms to 1 s (client.log 2026-11-23 10:15 to 10:17 AM); none this long: the audio went.
    static let handOverWaitMs = 2000.0
    /// Digital silence this long after the capture started, with the app's input muted by the
    /// system or a non-headset input: dead, restart the transmission.
    static let deadMs = 1500.0
    /// A Bluetooth hands-free input not muted: AirPods send exact zeros in plain room quiet, so
    /// a pause before speaking is not taken for a dead mic this early.
    static let deadHfpMs = 3000.0

    /// The press clears the speaker (nil) before asking for its transmission.
    static func yieldFirst(holding: Bool, replySpeaker: Bool) -> Bool { holding || replySpeaker }

    /// The session stayed active with neither an activation nor a deactivation since the begin:
    /// record now (Apple's full duplex case). Anything else waits for didActivate.
    static func captureWithoutActivation(sinceBeginMs: Double, sessionLive: Bool, activated: Bool, deactivated: Bool) -> Bool {
        sinceBeginMs >= noActivationMs && sessionLive && !activated && !deactivated
    }

    /// Restart this press's transmission now: nothing but digital silence since the capture
    /// started, long enough for this input, and not restarted once already.
    /// released: his release (or a cancel) already asked iOS to stop it; a restart then would
    /// begin a transmission no press ends (1:44:02 AM 2026-11-19: it ran for minutes and every
    /// later press queued behind it, nothing sent).
    static func restart(sinceCaptureMs: Double, sound: Bool, inputMuted: Bool, hfp: Bool, restarted: Bool, released: Bool = false) -> Bool {
        guard !sound, !restarted, !released else { return false }
        return sinceCaptureMs >= (inputMuted || !hfp ? deadMs : deadHfpMs)
    }

    /// A new press finds a transmission still running: an orphan when the app began it (a button,
    /// the app's talk button, or a restart of either) and never asked iOS to stop it, so no
    /// release will ever come for it. It is stopped unsent and the press begins after it. One
    /// begun from the system UI (the Lock Screen Talk button) is iOS's to end; one being stopped
    /// is the multi-press case (the press waits for its end as before).
    static func orphan(source: String, stopAsked: Bool) -> Bool {
        !stopAsked && (source == "ble" || source == "app")
    }

    /// After a stop, iOS normally ends the transmission within 0.1 to 2.6 s: ask again at
    /// endRetryMs, end it on the app's side at endForceMs.
    static let endRetryMs = 4000.0
    static let endForceMs = 8000.0

    /// iOS's didEndTransmitting this soon after the app ended the last one itself, while the
    /// current press is still held (no stop asked): it is the old one's, late. Ignored once.
    static func staleEnd(sinceForcedMs: Double, stopAsked: Bool) -> Bool { sinceForcedMs < 10_000 && !stopAsked }

    /// No transmission stays open: unheldGraceMs after no button holds it ("unheld"), or
    /// maxOpenMs in all ("cap"). nil: it goes on. unheldMs nil: held, or not known.
    /// maxOpenMs was 5 minutes; 30 since 2026-12-10 (the owner)
    /// only a stuck button's safety net,
    /// the page's stuck hold cap (web/stuckguard.js) is the same 30 minutes.
    static let unheldGraceMs = 2000.0
    static let maxOpenMs = 1_800_000.0
    static func openCheck(ageMs: Double, unheldMs: Double?) -> String? {
        if let u = unheldMs, u >= unheldGraceMs { return "unheld" }
        return ageMs >= maxOpenMs ? "cap" : nil
    }

    /// The upload's idle timeout (PTTHTTP.stt) for a clip of this size: 25 s, plus 1 s per 4 s of
    /// audio (16 kHz, 16 bit mono) for a long hold, which the Mac needs time to transcribe (bridge
    /// proxy.py stt_timeout_s; 2026-12-10, holds of up to 30 minutes).
    static func sttTimeout(_ bytes: Int) -> Double { 25 + Double(max(0, bytes)) / 32000 / 4 }

    /// The last time a dead check may still act (ms after the capture started).
    static var lastCheckMs: Double { max(deadMs, deadHfpMs) }
}

/// The muted start of a recording (the Action button's spoken name): samples before `until`
/// become zeros; the rest of the chunk is untouched. Returns the chunk and how many were zeroed.
enum PTTMute {
    static func apply(_ chunk: Data, written: Int, until: Int) -> (Data, Int) {
        let n = min(until - written, chunk.count / 2)
        guard n > 0 else { return (chunk, 0) }
        var out = chunk
        out.replaceSubrange(out.startIndex..<(out.startIndex + n * 2), with: Data(count: n * 2))
        return (out, n)
    }
}

/// The listening cue of a talk a Bluetooth button began through Push to Talk (2026-11-16, build
/// 10). A tap played at the down is lost: iOS takes the session back (the kept speaker yields,
/// didDeactivate) and hands it over again about 0.9 to 1.7 s after the press (didActivate), and
/// a headset on music (A2DP) moves to the call profile (HFP) in the same moment, with one to
/// three route changes from about 0.1 s before to 0.3 s after the activation. Heard on the
/// AirPods Max (all 8 background presses silent) and the AirPods Pro while driving (HFP kept,
/// volume 0.5). So the cue waits: the session active for this transmission, then the route
/// settled (the expected output in place and nothing changed for quietMs), at most capMs after
/// the activation, and at most noActiveMs after the press if no activation comes at all, so it
/// is never silent. A release before then drops it (the release sound says the rest). Times in
/// ms, any common clock.
///
/// Twelfth build (2026-11-16, 10:55 PM drive, build 11): still not heard. client.log showed every
/// cue played (action-cue ptt_listen how=player, HFP, PlayAndRecord/VoiceChat, no interruption,
/// no other audio) 270 to 850 ms after the activation, but always while iOS still held the app's
/// microphone muted (AVAudioApplication.isInputMuted, ptt-audio-active inputMuted=true): iOS lets
/// go of it 0.85 to 1.1 s after didActivate, and every recording starts with 0.4 to 0.6 s of
/// digital zeros. That window is the Push to Talk hand-over (callservicesd), where iOS plays its
/// own recording tone before it turns control over (Apple DTS), and in full duplex with the
/// session already active iOS skips that tone (reported to Apple; our kept speaker is full duplex). So
/// the cue now waits for the microphone itself: the first sample that is not digital silence
/// (Apple DTS: use the end of the zeroed buffers to prime your own tone), then the route quiet.
/// capMs after the activation it plays anyway.
///
/// Thirteenth build (2026-11-17, 11:50 PM presses, build 12): a first non-zero sample came while
/// iOS still reported the input muted (micAfterActiveMs 0 and 232, inputMuted true at the cue;
/// it let go 0.8 and 1.0 s after the activation). The microphone now counts as live when iOS
/// says the input is no longer muted (AVAudioApplication.isInputMuted false), steady for
/// micSteadyMs (it flipped false for 4 ms at 11:50:19 PM before the real release). The cue itself
/// starts with 130 ms of silence, so the link is awake when the sound arrives.
struct PTTCueGate: Equatable {
    static let quietMs = 250.0 // 4:23:56 PM: a second change came 176 ms after the activation
    static let capMs = 1500.0  // the mic came back 0.85 to 1.1 s after the activation on 10 presses
    static let noActiveMs = 4000.0 // activations came up to 2.5 s after the press (18:09:58)
    static let pollMs = 50.0   // how often the microphone is looked at while iOS holds it
    static let micSteadyMs = 100.0 // the input unmuted this long before it counts

    enum Step: Equatable {
        case wait(Double) // look again in this many ms (or at the next route change or activation)
        case play(String) // now; why: "live", "cap", "no session"
        case drop         // released or played already
    }

    let pressAt: Double
    /// The output the hand-over should end on: Bluetooth HFP when the press found A2DP (the
    /// headset switches profiles), nil when no switch is expected (speaker, wired, HFP already).
    let expected: String?
    private(set) var output: String
    private(set) var activeAt: Double?
    /// What made it active: "activation" (didActivate), "noactivation" (Apple's full duplex
    /// case, 2.5 s after the begin), "capture" (the press's recording went live first).
    private(set) var activeHow: String?
    private(set) var lastRouteAt: Double?
    /// Since when iOS has the input unmuted for this recording (nil: muted, or not recording yet).
    private(set) var micAt: Double?
    private(set) var over = false

    init(pressAt: Double, output: String) {
        self.pressAt = pressAt
        self.output = output
        expected = Self.expectedOutput(atPress: output)
    }

    static func expectedOutput(atPress port: String) -> String? { port == "BluetoothA2DPOutput" ? "BluetoothHFP" : nil }

    /// The session became active for this transmission (didActivate, or the full duplex start).
    mutating func active(at t: Double, how: String = "activation") { if activeAt == nil { activeAt = t; activeHow = how } }
    /// This press's recording is live (capture started: its own engine or VoiceCore's frames).
    /// Sixteenth build: it counts as the activation, so the gate never waits on a callback that
    /// may not come (1:44 AM 2026-11-19: no didActivate in the full duplex case).
    mutating func live(at t: Double) { active(at: t, how: "capture") }
    /// A route change: the output now.
    mutating func route(at t: Double, output: String) { self.output = output; lastRouteAt = t }
    /// What iOS says of the input now (only after the activation counts); muted again starts over.
    mutating func input(muted: Bool, at t: Double) {
        guard activeAt != nil else { return }
        if muted { micAt = nil } else if micAt == nil { micAt = t }
    }
    /// The input is unmuted at t (as input(muted: false)).
    mutating func mic(at t: Double) { input(muted: false, at: t) }
    /// Released, failed, or played.
    mutating func end() { over = true }

    func step(now: Double) -> Step {
        if over { return .drop }
        guard let a = activeAt else {
            // Sixteenth build: no bloop for a press nothing records (1:44 AM 2026-11-19, build 15:
            // "no session" played at 4.2 s for presses that had no transmission of their own, so
            // the mic-open sound lied). It waits for this press's capture; a press that never
            // records ends with the nothing-recorded thud (PTTCaptureCheck.dead).
            let left = pressAt + Self.noActiveMs - now
            return .wait(left > 0 ? left : Self.pollMs)
        }
        let sinceActive = now - a
        if sinceActive >= Self.capMs { return .play("cap") }
        let capLeft = Self.capMs - sinceActive
        guard let m = micAt else { return .wait(min(Self.pollMs, capLeft)) } // iOS still holds the microphone
        let steadyLeft = m + Self.micSteadyMs - now
        if steadyLeft > 0 { return .wait(min(steadyLeft, Self.pollMs, capLeft)) } // just let go: make sure it stays
        guard expected == nil || output == expected else { return .wait(min(Self.pollMs, capLeft)) } // the switch is still to come
        let quietFrom = max(a, lastRouteAt ?? a)
        let quietLeft = quietFrom + Self.quietMs - now
        return quietLeft <= 0 ? .play("live") : .wait(min(quietLeft, capLeft))
    }
}

/// The listening tone after the bloop (sixteenth build, PushToTalkLink's tone section): the page's
/// 1 s linear fade-in as volume steps on VoiceCore's slot, and its level for tone-start.
enum PTTTone {
    static let fadeS = 1.0     // cues.js FADE_IN_S
    static let fadeSteps = 20  // 50 ms steps: no audible staircase on a pad under 300 Hz

    /// lockListenGainDb (bridge setting, the page passes it): a plain gain on the tone while
    /// transmitting, for a speaker where iOS cuts app audio about 30 dB (2026-11-19 analysis).
    /// 0 (default) is the in-app level. Same samples times one number: pitch and character never
    /// change. Safe limits: 0 to 30 dB, and the tone's peak never above capDb.
    static let maxGainDb = 30.0
    static let capDb = -12.0
    static func clampGainDb(_ db: Double) -> Double { db.isFinite ? min(maxGainDb, max(0, db)) : 0 }
    /// The factor on the samples: 10^(db/20), never pushing the peak over capDb, never under 1.
    static func gainFactor(db: Double, peak: Float) -> Float {
        let want = pow(10, clampGainDb(db) / 20)
        guard peak > 0 else { return 1 }
        let room = pow(10, capDb / 20) / Double(peak)
        return Float(max(1, min(want, room)))
    }

    /// Peak dBFS of the loop as it plays: the file's peak times the gain (the page's sound volume).
    static func levelDb(peak: Float, gain: Float) -> Int {
        let v = peak * gain
        return v > 0 ? Int((20 * log10(Double(v))).rounded()) : -120
    }

    enum Step: Equatable { case start, wait, never }

    /// Whether the tone starts now (after the bloop): this press records, iOS has given it the
    /// input steadily (unmutedForMs, nil: muted), nothing plays yet. Never once the release, a
    /// cancel or a restart asked iOS to stop (a quick press gets no tone and no stray sound).
    static func step(capturing: Bool, stopAsked: Bool, playing: Bool, unmutedForMs: Double?) -> Step {
        if stopAsked || playing { return .never }
        guard capturing, let u = unmutedForMs, u >= PTTCueGate.micSteadyMs else { return .wait }
        return .start
    }
}

/// What the listening cue's telemetry says about the moment it played, so a report of "no sound"
/// can be told apart: the play call refused, the player not running, the session not ours, or
/// it played and was not heard (2026-11-16, twelfth build).
enum PTTCueReport {
    /// The verdict from the player's answers: "refused" (play returned false), "stalled" (no
    /// progress 80 ms later), "played" (it ran), "engine" (VoiceCore's engine took it). The
    /// capture engine's node (how "capture") reads like the player: rendered frames or none.
    static func verdict(how: String, ok: Bool, positionMs: Int?) -> String {
        if how == "engine" { return ok ? "engine" : "refused" }
        if !ok { return "refused" }
        guard let p = positionMs else { return "played" }
        return p > 0 ? "played" : "stalled"
    }
}

/// How a locked press's own capture engine is built, for the listening cue (2026-11-18, fourteenth
/// build). Builds 10 to 13 played the cue inside the transmission on an engine (or player) with
/// mode VoiceChat and voice processing off; the app logged it as played every time and he never
/// heard it, while sounds outside the transmission (the release click, the cancelled cue) are
/// heard. Apple DTS (forum 775256): VoiceChat with voice processing off is a configuration that
/// may "not work right" in a Push to Talk session, and the engine should be set up and started in
/// didBeginTransmitting, not didActivate. Switchable from the bridge (lockCueMode) so each can be
/// tried with one press and no new build (default vp):
///  - standard: the thirteenth build's engine (no voice processing, started at didActivate).
///  - vp: the same engine with voice processing on (the cue is the engine's own voice output).
///  - begin: vp, started at didBeginTransmitting (Apple's order); if it cannot start before the
///    activation, it starts at didActivate as before (the recording never pays).
enum PTTCueMode: String, CaseIterable {
    case standard, vp, begin
    var voiceProcessing: Bool { self != .standard }
    var startAtBegin: Bool { self == .begin }
}

/// The proof a press leaves in the log (listen-cue-probe): what the engine's mixer handed to the
/// output while the cue played (a tap on it), and what the microphone heard before and during it
/// (raw input, before the recording's mute). On the phone's speaker without voice processing the
/// microphone hears the speaker: a rise of 15 dB or more over the level before means sound came
/// out of the phone. With voice processing on, the echo canceller removes our own output from the
/// input, so the microphone says nothing about it (mic "n/a").
enum PTTCueProbe {
    static let beforeMs = 300.0 // input level before the cue: the room
    static let afterMs = 1000.0 // the window after the play call
    static let soundFromMs = 130.0 // the cue's leading silence
    static let soundToMs = 700.0   // its end plus the output's delay
    static let riseDb = 15.0
    static let floorDb = -90.0

    /// samples: (ms from the play call, peak dBFS, frames). Out: max peak in the window, frames,
    /// first ms above -60 dBFS. Mic: max before (base) and during the sound (cue), rise, verdict.
    static func summary(out: [(Double, Double, Int)], mic: [(Double, Double)], speaker: Bool, vp: Bool) -> [String: Any] {
        let o = out.filter { $0.0 >= 0 && $0.0 <= afterMs }
        let outPeak = o.map { $0.1 }.max() ?? floorDb
        let first = o.first { $0.1 > -60 }.map { Int($0.0) } ?? -1
        let base = mic.filter { $0.0 < 0 }.map { $0.1 }.max() ?? floorDb
        let cue = mic.filter { $0.0 >= soundFromMs && $0.0 <= soundToMs }.map { $0.1 }.max() ?? floorDb
        let rise = cue - base
        let micVerdict: String
        if vp { micVerdict = "n/a (voice processing)" }
        else if !speaker { micVerdict = "n/a (headset)" }
        else if mic.isEmpty { micVerdict = "no input" }
        else { micVerdict = rise >= riseDb ? "heard" : "silent" }
        return ["outPeakDb": Int(outPeak.rounded()), "outFrames": o.reduce(0) { $0 + $1.2 }, "outBuffers": o.count,
                "outFirstMs": first, "rendered": outPeak > -60,
                "micBaseDb": Int(base.rounded()), "micCueDb": Int(cue.rounded()), "micRiseDb": Int(rise.rounded()),
                "mic": micVerdict]
    }

    static func db(_ peak: Float) -> Double { peak > 0 ? max(floorDb, Double(20 * log10(peak))) : floorDb }
}

/// How loud the listening cue plays (ptt_listen.wav: the page's listen_start design at the peak
/// cap, -3 dBFS, fileOverStartDb over the Action button's start cue). At a system volume of 0.75
/// and up it plays as loud as the Action button's start cue; lower, it gains up to the whole
/// headroom (0.3 and below), so at the 0.45 seen on the AirPods Max it still stands out.
enum PTTCueLevel {
    static let fileOverStartDb = 9.6
    static let fullAt: Float = 0.75
    static let maxAt: Float = 0.3

    /// Extra loudness over the start cue (dB) for this system output volume (0 to 1).
    static func boostDb(systemVolume v: Float) -> Double {
        guard v.isFinite else { return 0 }
        if v >= fullAt { return 0 }
        if v <= maxAt { return fileOverStartDb }
        return fileOverStartDb * Double((fullAt - v) / (fullAt - maxAt))
    }

    /// The player volume (0 to 1) for the file.
    static func playerVolume(systemVolume v: Float) -> Float {
        Float(pow(10, (boostDb(systemVolume: v) - fileOverStartDb) / 20))
    }

    /// The start of the recording kept silent from the moment the cue plays: the cue plus the
    /// headset's output delay, so the cue never lands in the message.
    static func muteMs(cueMs: Double) -> Double { cueMs + 250 }
}

/// One recording, from the press until the page (or the bridge) has it.
/// States: recording, recorded (on disk, not sent), claimed (the page sends it), uploading,
/// transcribed (words known, not sent), sending, sent (the bridge has it; waits for the page
/// to show it), failed (refused or no session: the page shows it, the audio is kept).
struct PTTItem: Codable {
    var uid: String
    var sid: String?
    var name: String
    var created: Double // ms
    var ms: Int
    var source: String
    var state: String
    var text: String?
    var turnId: String?
    var attempts: Int = 0
    var error: String?
    var sentAt: Double?
    var path: String?
    var offeredAt: Double?
    var claimedAt: Double?
    var nextTry: Double?
    var speechMs: Int? // voiced time (SpeechGate), for the accidental press guard
    var peakDb: Int?
    var quiet: Bool? // a Bluetooth button's silent send: confirm only
    /// State "stale": why it was kept and never sent (PTTPress.openCheck, an orphan, the app
    /// stopped while it recorded). The page shows it with Put back and Delete.
    var staleWhy: String?

    init(uid: String, sid: String?, name: String, created: Double, ms: Int, source: String, state: String) {
        self.uid = uid; self.sid = sid; self.name = name; self.created = created; self.ms = ms; self.source = source; self.state = state
    }
}

/// Library/Application Support/ptt/<uid>.json and <uid>.wav. Main thread.
final class PTTStore {
    let dir: URL

    init(dir: URL? = nil) {
        let base = dir ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("ptt")
        self.dir = base
        try? FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
    }

    func jsonURL(_ uid: String) -> URL { dir.appendingPathComponent("\(uid).json") }
    func wavURL(_ uid: String) -> URL { dir.appendingPathComponent("\(uid).wav") }

    func save(_ it: PTTItem) {
        guard let d = try? JSONEncoder().encode(it) else { return }
        try? d.write(to: jsonURL(it.uid), options: .atomic)
    }

    func load(_ uid: String) -> PTTItem? {
        guard let d = try? Data(contentsOf: jsonURL(uid)) else { return nil }
        return try? JSONDecoder().decode(PTTItem.self, from: d)
    }

    func all() -> [PTTItem] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
        return names.filter { $0.hasSuffix(".json") }.compactMap { load(String($0.dropLast(5))) }.sorted { $0.created < $1.created }
    }

    func delete(_ uid: String) {
        try? FileManager.default.removeItem(at: jsonURL(uid))
        deleteWav(uid)
    }

    func deleteWav(_ uid: String) { try? FileManager.default.removeItem(at: wavURL(uid)) }

    /// After a crash or kill mid-recording or mid-upload: fix the WAV header, and anything
    /// that was in flight is simply "recorded" (or "transcribed") again.
    func recoverInterrupted() {
        for var it in all() {
            switch it.state {
            case "recording":
                // Never sent on its own (2026-11-19, 1:57 AM: a transmission left open for 13 min
                // was repaired here at the relaunch and sent as one 955 character message, his
                // separate presses and the agent's own speech merged). Kept as "stale": the page
                // shows it, and he puts the words back or deletes it.
                let n = WavWriter.repair(wavURL(it.uid))
                if n < 16000 / 4 { delete(it.uid); continue }
                it.ms = n / 16
                it.state = "stale"
                it.staleWhy = "the app stopped while it recorded"
            case "uploading": it.state = "recorded"
            case "sending": it.state = "transcribed"
            default: continue
            }
            save(it)
        }
    }
}

enum PTTAction: Equatable {
    case offerPage
    case sendNative
    case wait(Double) // ms
    case expire
    case none
}

enum PTTPolicy {
    static let sentKeepMs: Double = 48 * 3600 * 1000
    static let claimedKeepMs: Double = 7 * 24 * 3600 * 1000

    static func backoffMs(_ attempts: Int) -> Double {
        let steps: [Double] = [2000, 5000, 15000, 30000, 60000]
        return steps[min(max(attempts - 1, 0), steps.count - 1)]
    }

    /// A claim the page has not finished this long, with the page frozen or gone, is sent from
    /// here (2026-11-12, never lose words: a page that took a recording and was then frozen in the
    /// background or killed left it "claimed" for 7 days, never sent). The same message id as
    /// the page's, so the bridge never types it twice if the page sends it as well.
    static let claimRescueMs: Double = 120 * 1000

    /// What to do with a recording now. The page gets the first chance (graceMs) when it is
    /// alive; otherwise, or when it lets the chance pass, this side sends it.
    static func next(state: String, created: Double, offeredAt: Double?, sentAt: Double?, nextTry: Double?,
                     inflight: Bool, pageAlive: Bool, now: Double, graceMs: Double, claimedAt: Double? = nil) -> PTTAction {
        if inflight { return .none }
        switch state {
        case "recorded", "uploading", "transcribed", "sending":
            if let t = nextTry, t > now { return .wait(t - now) }
            if state == "recorded" {
                if offeredAt == nil && pageAlive { return .offerPage }
                if let o = offeredAt, o > 1, now - o < graceMs { return .wait(graceMs - (now - o)) }
            }
            return .sendNative
        case "claimed":
            if pageAlive { return .none } // the page in front has it
            let held = now - (claimedAt ?? created)
            return held >= claimRescueMs ? .sendNative : .wait(claimRescueMs - held)
        case "sent":
            return now - (sentAt ?? created) > sentKeepMs ? .expire : .none
        case "failed":
            return now - created > claimedKeepMs ? .expire : .none
        case "recording":
            return .none
        case "stale":
            return now - created > claimedKeepMs ? .expire : .none // never sent from here
        default:
            return .expire
        }
    }
}

/// In order, per session (2026-11-13, driving out of service): a recording is sent from here only
/// when no older one of the same session is still unsent, so the Mac gets them in the order he
/// said them (each retried on its own timer, a short one transcribed first could land first).
enum PTTOrder {
    struct Entry: Equatable {
        let uid: String
        let sid: String?
        let created: Double
        let state: String
    }
    static let unsent: Set<String> = ["recorded", "uploading", "transcribed", "sending", "claimed"]

    /// The older unsent recording of the same session this one waits for, or nil.
    static func waitsFor(uid: String, all: [Entry]) -> String? {
        guard let me = all.first(where: { $0.uid == uid }), let sid = me.sid, !sid.isEmpty else { return nil }
        return all.filter { $0.uid != uid && $0.sid == sid && unsent.contains($0.state) && $0.created < me.created }
            .min(by: { $0.created < $1.created })?.uid
    }
}

/// 16-bit mono PCM WAV, written as it arrives (header sizes filled in at close; repair() fixes
/// a file cut short by a crash).
final class WavWriter {
    private let fh: FileHandle
    private(set) var samples = 0
    private let rate: Int
    private var closed = false

    init(url: URL, sampleRate: Int) throws {
        rate = sampleRate
        FileManager.default.createFile(atPath: url.path, contents: WavWriter.header(dataBytes: 0, rate: sampleRate))
        fh = try FileHandle(forWritingTo: url)
        fh.seekToEndOfFile()
    }

    func append(_ int16LE: Data) {
        guard !closed else { return }
        fh.write(int16LE)
        samples += int16LE.count / 2
    }

    func close() {
        guard !closed else { return }
        closed = true
        fh.seek(toFileOffset: 0)
        fh.write(WavWriter.header(dataBytes: samples * 2, rate: rate))
        fh.closeFile()
    }

    static func header(dataBytes: Int, rate: Int) -> Data {
        var d = Data()
        func u32(_ v: Int) { var x = UInt32(v).littleEndian; d.append(Data(bytes: &x, count: 4)) }
        func u16(_ v: Int) { var x = UInt16(v).littleEndian; d.append(Data(bytes: &x, count: 2)) }
        d.append(Data("RIFF".utf8)); u32(36 + dataBytes); d.append(Data("WAVE".utf8))
        d.append(Data("fmt ".utf8)); u32(16); u16(1); u16(1); u32(rate); u32(rate * 2); u16(2); u16(16)
        d.append(Data("data".utf8)); u32(dataBytes)
        return d
    }

    /// Rewrites the header from the file's length. Returns the samples it holds.
    @discardableResult
    static func repair(_ url: URL, rate: Int = 16000) -> Int {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
              let size = attrs[.size] as? Int, size >= 44, let fh = try? FileHandle(forWritingTo: url) else { return 0 }
        let bytes = (size - 44) / 2 * 2
        fh.seek(toFileOffset: 0)
        fh.write(header(dataBytes: bytes, rate: rate))
        fh.closeFile()
        return bytes / 2
    }
}
