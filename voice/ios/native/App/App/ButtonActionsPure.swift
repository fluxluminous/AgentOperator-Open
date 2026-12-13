// ButtonActionsPure.swift: ONE catalogue of what a hardware button can do (pure, Foundation
// only). The same table as voice/web/buttonactions.js, character for character between the
// triple quotes: web/tests/buttonactions.test.mjs and ios/scripts/test-buttonactions.sh fail when
// the two differ. Used by the Bluetooth buttons with the page frozen (ButtonLinkCore.swift: the
// defaults of a device the page has not mapped yet, which actions run natively) and by the
// Action button's slot kinds (ActionSlotsPure.swift: their labels and words).
//
// Each action: id (stored in the button map), label, group, press / hold (allowed on a Bluetooth
// button's press or hold), slot (the Action button slot kind, or null), slotLabel, agent, word,
// n (pinned agent number), hidden, dictation (acts on the dictation in progress, whoever started
// it), locked ("yes", "switch": needs lock screen talk (Apple Push to Talk), "no": needs the app open),
// note (plain words for the picker).

import Foundation

struct ButtonAction: Decodable, Equatable {
    let id: String
    let label: String
    let group: String
    let press: Bool
    let hold: Bool
    let slot: String?
    let slotLabel: String?
    let agent: Bool?
    let word: String?
    let n: Int?
    let hidden: Bool?
    let dictation: Bool?
    let shortcutOnly: Bool?
    let locked: String
    let note: String
}

/// A button's two actions (nil: nothing).
struct ButtonPair: Equatable {
    var press: String?
    var hold: String?
    var presses: [String: String?]? = nil // a side key's default counts (Left / Right: a double press skips a message)
}

enum ButtonActions {
    private struct Defaults: Decodable { let main: Pair; let others: [Pair]; let rest: Pair; let presses: [String: String?]? }
    private struct Pair: Decodable { let press: String?; let hold: String?; let presses: [String: String?]? }
    private struct Table: Decodable { let version: Int; let groups: [String]; let slots: [String]; let actions: [ButtonAction]; let defaults: Defaults }

    static let table = """
    {
      "version": 1,
      "groups": ["Talk", "This dictation", "Voice", "Who to talk to", "Hands-free and mic", "Other"],
      "slots": ["current", "agent", "pin", "lastSpoke", "operator", "flashlight", "stop", "repeat", "cancel"],
      "actions": [
        {"id": "none", "label": "Nothing", "group": "Other", "press": true, "hold": true, "slot": null, "locked": "yes", "note": ""},
        {"id": "talk", "label": "Hold to talk", "group": "Talk", "press": false, "hold": true, "slot": null, "locked": "switch",
         "note": "Locked: works once lock screen talk is on (Settings > Lock screen). Release sends; the reply is spoken."},
        {"id": "quiet", "label": "Hold to talk, send silently", "group": "Talk", "press": false, "hold": true, "slot": null, "locked": "switch",
         "note": "Locked: works once lock screen talk is on (Settings > Lock screen). The reply waits, not spoken."},
        {"id": "toggle", "label": "Tap to start, tap to send", "group": "Talk", "press": true, "hold": false, "slot": null, "locked": "switch",
         "note": "Locked: works once lock screen talk is on (Settings > Lock screen). A tap while anything is being dictated sends it."},
        {"id": "send", "label": "Send now, reply spoken", "group": "This dictation", "press": true, "hold": true, "slot": null, "dictation": true, "locked": "yes", "note": ""},
        {"id": "sendQuiet", "label": "Send silently (reply waits)", "group": "This dictation", "press": true, "hold": true, "slot": null, "dictation": true, "locked": "yes", "note": ""},
        {"id": "cancel", "label": "Cancel this dictation", "group": "This dictation", "press": true, "hold": true, "slot": "cancel", "slotLabel": "Cancel", "word": "Cancel", "dictation": true, "locked": "yes", "note": ""},
        {"id": "text", "label": "Move what I said to the text field", "group": "This dictation", "press": true, "hold": true, "slot": null, "dictation": true, "locked": "no",
         "note": "Needs the app open: the words go into its text field. A recording the Action button or the lock screen started cannot move there."},
        {"id": "stop", "label": "Stop the agent speaking", "group": "Voice", "press": true, "hold": true, "slot": "stop", "slotLabel": "Stop speaking", "word": "Stop", "locked": "yes", "note": ""},
        {"id": "repeat", "label": "Repeat the last reply", "group": "Voice", "press": true, "hold": true, "slot": "repeat", "slotLabel": "Repeat last reply", "word": "Repeat", "locked": "yes",
         "note": "Locked: needs the Mac reachable (the reply is fetched)."},
        {"id": "playPrev", "label": "Go back: the previous sentence or message", "group": "Voice", "press": true, "hold": true, "slot": null, "locked": "yes",
         "note": "While a reply speaks: one sentence back (the one before the sentence being said). Otherwise the play bar's back button."},
        {"id": "playNext", "label": "Skip forward: the next sentence or message", "group": "Voice", "press": true, "hold": true, "slot": null, "locked": "yes",
         "note": "While a reply speaks: the next sentence (past the last one the reply ends). Otherwise the play bar's skip button."},
        {"id": "msgPrev", "label": "Previous message", "group": "Voice", "press": true, "hold": true, "slot": null, "locked": "yes",
         "note": "The message before the one speaking (or the one last spoken), from its start; with none before it, this one from its start. Never by sentence."},
        {"id": "msgNext", "label": "Next message", "group": "Voice", "press": true, "hold": true, "slot": null, "locked": "yes",
         "note": "The next message: a later reply waiting, else the one after the one speaking (or the one last spoken). Never by sentence."},
        {"id": "speedUp", "label": "Faster while it speaks (0.5x a step)", "group": "Voice", "press": true, "hold": true, "slot": null, "locked": "yes",
         "note": "While a reply speaks: 0.5x faster, for the rest of that reply. Held: another step every 0.8 s. Nothing speaking: nothing."},
        {"id": "speedDown", "label": "Slower while it speaks (0.5x a step)", "group": "Voice", "press": true, "hold": true, "slot": null, "locked": "yes",
         "note": "While a reply speaks: 0.5x slower, for the rest of that reply. Held: another step every 0.8 s. Nothing speaking: nothing."},
        {"id": "current", "label": "Current agent", "group": "Who to talk to", "press": false, "hold": false, "slot": "current", "slotLabel": "Current agent", "agent": true, "locked": "yes", "note": ""},
        {"id": "pin1", "label": "Talk to pinned agent 1", "group": "Who to talk to", "press": true, "hold": true, "slot": "pin", "slotLabel": "Pinned agent", "agent": true, "n": 1, "locked": "yes", "note": ""},
        {"id": "pin2", "label": "Talk to pinned agent 2", "group": "Who to talk to", "press": true, "hold": true, "slot": "pin", "slotLabel": "Pinned agent", "agent": true, "n": 2, "locked": "yes", "note": ""},
        {"id": "pin3", "label": "Talk to pinned agent 3", "group": "Who to talk to", "press": true, "hold": true, "slot": "pin", "slotLabel": "Pinned agent", "agent": true, "n": 3, "locked": "yes", "note": ""},
        {"id": "pin4", "label": "Talk to pinned agent 4", "group": "Who to talk to", "press": true, "hold": true, "slot": "pin", "slotLabel": "Pinned agent", "agent": true, "n": 4, "hidden": true, "locked": "yes", "note": ""},
        {"id": "pin5", "label": "Talk to pinned agent 5", "group": "Who to talk to", "press": true, "hold": true, "slot": "pin", "slotLabel": "Pinned agent", "agent": true, "n": 5, "hidden": true, "locked": "yes", "note": ""},
        {"id": "pin6", "label": "Talk to pinned agent 6", "group": "Who to talk to", "press": true, "hold": true, "slot": "pin", "slotLabel": "Pinned agent", "agent": true, "n": 6, "hidden": true, "locked": "yes", "note": ""},
        {"id": "pin7", "label": "Talk to pinned agent 7", "group": "Who to talk to", "press": true, "hold": true, "slot": "pin", "slotLabel": "Pinned agent", "agent": true, "n": 7, "hidden": true, "locked": "yes", "note": ""},
        {"id": "pin8", "label": "Talk to pinned agent 8", "group": "Who to talk to", "press": true, "hold": true, "slot": "pin", "slotLabel": "Pinned agent", "agent": true, "n": 8, "hidden": true, "locked": "yes", "note": ""},
        {"id": "pin9", "label": "Talk to pinned agent 9", "group": "Who to talk to", "press": true, "hold": true, "slot": "pin", "slotLabel": "Pinned agent", "agent": true, "n": 9, "hidden": true, "locked": "yes", "note": ""},
        {"id": "operator", "label": "Talk to the operator", "group": "Who to talk to", "press": true, "hold": true, "slot": "operator", "slotLabel": "Operator", "agent": true, "locked": "yes",
         "note": "Locked: uses the operator the app last saw; open the app once if it was never there."},
        {"id": "lastSpoke", "label": "Talk to the agent that last spoke", "group": "Who to talk to", "press": true, "hold": true, "slot": "lastSpoke", "slotLabel": "Last agent that spoke to me", "agent": true, "locked": "yes",
         "note": "Locked: the last agent the app heard while it was open."},
        {"id": "agent", "label": "Agent", "group": "Who to talk to", "press": false, "hold": false, "slot": "agent", "slotLabel": "Agent", "agent": true, "locked": "yes", "note": ""},
        {"id": "next", "label": "Next pinned agent", "group": "Who to talk to", "press": true, "hold": true, "slot": null, "locked": "yes", "note": ""},
        {"id": "prev", "label": "Previous pinned agent", "group": "Who to talk to", "press": true, "hold": true, "slot": null, "locked": "yes", "note": ""},
        {"id": "swap", "label": "Swap to the previous agent", "group": "Who to talk to", "press": true, "hold": true, "slot": null, "locked": "yes",
         "note": "Goes to the agent you talked to before this one; again goes back. Talking to means you sent it a message or picked it."},
        {"id": "handsfree", "label": "Hands-free on or off", "group": "Hands-free and mic", "press": true, "hold": true, "slot": null, "locked": "no",
         "note": "Needs the app open: hands-free runs inside the app, which iOS pauses while the phone is locked."},
        {"id": "micoff", "label": "Mute or unmute", "group": "Hands-free and mic", "press": true, "hold": true, "slot": null, "locked": "no",
         "note": "Needs the app open: mute turns the mic and the voice off together (the same as holding the mute button)."},
        {"id": "stopTask", "label": "Stop the agent's task", "group": "Voice", "press": true, "hold": true, "slot": null, "locked": "no",
         "note": "Needs the app open. Stops the turn the talk target is working on (one Escape, as at its keyboard); a question it asks is left alone."},
        {"id": "rapidFire", "label": "Lightning round: enter, or exit when in one", "group": "Who to talk to", "press": true, "hold": true, "slot": null, "locked": "no",
         "note": "Needs the app open: Lightning round runs inside the app. With the phone locked nobody is moved. In a round a triple press always exits it."},
        {"id": "nextUrgent", "label": "Next most urgent agent", "group": "Who to talk to", "press": true, "hold": true, "slot": null, "locked": "no",
         "note": "Needs the app open: goes to the agent first in Lightning round's order (on or off), past the one on screen; again: the next one. Nobody waiting: nothing."},
        {"id": "agentNext", "label": "Next agent", "group": "Who to talk to", "press": true, "hold": true, "slot": null, "locked": "no",
         "note": "Needs the app open. Lightning round on: its next agent. Off: the next agent down the side list, in its order (none past the last). On Left or Right, a reply speaking skips a sentence instead."},
        {"id": "agentPrev", "label": "Previous agent", "group": "Who to talk to", "press": true, "hold": true, "slot": null, "locked": "no",
         "note": "Needs the app open. Lightning round on: the agent you were with before. Off: the agent above in the side list, in its order (none before the first). On Left or Right, a reply speaking skips a sentence instead."},
        {"id": "flashlight", "label": "Flashlight", "group": "Other", "press": false, "hold": false, "slot": "flashlight", "slotLabel": "Flashlight", "word": "Flashlight", "shortcutOnly": true, "locked": "no",
         "note": "Action button only, through the Agent Operator Shortcut: iOS lets no app switch the torch from the background. Not in a pocket (iOS ignores it when covered)."}
      ],
      "defaults": {
        "main": {"press": null, "hold": "talk"},
        "others": [{"press": "playPrev", "hold": "speedDown", "presses": {"2": "msgPrev"}}, {"press": "playNext", "hold": "speedUp", "presses": {"2": "msgNext"}}],
        "rest": {"press": null, "hold": null},
        "presses": {"2": "pin1"}
      }
    }
    """

    private static let parsed: Table? = try? JSONDecoder().decode(Table.self, from: Data(table.utf8))

    /// Every action, in the table's order (empty only if the table were broken: the tests fail first).
    static var all: [ButtonAction] { parsed?.actions ?? [] }
    static var slotOrder: [String] { parsed?.slots ?? [] }

    static func action(_ id: String?) -> ButtonAction? {
        let k = (id?.isEmpty == false) ? id! : "none"
        return all.first { $0.id == k }
    }

    /// Allowed on a Bluetooth button's "press" or "hold".
    static func allowed(_ id: String?, _ place: String) -> Bool {
        guard let a = action(id), a.id != "none" else { return false }
        return place == "press" ? a.press : place == "hold" ? a.hold : false
    }

    /// Hold actions that record from the down.
    static let talkIds: Set<String> = ["talk", "quiet"]

    /// The defaults of a device, by its buttons in profile order: the main button holds to talk,
    /// the next two get a press (Cancel this dictation, then Send silently), the rest nothing.
    /// main nil: the first button is the main one.
    static func defaults(keys: [String], main: String?) -> [String: ButtonPair] {
        guard let d = parsed?.defaults else { return [:] }
        let m = main.flatMap { keys.contains($0) ? $0 : nil } ?? keys.first
        var out: [String: ButtonPair] = [:]
        var i = 0
        for k in keys {
            let p: Pair
            if k == m { p = d.main } else { p = i < d.others.count ? d.others[i] : d.rest; i += 1 }
            out[k] = ButtonPair(press: p.press, hold: p.hold, presses: p.presses)
        }
        return out
    }

    // Press counts on a talk button (the owner, 2026-11-19; buttonactions.js defaultPress, pressFor):
    // n >= 2 presses pick pinned agent n - 1 (since 2026-11-19 evening; before, a double press
    // swapped to the previous agent, and maps saved then keep that, written out), unless
    // the button's map says otherwise (its "presses": {"2": id, ...}; null is Nothing; an id may be
    // "agent:<session id>").

    /// The default action of n quick presses (nil: nothing). role "talk" (a button whose hold
    /// talks) or "side" (any other: every count from 2 up is Nothing until he sets it, 2026-11-19).
    static func defaultPress(_ n: Int, role: String = "talk") -> String? {
        guard role == "talk" else { return nil }
        if let d = parsed?.defaults.presses, let v = d[String(n)] { return v }
        return n >= 3 && n - 1 <= 9 ? "pin\(n - 1)" : nil
    }

    /// May this go on a press count? A press action, one agent ("agent:<sid>"), or nil (Nothing).
    static func okPress(_ id: String?) -> Bool {
        guard let id else { return true }
        if id.hasPrefix("agent:") {
            let sid = id.dropFirst(6)
            return !sid.isEmpty && sid.count <= 80 && sid.allSatisfy { $0.isLetter || $0.isNumber || "_.:-".contains($0) }
        }
        return allowed(id, "press")
    }

    /// What n quick presses do, given the button's map ("presses" as the page stores it).
    static func pressFor(_ presses: [String: Any]?, _ n: Int, role: String = "talk") -> String? {
        guard let p = presses, p.keys.contains(String(n)) else { return defaultPress(n, role: role) }
        let v = p[String(n)] as? String
        return okPress(v) ? v : nil
    }

    /// The Action button slot kind's words: (label, word said when selected, listens, Shortcut only).
    static func slot(_ kind: String) -> (label: String, word: String, agent: Bool, shortcutOnly: Bool)? {
        guard let a = all.first(where: { $0.slot == kind }) else { return nil }
        return (a.slotLabel ?? a.label, a.word ?? "", a.agent ?? false, a.shortcutOnly ?? false)
    }

    /// One line, compared with buttonactions.js parityLine() by the tests.
    static func parityLine() -> String {
        let acts = all.map { "\($0.id)|\($0.press)|\($0.hold)|\($0.slot ?? "")|\($0.locked)" }.joined(separator: ";")
        func d(_ keys: [String], _ main: String?) -> String {
            let x = defaults(keys: keys, main: main)
            return keys.map { "\($0)=\(x[$0]?.press ?? "-")/\(x[$0]?.hold ?? "-")" }.joined(separator: ",")
        }
        let presses = [2, 3, 4, 10, 11].map { "\($0)=\(defaultPress($0) ?? "-")" }.joined(separator: ",")
        let side = [2, 3].map { "\($0)=\(defaultPress($0, role: "side") ?? "-")" }.joined(separator: ",")
        return "PARITY actions=\(acts) one=\(d(["ptt"], "ptt")) four=\(d(["a", "ptt", "b", "c"], "ptt")) presses=\(presses) side=\(side)"
    }
}
