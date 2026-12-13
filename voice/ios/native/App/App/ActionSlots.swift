// ActionSlots.swift: the Action button's press cycle, the app side (2026-11-11).
//
// ActionSlotsPure.swift decides (SlotCycle: presses before he speaks choose, a press after he
// has spoken sends); this file does: the slot list the page sends (kept in UserDefaults, so a
// locked press with the page frozen has it), each slot resolved at the press, the cycle's
// effects on ActionTalk (drop, select, send, cancel, run), the settle timer of an action slot,
// the action words by ear, and the app's own "Talk button" intent.
//
// Who can toggle the flashlight: only the Shortcut (an app cannot switch the torch from the
// background or locked). The signed "AgentOperatorTalk" Shortcut runs ActionTalkIntent ("Talk
// button pressed", via "shortcut") and toggles the flashlight when the answer is "flashlight".
// The app's own App Shortcut "Talk button" (TalkButtonIntent, below) and the Lock Screen
// control have no such step: for them the flashlight slot is skipped.
//
// Telemetry (no words): action-press gains {slot, kind, cycle}; action-slot-run {kind, slot};
// action-word {kind, how}.

import AppIntents
@preconcurrency import AVFoundation
import Foundation
import UIKit

/// The app's own "Talk button" (App Shortcut; also pickable for the Action button without the
/// Shortcut file). The same press cycle, without the flashlight slot.
@available(iOS 18.0, *)
struct TalkButtonIntent: AudioRecordingIntent, LiveActivityIntent {
    static let title: LocalizedStringResource = "Talk button"
    static let description = IntentDescription(
        "Each press picks the next slot and says its name; talk, then press again to send. Flashlight slots need the AgentOperatorTalk shortcut.")
    static let openAppWhenRun = false
    static let authenticationPolicy = IntentAuthenticationPolicy.alwaysAllowed

    @MainActor
    func perform() async throws -> some IntentResult & ReturnsValue<String> {
        .result(value: await ActionTalk.shared.press(via: "talk-button").rawValue)
    }
}

enum ActionSlotStore {
    static let key = "action_button_slots"
    static func load() -> [ActionSlot] { ActionSlots.parse(UserDefaults.standard.array(forKey: key)) }
    static func save(_ s: [ActionSlot]) { UserDefaults.standard.set(s.map(\.plain), forKey: key) }
}

/// The action words ("Flashlight", "Stop", ...) as clips in the bridge's default voice, fetched
/// when the slots arrive (the app is in front then) and kept, so a locked press says them at
/// once and offline. No clip yet: the start cue and one vibration per slot number.
@MainActor
final class ActionWords {
    private var fetching: Set<String> = []

    private var dir: URL {
        let d = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("action-words", isDirectory: true)
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        return d
    }

    private func file(_ k: SlotKind) -> URL { dir.appendingPathComponent(k.rawValue + ".audio") }

    func clip(_ k: SlotKind) -> Data? { try? Data(contentsOf: file(k)) }

    func prefetch(_ kinds: [SlotKind]) {
        guard let base = NativeEventLog.shared.baseURL else { return }
        for k in kinds where !k.word.isEmpty && clip(k) == nil && !fetching.contains(k.rawValue) {
            fetching.insert(k.rawValue)
            let url = file(k)
            PTTHTTP.tts(base: base, text: "\(k.word).", voice: nil, speed: nil, path: "native-slot-word") { data in
                DispatchQueue.main.async {
                    MainActor.assumeIsolated {
                        self.fetching.remove(k.rawValue)
                        if let data, (try? NativeAudio.decode(data)) != nil { try? data.write(to: url, options: .atomic) }
                        ActionTalk.tele("action-word", ["kind": k.rawValue, "how": data != nil ? "fetched" : "fetch-failed"])
                    }
                }
            }
        }
    }
}

extension ActionTalk {
    static func nowMs() -> Double { Date().timeIntervalSince1970 * 1000 }

    /// The page's slot list (with the settings): kept, and everything a locked press will say
    /// is fetched now.
    func updateSlots(_ any: Any?) {
        guard any != nil else { return }
        slots = ActionSlots.parse(any)
        ActionSlotStore.save(slots)
        words.prefetch(slots.map(\.kind))
        for s in slots where s.kind.isAgent {
            if let sid = s.sid, let name = s.name { names.prefetch(sid: sid, name: name) }
        }
    }

    /// The slots as they are at this press: the app's talk target and its own pin list are
    /// fresher than the page's last sync.
    func resolvedSlots() -> [ActionSlot] {
        let pins = ButtonLink.shared.engine.store.pins.map { (sid: $0.sid, name: $0.name, voice: $0.voice, speed: $0.speed) }
        return ActionSlots.resolve(slots, current: (settings.sid ?? LockTalkSettings.targetSid, settings.name ?? LockTalkSettings.targetName), pins: pins)
    }

    static func outcome(_ r: SlotResult) -> ActionOutcome {
        switch r {
        case .recording: return .recording
        case .selected: return .selected
        case .flashlight: return .flashlight
        case .sent: return .sent
        case .cancelled: return .cancelled
        case .ignored: return .ignored
        case .failed: return .failed
        }
    }

    /// One press of a one-button control (the Shortcut, the app's Talk button, the Lock Screen
    /// control): the cycle decides, the effects happen here, the answer goes back to the intent.
    func cyclePress(via: String) async -> ActionOutcome {
        let now = Self.nowMs()
        cycle.settleMs = settings.windowMs
        cycle.guardMs = settings.windowMs
        // The cycle and the truth can differ (a recording started by Siri or "Start talking",
        // one ended by a Push to Talk begin or a crash): trust the truth.
        let open = recording || starting
        if cycle.recording && !open { cycle.ended(sent: false, at: now) }
        if !cycle.recording && open {
            let out = stop(why: "second-press") // started another way: a press stops and sends
            cycle.reset(sentAt: out == .sent ? now : nil)
            Self.tele("action-press", ["n": 1, "result": out.rawValue, "via": via, "cycle": "other-recording", "locked": Self.locked])
            emit?("action", ["type": out.rawValue, "n": 1])
            return out
        }
        if recording, eos.heardSpeech { cycle.speech() }

        let list = resolvedSlots()
        let step = cycle.press(at: now, slots: list, shortcut: via == "shortcut")
        cancelSettle()
        slotGen += 1
        let gen = slotGen
        var out = Self.outcome(step.result)
        var landed: Int?
        for fx in step.effects {
            switch fx {
            case .drop:
                _ = end(discard: true, why: "next-slot", quiet: true)
            case .send:
                out = end(discard: false, why: "second-press")
            case .cancel:
                _ = end(discard: true, why: "second-press")
            case .none:
                cues.play(.failed)
            case .run:
                break // only from the settle timer
            case .select(let i):
                landed = i
                let s = list[i]
                if s.kind.isAgent {
                    let r = await listen(to: s, via: via, gen: gen)
                    if r == .failed {
                        if gen == slotGen { cycle.startFailed(at: Self.nowMs()) }
                        out = step.result == .flashlight ? .flashlight : .failed // the torch still goes back
                    }
                } else {
                    say(s.kind, number: i + 1)
                }
            }
        }
        if gen == slotGen { armSettle() }
        var d: [String: Any] = ["n": step.n, "result": out.rawValue, "locked": Self.locked, "appState": PushToTalkLink.appState(),
                                "via": via, "path": lastPath, "windowMs": Int(settings.windowMs), "cycle": String(describing: cycle.phase),
                                "slots": list.count]
        if let i = landed { d["slot"] = i + 1; d["kind"] = list[i].kind.rawValue }
        Self.tele("action-press", d)
        var e: [String: Any] = ["type": out.rawValue, "n": step.n]
        if let i = landed { e["slot"] = i + 1; e["kind"] = list[i].kind.rawValue; e["sid"] = list[i].sid ?? "" }
        emit?("action", e)
        return out
    }

    /// An agent slot starts listening. Mic starts are serialized: a press that comes while the
    /// previous slot's microphone is still starting waits for it (that start then ends at once,
    /// dropped), and is skipped itself when he has pressed on meanwhile.
    private func listen(to s: ActionSlot, via: String, gen: Int) async -> ActionOutcome {
        let prev = beginTask
        let t = Task { @MainActor [weak self] () -> ActionOutcome in
            _ = await prev?.value
            guard let self, gen == self.slotGen, let sid = s.sid else { return .ignored }
            return await self.begin(via: via, to: AgentEntity(id: sid, name: s.name ?? "", aliases: []),
                                    auto: ActionEndPolicy.autoEnd(via: via, setting: self.settings.autoSend))
        }
        beginTask = t
        return await t.value
    }

    /// An action slot is selected: its word, by ear. Nothing is recorded.
    private func say(_ kind: SlotKind, number: Int) {
        holdSessionForCue()
        if let clip = words.clip(kind), cues.once(clip, key: "action-word-\(kind.rawValue)", tag: "word") > 0 {
            cues.vibrate(1)
            Self.tele("action-word", ["kind": kind.rawValue, "how": "clip"])
        } else {
            cues.vibrate(min(number, 5)) // no clip yet: the slot's number, felt
            Self.tele("action-word", ["kind": kind.rawValue, "how": "buzz"])
            words.prefetch([kind])
        }
    }

    // MARK: settle (an action slot runs when no further press comes)

    private func armSettle() {
        guard let d = cycle.deadline else { return }
        // The intent has answered by then: ask iOS for the time until the action has run.
        let bg = UIApplication.shared.beginBackgroundTask(withName: "action-settle", expirationHandler: nil)
        settleBg = bg
        let w = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.settleWork = nil
                self.settle()
                self.endSettleTask()
            }
        }
        settleWork = w
        DispatchQueue.main.asyncAfter(deadline: .now() + max(0, d - Self.nowMs()) / 1000 + 0.02, execute: w)
    }

    private func cancelSettle() {
        settleWork?.cancel()
        settleWork = nil
        endSettleTask()
    }

    private func endSettleTask() {
        if settleBg != .invalid { UIApplication.shared.endBackgroundTask(settleBg) }
        settleBg = .invalid
    }

    private func settle() {
        let was = cycle.phase
        guard let step = cycle.tick(at: Self.nowMs()) else {
            if was != cycle.phase { releaseCueSession() } // the flashlight stays; a failed start is forgotten
            return
        }
        let list = resolvedSlots()
        for fx in step.effects {
            if case .run(let i) = fx, i < list.count { run(list[i].kind, slot: i + 1) }
        }
    }

    /// A Bluetooth button's "Repeat the last reply" with the page frozen (ButtonLink.swift): as
    /// the Repeat slot, for the button's talk target.
    func repeatForButton(sid: String?) {
        Self.tele("action-slot-run", ["kind": "repeat", "via": "button", "locked": Self.locked, "appState": PushToTalkLink.appState()])
        guard let sid, !sid.isEmpty else {
            cues.play(.failed)
            return
        }
        holdSessionForCue()
        cues.vibrate(1)
        let keep = cueSession
        cueSession = false // the reply speaker holds the session now and lets it go after
        reply.repeatLast(sid: sid, keepAlive: keep)
    }

    /// The selection settled on an action slot: do it, with its confirmation sound.
    private func run(_ kind: SlotKind, slot: Int) {
        Self.tele("action-slot-run", ["kind": kind.rawValue, "slot": slot, "locked": Self.locked, "appState": PushToTalkLink.appState()])
        emit?("action", ["type": "ran", "kind": kind.rawValue, "slot": slot])
        switch kind {
        case .stop: // every voice stops (as the start of a recording does); the sent sound confirms
            VoiceBarge.now(why: "action-stop")
            cues.play(.sent)
            releaseCueSession()
        case .repeat: // the current agent's last reply, again; the reply is the confirmation
            let cur = resolvedSlots().first { $0.kind == .current }
            guard let sid = cur?.sid ?? settings.sid ?? LockTalkSettings.targetSid, !sid.isEmpty else {
                cues.play(.failed)
                return releaseCueSession()
            }
            cues.vibrate(1)
            let keep = cueSession
            cueSession = false // the reply speaker holds the session now and lets it go after
            reply.repeatLast(sid: sid, keepAlive: keep)
        case .cancel: // a way out without waiting: a reply about to be said is dropped too
            reply.cancel(why: "cancel-slot")
            cues.play(.cancelled)
            releaseCueSession()
        default:
            break // agents and the flashlight never settle into a run
        }
    }

    // MARK: the audio session for a word or a cue with no recording (app away, nothing live)

    /// A press on an action slot from the background with nothing running: the word and the
    /// confirmation need an active session (as the recording path opens one).
    private func holdSessionForCue() {
        guard UIApplication.shared.applicationState != .active, !ActionOut.engineReady, !sessionHeld, !recording else { return }
        AudioSessionGuard.shared.configure(reason: "action slot")
        guard (try? SessionTrace.run("setActive(true)", who: "action.cue") { try AVAudioSession.sharedInstance().setActive(true) }) != nil else { return }
        sessionHeld = true
        cueSession = true
        NativeAudio.shared.systemActivatedSession()
    }

    private func releaseCueSession() {
        guard cueSession else { return }
        cueSession = false
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in // after the sound
            MainActor.assumeIsolated {
                guard let self, !self.cueSession, !self.reply.busy, !self.recording, self.cycle.phase == .idle else { return }
                self.releaseSession(why: "slot over")
            }
        }
    }
}
