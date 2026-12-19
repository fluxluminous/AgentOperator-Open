// ActionTalk.swift: talk from the iPhone's Action button, also locked in a pocket (2026-11-11).
//
// The Action button runs one Shortcut per press (press and hold; iOS has no double press for
// it). That Shortcut, generated for him (voice/ios/shortcuts), runs "Talk button pressed"
// (ActionTalkIntent below) and toggles the flashlight when the intent answers "flashlight".
// The intent runs in this app's process without opening it, also locked
// (authenticationPolicy alwaysAllowed). The presses go through the press cycle and its slots
// (ActionSlots.swift, ActionSlotsPure.swift; the list is set in Settings > Action button):
// presses before he speaks choose a slot (each says its name: an agent, or an action such as the
// flashlight), a press after he has spoken sends; an action slot runs when no further press
// comes. The start-only intents (Start talking, Siri) keep the spacing rule of
// ActionTalkPure.swift: a second run stops and sends, a quick one cancels.
//
// Starting the microphone with the screen locked, in this order (each logged as `path`):
//  1. "live": a conversation is live (VoiceCore holds a running voice-chat engine with the
//     input up, also locked) or hands-free is listening: no new microphone start at all; the
//     recording takes VoiceCore's frames (as a Bluetooth button does).
//  2. "intent": otherwise the app opens the input itself. Apple: an intent that starts audio
//     recording adopts AudioRecordingIntent and must show a Live Activity for as long as it
//     records, or the recording stops; a Live Activity can be started from the background by
//     an intent adopting LiveActivityIntent. So the intent adopts both, the Live Activity
//     starts first (widget extension AgentOperatorLive), then the session and the engine.
//     A developer forum report says iOS still refuses this from the background
//     ("Target is not foreground"); his phone will tell (telemetry action-capture / action-fail).
//  3. Refused: the failure cue (sound and four vibrations) and the answer "failed". Never silent.
// The recording itself is PushToTalkLink's (externalBegin): the same WAV store on disk, the
// same delivery (the page takes it when in front, else the app transcribes and sends it with
// the same message id), so a frozen page, a crash or no network never loses the words.
//
// Feedback by ear and touch only (he may have the phone in a pocket): start, sent, cancelled
// and failed each have their own sound (the page's cue files, bundled) and number of
// vibrations (1, 2, 3, 4). The reply is spoken here (ActionReply) when the app is not in front:
// the session stays active with a silent loop until the reply has been said (at most 15 min).
//
// Every recording has a guaranteed end (first phone test, 2026-11-11: "Start talking" from the
// Action button ran silently to the 5 min cap). Start-only intents ("Start talking", Siri) end
// by themselves at the end of speech (native, on the recording's own levels, so a frozen page
// does not matter), and pressing again stops and sends (quick: cancels). The app coming to the
// front makes any open recording end at the end of speech. A watchdog ends one over its cap or
// with no audio for 10 s. Nothing said in 8 s: cancelled.
//
// Telemetry (no words): action-press {n, gapMs, result, locked, path}, action-capture
// {path, startMs, capture, la, auto}, action-announce {how, clipMs, muteMs, atMs, out},
// action-end {why, sent, kept, ms, auto, handoff, heard, mutedMs} (why: speech-end, second-press,
// cap, no-speech, foreground-handoff, error, stop-intent, cancel-intent, ...), action-handoff,
// action-watchdog, action-sound {loop}, action-cue {cue, how}, action-fail {why, step},
// action-page {phase, chime}, voice-barge {why, playing, ms}, action-reply {spoken, why,
// waitedMs, chunks}, action-discard {why: no-speech | low-speech | undo, speechMs, clipMs, by}
// (accidental presses, ActionGuard in ActionTalkPure.swift).

import ActivityKit
import AppIntents
import AudioToolbox
@preconcurrency import AVFoundation
import Capacitor
import UIKit

// MARK: - intents

@available(iOS 18.0, *)
struct ActionTalkIntent: AudioRecordingIntent, LiveActivityIntent {
    static let title: LocalizedStringResource = "Talk button pressed"
    static let description = IntentDescription(
        "For the Action button: each press before you speak picks the next slot and says its name; talk, then press again to send. Answers flashlight when the flashlight slot is picked.")
    static let openAppWhenRun = false
    static let authenticationPolicy = IntentAuthenticationPolicy.alwaysAllowed

    @MainActor
    func perform() async throws -> some IntentResult & ReturnsValue<String> {
        let r = await ActionTalk.shared.press(via: "shortcut") // the Shortcut can toggle the flashlight
        return .result(value: r.rawValue)
    }
}

@available(iOS 18.0, *)
struct StartTalkingIntent: AudioRecordingIntent, LiveActivityIntent {
    static let title: LocalizedStringResource = "Start talking"
    static let description = IntentDescription("Start recording a message for the session on screen.")
    static let openAppWhenRun = false
    static let authenticationPolicy = IntentAuthenticationPolicy.alwaysAllowed

    @MainActor
    func perform() async throws -> some IntentResult & ReturnsValue<String> {
        .result(value: await ActionTalk.shared.start(via: "start-intent").rawValue)
    }
}

@available(iOS 18.0, *)
struct StopAndSendIntent: AppIntent {
    static let title: LocalizedStringResource = "Stop and send"
    static let description = IntentDescription("Stop the recording and send it.")
    static let openAppWhenRun = false
    static let authenticationPolicy = IntentAuthenticationPolicy.alwaysAllowed

    @MainActor
    func perform() async throws -> some IntentResult & ReturnsValue<String> {
        .result(value: ActionTalk.shared.stop(why: "stop-intent").rawValue)
    }
}

@available(iOS 18.0, *)
struct CancelTalkingIntent: AppIntent {
    static let title: LocalizedStringResource = "Cancel talking"
    static let description = IntentDescription("Stop the recording and throw it away.")
    static let openAppWhenRun = false
    static let authenticationPolicy = IntentAuthenticationPolicy.alwaysAllowed

    @MainActor
    func perform() async throws -> some IntentResult & ReturnsValue<String> {
        .result(value: ActionTalk.shared.cancel(why: "cancel-intent").rawValue)
    }
}

/// Siri: "Talk to Operator in Agent Operator". Records for that session; ends by itself at the
/// end of speech, or by running it again; the reply is spoken as for the Action button.
@available(iOS 18.0, *)
struct TalkToAgentIntent: AudioRecordingIntent, LiveActivityIntent {
    static let title: LocalizedStringResource = "Talk to an agent"
    static let description = IntentDescription("Record a message for one of your sessions; it is sent when you stop speaking.")
    static let openAppWhenRun = false
    static let authenticationPolicy = IntentAuthenticationPolicy.alwaysAllowed

    @Parameter(title: "Agent")
    var agent: AgentEntity

    @MainActor
    func perform() async throws -> some IntentResult & ReturnsValue<String> {
        .result(value: await ActionTalk.shared.start(via: "siri", to: agent).rawValue)
    }
}

/// A session he can talk to, by its spoken name (and alternates, as synonyms). The list is the
/// page's roster (sent with the settings), else the bridge's, cached for offline use.
struct AgentEntity: AppEntity {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Agent"
    static let defaultQuery = AgentQuery()
    let id: String
    let name: String
    let aliases: [String]

    var displayRepresentation: DisplayRepresentation {
        DisplayRepresentation(title: "\(name)", synonyms: aliases.map { "\($0)" })
    }
}

struct AgentQuery: EntityStringQuery {
    func entities(for identifiers: [String]) async throws -> [AgentEntity] {
        let all = await AgentRoster.list()
        return identifiers.compactMap { id in all.first { $0.id == id } }
    }

    func entities(matching string: String) async throws -> [AgentEntity] {
        let key = AgentRoster.fold(string)
        let all = await AgentRoster.list()
        let exact = all.filter { ([$0.name] + $0.aliases).contains { AgentRoster.fold($0) == key } }
        if !exact.isEmpty { return exact }
        return all.filter { ([$0.name] + $0.aliases).contains { AgentRoster.fold($0).contains(key) || key.contains(AgentRoster.fold($0)) } }
    }

    func suggestedEntities() async throws -> [AgentEntity] { await AgentRoster.list() }
}

enum AgentRoster {
    static let key = "action_agents"

    static func fold(_ s: String) -> String {
        s.lowercased().unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }.map(String.init).joined()
    }

    static func cached() -> [AgentEntity] {
        (UserDefaults.standard.array(forKey: key) as? [[String: Any]] ?? []).compactMap { d in
            guard let id = d["sid"] as? String, let n = d["name"] as? String, !id.isEmpty, !n.isEmpty else { return nil }
            return AgentEntity(id: id, name: n, aliases: d["aliases"] as? [String] ?? [])
        }
    }

    /// From the page: [{sid, name, aliases}]. Siri learns the new names (updateAppShortcutParameters).
    static func store(_ rows: [[String: Any]]) {
        let clean: [[String: Any]] = rows.compactMap { d in
            guard let id = d["sid"] as? String, let n = d["name"] as? String, !id.isEmpty, !n.isEmpty else { return nil }
            return ["sid": id, "name": n, "aliases": (d["aliases"] as? [String] ?? []).filter { !$0.isEmpty }]
        }
        let old = UserDefaults.standard.array(forKey: key) as? [[String: Any]] ?? []
        guard (clean as NSArray) != (old as NSArray) else { return }
        UserDefaults.standard.set(clean, forKey: key)
        if #available(iOS 18.0, *) { ActionTalkShortcuts.updateAppShortcutParameters() }
    }

    /// The cached list; empty: ask the bridge (3 s) for its roster.
    static func list() async -> [AgentEntity] {
        let c = cached()
        if !c.isEmpty { return c }
        guard let base = NativeEventLog.shared.baseURL else { return [] }
        let rows: [[String: Any]] = await withCheckedContinuation { k in
            PTTHTTP.getJSON(base: base, "api/sessions", timeout: 3) { k.resume(returning: ($0 as? [[String: Any]]) ?? []) }
        }
        store(rows.map { r in ["sid": r["session_id"] as? String ?? "", "name": r["name"] as? String ?? "",
                               "aliases": r["aliases"] as? [String] ?? []] })
        return cached()
    }
}

@available(iOS 18.0, *)
struct ActionTalkShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: TalkToAgentIntent(), phrases: ["Talk to \(\.$agent) in \(.applicationName)",
                                                          "Talk to \(\.$agent) with \(.applicationName)",
                                                          "Message \(\.$agent) in \(.applicationName)"],
                    shortTitle: "Talk to an agent", systemImageName: "waveform")
        AppShortcut(intent: TalkButtonIntent(), phrases: ["Talk button in \(.applicationName)"],
                    shortTitle: "Talk button", systemImageName: "button.programmable")
        AppShortcut(intent: StartTalkingIntent(), phrases: ["Start talking in \(.applicationName)", "Talk in \(.applicationName)"],
                    shortTitle: "Start talking", systemImageName: "mic.fill")
        AppShortcut(intent: StopAndSendIntent(), phrases: ["Stop and send in \(.applicationName)", "Send it in \(.applicationName)"],
                    shortTitle: "Stop and send", systemImageName: "paperplane.fill")
        AppShortcut(intent: CancelTalkingIntent(), phrases: ["Cancel talking in \(.applicationName)", "Cancel my message in \(.applicationName)"],
                    shortTitle: "Cancel talking", systemImageName: "xmark.circle")
    }
}

// MARK: - settings (the page writes them; the intent reads them, also with the page frozen)

enum ActionStore {
    static let key = "action_button_settings"
    static func load() -> ActionSettings {
        var s = ActionSettings()
        if let d = UserDefaults.standard.dictionary(forKey: key) { s.apply(d) }
        return s
    }
    static func save(_ s: ActionSettings) { UserDefaults.standard.set(s.plain, forKey: key) }
}

// MARK: - the controller (main thread)

@MainActor
final class ActionTalk {
    static let shared = ActionTalk()

    private(set) var settings = ActionStore.load()
    private var machine = ActionPressMachine()
    let cues = ActionCues()
    let names = ActionNames()
    // The press cycle (ActionSlots.swift, ActionSlotsPure.swift): presses before he speaks choose
    // a slot, a press after he has spoken sends.
    var cycle = SlotCycle()
    var slots = ActionSlotStore.load()
    let words = ActionWords()
    var slotGen = 0 // one per press: a mic start a later press has overtaken is skipped
    var beginTask: Task<ActionOutcome, Never>?
    var settleWork: DispatchWorkItem?
    var settleBg: UIBackgroundTaskIdentifier = .invalid
    var cueSession = false // our session, held only to say an action slot's word
    private lazy var sounds = ActionSounds(cues: cues)
    private var sendingUid: String? // the recording whose sending chime plays until it is sent
    private var lastSentUid: String? // the last recording that ended as sent (it may still be thrown away as noise)
    private var undo: (uid: String, until: Date)? // a doubtful send waiting: a press takes it back
    let reply = ActionReply()
    /// To the page (plugin "action" events).
    var emit: ((String, [String: Any]) -> Void)?

    /// The page stops its speech queue as on a hold of the in-app mic (VoiceBarge).
    func emitBarge(why: String) { emit?("action", ["type": "barge", "why": why]) }

    private struct Rec {
        let uid: String
        let sid: String
        let path: String
        let via: String
        let startedAt: Date
        var tookCapture: Bool // we asked VoiceCore to capture (it was not): we stop it after
        var ownSession: Bool  // we activated the session (path intent): we let it go after
        let auto: Bool        // ends by itself at the end of speech
        var handoff = false   // the app came to the front meanwhile: it ends at the end of speech
        let capS: Double
        var audioAt: Date     // the last level chunk (the watchdog's stall check)
    }
    private var rec: Rec?
    /// Simulator checks only (plugin simulate): the recording's levels by its own clock, in place
    /// of the silent simulator microphone: [(until ms, peak dBFS)], the last one holds.
    var simLevels: [(untilMs: Double, db: Float)]?
    private(set) var starting = false
    private var pendingEnd: (discard: Bool, why: String, quiet: Bool)? // a press that came while the mic was starting
    private(set) var eos = EndOfSpeech()
    private var watchdog: DispatchSourceTimer?
    private var activity: Any? // Activity<ActionTalkAttributes>
    private(set) var lastPath = "none"
    var sessionHeld = false // our own activation, kept for the reply after the recording

    private init() {
        PushToTalkLink.shared.sentObserver = { [weak self] item in
            MainActor.assumeIsolated { self?.sent(item) }
        }
        PushToTalkLink.shared.pageObserver = { [weak self] phase, item in
            MainActor.assumeIsolated { self?.page(phase, item) }
        }
        PushToTalkLink.shared.discardObserver = { [weak self] item, why in
            MainActor.assumeIsolated { self?.discarded(item, why) }
        }
        reply.onRelease = { [weak self] in self?.releaseSession(why: "reply over") }
        reply.onSpeaking = { [weak self] on in // the reply speaks: thinking stops; nothing over it
            self?.sounds.set { $0.thinking = false; $0.replySpeaking = on }
        }
        sounds.settings = { [weak self] in self?.settings ?? ActionSettings() }
        NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.reply.cancel(why: "app in front") // the page takes over (it shows and speaks)
                self?.foreground()
                self?.sounds.set { $0.sending = false; $0.thinking = false } // the page plays its own
            }
        }
        NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.sounds.refresh() } // a recording still open: listening, here
        }
        if #available(iOS 16.2, *) { // a crash mid-recording left one on the Lock Screen
            Task { for a in Activity<ActionTalkAttributes>.activities { await a.end(nil, dismissalPolicy: .immediate) } }
        }
    }

    func update(_ d: [String: Any]) {
        settings.apply(d)
        ActionStore.save(settings)
        machine.windowMs = settings.windowMs
        updateSlots(d["slots"])
        names.prefetch(sid: settings.sid ?? "", name: settings.name ?? "") // the target's name, ready for a locked press
        sounds.refresh()
    }

    /// The headset went away (SpeakerGuard.stopAll): the loops, chimes and cues stop now.
    func speakerHeld() {
        sounds.speakerHeld()
        cues.stopAll()
    }

    /// A recording went out natively: the sending chime stops; the thinking sound plays until the
    /// reply speaks when this side speaks it (BgVoice, when it owns the reply, plays its own).
    private func sent(_ item: PTTItem) {
        reply.sent(item)
        guard item.uid == sendingUid else { return }
        sendingUid = nil
        sounds.set { $0.sending = false; $0.thinking = self.reply.busy }
    }

    /// The page, running while away (a live conversation keeps it awake), took the recording and
    /// sends it itself: no native send follows. Our reply speaker steps back (the page speaks, or
    /// BgVoice when armed: PushToTalkLink adopts the turn once the page has sent it). The chime
    /// goes on until it is sent only while the page is silent (armed for BgVoice).
    private func page(_ phase: String, _ item: PTTItem) {
        guard item.source == "action" else { return }
        reply.pageTook(uid: item.uid)
        guard item.uid == sendingUid else { return }
        let silent = item.sid.map { ReplySpeech.shared.holder($0) == "bgvoice" } ?? false
        let keep = ActionPageSend.keepChime(phase: phase, pageSilent: silent)
        Self.tele("action-page", ["phase": phase, "chime": keep])
        guard !keep else { return }
        sendingUid = nil
        sounds.set { $0.sending = false }
    }

    /// A recording was thrown away as an accidental press after it had ended here (its words were
    /// noise), or a Bluetooth button's was: the cancel cue, and nothing waits for a reply. One that
    /// had no voice at all is thrown away inside finish, which plays the cue itself.
    private func discarded(_ item: PTTItem, _ why: String) {
        guard item.source == "ble" || item.uid == lastSentUid else { return }
        lastSentUid = nil
        undo = nil
        reply.cancel(why: "discarded")
        sendingUid = nil
        sounds.set { $0.sending = false; $0.thinking = false }
        // A Bluetooth button's hold dropped as silence: the app's sound for it, the page's
        // btn_nothing thud (presssound.js: "a held talk dropped as silence"), with the same
        // vibrations as before. One sound per meaning (the owner, 2026-11-18). The Action button's
        // own drop keeps action_cancelled.
        if item.source == "ble" {
            cues.vibrate(Self.cancelledBuzzes)
            if ButtonLink.shared.pressSoundsOn { cues.button(.nothing) }
        } else {
            cues.play(.cancelled)
        }
    }
    private static let cancelledBuzzes = 3 // ActionCues.buzzes(.cancelled)

    var recording: Bool { rec != nil }

    static var locked: Bool { !UIApplication.shared.isProtectedDataAvailable }

    // MARK: presses

    /// One Action button press (Talk button intent, Lock Screen control): its meaning from the
    /// spacing, then the effect.
    func press(via: String) async -> ActionOutcome { await handle(via: via, to: nil, startOnly: false) }

    /// "Start talking" (also Siri "Talk to <agent>": to: that session). It ends by itself at the
    /// end of speech; run again while recording it stops and sends (quick: cancels), as a press.
    func start(via: String, to: AgentEntity? = nil) async -> ActionOutcome { await handle(via: via, to: to, startOnly: true) }

    private func handle(via: String, to: AgentEntity?, startOnly: Bool) async -> ActionOutcome {
        machine.windowMs = settings.windowMs
        // The machine and the truth can differ (a recording ended by a PTT begin, a crash): trust the truth.
        if machine.recording != (rec != nil || starting) {
            machine.force(recording: rec != nil || starting, outcome: rec != nil ? .recording : .ignored, at: machine.lastAt ?? 0)
        }
        let now = Date().timeIntervalSince1970 * 1000
        // A doubtful send (little voice, very short) is still waiting: this press takes it back.
        if let u = undo, rec == nil, !starting {
            undo = nil
            if Date() < u.until, PushToTalkLink.shared.undo(u.uid) {
                lastSentUid = nil
                reply.cancel(why: "undo")
                sendingUid = nil
                sounds.set { $0.sending = false; $0.thinking = false }
                cues.play(.cancelled)
                machine.force(recording: false, outcome: .cancelled, at: now)
                cycle.reset() // taken back: no guard against the next press
                Self.tele("action-press", ["n": 1, "result": "cancelled", "undo": true, "locked": Self.locked, "appState": PushToTalkLink.appState(), "via": via])
                emit?("action", ["type": "cancelled", "undo": true])
                return .cancelled
            }
        }
        if !startOnly && to == nil { return await cyclePress(via: via) } // the slots (ActionSlots.swift)
        let p = machine.press(at: now)
        let meaning = startOnly ? ActionEndPolicy.startMeaning(p.outcome) : p.outcome
        var out = meaning
        switch meaning {
        case .recording:
            out = await begin(via: via, to: to, auto: ActionEndPolicy.autoEnd(via: via, setting: settings.autoSend))
            if out == .failed { machine.startFailed() }
        case .sent:
            out = end(discard: false, why: "second-press")
        case .cancelled:
            out = end(discard: true, why: "second-press")
        case .flashlight:
            cues.play(.flashlight)
        case .ignored, .failed, .selected:
            break
        }
        var d: [String: Any] = ["n": p.n, "result": out.rawValue, "locked": Self.locked, "appState": PushToTalkLink.appState(),
                                "via": via, "path": lastPath, "windowMs": Int(settings.windowMs)]
        if let g = p.gapMs { d["gapMs"] = Int(g) }
        Self.tele("action-press", d)
        emit?("action", ["type": out.rawValue, "n": p.n])
        return out
    }

    /// "Stop and send" (also the page).
    func stop(why: String) -> ActionOutcome {
        guard rec != nil || starting else { return .ignored }
        let out = end(discard: false, why: why)
        machine.force(recording: false, outcome: .sent, at: Date().timeIntervalSince1970 * 1000)
        cycle.ended(sent: out == .sent, at: Self.nowMs())
        return out
    }

    /// "Cancel talking" (also the page).
    func cancel(why: String) -> ActionOutcome {
        guard rec != nil || starting else { reply.cancel(why: why); return .ignored } // nothing recording: stop a reply being said
        let out = end(discard: true, why: why)
        machine.force(recording: false, outcome: .cancelled, at: Date().timeIntervalSince1970 * 1000)
        cycle.ended(sent: false, at: Self.nowMs())
        return out
    }

    /// End now, or as soon as the mic has started (a press while it was starting).
    func end(discard: Bool, why: String, quiet: Bool = false) -> ActionOutcome {
        if rec == nil && starting {
            pendingEnd = (discard, why, quiet)
            return discard ? .cancelled : .sent
        }
        return finish(discard: discard, why: why, quiet: quiet)
    }

    // MARK: start

    private func fail(_ why: String, step: String) -> ActionOutcome {
        Self.tele("action-fail", ["why": why, "step": step, "locked": Self.locked, "appState": PushToTalkLink.appState(), "path": lastPath])
        cues.play(.failed)
        emit?("action", ["type": "failed", "why": why])
        return .failed
    }

    func begin(via: String, to: AgentEntity?, auto: Bool) async -> ActionOutcome {
        let t0 = Date()
        starting = true
        pendingEnd = nil
        defer { starting = false }
        reply.cancel(why: "new recording") // his turn now
        VoiceBarge.now(why: "action-\(via)", since: t0) // every voice stops before the mic and the name
        lastPath = "none"
        if PushToTalkLink.shared.transmitting { return fail("ptt-busy", step: "check") }
        // Muted means the mic is off (OwnMic.swift, MutedPress): nothing records.
        if MutedPress.refuses(muted: OwnMicLink.muted) { ButtonCue.muted(); return fail("muted", step: "check") }
        guard AVAudioApplication.shared.recordPermission == .granted else { return fail("mic-permission", step: "check") }
        let sid = to?.id ?? settings.sid ?? LockTalkSettings.targetSid
        guard let sid, !sid.isEmpty else { return fail("no-session", step: "check") }
        let name = to?.name ?? settings.name ?? LockTalkSettings.targetName
        let clip = names.clip(sid: sid, name: name) // read before the mic starts: it plays at once

        // 1. VoiceCore already has the input up (a live conversation, hands-free): take its frames.
        let s = await Self.coreStatus()
        let coreInput = (s["running"] as? Bool ?? false) && (s["input"] as? Bool ?? false)
        var tookCapture = false
        var ownSession = false
        var la = "none"
        if coreInput {
            lastPath = "live"
            if !(s["capture"] as? Bool ?? false) {
                let ok = await Self.coreCaptureStart()
                if !ok { return fail("core-capture", step: "live") }
                tookCapture = true
            }
            // VoiceCore records: without this iOS mutes our vibrations (path intent sets it too).
            try? AVAudioSession.sharedInstance().setAllowHapticsAndSystemSoundsDuringRecording(true)
            la = startActivity(since: t0, name: name) // not needed here, but shows the recording on the Lock Screen
        } else {
            // 2. Open the input ourselves (AudioRecordingIntent + Live Activity).
            lastPath = "intent"
            la = startActivity(since: t0, name: name)
            let sess = AVAudioSession.sharedInstance()
            AudioSessionGuard.shared.configure(reason: "action button")
            try? sess.setAllowHapticsAndSystemSoundsDuringRecording(true)
            let background = UIApplication.shared.applicationState != .active
            do {
                try SessionTrace.run("setActive(true)", who: "action.record", ["background": background]) { try sess.setActive(true) }
            } catch {
                endActivity(phase: "failed")
                return fail("session-\((error as NSError).code)", step: "activate")
            }
            if background {
                ownSession = true
                sessionHeld = true
                NativeAudio.shared.systemActivatedSession() // VoiceCore leaves setActive to us meanwhile
            }
        }
        do {
            let r = try PushToTalkLink.shared.externalBegin(source: "action", sid: sid, name: name, useFrames: coreInput) { [weak self] db, ms in
                DispatchQueue.main.async { MainActor.assumeIsolated { self?.level(db, ms) } }
            }
            let capS = ActionEndPolicy.capSeconds(via: via, settings)
            rec = Rec(uid: r.uid, sid: sid, path: lastPath, via: via, startedAt: t0, tookCapture: tookCapture, ownSession: ownSession,
                      auto: auto, capS: capS, audioAt: Date())
            eos = EndOfSpeech(silenceMs: ActionEndPolicy.silenceMs(via: via, settings))
            Self.tele("action-capture", ["path": lastPath, "startMs": Int(Date().timeIntervalSince(t0) * 1000), "capture": r.capture, "la": la,
                                         "auto": auto, "capS": Int(capS), "via": via,
                                         "locked": Self.locked, "appState": PushToTalkLink.appState(),
                                         "inputs": AVAudioSession.sharedInstance().currentRoute.inputs.map { $0.portType.rawValue }.joined(separator: ",")])
        } catch {
            if tookCapture { NativeAudio.shared.async("action capture stop") { NativeAudio.shared.captureStop(why: "action button failed") } }
            endActivity(phase: "failed")
            if ownSession { releaseSession(why: "start failed") }
            return fail(String(describing: error).prefix(60).description, step: "capture")
        }
        announce(clip, sid: sid, name: name, uid: rec?.uid ?? "", t0: t0)
        startWatchdog()
        if let pe = pendingEnd { // pressed again while the mic was starting
            pendingEnd = nil
            starting = false
            return finish(discard: pe.discard, why: pe.why, quiet: pe.quiet)
        }
        return .recording
    }

    /// The start, by ear: the agent's name in its own voice (else the start cue), and one buzz.
    /// Capture is already running; the recording is silent while the name plays (PTTCapture.mute),
    /// then the listening sound starts.
    private func announce(_ clip: Data?, sid: String, name: String, uid: String, t0: Date) {
        let atMs = Int(Date().timeIntervalSince(t0) * 1000)
        var clipMs = 0.0
        var how = "cue"
        if let clip {
            cues.vibrate(1)
            clipMs = cues.once(clip, key: "action-name-\(sid)", tag: "name", speech: true)
            if clipMs > 0 { how = "name" }
        }
        if clipMs == 0 { clipMs = cues.play(.start) }
        if how == "cue" { names.prefetch(sid: sid, name: name) } // for next time
        // Through AirPods or headphones the name cannot reach the mic: nothing is muted.
        let outs = AVAudioSession.sharedInstance().currentRoute.outputs.map { $0.portType.rawValue }
        let muteMs = ActionAnnounce.muteMs(clipMs: clipMs, privateOutput: ActionAnnounce.privateOutput(outs))
        PushToTalkLink.shared.externalMute(ms: muteMs)
        Self.tele("action-announce", ["how": how, "clipMs": Int(clipMs), "muteMs": Int(muteMs), "atMs": atMs, "out": outs.joined(separator: ",")])
        DispatchQueue.main.asyncAfter(deadline: .now() + ActionAnnounce.listenAfterMs(clipMs: clipMs) / 1000) { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.rec?.uid == uid else { return }
                self.sounds.set { $0.recording = true }
            }
        }
    }

    /// One level chunk (peak dBFS, ms) of the recording. End of speech is always tracked; it ends
    /// the recording when it ends by itself (auto) or the app came to the front (handoff).
    private func level(_ real: Float, _ ms: Double) {
        guard var r = rec else { return }
        r.audioAt = Date()
        rec = r
        var db = real
        if let script = simLevels { // simulator checks: the levels a voice would give
            db = script.first { eos.elapsedMs < $0.untilMs }?.db ?? script.last?.db ?? real
        }
        let v = eos.feed(levelDb: db, ms: ms)
        if eos.heardSpeech { cycle.speech() } // the press cycle: from now a press sends
        if v == .noSpeech { return autoEnd(why: "no-speech", discard: true) } // also without auto send
        guard r.auto || r.handoff else { return }
        switch v {
        case .going: break
        case .ended: autoEnd(why: r.auto ? "speech-end" : "foreground-handoff")
        case .noSpeech: autoEnd(why: "no-speech", discard: true)
        }
    }

    private func autoEnd(why: String, discard: Bool = false) {
        guard rec != nil else { return }
        let out = finish(discard: discard, why: why)
        machine.endedBySelf(at: Date().timeIntervalSince1970 * 1000)
        cycle.ended(sent: out == .sent, at: Self.nowMs())
        emit?("action", ["type": out.rawValue, "auto": why])
    }

    /// The app came to the front with a recording open: it keeps recording (the page shows it,
    /// and leaves its own hands-free speech in that window alone) and ends at the end of speech.
    private func foreground() {
        guard var r = rec, !r.handoff else { return }
        r.handoff = true
        rec = r
        Self.tele("action-handoff", ["path": r.path, "via": r.via, "auto": r.auto, "heard": eos.heardSpeech,
                                     "ms": Int(Date().timeIntervalSince(r.startedAt) * 1000)])
        emit?("action", ["type": "handoff"])
    }

    /// Once a second while recording: over the cap, or no audio for 10 s (frames stopped): end it.
    private func startWatchdog() {
        watchdog?.cancel()
        let t = DispatchSource.makeTimerSource(queue: .main)
        t.schedule(deadline: .now() + 1, repeating: 1)
        t.setEventHandler { [weak self] in MainActor.assumeIsolated { self?.tick() } }
        t.resume()
        watchdog = t
    }

    private func tick() {
        guard let r = rec else { watchdog?.cancel(); watchdog = nil; return }
        let now = Date()
        let waiting = (r.auto || r.handoff) && !eos.heardSpeech ? eos.noSpeechMs / 1000 : nil
        switch ActionEndPolicy.watch(ageS: now.timeIntervalSince(r.startedAt), capS: r.capS, sinceAudioS: now.timeIntervalSince(r.audioAt), waitingS: waiting) {
        case .ok: break
        case .noSpeech:
            autoEnd(why: "no-speech", discard: true)
        case .cap:
            Self.tele("action-watchdog", ["why": "cap", "capS": Int(r.capS), "path": r.path])
            autoEnd(why: "cap")
        case .stalled:
            Self.tele("action-watchdog", ["why": "no-audio", "sinceAudioS": Int(now.timeIntervalSince(r.audioAt)), "path": r.path])
            autoEnd(why: "error")
        }
    }

    // MARK: stop

    private func finish(discard: Bool, why: String, quiet: Bool = false) -> ActionOutcome {
        guard let r = rec else { return .ignored }
        rec = nil
        watchdog?.cancel()
        watchdog = nil
        let silent = PushToTalkLink.shared.externalQuiet // a Bluetooth button's "Send silently" ended it: no reply aloud
        let kept = PushToTalkLink.shared.externalEnd(discard: discard, why: why)
        let mutedMs = PushToTalkLink.shared.lastMutedMs
        // Accidental presses (ActionGuard): no voice: thrown away (kept is false, the cancel cue);
        // doubtful: the send waits, and a press in that time takes it back.
        var holdMs = 0.0
        var guardWhy = ""
        if !discard {
            switch PushToTalkLink.shared.lastVerdict {
            case .hold(let h): holdMs = h
            case .discard(let w): guardWhy = w
            case .send: break
            }
        }
        if r.tookCapture { NativeAudio.shared.async("action capture stop") { NativeAudio.shared.captureStop(why: "action button") } }
        let (out, cue) = ActionEndPolicy.ending(discard: discard, kept: kept, why: why)
        Self.tele("action-end", ["why": why, "sent": out == .sent, "kept": kept, "ms": Int(Date().timeIntervalSince(r.startedAt) * 1000),
                                 "path": r.path, "via": r.via, "auto": r.auto, "handoff": r.handoff, "heard": eos.heardSpeech,
                                 "mutedMs": mutedMs, "speechMs": PushToTalkLink.shared.lastSpeechMs, "holdMs": Int(holdMs), "discard": guardWhy,
                                 "locked": Self.locked, "appState": PushToTalkLink.appState()])
        if why == "no-speech" {
            Self.tele("action-discard", ["why": "no-speech", "speechMs": PushToTalkLink.shared.lastSpeechMs, "clipMs": Int(Date().timeIntervalSince(r.startedAt) * 1000), "source": "action"])
        }
        endActivity(phase: out == .sent ? "sent" : "cancelled")
        lastSentUid = out == .sent ? r.uid : nil
        undo = out == .sent && holdMs > 0 ? (r.uid, Date().addingTimeInterval(holdMs / 1000)) : nil
        sendingUid = out == .sent && UIApplication.shared.applicationState != .active ? r.uid : nil
        sounds.set { $0.recording = false; $0.sending = self.sendingUid != nil; $0.thinking = false }
        if !quiet { cues.play(cue == .sent ? .sent : cue == .failed ? .failed : .cancelled) } // quiet: on to the next slot
        // One speaker per reply (ReplySpeech): BgVoice when it is armed for this session (it adopted the turn).
        // Talk-back muted on the page (talkBack, 2026-11-17): the reply is not spoken here either.
        let speakLater = out == .sent && !silent && settings.replyAloud && settings.talkBack && UIApplication.shared.applicationState != .active
            && ReplySpeech.shared.holder(r.sid) == "action"
        if speakLater {
            reply.hold(uid: r.uid, keepAlive: r.ownSession) // the session stays for the reply
        } else if r.ownSession {
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in // after the cue
                MainActor.assumeIsolated { if self?.reply.busy != true, self?.rec == nil { self?.releaseSession(why: "recording over") } }
            }
        }
        return out
    }

    /// Our own activation ends (never while VoiceCore owns the session: path live never holds it).
    func releaseSession(why: String) {
        guard sessionHeld, rec == nil, !starting else { return }
        sessionHeld = false
        if UIApplication.shared.applicationState != .active {
            try? SessionTrace.run("setActive(false)", who: "action.release", ["why": why]) {
                try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            }
        }
        NativeAudio.shared.systemDeactivatedSession()
        Self.tele("action-session", ["released": why])
    }

    // MARK: Live Activity

    private func startActivity(since: Date, name: String?) -> String {
        guard #available(iOS 16.2, *) else { return "unavailable" }
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return "disabled" }
        do {
            let a = try Activity.request(attributes: ActionTalkAttributes(),
                                         content: .init(state: .init(phase: "recording", since: since, name: name), staleDate: nil), pushType: nil)
            activity = a
            return "started"
        } catch {
            return "error-\(String(describing: error).prefix(60))"
        }
    }

    private func endActivity(phase: String) {
        guard #available(iOS 16.2, *), let a = activity as? Activity<ActionTalkAttributes> else { return }
        activity = nil
        let since = a.content.state.since
        let name = a.content.state.name
        Task { await a.end(.init(state: .init(phase: phase, since: since, name: name), staleDate: nil), dismissalPolicy: .after(Date().addingTimeInterval(3))) }
    }

    // MARK: VoiceCore (its queue)

    static func coreStatus() async -> [String: Any] {
        await withCheckedContinuation { c in
            NativeAudio.shared.queue.async { c.resume(returning: NativeAudio.shared.status()) }
        }
    }

    static func coreCaptureStart() async -> Bool {
        await withCheckedContinuation { c in
            var done = false
            let lock = NSLock()
            func once(_ ok: Bool) { lock.lock(); defer { lock.unlock() }; if !done { done = true; c.resume(returning: ok) } }
            NativeAudio.shared.async("action capture start") {
                NativeAudio.shared.captureStart { r in if case .success = r { once(true) } else { once(false) } }
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 3) { once(false) }
        }
    }

    static func tele(_ ev: String, _ d: [String: Any] = [:]) {
        CAPLog.print("ActionTalk: \(ev) \(d.map { "\($0.key)=\($0.value)" }.sorted().joined(separator: " "))")
        NativeEventLog.shared.send(ev, d)
        ActionRing.shared.add(ev, d)
    }

    func status() -> [String: Any] {
        ["supported": true, "version": 1, "recording": rec != nil, "slots": true, "slotList": slots.map(\.plain),
         "cycle": String(describing: cycle.phase), "path": lastPath, "settings": settings.plain,
         "replyBusy": reply.busy, "intents": { if #available(iOS 18.0, *) { return true } else { return false } }()]
    }
}

/// The last Action button telemetry events (no words), for the simulator checks (plugin events).
final class ActionRing {
    static let shared = ActionRing()
    private let lock = NSLock()
    private var items: [[String: Any]] = []

    func add(_ ev: String, _ d: [String: Any]) {
        var e = d
        e["ev"] = ev
        e["t"] = Int(Date().timeIntervalSince1970 * 1000)
        lock.lock()
        items.append(e)
        if items.count > 300 { items.removeFirst(items.count - 300) }
        lock.unlock()
    }

    func take() -> [[String: Any]] { lock.lock(); defer { items = []; lock.unlock() }; return items }
}

// MARK: - barge: a recording starts, every voice stops

/// Every start of a recording (Action
/// button, Start talking, Siri, the Lock Screen control, Push to Talk and Bluetooth buttons)
/// stops what is being said at once: VoiceCore's players pause where they are (the page's clips
/// and BgVoice's, replayable, never resumed by this), BgVoice's plan ends, the Action button's and
/// Push to Talk's own reply speakers stop, and the page is told (it stops its queue as on a hold).
/// The start announcement is queued on the same audio queue after the pause, so it plays only
/// once the old voice is silent. Telemetry: voice-barge {why, playing, ms (press to silence)}.
///
/// keepHeld (the always-on mic's press over a reply paused at that press or before it, OwnMicPress):
/// the paused reply keeps the floor and its place (its holder is not told to stop, BgVoice's plan
/// stays, the Action button's reply stays), so the next Play goes on from where it was; the rest
/// is as above. The owner, 2026-11-19 (locked): a single tap paused the reply, this barge at the same
/// down stopped it for good, and the next tap's Play went to another reply from its start.
enum VoiceBarge {
    static func now(why: String, since t0: Date = Date(), keepHeld: Bool = false) {
        if !keepHeld {
            SpeechOwner.shared.revokeAll(why: why) // the floor is free; the next voice waits for this silence
            BgVoice.shared.barge(why: why)
        }
        StatusCues.on { $0.barge() } // the thinking pad gives way to his recording
        NativeAudio.shared.pauseAllPlayers(why: why) { n in
            let ms = Int(Date().timeIntervalSince(t0) * 1000)
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    if !keepHeld { ActionTalk.shared.reply.cancel(why: "barge") }
                    ActionTalk.shared.emitBarge(why: why)
                    ActionTalk.tele("voice-barge", ["why": why, "playing": n, "ms": ms])
                }
                PushToTalkLink.shared.stopReply(why: "barge")
            }
        }
    }

    /// The reply a keepHeld barge left paused stops for good: his words went out (as the plain
    /// barge does at the press). No player is touched here (it is paused already; the send's cue
    /// plays now).
    static func stopHeld(why: String) {
        SpeechOwner.shared.revokeAll(why: why)
        BgVoice.shared.barge(why: why)
        DispatchQueue.main.async { MainActor.assumeIsolated { ActionTalk.shared.reply.cancel(why: "barge") } }
    }
}

// MARK: - cues (sound and vibration; work locked, through AirPods when connected)

/// Where a native sound plays: VoiceCore's engine when it is running (it renders in the
/// background, through AirPods in the call-style session, as the spoken replies do, and its voice
/// processing keeps what it plays out of the recording), else a plain player. Queue: VoiceCore's.
enum ActionOut {
    static var engineReady: Bool {
        let na = NativeAudio.shared
        // One audio owner (build 18): VoiceCore owns the audio (in the background too) and starts
        // what a sound needs in front; away, only an engine already running (the always-on mic's),
        // since a start there may be refused. Otherwise a plain player, as before. Queue: VoiceCore's.
        let st = na.status()
        let usable = st["running"] as? Bool == true || st["appActive"] as? Bool == true // away: only a running engine
        return na.isCore && st["owned"] as? Bool == true && usable && na.hungOp == nil
    }

    static func bundled(_ name: String) -> URL? { Bundle.main.resourceURL?.appendingPathComponent("public/cues/\(name).wav") }
}

@MainActor
final class ActionCues {
    enum Cue { case start, sent, cancelled, failed, flashlight }
    private var players: [AVAudioPlayer] = []

    private static func file(_ c: Cue) -> String? {
        switch c {
        case .start: return "action_start"
        case .sent: return "action_sent"
        case .cancelled: return "action_cancelled"
        case .failed: return "action_failed"
        case .flashlight: return nil
        }
    }

    private static func buzzes(_ c: Cue) -> Int {
        switch c {
        case .start: return 1
        case .sent: return 2
        case .cancelled: return 3
        case .failed: return 4
        case .flashlight: return 0
        }
    }

    /// Vibrations (iOS may drop them in the background: the sound is the cue that counts), then
    /// the sound. Returns its length in ms.
    @discardableResult
    func play(_ c: Cue) -> Double {
        vibrate(Self.buzzes(c))
        guard let name = Self.file(c), let url = ActionOut.bundled(name), let d = try? Data(contentsOf: url) else { return 0 }
        return once(d, key: "action-cue-\(name)", tag: name)
    }

    /// A remote button's press or release (ButtonLink.pressSound): btn_press, btn_release or
    /// btn_nothing (45, 45 and 100 ms; made with the page's cues.js code), no vibration.
    @discardableResult
    func button(_ s: PressSound) -> Double {
        let name = "btn_\(s.rawValue)"
        guard let url = ActionOut.bundled(name), let d = try? Data(contentsOf: url) else { return 0 }
        return once(d, key: "button-cue-\(name)", tag: name)
    }

    /// One of the page's own cues by its palette name (listen_stop, ...): the bundled file made
    /// from palette.js at the page's default level, so it is the in-app sound sample for sample.
    @discardableResult
    func page(_ name: String) -> Double {
        guard let url = ActionOut.bundled(name), let d = try? Data(contentsOf: url) else { return 0 }
        return once(d, key: "page-cue-\(name)", tag: name)
    }

    func vibrate(_ n: Int) {
        for i in 0..<n {
            DispatchQueue.main.asyncAfter(deadline: .now() + Double(i) * 0.45) { AudioServicesPlaySystemSound(kSystemSoundID_Vibrate) }
        }
    }

    /// One sound, once. Returns its length in ms (0: not playable).
    /// speech: a spoken cue (the agent's name): it asks the speech owner first (SpeechOwner.swift),
    /// plays on its own player ("action-name") and gives the floor back when it ends.
    /// report (main thread): how it played and what the player answered (the listening cue's
    /// telemetry): how, ok (play() returned true), playing (right after), positionMs and
    /// playingLater (80 ms later), durMs; for the engine, ok only.
    @discardableResult
    func once(_ data: Data, key: String, tag: String, volume: Float = 1, speech: Bool = false,
              report: (([String: Any]) -> Void)? = nil) -> Double {
        guard let buf = try? NativeAudio.decode(data), buf.format.sampleRate > 0 else { return 0 }
        let ms = Double(buf.frameLength) / buf.format.sampleRate * 1000
        let go: (Int?) -> Void = { token in
            let id = speech ? "action-name" : "action-cue"
            NativeAudio.shared.async("action cue") { [weak self] in
                let na = NativeAudio.shared
                var how = "player"
                if ActionOut.engineReady {
                    na.store(key: key, buffer: buf)
                    if case .success(let info) = na.play(id: id, key: key, at: 0, rate: 1, volume: volume, loop: false),
                       info["held"] as? Bool != true {
                        how = "engine"
                    }
                }
                DispatchQueue.main.async {
                    MainActor.assumeIsolated {
                        if how == "player" {
                            self?.player(data, volume: volume, speech: speech, report: report)
                        } else {
                            report?(["how": how, "ok": true])
                        }
                        ActionTalk.tele("action-cue", ["cue": tag, "how": how])
                    }
                }
            }
            if let token { // the floor goes back once the name has been said
                DispatchQueue.main.asyncAfter(deadline: .now() + ms / 1000 + 0.15) { SpeechOwner.shared.release(token, who: "cue", why: "said") }
            }
        }
        guard speech else { go(nil); return ms }
        SpeechOwner.shared.claim(SpeechClaim(who: "cue", kind: .cue, sid: "", turn: "")) { ans in
            MainActor.assumeIsolated {
                if case .go(let t) = ans { go(t) } else { ActionTalk.tele("action-cue", ["cue": tag, "how": "refused"]) }
            }
        }
        return ms
    }

    /// The Push to Talk listening cue (thirteenth build, 2026-11-17): through the engine that
    /// records, at full node volume. The transmission's own capture engine (PTTCapture, the
    /// background case), else VoiceCore's engine (it has the input, with voice processing), else
    /// a plain player at playerVolume (PTTCueLevel). On the 11:50 PM presses (build 12) the plain
    /// player ran (position 38 ms) and was not heard on AirPods in HFP. Returns the cue's length
    /// in ms (0: not playable). report as once's, plus nodeVolume, vp and ducking.
    @discardableResult
    func listen(_ data: Data, playerVolume: Float, report: @escaping ([String: Any]) -> Void) -> Double {
        guard let buf = try? NativeAudio.decode(data), buf.format.sampleRate > 0 else { return 0 }
        let ms = Double(buf.frameLength) / buf.format.sampleRate * 1000
        // Then the page's listening loop until the transmission ends, as in the app (where it plays
        // while the mic takes his voice): the same samples (state_listening.wav), the same switches
        // (statesound.js pickLoop: wait sounds on, talk-back not muted, listening sound on) and level.
        // On a loudspeaker the mic would record the loop: none there, only the bloop (CueLoud,
        // 2026-11-30); on a headset in driving mode it is louder.
        let st = ActionStore.load()
        var loop: AVAudioPCMBuffer?
        let lp = st.listenSound && st.waitSounds && st.talkBack ? CueLoudNow.plan(.listening, who: "ptt-listen") : (play: false, gainDb: 0)
        if lp.play, let url = ActionOut.bundled("state_listening"), let d = try? Data(contentsOf: url) {
            loop = (try? NativeAudio.decode(d)).map { PTTCapture.amplified($0, db: LockTalkSettings.toneGainDb + lp.gainDb) } // lockListenGainDb, 0: as in the app
        }
        if PushToTalkLink.shared.playCueOnCapture(buf, volume: 1, loop: loop, loopGain: st.soundVolume, report: report) {
            ActionTalk.tele("action-cue", ["cue": "ptt_listen", "how": "capture", "listenLoop": loop != nil])
            return ms
        }
        let key = "button-cue-ptt_listen"
        let toneLoop = loop, toneGain = st.soundVolume
        NativeAudio.shared.async("listen cue") { [weak self] in
            let na = NativeAudio.shared
            var engine = false
            if ActionOut.engineReady {
                na.store(key: key, buffer: buf)
                if case .success(let info) = na.play(id: "action-cue", key: key, at: 0, rate: 1, volume: 1, loop: false),
                   info["held"] as? Bool != true {
                    engine = true
                }
            }
            let vp = na.voiceProcessingInfo() // the player meets this ducking too (it is other audio to it)
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    if engine {
                        report(vp.merging(["how": "engine", "ok": true, "nodeVolume": 1.0]) { a, _ in a })
                    } else {
                        self?.player(data, volume: playerVolume, report: { r in
                            report(r.merging(vp) { a, _ in a }.merging(["nodeVolume": Double(playerVolume)]) { a, _ in a })
                        })
                    }
                    ActionTalk.tele("action-cue", ["cue": "ptt_listen", "how": engine ? "engine" : "player"])
                    // The recording takes VoiceCore's frames (or has no engine of its own): the
                    // listening tone follows the bloop here too (build 15 had none on this path).
                    if let toneLoop { PushToTalkLink.shared.toneAfterEngineCue(toneLoop, gain: toneGain, cueMs: ms) }
                }
            }
        }
        return ms
    }

    private func player(_ data: Data, volume: Float, speech: Bool = false, report: (([String: Any]) -> Void)? = nil) {
        // The speaker gate (SpeakerGate.swift): also the fallback when VoiceCore held the cue.
        guard SpeakerGuard.shared.allows("action-cue") else { report?(["how": "player", "ok": false, "err": "speaker held"]); return }
        guard let p = try? AVAudioPlayer(data: data) else { report?(["how": "player", "ok": false, "err": "no player"]); return }
        p.volume = volume
        players.append(p)
        let ok = p.play()
        if let report {
            let first: [String: Any] = ["how": "player", "ok": ok, "playing": p.isPlaying, "durMs": Int(p.duration * 1000)]
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { // inside the 150 ms cue: a finished player reads 0
                report(first.merging(["positionMs": Int(p.currentTime * 1000), "playingLater": p.isPlaying]) { a, _ in a })
            }
        }
        if speech { SpeechOwner.shared.sound("cue", on: true) }
        DispatchQueue.main.asyncAfter(deadline: .now() + p.duration + 0.5) { [weak self] in
            if speech { SpeechOwner.shared.sound("cue", on: false) }
            self?.players.removeAll { $0 === p }
        }
    }

    /// The headset went away (SpeakerGuard.stopAll): every cue sounding stops now.
    func stopAll() {
        for p in players { p.stop() }
        players.removeAll()
    }
}

// MARK: - the agent's name, said at the start (in its own voice)

/// The target's spoken name as a short clip in the agent's own voice: a pinned agent's clip from
/// the talk button's cache (ButtonSay, commit 5c6418a), else this cache (api/sessions/<sid>/voice,
/// then made on the phone, NativeSpeaker since 2026-12-17, kept on disk). Not cached yet: the start cue plays and the clip is fetched for
/// next time.
@MainActor
final class ActionNames {
    private var fetching: Set<String> = []
    private static let voicesKey = "action_voices"

    private var dir: URL {
        let d = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("action-names", isDirectory: true)
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        return d
    }

    private func pin(_ sid: String, _ name: String) -> ButtonPin {
        if let p = ButtonLink.shared.engine.store.pins.first(where: { $0.sid == sid }) { return p }
        let v = (UserDefaults.standard.dictionary(forKey: Self.voicesKey)?[sid] as? [String: Any]) ?? [:]
        return ButtonPin(sid: sid, name: name, voice: v["voice"] as? String, speed: (v["speed"] as? NSNumber)?.doubleValue)
    }

    func clip(sid: String, name: String) -> Data? {
        guard !sid.isEmpty, !name.isEmpty else { return nil }
        let p = pin(sid, name)
        if let d = ButtonSay.shared.cachedClip(p) { return d }
        return try? Data(contentsOf: dir.appendingPathComponent(p.clipKey + ".audio"))
    }

    func prefetch(sid: String, name: String) {
        guard !sid.isEmpty, !name.isEmpty, clip(sid: sid, name: name) == nil, !fetching.contains(sid),
              let base = NativeEventLog.shared.baseURL else { return }
        fetching.insert(sid)
        PTTHTTP.getJSON(base: base, "api/sessions/\(sid)/voice", timeout: 4) { v in
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    if let j = v as? [String: Any] { // the agent's own voice, kept for offline use
                        var all = UserDefaults.standard.dictionary(forKey: Self.voicesKey) ?? [:]
                        var e: [String: Any] = [:]
                        if let x = j["voice"] as? String { e["voice"] = x }
                        if let x = j["speed"] as? Double { e["speed"] = x }
                        all[sid] = e
                        UserDefaults.standard.set(all, forKey: Self.voicesKey)
                    }
                    let p = self.pin(sid, name)
                    let url = self.dir.appendingPathComponent(p.clipKey + ".audio")
                    PTTHTTP.tts(base: base, text: "\(name).", voice: p.voice, speed: p.speed, path: "native-name-clip") { data in
                        DispatchQueue.main.async {
                            MainActor.assumeIsolated {
                                self.fetching.remove(sid)
                                if let data, (try? NativeAudio.decode(data)) != nil { try? data.write(to: url, options: .atomic) }
                                ActionTalk.tele("action-name-clip", ["ok": data != nil, "where": "phone"])
                            }
                        }
                    }
                }
            }
        }
    }
}

// MARK: - the state sounds while the page is away (listening > sending > thinking)

/// The page's three state sounds, natively (bundled WAVs made from the page's own code and
/// parameters: ios/scripts/make-action-sounds.mjs). One at a time (ActionSoundState). Loops go
/// through VoiceCore's engine when it runs (its voice processing keeps the listening pad out of
/// the recording), else a player.
@MainActor
final class ActionSounds {
    private(set) var state = ActionSoundState()
    private var playing: ActionLoop = .none
    private var gen = 0
    private var player: AVAudioPlayer?
    private var chimeWork: DispatchWorkItem?
    private var sendingCap: DispatchWorkItem?
    private var sendingSince = Date()
    private var buffers: [String: AVAudioPCMBuffer] = [:]
    let cues: ActionCues
    var settings: () -> ActionSettings = { ActionSettings() }

    init(cues: ActionCues) { self.cues = cues }

    func set(_ f: (inout ActionSoundState) -> Void) {
        var s = state
        f(&s)
        let st = settings()
        s.away = UIApplication.shared.applicationState != .active
        s.listenOn = st.listenSound
        s.waitOn = st.waitSounds
        s.muted = !st.talkBack
        if s.sending && !state.sending { // the chime schedule starts at the stop; at most 90 s
            sendingSince = Date()
            sendingCap?.cancel()
            let w = DispatchWorkItem { [weak self] in MainActor.assumeIsolated { self?.set { $0.sending = false } } }
            sendingCap = w
            DispatchQueue.main.asyncAfter(deadline: .now() + 90, execute: w)
        }
        state = s
        let want = s.loop
        guard want != playing else { return }
        stop()
        playing = want
        ActionTalk.tele("action-sound", ["loop": want.rawValue])
        switch want { // by route and driving mode (CueLoud): no listening loop on a loudspeaker, louder loops
        case .listening:
            let p = CueLoudNow.plan(.listening, who: "action-loop")
            if p.play { loop("state_listening", db: p.gainDb) }
        case .thinking: loop("state_thinking", db: CueLoudNow.plan(.thinking, who: "action-loop").gainDb)
        case .sending: chime(0)
        case .none: break
        }
    }

    /// The app came to the front (the page plays its own) or went away (ours, if any are due).
    func refresh() { set { _ in } }

    /// The headset went away (SpeakerGuard.stopAll): the loop and chimes stop now; the next ones
    /// ask the gate.
    func speakerHeld() {
        stop()
        playing = .none
    }

    private func stop() {
        gen += 1
        chimeWork?.cancel()
        chimeWork = nil
        player?.stop()
        player = nil
        if playing == .listening || playing == .thinking {
            NativeAudio.shared.async("action loop stop") { NativeAudio.shared.stop(id: "action-loop") }
        }
    }

    private func buffer(_ name: String) -> (AVAudioPCMBuffer, Data)? {
        guard let url = ActionOut.bundled(name), let d = try? Data(contentsOf: url) else { return nil }
        if let b = buffers[name] { return (b, d) }
        guard let b = try? NativeAudio.decode(d) else { return nil }
        buffers[name] = b
        return (b, d)
    }

    private func loop(_ name: String, db: Double = 0) {
        guard let (plain, plainData) = buffer(name) else { return }
        let buf = CueLoudNow.louder(plain, db: db)
        let data = db > 0 ? CueLoudNow.louderData(plainData, db: db) : plainData
        let vol = settings().soundVolume
        let my = gen
        let key = "action-\(name)\(db > 0 ? "+\(db)" : "")"
        NativeAudio.shared.async("action loop") { [weak self] in
            let na = NativeAudio.shared
            var engine = false
            if ActionOut.engineReady {
                na.store(key: key, buffer: buf)
                if case .success(let info) = na.play(id: "action-loop", key: key, at: 0, rate: 1, volume: vol, loop: true),
                   info["held"] as? Bool != true {
                    engine = true
                }
            }
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let self else { return }
                    guard my == self.gen else { // stopped meanwhile
                        if engine { NativeAudio.shared.async("action loop stop") { NativeAudio.shared.stop(id: "action-loop") } }
                        return
                    }
                    if !engine, SpeakerGuard.shared.allows("action-loop"), let p = try? AVAudioPlayer(data: data) {
                        p.numberOfLoops = -1
                        p.volume = 0
                        p.play()
                        p.setVolume(vol, fadeDuration: 1) // the page's 1 s fade-in
                        self.player = p
                    }
                }
            }
        }
    }

    private func chime(_ i: Int) {
        let at = sendingSince.addingTimeInterval(ActionSoundState.chimeAt(i))
        let w = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.playing == .sending else { return }
                if let url = ActionOut.bundled("state_sending"), let d = try? Data(contentsOf: url) {
                    self.cues.once(d, key: "action-state_sending", tag: "sending", volume: self.settings().soundVolume)
                }
                self.chime(i + 1)
            }
        }
        chimeWork = w
        DispatchQueue.main.asyncAfter(deadline: .now() + max(0.05, at.timeIntervalSinceNow), execute: w)
    }
}

// MARK: - a message's status sounds while the page is away

/// The page's status sounds for a message (StatusMeaning, ActionTalkPure.swift: sending ticks,
/// shh, the first-failure stumble, delivered, failed, done) and its thinking pad, played here
/// while the page is away: another app in front, the app in the background, the phone locked (or,
/// in a selftest, the page deaf). In front the page plays its own and this starts nothing.
/// The owner, 2026-11-18 to 19: one sound per meaning in every context; the in-app sound is the one.
///
/// What tells it (no new events from the bridge):
///  - PushToTalkLink, for a recording it keeps and sends itself (Push to Talk, a Bluetooth
///    button, the Action button): kept at release (the ticks start), the shh of a confirm-only
///    send, the first failed post, the bridge's 202 answer (its delivery state), a final failure,
///    a recording that came to nothing. Then, while the message waits, its own poll of
///    api/delivery (HTTP only: a stream that pings would tell the bridge the page is alive and
///    stop the reply's push, pttpush.py).
///  - BgVoice's stream (armed for a session): delivery events of the messages it was told about
///    (the page's pending ones at the hand-over, and the ones sent here), and a quiet turn's end.
///  - The hidden page, if it runs at all (BgVoice.statusCue): its own cues for a message, so each
///    one plays once, here, never twice.
/// Where: VoiceCore's engine when it runs, else a player on a session that is already active
/// (Push to Talk's, or the Action button's). Never an activation of our own from the background
/// (StatusPlan.canSound): our session is not mixable and would stop his music; with nothing live
/// the sound is skipped and the telemetry says so (status-cue, why "no-output").
@MainActor
final class StatusCues {
    static let shared = StatusCues()

    private struct Msg {
        let key: String
        var sid: String
        let source: String
        var quiet: Bool
        var ticks: Bool       // the sending ticks are this message's (not the Action button's, not quiet)
        var state: StatusPlan.Outcome = .pending
        var retried = false
        let since = Date()
    }
    private var msgs: [String: Msg] = [:]
    private var ledger = StatusLedger()
    private var log: [[String: Any]] = [] // the last sounds (selftest status)

    // the ticks: one timeline for every message on its way (the page's: the oldest one's)
    private var tickSince: Date?
    private var tickIndex = 0
    private var tickWork: DispatchWorkItem?
    // the thinking pad (one at a time)
    private var thinkSid: String?
    private var thinkPlayer: AVAudioPlayer?
    private var thinkEngine = false
    private var thinkCap: DispatchWorkItem?
    private var pollWork: DispatchWorkItem?
    private var bg: UIBackgroundTaskIdentifier = .invalid

    private init() {
        SpeechOwner.shared.onHolderStatus = { h in
            MainActor.assumeIsolated { StatusCues.shared.speechChanged(h) }
        }
        NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { StatusCues.shared.front() }
        }
    }

    /// From a caller that is not on the main actor (PushToTalkLink, BgVoice's queue): at once on
    /// the main thread, else queued to it.
    nonisolated static func on(_ f: @escaping @MainActor (StatusCues) -> Void) {
        if Thread.isMainThread { MainActor.assumeIsolated { f(StatusCues.shared) } } else {
            DispatchQueue.main.async { MainActor.assumeIsolated { f(StatusCues.shared) } }
        }
    }

    /// Away from the page: the app is not in front (or a selftest made the page deaf).
    static var away: Bool { UIApplication.shared.applicationState != .active || PushToTalkLink.shared.pageDeaf }

    private var settings: ActionSettings { ActionStore.load() }
    /// He is being recorded, or a voice (anything but a cue) has the floor.
    /// The always-on mic's press (OwnMic.swift) records too: no tick into it.
    private var busy: Bool {
        let h = SpeechOwner.shared.holder
        return PushToTalkLink.shared.transmitting || OwnMicLink.micOpenNow || ActionTalk.shared.recording || (h != nil && h != "cue")
    }
    /// Talk-back muted: the page's flag (ActionStore talkBack) or mute as the always-on mic knows
    /// it ("Muted: mic and voice off", OwnMicLink.muted). The page's rules for muted then apply.
    private func mutedNow(_ st: ActionSettings) -> Bool { !st.talkBack || OwnMicLink.muted }
    private var outputLive: Bool {
        StatusPlan.canSound(engine: ActionOut.engineReady, pttSession: PushToTalkLink.shared.sessionLive,
                            actionSession: ActionTalk.shared.sessionHeld || ActionTalk.shared.recording)
    }

    // MARK: inputs

    /// A recording the app keeps to send itself, at release (PushToTalkLink). Away, not quiet and
    /// not the Action button's: the ticks run from now until it is delivered.
    func kept(uid: String, sid: String, source: String, quiet: Bool) {
        guard Self.away else { return }
        let ticks = StatusPlan.ticks(source: source, quiet: quiet)
        msgs[uid] = Msg(key: uid, sid: sid, source: source, quiet: quiet, ticks: ticks)
        if ticks { startTicks() }
        holdApp()
    }

    /// The page took the recording to send itself (it runs hidden): its sounds are its own from
    /// here, unless it is silent (armed for BgVoice), then the ticks go on until it is done.
    func claimed(uid: String, pageSilent: Bool) {
        guard msgs[uid] != nil, !pageSilent else { return }
        forget(uid)
    }

    /// The page is done with a recording it took (sent, or not a message).
    func pageDone(uid: String) { forget(uid) }

    /// The words go to the bridge now: a confirm-only send has its "shh" here (the page's, at the
    /// send, in place of the ticks).
    func posting(uid: String, sid: String, source: String, quiet: Bool) {
        guard Self.away else { return }
        if msgs[uid] == nil { msgs[uid] = Msg(key: uid, sid: sid, source: source, quiet: quiet, ticks: false) }
        if quiet {
            msgs[uid]?.quiet = true
            msgs[uid]?.ticks = false
            forgetTicksIfIdle()
            play(.shh, key: uid)
        }
    }

    /// A post that failed and will be tried again: the stumble, once per message (the page's
    /// send_retry at the first failed post).
    func retrying(uid: String) {
        guard Self.away, var m = msgs[uid], !m.retried else { return }
        m.retried = true
        msgs[uid] = m
        play(.retry, key: uid)
    }

    /// The bridge has it (its 202 answer, with the message's delivery state).
    func sent(uid: String, sid: String, source: String, quiet: Bool, state: String?) {
        guard Self.away else { return forget(uid) }
        if msgs[uid] == nil { msgs[uid] = Msg(key: uid, sid: sid, source: source, quiet: quiet, ticks: false) }
        switch StatusPlan.outcome(state) {
        case .delivered?: delivered(uid)
        case .failed?: failed(uid)
        case .pending?: watch()
        case nil: delivered(uid) // an older bridge with no delivery truth: accepted counts as delivered (as the page)
        }
    }

    /// Failed for good (a final answer from the bridge, or its delivery state).
    func failed(_ key: String) {
        guard Self.away else { return forget(key) }
        msgs[key]?.state = .failed
        play(.failed, key: key)
        forget(key)
    }

    /// Nothing to send after all (empty words, noise, taken back): the ticks end, no sound (the
    /// page plays nothing for an empty transcript; a voiceless hold has the press sounds' thud).
    func dropped(uid: String) { forget(uid) }

    /// A delivery state (BgVoice's stream, the poll), for a message known here.
    func delivery(id: String, state: String?) {
        guard msgs[id] != nil else { return }
        switch StatusPlan.outcome(state) {
        case .delivered?: delivered(id)
        case .failed?: failed(id)
        default: break
        }
    }

    /// Messages the page had on their way when it handed over to BgVoice (bgvoice.js pending):
    /// their delivered and failed sounds are the app's while the page is away.
    func expect(_ items: [[String: Any]], sid: String) {
        for d in items {
            guard let id = d["id"] as? String, !id.isEmpty, msgs[id] == nil else { continue }
            msgs[id] = Msg(key: id, sid: sid, source: "page", quiet: d["quiet"] as? Bool ?? false, ticks: false)
        }
    }

    /// A confirm-only turn of his ended (BgVoice's stream): the done cue.
    func quietTurnEnded(_ turn: String) {
        guard Self.away else { return }
        play(.done, key: "turn:\(turn)")
    }

    /// The hidden page hands over one of its own cues (BgVoice.statusCue): it decided by its own
    /// rules; this plays it, once per key. played: true when it sounds now.
    func fromPage(file: String, key: String) -> [String: Any] {
        guard let m = StatusMeaning.of(file: file) else { return ["played": false, "why": "not a status cue"] }
        if m == .delivered || m == .failed { msgs[key] = nil; forgetTicksIfIdle() }
        let why = play(m, key: key, page: true)
        return ["played": why == nil, "why": why ?? ""]
    }

    /// A new recording starts (VoiceBarge): the pad gives way, as the page's listening outranks it.
    func barge() { stopThinking(why: "recording") }

    /// The headset went away (SpeakerGuard.stopAll): the pad stops now.
    func speakerHeld() { stopThinking(why: "speaker held") }

    /// Muted ("Muted: mic and voice off", OwnMicLink.setMuted): the pad stops now, as the page's
    /// thinking sound follows mute (statesound.js); the ticks check mute at each tick.
    func muted() { stopThinking(why: "muted") }

    /// BgVoice armed for this session: it plays the thinking sound from now.
    func bgArmed(sid: String) { if thinkSid == sid { stopThinking(why: "bgvoice") } }

    /// What already sounded for this message (the page skips it when it shows the message later).
    func cued(_ key: String) -> [String] { ledger.cued(key) }

    func status() -> [String: Any] {
        ["away": Self.away, "waiting": msgs.keys.sorted(), "ticking": tickSince != nil, "thinking": thinkSid != nil,
         "output": outputLive, "log": log]
    }

    // MARK: sounds

    /// One status sound, once per key, by the page's rules (or as the page decided). nil when it
    /// played, else why not.
    @discardableResult
    private func play(_ m: StatusMeaning, key: String, page: Bool = false) -> String? {
        let st = settings
        var why: String?
        if !page && !m.allowed(waitOn: st.waitSounds, muted: mutedNow(st), busy: busy) { why = m.allowed(waitOn: st.waitSounds, muted: mutedNow(st)) ? "busy" : "off" }
        else if !outputLive { why = "no-output" }
        else if !ledger.first(m, key: key, now: Date().timeIntervalSince1970) { why = "once" }
        else if let url = ActionOut.bundled(m.file), let d = try? Data(contentsOf: url) {
            ActionTalk.shared.cues.once(d, key: "status-\(m.file)", tag: m.file, volume: st.soundVolume)
        } else { why = "no-file" }
        note(["cue": m.file, "played": why == nil, "why": why ?? "", "page": page])
        return why
    }

    private func note(_ d: [String: Any]) {
        var e = d
        e["t"] = Int(Date().timeIntervalSince1970 * 1000)
        log.append(e)
        if log.count > 60 { log.removeFirst(log.count - 60) }
        ActionTalk.tele("status-cue", d)
    }

    private func delivered(_ key: String) {
        guard var m = msgs[key], m.state == .pending else { return }
        m.state = .delivered
        msgs[key] = m
        if Self.away { play(.delivered, key: key) }
        // BgVoice armed for the session plays its own pad; a hidden page kept running (its mic
        // live) shows the message and plays its own; else the pad is this file's.
        let bgv = ReplySpeech.shared.holder(m.sid) == "bgvoice" || NativeAudio.shared.pageKeptAlive
        let think = m.source != "page" && StatusPlan.thinks(source: m.source, quiet: m.quiet, bgvoice: bgv)
        forget(key)
        if think && Self.away { startThinking(sid: m.sid) }
    }

    private func forget(_ key: String) {
        msgs[key] = nil
        forgetTicksIfIdle()
        if !msgs.values.contains(where: { $0.state == .pending }) { pollWork?.cancel(); pollWork = nil }
        if msgs.isEmpty && thinkSid == nil { releaseApp() }
    }

    private func forgetTicksIfIdle() {
        if !msgs.values.contains(where: { $0.ticks && $0.state == .pending }) { stopTicks() }
    }

    // MARK: ticks (sendcues.js schedule)

    private func startTicks() {
        guard tickSince == nil else { return }
        stopThinking(why: "sending") // the page: sending outranks thinking
        tickSince = Date()
        tickIndex = 0
        scheduleTick()
    }

    private func scheduleTick(after: Double? = nil) {
        tickWork?.cancel()
        tickWork = nil
        guard let t0 = tickSince, let at = StatusPlan.tickAt(tickIndex) else { return stopTicks() }
        let w = DispatchWorkItem { [weak self] in MainActor.assumeIsolated { self?.tick() } }
        tickWork = w
        DispatchQueue.main.asyncAfter(deadline: .now() + max(0.05, after ?? (at - Date().timeIntervalSince(t0))), execute: w)
    }

    private func tick() {
        guard let t0 = tickSince, Self.away, msgs.values.contains(where: { $0.ticks && $0.state == .pending }) else { return stopTicks() }
        let st = settings
        let ok = StatusMeaning.sending.allowed(waitOn: st.waitSounds, muted: mutedNow(st), busy: busy) && outputLive
        if !ok && tickIndex == 0 && Date().timeIntervalSince(t0) < StatusPlan.firstTickWaitS {
            return scheduleTick(after: 0.1) // the first one waits its turn (until the 5 s mark) instead of being skipped
        }
        if ok, let url = ActionOut.bundled(StatusMeaning.sending.file), let d = try? Data(contentsOf: url) {
            ActionTalk.shared.cues.once(d, key: "status-sending", tag: "sending", volume: st.soundVolume)
        }
        var e: [String: Any] = ["cue": "sending", "played": ok, "why": ok ? "" : !outputLive ? "no-output" : busy ? "busy" : "off", "i": tickIndex]
        if busy { e["floor"] = SpeechOwner.shared.holder ?? (PushToTalkLink.shared.transmitting ? "recording" : "") } // who had it
        note(e)
        tickIndex += 1
        scheduleTick()
    }

    private func stopTicks() {
        tickWork?.cancel()
        tickWork = nil
        tickSince = nil
    }

    // MARK: the thinking pad (from delivered until the reply speaks)

    private func startThinking(sid: String) {
        let st = settings
        guard thinkSid == nil else { return }
        guard StatusPlan.thinkingAllowed(waitOn: st.waitSounds, muted: mutedNow(st)), !busy, outputLive,
              let url = ActionOut.bundled("state_thinking"), let plainData = try? Data(contentsOf: url) else {
            return note(["loop": "thinking", "played": false, "output": outputLive])
        }
        thinkSid = sid
        let vol = st.soundVolume
        let db = CueLoudNow.plan(.thinking, who: "status-think").gainDb // louder on a loudspeaker or in driving mode
        note(["loop": "thinking", "played": true, "gainDb": db])
        holdApp()
        NativeAudio.decodeQueue.async {
            let data = CueLoudNow.louderData(plainData, db: db)
            guard let plain = try? NativeAudio.decode(plainData) else { return }
            let buf = CueLoudNow.louder(plain, db: db)
            NativeAudio.shared.async("status thinking") {
                var engine = false
                if ActionOut.engineReady {
                    NativeAudio.shared.store(key: "status-thinking", buffer: buf)
                    if case .success(let info) = NativeAudio.shared.play(id: "status-think", key: "status-thinking", at: 0, rate: 1, volume: vol, loop: true),
                       info["held"] as? Bool != true {
                        engine = true
                    }
                }
                DispatchQueue.main.async {
                    MainActor.assumeIsolated {
                        let me = StatusCues.shared
                        guard me.thinkSid == sid else { // stopped meanwhile
                            if engine { NativeAudio.shared.async("status thinking stop") { NativeAudio.shared.stop(id: "status-think") } }
                            return
                        }
                        me.thinkEngine = engine
                        if !engine, SpeakerGuard.shared.allows("status-think"), let p = try? AVAudioPlayer(data: data) {
                            p.numberOfLoops = -1
                            p.volume = 0
                            p.play()
                            p.setVolume(vol, fadeDuration: 1) // the page's 1 s fade-in
                            me.thinkPlayer = p
                        }
                    }
                }
            }
        }
        let w = DispatchWorkItem { [weak self] in MainActor.assumeIsolated { self?.stopThinking(why: "cap") } }
        thinkCap = w
        DispatchQueue.main.asyncAfter(deadline: .now() + StatusPlan.thinkCapS, execute: w)
    }

    private func stopThinking(why: String) {
        guard thinkSid != nil else { return }
        thinkSid = nil
        thinkCap?.cancel()
        thinkCap = nil
        if let p = thinkPlayer {
            p.setVolume(0, fadeDuration: 0.3) // the page's end fade
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { p.stop() }
        }
        thinkPlayer = nil
        if thinkEngine { NativeAudio.shared.async("status thinking stop") { NativeAudio.shared.stop(id: "status-think") } }
        thinkEngine = false
        note(["loop": "thinking", "stop": why])
        if msgs.isEmpty { releaseApp() }
    }

    /// A voice took the floor (a reply, a spoken notice): the pad stops for good, as the page's
    /// first sentence stops its thinking sound.
    private func speechChanged(_ h: String?) {
        if let h, h != "cue" { stopThinking(why: "speech") }
    }

    /// The page answered with the app in front (PushToTalkLink.pageSeen): it plays its own.
    func pageInFront() {
        guard tickSince != nil || thinkSid != nil || !msgs.isEmpty else { return }
        front()
    }

    /// The app is in front: the page plays its own from now.
    private func front() {
        guard !PushToTalkLink.shared.pageDeaf else { return }
        stopTicks()
        stopThinking(why: "front")
        msgs.removeAll()
        pollWork?.cancel()
        pollWork = nil
        releaseApp()
    }

    // MARK: the message's delivery, asked over HTTP while it waits

    private func watch(after: Double = 1) {
        guard pollWork == nil else { return }
        let w = DispatchWorkItem { [weak self] in MainActor.assumeIsolated { self?.poll() } }
        pollWork = w
        DispatchQueue.main.asyncAfter(deadline: .now() + after, execute: w)
    }

    /// Every 1 s for the ticks' 2 minutes; after that only while the always-on mic keeps the app
    /// running (StatusPlan.pollEvery: every 5 s, up to 30 min), so a message the terminal holds
    /// longer still gets its received or failed sound away from the app.
    private func poll() {
        pollWork = nil
        let alive = OwnMicLink.liveNow
        let due = msgs.values.filter { $0.state == .pending && $0.source != "page" }
            .compactMap { m in StatusPlan.pollEvery(ageS: Date().timeIntervalSince(m.since), appKeptAlive: alive).map { (m.key, $0) } }
        let ids = due.map(\.0), next = due.map(\.1).min() ?? 1
        guard !ids.isEmpty, Self.away, let base = NativeEventLog.shared.baseURL else { return }
        PTTHTTP.getJSON(base: base, "api/delivery?ids=\(ids.joined(separator: ","))", timeout: 5) { v in
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    let me = StatusCues.shared
                    let items = (v as? [String: Any])?["items"] as? [String: Any] ?? [:]
                    for id in ids { me.delivery(id: id, state: (items[id] as? [String: Any])?["state"] as? String) }
                    if me.msgs.values.contains(where: { $0.state == .pending && $0.source != "page" }) { me.watch(after: next) }
                }
            }
        }
    }

    /// The app keeps running a little while a message waits (iOS's background time, about 30 s);
    /// the thinking pad, while it plays, keeps it running after that (audio).
    private func holdApp() {
        guard bg == .invalid, UIApplication.shared.applicationState != .active else { return }
        bg = UIApplication.shared.beginBackgroundTask(withName: "status-cues") {
            MainActor.assumeIsolated { StatusCues.shared.releaseApp() }
        }
    }

    private func releaseApp() {
        guard bg != .invalid else { return }
        UIApplication.shared.endBackgroundTask(bg)
        bg = .invalid
    }
}

// MARK: - the reply, said while the app is away

/// After a native send with the app not in front: keep the app alive (the session we hold, a
/// silent loop), wait for the agent to finish, fetch the reply and say it (api/tts with the
/// session's voice), then let the session go. App in front, a new press, or 15 min: stop.
@MainActor
final class ActionReply: NSObject, AVAudioPlayerDelegate {
    static let maxWait: TimeInterval = 15 * 60
    var onRelease: (() -> Void)?
    /// The reply starts (true) or this speaker stops (false): the state sounds follow.
    var onSpeaking: ((Bool) -> Void)?
    private(set) var busy = false
    private var token = 0
    private var waitingUid: String?
    private var keep: AVAudioPlayer?
    private var player: AVAudioPlayer?
    private var queue: [String] = []
    private var startedAt = Date()
    private var chunks = 0
    private var holdsSession = false
    /// Replies said here, for the page to mark heard on return: [{sid, turn}].
    private(set) var spoken: [[String: String]] = []
    private var current: [String: String]?
    private var ownSid: String? // the session whose reply this speaker holds (ReplySpeech)
    // The speech floor (SpeechOwner.swift): asked for before the first chunk sounds, kept to the
    // end. The reply's turn id makes "at most once per device" hold across the page and here.
    private var floor: Int?
    private var floorSid = ""
    private var floorTurn = ""
    private var floorKind: SpeechKind = .reply
    private var parts: [String] = [] // every chunk of this reply (Previous says it again)
    private var paused = false
    private var voice: String?
    private var speed: Double?
    private var base: URL?

    func takeSpoken() -> [[String: String]] { defer { spoken = [] }; return spoken }

    func hold(uid: String, keepAlive: Bool) {
        cancel(why: "replaced")
        token += 1
        busy = true
        holdsSession = keepAlive
        waitingUid = uid
        startedAt = Date()
        chunks = 0
        floorKind = .reply
        floorTurn = ""
        if keepAlive { startSilence() }
        let my = token
        DispatchQueue.main.asyncAfter(deadline: .now() + 90) { [weak self] in // the send itself never came through
            MainActor.assumeIsolated { if let self, self.token == my, self.waitingUid != nil { self.cancel(why: "not sent") } }
        }
    }

    /// The "Repeat last reply" slot: the session's last reply, said again (heard or not).
    func repeatLast(sid: String, keepAlive: Bool) {
        cancel(why: "replaced")
        guard let base = NativeEventLog.shared.baseURL else { if keepAlive { onRelease?() }; return }
        token += 1
        busy = true
        holdsSession = keepAlive
        waitingUid = nil
        startedAt = Date()
        chunks = 0
        floorKind = .replay // he asked for it: it may say a reply again, and takes the floor
        floorSid = sid
        floorTurn = ""
        if keepAlive { startSilence() }
        var tries = 0
        let my = token
        func again() { // no reply in the last rows, or the bridge is slow: twice more, then give up
            tries += 1
            if tries > 2 { return self.cancel(why: "no-reply") }
            self.fetch(base: base, sid: sid, sentAt: .distantPast, my: my, retry: again)
        }
        fetch(base: base, sid: sid, sentAt: .distantPast, my: my, retry: again)
    }

    /// PushToTalkLink sent a recording natively.
    func sent(_ item: PTTItem) {
        guard busy, item.uid == waitingUid, let sid = item.sid, let base = NativeEventLog.shared.baseURL else { return }
        waitingUid = nil
        guard ReplySpeech.shared.mayPlay("action", sid: sid) else { return cancel(why: "bgvoice-speaks") }
        ownSid = sid
        floorSid = sid
        floorTurn = item.turnId ?? ""
        current = ["sid": sid, "turn": item.turnId ?? ""]
        watch(base: base, sid: sid, sentAt: Date(timeIntervalSince1970: (item.sentAt ?? Date().timeIntervalSince1970 * 1000) / 1000))
    }

    /// The page sends this recording itself (it is awake): it, or BgVoice, speaks the reply.
    func pageTook(uid: String) { if busy, waitingUid == uid { cancel(why: "page sends") } }

    func cancel(why: String) {
        guard busy else { return }
        token += 1
        busy = false
        waitingUid = nil
        if player?.isPlaying == true { SpeechOwner.shared.sound("action", on: false) }
        player?.stop()
        player = nil
        queue = []
        parts = []
        paused = false
        if let f = floor { floor = nil; SpeechOwner.shared.release(f, who: "action", why: why) }
        NowPlayingLink.shared.nativeUpdate("action", state: .none, title: nil)
        keep?.stop()
        keep = nil
        ActionTalk.tele("action-reply", ["spoken": chunks > 0, "why": why, "waitedMs": Int(Date().timeIntervalSince(startedAt) * 1000), "chunks": chunks])
        if chunks > 0, let c = current { spoken.append(c) }
        current = nil
        if let s = ownSid { ReplySpeech.shared.release("action", sid: s); ownSid = nil }
        onSpeaking?(false)
        if holdsSession { holdsSession = false; onRelease?() }
    }

    private func startSilence() {
        guard StoreRules.silentKeepAlive(store: ShellSettings.storeBuild) else { return } // a store copy: no silent loop
        var wav = WavWriter.header(dataBytes: 32000, rate: 16000)
        wav.append(Data(count: 32000)) // one second of silence, looped
        guard let p = try? AVAudioPlayer(data: wav) else { return }
        p.numberOfLoops = -1
        p.volume = 0
        keep = p
        p.play() // speaker-gate: exempt (volume 0, one second of silence: it holds the session, never heard)
    }

    private func watch(base: URL, sid: String, sentAt: Date) {
        let my = token
        var sawBusy = false
        func poll() {
            guard my == token else { return }
            let waited = Date().timeIntervalSince(startedAt)
            if waited > Self.maxWait { return cancel(why: "timeout") }
            PTTHTTP.getJSON(base: base, "api/sessions") { rows in
                DispatchQueue.main.async {
                    MainActor.assumeIsolated {
                        guard my == self.token else { return }
                        let row = (rows as? [[String: Any]])?.first { ($0["session_id"] as? String) == sid }
                        let isBusy = (row?["status"] as? String) == "busy" || (row?["state"] as? String) == "working"
                        if isBusy { sawBusy = true }
                        if isBusy || (!sawBusy && Date().timeIntervalSince(sentAt) < 6) {
                            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { poll() }
                            return
                        }
                        self.fetch(base: base, sid: sid, sentAt: sentAt, my: my, retry: poll)
                    }
                }
            }
        }
        poll()
    }

    private func fetch(base: URL, sid: String, sentAt: Date, my: Int, retry: @escaping () -> Void) {
        PTTHTTP.getJSON(base: base, "api/sessions/\(sid)/transcript?limit=6") { list in
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard my == self.token else { return }
                    let iso = ISO8601DateFormatter()
                    iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
                    let iso2 = ISO8601DateFormatter()
                    let reply = ((list as? [[String: Any]]) ?? []).last { r in
                        guard (r["role"] as? String) == "assistant", let ts = r["ts"] as? String,
                              let d = iso.date(from: ts) ?? iso2.date(from: ts) else { return false }
                        return d > sentAt.addingTimeInterval(-5) && !((r["text"] as? String) ?? "").isEmpty
                    }
                    guard let text = reply?["text"] as? String else {
                        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { retry() }
                        return
                    }
                    var (parts, cut) = ReplyChunks.split(text)
                    if cut { parts.append("The rest is on the screen.") }
                    self.queue = parts
                    self.parts = parts
                    PTTHTTP.getJSON(base: base, "api/sessions/\(sid)/voice", timeout: 4) { v in
                        DispatchQueue.main.async {
                            MainActor.assumeIsolated {
                                let j = v as? [String: Any]
                                self.next(base: base, voice: j?["voice"] as? String, speed: j?["speed"] as? Double, my: my)
                            }
                        }
                    }
                }
            }
        }
    }

    private func next(base: URL, voice: String?, speed: Double?, my: Int) {
        guard my == token else { return }
        guard !queue.isEmpty else { return cancel(why: "said") }
        self.base = base
        self.voice = voice
        self.speed = speed
        let text = queue.removeFirst()
        let split = speed.map { NativeSpeakerPure.speedSplit($0) } // up to 4x: made at synth, played at rate
        PTTHTTP.tts(base: base, text: text, voice: voice, speed: split?.synth, path: "native-action-talk") { data in
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard my == self.token else { return }
                    guard let data, let p = try? AVAudioPlayer(data: data) else { return self.cancel(why: "tts-failed") }
                    if let split { p.enableRate = true; p.rate = split.rate } // AVAudioPlayer: 0.5 to 2, pitch kept
                    self.withFloor(my: my) {
                        if let s = self.ownSid, !ReplySpeech.shared.mayPlay("action", sid: s) { return self.cancel(why: "bgvoice-speaks") }
                        // The player starts only with the floor (never over another voice).
                        guard let f = self.floor, SpeechOwner.shared.holds("action", f) else { return self.cancel(why: "floor lost") }
                        p.delegate = self
                        self.player = p
                        if self.chunks == 0 { self.onSpeaking?(true) }
                        self.chunks += 1
                        self.after = { [weak self] in self?.next(base: base, voice: voice, speed: speed, my: my) }
                        if self.paused { return self.npUpdate() } // Pause came while it was fetched: it waits at its start
                        // The speaker gate (SpeakerGate.swift): his headset went away, not his choice.
                        guard SpeakerGuard.shared.allows("action-reply") else { return self.cancel(why: "speaker held") }
                        p.play()
                        SpeechOwner.shared.sound("action", on: true)
                        self.npUpdate()
                    }
                }
            }
        }
    }

    /// The floor, then go. Another voice speaking: ask again shortly; this reply already started
    /// elsewhere (the page said it): never twice, this speaker stops.
    private func withFloor(my: Int, _ go: @escaping () -> Void) {
        if let f = floor {
            if SpeechOwner.shared.holds("action", f) { return go() }
            return cancel(why: "floor lost")
        }
        SpeechOwner.shared.claim(SpeechClaim(who: "action", kind: floorKind, sid: floorSid, turn: floorTurn)) { ans in
            MainActor.assumeIsolated {
                guard my == self.token else {
                    if case .go(let t) = ans { SpeechOwner.shared.release(t, who: "action", why: "late") }
                    return
                }
                switch ans {
                case .go(let t):
                    self.floor = t
                    go()
                case .wait:
                    if Date().timeIntervalSince(self.startedAt) > Self.maxWait { return self.cancel(why: "timeout") }
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.7) { MainActor.assumeIsolated { if my == self.token { self.withFloor(my: my, go) } } }
                case .deny(let why):
                    self.cancel(why: "spoken elsewhere (\(why))")
                }
            }
        }
    }

    /// The lock screen's card while this speaks (owner "action").
    private func npUpdate() {
        let st: NPState = !busy || floor == nil ? .none : paused ? .paused : .playing
        NowPlayingLink.shared.nativeUpdate("action", state: st, title: nil, skips: SpeechSkips(next: false, previous: st != .none && !parts.isEmpty))
    }

    /// A lock screen command while this holds the floor: pause, resume, stop, previous (the
    /// reply again from its first chunk). Next: nothing comes after it.
    func remote(_ act: String) -> NPState {
        guard busy else { return .none }
        switch act {
        case "pause":
            guard !paused else { break }
            paused = true
            if player?.isPlaying == true { player?.pause(); SpeechOwner.shared.sound("action", on: false) }
            if let f = floor { SpeechOwner.shared.report(f, paused: true) }
        case "resume":
            guard paused else { break }
            paused = false
            guard let f = floor, SpeechOwner.shared.holds("action", f) else { cancel(why: "floor lost"); return .none }
            SpeechOwner.shared.report(f, paused: false)
            guard SpeakerGuard.shared.allows("action-reply") else { cancel(why: "speaker held"); return .none }
            if let p = player { p.play(); SpeechOwner.shared.sound("action", on: true) }
        case "stop", "next":
            cancel(why: "remote \(act)")
            return .none
        case "previous":
            guard let base, !parts.isEmpty else { break }
            if player?.isPlaying == true { SpeechOwner.shared.sound("action", on: false) }
            player?.stop()
            player = nil
            paused = false
            token += 1 // a chunk being fetched is dropped
            queue = parts
            next(base: base, voice: voice, speed: speed, my: token)
        default:
            break
        }
        npUpdate()
        return !busy ? .none : paused ? .paused : .playing
    }

    private var after: (() -> Void)?

    nonisolated func audioPlayerDidFinishPlaying(_ p: AVAudioPlayer, successfully ok: Bool) {
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                guard p === self.player else { return }
                SpeechOwner.shared.sound("action", on: false)
                self.player = nil
                let a = self.after
                self.after = nil
                a?()
            }
        }
    }
}

// MARK: - plugin (Capacitor.Plugins.ActionButton): settings from the page, the install link

@objc(ActionButtonPlugin)
public class ActionButtonPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "ActionButtonPlugin"
    public let jsName = "ActionButton"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setSettings", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openInstall", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "spoken", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "press", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "events", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "simulate", returnType: CAPPluginReturnPromise),
    ]

    override public func load() {
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                ActionTalk.shared.emit = { [weak self] name, data in self?.notifyListeners(name, data: data) }
            }
        }
    }

    @objc func status(_ call: CAPPluginCall) {
        DispatchQueue.main.async { MainActor.assumeIsolated { call.resolve(ActionTalk.shared.status()) } }
    }

    /// {windowMs, autoSend, target, sid, name, silenceMs, replyAloud, liveMinutes, agents}. agents:
    /// [{sid, name, aliases}] for Siri ("Talk to <name> in Agent Operator"). liveMinutes:
    /// how long a conversation stays live when idle (VoiceCore), which keeps the fast path ready.
    @objc func setSettings(_ call: CAPPluginCall) {
        let d = call.options as? [String: Any] ?? [:]
        if let live = (d["liveMinutes"] as? NSNumber)?.intValue {
            NativeAudio.shared.async("action live minutes") {
                _ = NativeAudio.shared.configure(core: nil, idle: nil, headset: nil, live: max(0, min(live, 999)))
            }
        }
        if let rows = d["agents"] as? [[String: Any]] { AgentRoster.store(rows) }
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                ActionTalk.shared.update(d)
                call.resolve(ActionTalk.shared.status())
            }
        }
    }

    /// Opens the Shortcut file in Safari, which hands it to Shortcuts (Add Shortcut sheet).
    @objc func openInstall(_ call: CAPPluginCall) {
        guard let s = call.getString("url"), let url = URL(string: s), url.scheme == "https" else { return call.reject("bad url") }
        DispatchQueue.main.async { UIApplication.shared.open(url) { ok in call.resolve(["opened": ok]) } }
    }

    /// Replies said natively since the last call: [{sid, turn}] (the page marks them heard).
    @objc func spoken(_ call: CAPPluginCall) {
        DispatchQueue.main.async { MainActor.assumeIsolated { call.resolve(["items": ActionTalk.shared.reply.takeSpoken()]) } }
    }

    /// A press as the Action button would make it (tests, and a button in Settings).
    /// via "control": performs the Lock Screen control's own intent (ActionTalkControl.swift).
    @objc func press(_ call: CAPPluginCall) {
        Task { @MainActor in
            if call.getString("via") == "control", #available(iOS 18.0, *) {
                TalkControlIntent.last = nil
                do {
                    _ = try await TalkControlIntent().perform()
                    call.resolve(["result": TalkControlIntent.last?.rawValue ?? "none"])
                } catch {
                    call.resolve(["result": TalkControlIntent.last?.rawValue ?? "none", "error": String(describing: error)])
                }
                return
            }
            let via = call.getString("via") ?? "page"
            // start: as the start-only intents (Start talking, Siri): ends by itself.
            let r = call.getBool("start") == true ? await ActionTalk.shared.start(via: via) : await ActionTalk.shared.press(via: via)
            call.resolve(["result": r.rawValue])
        }
    }

    /// The app's recent Action button telemetry (no words), taken once: {items: [{ev, t, ...}]}.
    @objc func events(_ call: CAPPluginCall) {
        DispatchQueue.main.async { MainActor.assumeIsolated { call.resolve(["items": ActionRing.shared.take()]) } }
    }

    /// Simulator checks only: {levels: [[untilMs, dB], ...]} stands in for the levels of the silent
    /// simulator microphone until cleared ({levels: []}); {pcm} for its samples ("none" clears). A device build ignores it.
    @objc func simulate(_ call: CAPPluginCall) {
        #if targetEnvironment(simulator)
        let rows = (call.getArray("levels") as? [[NSNumber]] ?? []).filter { $0.count == 2 }
        // pcm: base64 16 kHz Int16 that stands in for the microphone's samples ("" clears it).
        let pcm = call.getString("pcm")
        DispatchQueue.main.async {
            if let pcm { PushToTalkLink.shared.simulateAudio(Data(base64Encoded: pcm).flatMap { $0.isEmpty ? nil : $0 }) }
            MainActor.assumeIsolated {
                if call.getArray("levels") != nil { ActionTalk.shared.simLevels = rows.isEmpty ? nil : rows.map { ($0[0].doubleValue, $0[1].floatValue) } }
                call.resolve(["ok": true])
            }
        }
        #else
        call.resolve(["ok": false])
        #endif
    }
}
