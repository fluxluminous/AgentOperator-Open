// ActionSlotsPure.swift: the Action button's slots and its press cycle (pure, Foundation only;
// scripts/test-actionslots.sh compiles it with a test main on macOS). One small model for every
// one-button control: the Action button now; the Lock Screen control, the Apple Watch app and
// Bluetooth buttons can feed the same cycle later. The page's half is voice/web/actionslots.js
// (the same kinds, limits and defaults: the tests fail when the two differ).
//
// The cycle (repeated presses change the agent or do other things like the flashlight; the
// slots are chosen in settings):
//   presses BEFORE the user speaks choose; a press AFTER speech sends.
//   press 1                      -> slot 1: its name is said; an agent slot listens at once
//   press again, nothing said    -> the next slot (the open recording is dropped quietly),
//                                   wrapping after the last; with one slot only: cancel
//   agent slot, speech, press    -> stop and send (or it ends by itself: end of speech, cap)
//   agent slot, nothing said     -> cancelled by itself (the host's no-speech rule)
//   action slot                  -> runs when the selection settles (no press for settleMs)
//   flashlight slot              -> an app cannot switch the torch from the background, so the
//                                   press that lands on it answers "flashlight" and the Shortcut
//                                   toggles it at once. Passing over it (a further press within
//                                   settleMs) answers "flashlight" again: the torch goes back to
//                                   what it was, so only stopping on the slot changes it.
//   press within guardMs of a send -> ignored (a press racing an automatic send)

import Foundation

/// The slot kinds are the Action button's part of the one button catalogue
/// (ButtonActionsPure.swift, the same table as web/buttonactions.js): their order is the table's
/// "slots", their labels and words come from it.
enum SlotKind: String, CaseIterable {
    case current, agent, pin, lastSpoke, `operator` // agents: a press listens
    case flashlight, stop, `repeat`, cancel         // actions: run when the selection settles

    var isAgent: Bool { self == .current || self == .agent || self == .pin || self == .lastSpoke || self == .operator }

    /// Only the Shortcut can do it (from the intent's answer); skipped for every other trigger.
    var shortcutOnly: Bool { self == .flashlight }

    /// Settings and logs.
    var label: String { ButtonActions.slot(rawValue)?.label ?? rawValue }

    /// Said by the system voice when an action slot is selected (agents say their own name).
    var word: String { isAgent ? "" : ButtonActions.slot(rawValue)?.word ?? "" }
}

/// One slot, as the page sends it: resolved to a session where it is an agent (sid nil: that
/// agent has no session now; the cycle skips it).
struct ActionSlot: Equatable {
    var kind: SlotKind
    var n: Int?        // pin: 1-based
    var key: String?   // agent: its stable identity ("p:<persona>" or "d:<machine>:<folder>")
    var sid: String?
    var name: String?
    var voice: String?
    var speed: Double?

    init(_ kind: SlotKind, n: Int? = nil, key: String? = nil, sid: String? = nil, name: String? = nil, voice: String? = nil, speed: Double? = nil) {
        self.kind = kind; self.n = n; self.key = key; self.sid = sid; self.name = name; self.voice = voice; self.speed = speed
    }

    init?(plain d: [String: Any]) {
        guard let k = (d["kind"] as? String).flatMap(SlotKind.init(rawValue:)) else { return nil }
        kind = k
        if k == .pin {
            guard let v = (d["n"] as? NSNumber)?.intValue, (1...ActionSlots.maxPin).contains(v) else { return nil }
            n = v
        }
        if k == .agent {
            guard let v = d["key"] as? String, !v.isEmpty else { return nil }
            key = v
        }
        if k.isAgent {
            if let s = d["sid"] as? String, !s.isEmpty { sid = s }
            if let s = d["name"] as? String, !s.isEmpty { name = s }
            if let s = d["voice"] as? String, !s.isEmpty { voice = s }
            if let s = (d["speed"] as? NSNumber)?.doubleValue { speed = min(max(s, 0.5), 2) }
        }
    }

    var plain: [String: Any] {
        var d: [String: Any] = ["kind": kind.rawValue]
        if let n { d["n"] = n }
        if let key { d["key"] = key }
        if let sid { d["sid"] = sid }
        if let name { d["name"] = name }
        if let voice { d["voice"] = voice }
        if let speed { d["speed"] = speed }
        return d
    }

    /// The same choice twice in a list is one press wasted.
    var identity: String {
        switch kind {
        case .pin: return "pin:\(n ?? 0)"
        case .agent: return "agent:\(key ?? "")"
        default: return kind.rawValue
        }
    }

    /// What is said (or would be) when it is selected.
    var spoken: String { kind.isAgent ? (name ?? "") : kind.word }
}

enum ActionSlots {
    static let maxSlots = 6
    static let maxPin = 9
    static let defaults: [ActionSlot] = [ActionSlot(.current), ActionSlot(.pin, n: 1), ActionSlot(.flashlight)]

    /// The page's list, cleaned: known kinds, no duplicates, at most maxSlots. Missing or
    /// nothing usable in it: the defaults.
    static func parse(_ any: Any?) -> [ActionSlot] {
        guard let rows = any as? [[String: Any]] else { return defaults }
        var seen = Set<String>()
        var out: [ActionSlot] = []
        for r in rows {
            guard let s = ActionSlot(plain: r), seen.insert(s.identity).inserted else { continue }
            out.append(s)
            if out.count >= maxSlots { break }
        }
        return out.isEmpty ? defaults : out
    }

    /// At the press: the app's own facts are fresher than the page's last sync (the page may
    /// have been frozen for hours). "Current agent" follows the app's talk target, and a pinned
    /// slot the app's own pin list when it has one (a pin it does not have is no session).
    static func resolve(_ slots: [ActionSlot], current: (sid: String?, name: String?),
                        pins: [(sid: String, name: String, voice: String?, speed: Double?)]) -> [ActionSlot] {
        slots.map { s in
            var s = s
            if s.kind == .current, let sid = current.sid, !sid.isEmpty {
                if sid != s.sid { s.voice = nil; s.speed = nil }
                s.sid = sid
                s.name = current.name ?? s.name
            } else if s.kind == .pin, !pins.isEmpty, let n = s.n {
                if n <= pins.count {
                    let p = pins[n - 1]
                    s.sid = p.sid; s.name = p.name; s.voice = p.voice; s.speed = p.speed
                } else {
                    s.sid = nil
                }
            }
            return s
        }
    }

    /// The indexes a press can land on, in order: agent slots with a session, each session
    /// once; shortcut-only actions only when the Shortcut runs the press.
    static func usable(_ slots: [ActionSlot], shortcut: Bool) -> [Int] {
        var sids = Set<String>()
        var out: [Int] = []
        for (i, s) in slots.enumerated() {
            if s.kind.isAgent {
                guard let sid = s.sid, !sid.isEmpty, sids.insert(sid).inserted else { continue }
            } else if s.kind.shortcutOnly && !shortcut {
                continue
            }
            out.append(i)
        }
        return out
    }
}

/// What a press answers (the intent's result; the Shortcut acts on "flashlight" only).
enum SlotResult: String {
    case recording  // an agent slot is selected and listening
    case selected   // an action slot is selected; it runs when the selection settles
    case flashlight // the Shortcut toggles the torch now
    case sent, cancelled, ignored, failed
}

/// The cycle. Clock-free: every call takes `now` in ms. The host does the effects in order.
struct SlotCycle {
    enum Phase: Equatable {
        case idle
        case listening(Int) // agent slot i: recording, nothing said yet
        case spoke(Int)     // agent slot i: recording, speech heard
        case pending(Int)   // action slot i: runs at the deadline
        case lit(Int)       // flashlight slot i: toggled by this press; kept at the deadline
        case passed(Int)    // slot i could not start (mic refused): a press soon moves on
    }

    enum Effect: Equatable {
        case drop        // the open recording goes, quietly (the user moved on)
        case select(Int) // say slot i's name; an agent slot starts listening
        case send        // stop the recording and send it
        case cancel      // drop the open recording, with the cancel cue
        case run(Int)    // do action slot i now (with the confirmation sound)
        case none        // nothing usable to select: the failure cue
    }

    struct Step: Equatable {
        var result: SlotResult
        var effects: [Effect]
        var n: Int // the press number in this cycle (0: not a press)
    }

    var settleMs: Double = 1500
    var guardMs: Double = 1500
    private(set) var phase: Phase = .idle
    private(set) var deadline: Double? // when tick() has something to do
    private(set) var sentAt: Double?
    private(set) var presses = 0

    init(settleMs: Double = 1500, guardMs: Double = 1500) {
        self.settleMs = settleMs
        self.guardMs = guardMs
    }

    /// The slot the cycle is on now (nil: idle).
    var index: Int? {
        switch phase {
        case .idle: return nil
        case .listening(let i), .spoke(let i), .pending(let i), .lit(let i), .passed(let i): return i
        }
    }

    var recording: Bool {
        switch phase {
        case .listening, .spoke: return true
        default: return false
        }
    }

    /// One press. `shortcut`: the Shortcut runs this press (it can toggle the flashlight).
    mutating func press(at now: Double, slots: [ActionSlot], shortcut: Bool) -> Step {
        expire(at: now)
        let order = ActionSlots.usable(slots, shortcut: shortcut)
        switch phase {
        case .spoke:
            presses += 1
            let n = presses
            end(sent: true, at: now)
            return Step(result: .sent, effects: [.send], n: n)
        case .idle:
            if let s = sentAt, now >= s, now - s <= guardMs { return Step(result: .ignored, effects: [], n: 0) }
            presses = 1
            guard let first = order.first else { return Step(result: .failed, effects: [.none], n: 1) }
            return land(on: first, slots: slots, from: nil, effects: [], at: now)
        case .listening(let i), .pending(let i), .lit(let i), .passed(let i):
            presses += 1
            var fx: [Effect] = []
            if case .listening = phase { fx.append(.drop) }
            // The next usable slot after i, wrapping. The list may have changed under the cycle.
            let next = order.first(where: { $0 > i }) ?? order.first
            guard let next else {
                let wasRecording = recording
                let n = presses
                end(sent: false, at: now)
                return Step(result: wasRecording ? .cancelled : .failed, effects: wasRecording ? [.cancel] : [.none], n: n)
            }
            if next == i, case .listening = phase { // the only slot: a second press before speech cancels
                let n = presses
                end(sent: false, at: now)
                return Step(result: .cancelled, effects: [.cancel], n: n)
            }
            return land(on: next, slots: slots, from: phase, effects: fx, at: now)
        }
    }

    private mutating func land(on j: Int, slots: [ActionSlot], from: Phase?, effects: [Effect], at now: Double) -> Step {
        var undo = false // leaving the flashlight slot inside its settle time: toggle it back
        if case .lit = from { undo = true }
        let kind = slots[j].kind
        var fx = effects
        fx.append(.select(j))
        deadline = nil
        var result: SlotResult
        if kind.isAgent {
            phase = .listening(j)
            result = .recording
        } else if kind.shortcutOnly {
            if undo { // the only slot is the flashlight: every press simply toggles it
                phase = .lit(j)
                deadline = now + settleMs
                return Step(result: .flashlight, effects: [], n: presses)
            }
            phase = .lit(j)
            deadline = now + settleMs
            result = .flashlight
        } else {
            phase = .pending(j)
            deadline = now + settleMs
            result = .selected
        }
        if undo { result = .flashlight }
        return Step(result: result, effects: fx, n: presses)
    }

    /// The user has spoken on the open recording (the host's end-of-speech detector heard speech).
    mutating func speech() {
        if case .listening(let i) = phase { phase = .spoke(i) }
    }

    /// The host's timer at `deadline`: an action slot settles and runs; the flashlight stays.
    mutating func tick(at now: Double) -> Step? {
        guard let d = deadline, now >= d else { return nil }
        deadline = nil
        defer { phase = .idle; presses = 0 }
        if case .pending(let i) = phase { return Step(result: .selected, effects: [.run(i)], n: 0) }
        return nil
    }

    /// The recording ended without a press: end of speech or the cap (sent), nothing said or
    /// an error (not sent), or the separate Stop and Cancel intents.
    mutating func ended(sent: Bool, at now: Double) {
        guard recording else { return }
        end(sent: sent, at: now)
    }

    /// The agent slot just selected could not start listening. A press soon moves on to the
    /// next slot (the actions stay reachable); later, the cycle starts over.
    mutating func startFailed(at now: Double) {
        guard case .listening(let i) = phase else { return }
        phase = .passed(i)
        deadline = now + settleMs
    }

    /// Back to idle, whatever it was doing. sentAt: something was just sent another way (the
    /// guard against a racing press applies); nil: nothing to guard (a send was taken back).
    mutating func reset(sentAt: Double? = nil) {
        phase = .idle
        deadline = nil
        presses = 0
        self.sentAt = sentAt
    }

    private mutating func end(sent: Bool, at now: Double) {
        phase = .idle
        deadline = nil
        presses = 0
        sentAt = sent ? now : nil
    }

    /// A press that comes after the deadline, before the host's timer ran: the same as after it.
    /// An action whose timer was lost (the app was suspended) is not run late.
    private mutating func expire(at now: Double) {
        guard let d = deadline, now >= d else { return }
        deadline = nil
        phase = .idle
        presses = 0
    }
}
