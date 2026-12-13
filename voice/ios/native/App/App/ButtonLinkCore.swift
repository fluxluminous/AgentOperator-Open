// ButtonLinkCore.swift: the Bluetooth talk button link's logic, plain Foundation (no
// CoreBluetooth, UIKit or Capacitor), so it is unit tested on a Mac against a scripted fake
// button (ios/scripts/test-buttonlink.sh). ButtonLink.swift adds the plugin, Apple Push to Talk,
// the page and the failure cue.
//
//  - ButtonStore: the buttons the owner chose on this phone ([the owner's words, omitted], then Allow in the
//    on-phone dialog), each with a learned profile when it has one, and the page's button map.
//    Kept apart from the lab's agent write allow list: agents get no rights from it.
//  - ButtonRunner: a button going down or up, plus where things stand (page awake, lock screen
//    talk switch), becomes effects: hand it to the page, begin or end a Push to Talk
//    transmission, stop speaking, cancel, or a failure cue (a press never fails silently).
//  - ButtonLinkEngine: rides the Bluetooth lab's radio (BLETransport, one CBCentralManager) as the
//    lab engine's peer. Connects to his buttons, discovers, subscribes to the profile's
//    characteristic, decodes notifications (ButtonDecoder), reconnects when a button comes back
//    (a pending connect, re-armed on every disconnect), runs "Learn a button", and suggests
//    devices that look like buttons without ever connecting to them.
//  - FakeButtonRadio: a scripted radio with a button like the expected Pryme BT-PTT-Z-SMART
//    ("PTT-M...", FFE0/FFE1, 01 press, 00 release) and an unknown button for learn mode.

import Foundation

// MARK: - his buttons and the map

struct ButtonDevice: Codable, Equatable {
    var id: String
    var name: String
    /// Its own profile (learned, or a built-in one he corrected by learning). nil: the built-in
    /// profile matched by name.
    var profile: ButtonProfile?
    var added: String
}

final class ButtonStore {
    static let key = "button_devices"
    static let mapKey = "button_map"
    private let prefs: BLEPrefs
    private(set) var devices: [ButtonDevice] = []

    init(prefs: BLEPrefs) {
        self.prefs = prefs
        if let d = prefs.data(Self.key), let v = try? JSONDecoder().decode([ButtonDevice].self, from: d) { devices = v }
    }

    func get(_ id: String) -> ButtonDevice? { devices.first { $0.id.caseInsensitiveCompare(id) == .orderedSame } }

    func put(_ d: ButtonDevice) {
        if let i = devices.firstIndex(where: { $0.id == d.id }) { devices[i] = d } else { devices.append(d) }
        prefs.setData(try? JSONEncoder().encode(devices), Self.key)
    }

    @discardableResult
    func remove(_ id: String) -> Bool {
        let n = devices.count
        devices.removeAll { $0.id.caseInsensitiveCompare(id) == .orderedSame }
        prefs.setData(try? JSONEncoder().encode(devices), Self.key)
        return n != devices.count
    }

    static let pinsKey = "button_pins"
    static let selectionKey = "button_selection"
    static let recentKey = "button_recent"
    static let agentsKey = "button_agents"
    static let recentMax = 8

    /// The agents he has been talking to, newest first (the page's recentagents.js; a selection
    /// by the button goes first too): "Swap to the previous agent" with the page frozen.
    var recent: [ButtonPin] {
        get { prefs.data(Self.recentKey).flatMap { try? JSONDecoder().decode([ButtonPin].self, from: $0) } ?? [] }
        set { prefs.setData(try? JSONEncoder().encode(Array(newValue.prefix(Self.recentMax))), Self.recentKey) }
    }

    /// Agents a press count names ("agent:<sid>"), with their names and voices (the page's copy).
    var agents: [ButtonPin] {
        get { prefs.data(Self.agentsKey).flatMap { try? JSONDecoder().decode([ButtonPin].self, from: $0) } ?? [] }
        set { prefs.setData(try? JSONEncoder().encode(newValue), Self.agentsKey) }
    }

    /// He chose this agent now (a button selection): it goes first.
    func touchRecent(_ p: ButtonPin) {
        recent = [p] + recent.filter { $0.sid != p.sid }
    }

    /// Where a swap goes from `current`: the newest agent he talked to that is not the current one.
    func swapTarget(current: String?) -> ButtonPin? {
        recent.first { $0.sid != current }
    }

    /// The pinned agents in his order (the page sends them; kept for a frozen page and a relaunch).
    var pins: [ButtonPin] {
        get { prefs.data(Self.pinsKey).flatMap { try? JSONDecoder().decode([ButtonPin].self, from: $0) } ?? [] }
        set { prefs.setData(try? JSONEncoder().encode(newValue), Self.pinsKey) }
    }

    /// The last selection by the button: {sid, name, index, at (ms)}; the page applies it when it wakes.
    var selection: [String: Any]? {
        get { prefs.data(Self.selectionKey).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } }
        set { prefs.setData(newValue.flatMap { try? JSONSerialization.data(withJSONObject: $0) }, Self.selectionKey) }
    }

    /// The button's talk target is the selected pin: the page's copy of where a talk goes follows it.
    func selectTarget(_ p: ButtonPin, index: Int, at: Double) {
        var m = mapState
        var to = (m["talkTo"] as? [String: Any]) ?? [:]
        to["sid"] = p.sid
        to["name"] = p.name
        to["picked"] = true
        m["talkTo"] = to
        mapState = m
        selection = ["sid": p.sid, "name": p.name, "index": index, "at": at]
    }

    static let parkedKey = "button_parked"
    static let parkedMax = 8
    static let parkedMaxAgeMs: Double = 2 * 3600 * 1000 // an evening's switching, not yesterday's replies

    /// Replies a switch of agents set aside away from the page, with their place (rule F): one
    /// per agent, newest first. Switching back and a single press resumes it from there.
    var parked: [ReplyRecord] {
        get { prefs.data(Self.parkedKey).flatMap { try? JSONDecoder().decode([ReplyRecord].self, from: $0) } ?? [] }
        set { prefs.setData(try? JSONEncoder().encode(Array(newValue.prefix(Self.parkedMax))), Self.parkedKey) }
    }

    func park(_ r: ReplyRecord) { parked = [r] + parked.filter { $0.sid != r.sid } }

    /// This agent's parked reply, if one is set aside and not too old.
    func parked(for sid: String?, now: Double = Date().timeIntervalSince1970 * 1000) -> ReplyRecord? {
        guard let sid, !sid.isEmpty else { return nil }
        return parked.first { $0.sid == sid && now - $0.at < Self.parkedMaxAgeMs }
    }

    /// Taken back (resumed, or the page has it now).
    @discardableResult
    func unpark(_ sid: String) -> ReplyRecord? {
        let r = parked.first { $0.sid == sid }
        if r != nil { parked = parked.filter { $0.sid != sid } }
        return r
    }

    /// The page's latest message when it last pushed its map (rule A; at: when it came), or nil.
    /// (Until 2026-11-30 the reply on top of its screen.)
    var top: ReplyRecord? { ReplyRecord(page: mapState["top"] as? [String: Any], at: (mapState["topAt"] as? NSNumber)?.doubleValue ?? 0) }

    /// The page's last word on its session's latest message, with a top or without one (setMap
    /// topSid, stamped as it came; 2026-12-03). nil: an older page, or none yet.
    var judged: PageJudged? {
        guard let sid = mapState["judgedSid"] as? String, !sid.isEmpty,
              let at = (mapState["judgedAt"] as? NSNumber)?.doubleValue else { return nil }
        return PageJudged(sid: sid, at: at)
    }

    static let sentKey = "button_sent"
    static let sentMax = 40

    /// His newest message per session sent by this app itself (Push to Talk's outbox: a button,
    /// the Action button, Siri, the lock screen, hands-free away), ms on this phone's clock. Kept
    /// across a relaunch, as the page's top is (OldReplies).
    var sentMarks: [String: Double] {
        get { prefs.data(Self.sentKey).flatMap { try? JSONDecoder().decode([String: Double].self, from: $0) } ?? [:] }
        set {
            let keep = newValue.sorted { $0.value > $1.value }.prefix(Self.sentMax)
            prefs.setData(try? JSONEncoder().encode(Dictionary(uniqueKeysWithValues: keep.map { ($0.key, $0.value) })), Self.sentKey)
        }
    }

    func noteSent(_ sid: String, at: Double) {
        guard !sid.isEmpty else { return }
        var m = sentMarks
        m[sid] = max(m[sid] ?? 0, at)
        sentMarks = m
    }

    /// The page's map (buttonmap.js shape) and where a talk goes: {map, talkTo: {mode, sid, name}}.
    var mapState: [String: Any] {
        get { prefs.data(Self.mapKey).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:] }
        set { prefs.setData(try? JSONSerialization.data(withJSONObject: newValue), Self.mapKey) }
    }
}

/// A reply the app keeps to say away from the page: the page's latest message (setMap top,
/// rule A), the newest reply the app itself got away (heard), or one a switch of agents set
/// aside with its place (parked, rule F). Lines are the reply's sentences with their indices
/// (the page's texts: index = position).
struct ReplyRecord: Codable, Equatable {
    struct Line: Codable, Equatable { var index: Int; var text: String }
    var sid: String
    var turn: String
    var lines: [Line]
    var from: Int = 0 // the sentence index to start at
    var voice: String?
    var speed: Double?
    var name: String?
    var at: Double = 0 // ms, when it was recorded
    /// The page's latest message only: where its newest reply starts (the run before it is
    /// unheard replies said first, in order).
    var latestFrom: Int?

    init(sid: String, turn: String, lines: [Line], from: Int = 0, voice: String? = nil, speed: Double? = nil, name: String? = nil, at: Double = 0) {
        self.sid = sid; self.turn = turn; self.lines = lines; self.from = from
        self.voice = voice; self.speed = speed; self.name = name; self.at = at
    }

    /// The page's {sid, turn_id, texts: [sentence], voice?, speed?, name?}; nil when it lacks a
    /// session, a turn or any words (feature detected: an older page sends none).
    init?(page o: [String: Any]?, at: Double = 0) {
        guard let o, let sid = o["sid"] as? String, !sid.isEmpty,
              let turn = (o["turn_id"] as? String) ?? (o["turn"] as? String), !turn.isEmpty else { return nil }
        let texts = (o["texts"] as? [Any] ?? []).map { ($0 as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }
        let lines = texts.enumerated().compactMap { $0.element.isEmpty ? nil : Line(index: $0.offset, text: $0.element) }
        guard !lines.isEmpty else { return nil }
        self.init(sid: sid, turn: turn, lines: lines, voice: (o["voice"] as? String).flatMap { $0.isEmpty ? nil : $0 },
                  speed: (o["speed"] as? NSNumber)?.doubleValue, name: (o["name"] as? String).flatMap { $0.isEmpty ? nil : $0 }, at: at)
        if let f = (o["latest_from"] as? NSNumber)?.intValue, f > 0, f <= (lines.last?.index ?? 0) { latestFrom = f }
    }

    /// What is said: the lines from `from` on, in index order.
    var toSay: [Line] { lines.filter { $0.index >= from }.sorted { $0.index < $1.index } }

    /// The same words (said before?): the turn, the lines.
    var sameKey: String { "\(sid)|\(turn)|\(lines.count)|\(lines.first?.text ?? "")" }

    /// Rule A since 2026-11-30 (the owner: [the owner's words, omitted]):
    /// what a single press away says with nothing speaking or paused. page: the page's latest
    /// message (setMap top, at: when the page sent it); heard: the newest reply this app itself
    /// got away (BgVoice said it, a reply pushed to the locked phone; at: when). The app's own
    /// wins when it came after the page's word and is of the same session (the page's, else the
    /// current one). The page's: the first press says its whole run (unheard replies in order,
    /// ending on the newest), a press after that (saidBefore: these words were said already)
    /// only the newest reply. nil: nothing to say (the thud).
    /// Since 2026-12-01 (the owner: [the owner's words, omitted]
    /// ): with a current session known, a record of any other session is dropped first,
    /// so a press says only the latest reply of the session he switched to (nil: the thud).
    /// Since 2026-12-03 (the owner: [the owner's words, omitted]
    /// ), the page's readstate.js mayPlayGeneral away from
    /// the page (OldReplies.fresh): a record from before his newest message to its session is
    /// old and never said. judged: the page's last word on a session's latest message, with or
    /// without a top (an app's own reply heard before it is not newer than the page's word, so
    /// a page that says "nothing new" wins over it). sent: his messages sent by this app per
    /// session (the page frozen), on this phone's clock.
    static func latest(page: ReplyRecord?, heard: ReplyRecord?, current: String?, saidBefore: Bool,
                       judged: PageJudged? = nil, sent: [String: Double] = [:]) -> ReplyRecord? {
        let mine = { (r: ReplyRecord?) -> ReplyRecord? in
            guard let r, let c = current, !c.isEmpty else { return r }
            return r.sid == c ? r : nil
        }
        let fresh = { (r: ReplyRecord?) -> ReplyRecord? in r.flatMap { OldReplies.fresh(at: $0.at, sentAt: sent[$0.sid]) ? $0 : nil } }
        let page = fresh(mine(page)), heard = fresh(mine(heard))
        // When the page last spoke about the heard reply's session: its top's time, else its word
        // without a top for that session (judged), else never.
        let pageAt = { (h: ReplyRecord) -> Double? in
            if let p = page, p.sid == h.sid { return p.at }
            if let j = judged, j.sid == h.sid { return j.at }
            return page?.at
        }
        if let h = heard, h.sid == (page?.sid ?? current ?? h.sid), pageAt(h).map({ h.at > $0 }) ?? true { return h }
        guard var p = page else { return nil }
        if saidBefore, let f = p.latestFrom { p.from = f }
        return p
    }
}

/// The page's last word on its session's latest message (setMap topSid, stamped as it came).
struct PageJudged: Equatable {
    var sid: String
    var at: Double
}

/// Old replies away from the page (the owner, 2026-12-03): [the owner's words, omitted]
/// The page's readstate.js
/// mayPlayGeneral, for what the app keeps itself (ReplyRecord.latest). A reply's own play button,
/// "repeat that" and Previous/Next are his asks and never come through here. The one exception
/// of the page (a reply that came while he was recording, nothing of it heard, said after his
/// message led by "From earlier:") is the page's alone: the app never keeps such a reply (a record
/// here is the page's latest message, which never includes it, or one the app itself began saying).
enum OldReplies {
    /// May a kept reply recorded at `at` (ms) be said by a general control? sentAt: his newest
    /// message to its session sent by this app (nil or 0: none). Same clock (this phone's).
    static func fresh(at: Double, sentAt: Double?) -> Bool {
        guard let s = sentAt, s > 0 else { return true }
        return at > s
    }
}

/// A single tap of a talk button away from the page, at its run's end (2026-12-03, loop L-114:
/// "a single tap pauses a song or movie ... never plays"). In order:
///  1. a reply of ours was speaking at the first down: it was paused there and stays paused;
///  2. a reply of ours paused, and still allowed to go on (not older than a message he sent since:
///     NowPlayingModel.oldReply ends it first, so it shows as nothing here): resume it;
///  3. another app's media playing (music, a podcast, a video) and the switch on: pause it (never
///     start it again, never touch a call);
///  4. the latest message to say (rule A, ReplyRecord.latest): say it;
///  5. nothing: the thud.
enum SingleTap {
    enum Act: Equatable { case keepPaused, resume, pauseOtherMedia, playLatest, nothing }
    static func decide(speech: ButtonSpeech, otherMedia: Bool, pauseOthersOn: Bool, latestReady: Bool) -> Act {
        switch speech {
        case .playing: return .keepPaused
        case .paused: return .resume
        case .none:
            if otherMedia && pauseOthersOn { return .pauseOtherMedia }
            return latestReady ? .playLatest : .nothing
        }
    }
}

/// A switch of session clears the pause place (the owner, 2026-12-01). moved(to:) is true when the
/// current session is known and differs from the one seen before (the first one seen is not a
/// switch; an unknown one changes nothing).
struct SwitchWatch: Equatable {
    var last: String?
    mutating func moved(to sid: String?) -> Bool {
        guard let sid, !sid.isEmpty else { return false }
        defer { last = sid }
        return last != nil && last != sid
    }
}

struct ButtonSlots: Equatable, ButtonSlotsLike {
    var press: String?
    var hold: String?
    /// A talk button's press counts that are not the default (the page's "presses"): n -> action
    /// id or "agent:<sid>"; "none" is Nothing. ButtonActions.defaultPress for the rest.
    var counts: [Int: String] = [:]

    /// What n quick presses do (nil: nothing).
    func pressAction(_ n: Int) -> String? {
        if let v = counts[n] { return v == "none" ? nil : v }
        return ButtonActions.defaultPress(n, role: hold.map(ButtonRunner.talkActions.contains) == true ? "talk" : "side")
    }

    /// What n presses of a side key do (n 1: its press; 2 and up: its counts, default Nothing).
    func sideCount(_ n: Int) -> String? { n == 1 ? press : pressAction(n) }

    /// The page's "presses" object, read: counts 2 to 10, each an allowed action, an agent or null.
    static func counts(_ raw: Any?) -> [Int: String] {
        guard let d = raw as? [String: Any] else { return [:] }
        var out: [Int: String] = [:]
        for (k, v) in d {
            guard let n = Int(k), n >= 2, n <= 10 else { continue }
            if v is NSNull { out[n] = "none"; continue }
            if let a = v as? String, ButtonActions.okPress(a) { out[n] = a }
        }
        return out
    }
}

enum ButtonMapRead {
    /// A button's two slots from the page's map. A device the page has not mapped yet gets the
    /// catalogue's defaults (ButtonActionsPure.swift, the same as buttonmap.js defaultButtons):
    /// the main button holds to talk, the second's press cancels, the third's sends silently.
    /// keys: the device's buttons in profile order; main: the main one (nil: the first).
    /// An action the catalogue does not allow there is nothing.
    static func slots(_ map: [String: Any]?, device: String, key: String, keys: [String], main: String?) -> ButtonSlots {
        let dev = (map?["devices"] as? [String: Any])?[device] as? [String: Any]
        guard let buttons = dev?["buttons"] as? [String: Any] else {
            let d = ButtonActions.defaults(keys: keys.contains(key) ? keys : keys + [key], main: main)[key]
            let counts = (d?.presses ?? [:]).mapValues { (v: String?) -> Any in v.map { $0 as Any } ?? NSNull() }
            return ButtonSlots(press: d?.press, hold: d?.hold, counts: ButtonSlots.counts(counts))
        }
        guard let b = buttons[key] as? [String: Any] else { return ButtonSlots(press: nil, hold: nil) }
        let p = b["press"] as? String, h = b["hold"] as? String
        return ButtonSlots(press: ButtonActions.allowed(p, "press") ? p : nil, hold: ButtonActions.allowed(h, "hold") ? h : nil,
                           counts: ButtonSlots.counts(b["presses"]))
    }
}

// MARK: - press and hold to effects

/// What the app does about a button now.
enum ButtonEffect: Equatable {
    case toPage(down: Bool)        // the page's own press/hold rule acts (buttonmap.js)
    case pageLinkLost              // the page: every button is up (its talk ends, words kept)
    case pageAction(String)        // the page runs this action now (it is awake)
    case begin(quiet: Bool)        // an Apple Push to Talk transmission begins (quiet: confirm only)
    case end(drop: Bool)           // it ends; drop: a quick press, nothing is sent
    case stopSpeaking              // the reply stops (native playback, the page's queue)
    case cancel                    // the recording in flight is discarded, whoever started it (NativeDictation)
    case send(quiet: Bool)         // the recording in flight ends and goes, whoever started it; quiet: the reply waits unspoken
    case selectRole(String)        // "operator" or "lastSpoke" (the page's copy) is the target now, its name said
    case repeatReply               // the target's last reply, said again (fetched from the bridge)
    case fail(String)              // nothing could act: the failure cue, and why
    case preview(Int)              // the capture beginning now goes to pinned agent i (if it is a hold)
    case select(Int, say: Bool)    // pinned agent i is the button's target now; say: its name, by ear
    case noSuchAgent(Int)          // n presses and no pinned agent n - 1: the cue, target unchanged
    case restoreTarget             // a run ended unfinished (link lost): a preview is undone
    case pauseSpeaking             // the reply pauses (a talk button's first down while it speaks; NowPlaying's pause)
    case resumeSpeaking            // the paused reply goes on from where it was held (a single tap; NowPlaying's play)
    case pagePresses(Int)          // the page awake: a run of n presses ended (it applies the single tap rule)
    case transport(String)         // the reply's "previous" or "next" (NowPlaying's, as the lock screen's back and skip)
    case afterRelease(Int)         // n taps right after a talk's release: about that message (1 silent, 2+ cancel; 0: a new hold, it goes now)
    case afterTap                  // a tap began inside the hold-back window: the message waits for its taps (no capture)
    case afterJoin                 // the first press inside the window, held: a slipped finger; the held message goes on in the talk beginning now (one message)
    case parkSpeaking              // another agent is picked while a reply speaks (or is paused): it is set aside with its place, not stopped
    case previewAgent(String)      // the capture beginning now goes to this agent ("swap", "agent:<sid>") if it is a hold
    case selectAgent(String, say: Bool) // "swap" (the agent before the current one) or "agent:<sid>" is the target now
    case cannotPick(String, quiet: Bool) // nobody to go to ("No previous agent."): nothing changes; quiet: a reply goes on, a tone only
    case sentence(Int)             // a reply speaking: a sentence back (-1) or on (1), within that reply (side keys, 2026-11-19)
    case message(Int)              // a reply speaking: a message back (-1) or on (1), never by sentence (a double press, 2026-11-21)
    case speedStep(Int)            // a reply speaking: 0.5x faster (1) or slower (-1) for the rest of that reply
    case playTop                   // a single press, nothing speaking or paused: the reply the page last saw on top, from its start
    case pauseOtherMedia           // a single press, nothing of ours speaking or paused, another app's media playing: it pauses (SingleTap)
    case pauseOthersAtDown         // every run's first down, the switch on: another app's media, if any plays, pauses (only pauses; 2026-12-12)
}

/// The reply as the lock screen sees it (NowPlaying's state), for the single tap rule.
enum ButtonSpeech: String, Equatable {
    case none, playing, paused
}

/// A remote button's press and release, heard (the page's presssound.js, the same three sounds:
/// web/cues.js buttonPress, buttonRelease, buttonNothing; files public/cues/btn_*.wav made by
/// ios/scripts/make-action-sounds.mjs). The app plays them for the presses it handles itself
/// (the page frozen, the phone locked, a talk through Apple Push to Talk); a press handed to the
/// page (toPage) is heard from the page, so never twice.
enum PressSound: String, Equatable {
    case press     // the button went down
    case release   // it went up and the release was taken
    case nothing   // it went up and nothing came of it (or a single press of a talk button, at the run's end)
    case listen    // it went down and began a Push to Talk transmission: the listening cue, which the
                   // host plays once the session is active and the route has settled (PTTCueGate,
                   // 2026-11-16: a tap at the down was lost in the headset's switch to the call profile)
}

enum PressSoundRule {
    /// The sound for a down the app handled: a talk through Push to Talk gets the listening cue
    /// (played when the route is ready), anything else the press tap at once.
    static func down(_ effects: [ButtonEffect]) -> PressSound {
        effects.contains { if case .begin = $0 { return true } else { return false } } ? .listen : .press
    }

    /// The sound for an up the app handled. grammar: a talk button (multi-press); short: released
    /// before the hold line, so it counts toward a run of presses (a single press gets its thud
    /// when the run ends, ButtonRunner.onRunEnd). Otherwise taken when an effect acted.
    static func up(_ effects: [ButtonEffect], grammar: Bool, short: Bool) -> PressSound {
        if grammar && short { return .release }
        return effects.contains(where: acts) ? .release : .nothing
    }

    /// Did this effect do something he asked for? A dropped capture, a failure, "no such agent"
    /// and the bookkeeping ones did not.
    static func acts(_ e: ButtonEffect) -> Bool {
        switch e {
        case .end(let drop): return !drop
        case .fail, .noSuchAgent, .restoreTarget, .preview, .pageLinkLost, .pagePresses, .previewAgent, .cannotPick, .afterTap, .afterJoin, .pauseOthersAtDown: return false
        case .transport, .afterRelease, .sentence, .message, .speedStep, .playTop, .parkSpeaking, .pauseOtherMedia: return true
        case .toPage, .pageAction, .begin, .stopSpeaking, .cancel, .send, .selectRole, .repeatReply, .select, .pauseSpeaking, .resumeSpeaking, .selectAgent: return true
        }
    }
}

struct ButtonContext: Equatable {
    /// The app is in front and the page listens.
    var pageAlive: Bool
    /// Lock screen talk is wanted (no switch: a button is saved, he has not left the channel
    /// from the system UI, the internal kill flag is on; LockTalkWant).
    var lockTalkOn: Bool
    /// ... and its channel is joined (a transmission can begin).
    var lockTalkJoined: Bool
    /// Pinned agents the button can select (the page's ordered list, ButtonLink.setPins).
    var pinCount: Int = 0
    /// A recording is open in the app now (a Push to Talk transmission, or the Action button's,
    /// Siri's or the Lock Screen control's): Send, Send silently and a tap to start act on it.
    var recording: Bool = false
    /// The pinned agent that is the talk target now, if one is (Next / Previous pinned agent).
    var currentPin: Int? = nil
    /// Agents the page told the app about for a locked press ("operator", "lastSpoke").
    var roles: Set<String> = []
    /// The reply now (NowPlaying): a single tap pauses it, resumes it, or does nothing.
    var speech: ButtonSpeech = .none
    /// There is an agent to swap to (one he talked to before the current one).
    var swapReady: Bool = false
    /// Agents a press count may name, as the page last sent them ("agent:<sid>").
    var knownAgents: Set<String> = []
    /// There is a latest message to say (the page's setMap top, or a reply the app got away;
    /// ReplyRecord.latest): a single press with nothing speaking or paused says it (rule A,
    /// 2026-11-19, the latest message since 2026-11-30; the page's taptoggle.js idlePressPlan).
    var topReady: Bool = false
    /// The page is taking words now (a "Hey X" message, a hands-free utterance, a held talk;
    /// setMap listening, fresh): a single press only cancels that, no play and no resume.
    var pageListening: Bool = false
    /// While a reply plays, a double press is the next message, whatever it is set to (the page's
    /// device setting doublePressNext, setMap; on unless the page sent it off).
    var doublePressNext: Bool = true
    /// Another app's audio is playing (AVAudioSession isOtherAudioPlaying, read off the main
    /// thread at the run's first down): a single tap with nothing of ours speaking pauses it.
    var otherMedia: Bool = false
    /// The page's switch pauseOtherMedia (setMap; on unless the page sent it off).
    var pauseOthers: Bool = true
    /// This run's first down paused another app's media (or its pause is still on the way): a single
    /// press has nothing more to do about it (never the latest message on top of it).
    var othersPausedAtDown: Bool = false

    /// Can this agent-picking press action go somewhere now?
    func canPick(_ k: String) -> Bool {
        if k == "swap" { return swapReady }
        if k.hasPrefix("agent:") { return knownAgents.contains(String(k.dropFirst(6))) }
        return false
    }
}

/// What n presses of a talk button pick (the button's press counts, ButtonSlots.pressAction).
enum PressPick: Equatable {
    case nothing
    case pin(Int)          // pinned agent i (i >= pinCount: no such agent)
    case agent(String)     // "swap" or "agent:<sid>" (the host resolves it)
    case action(String)    // any other press action (next, operator, stop, repeat, ...)

    static func of(_ n: Int, _ slots: ButtonSlots, _ ctx: ButtonContext) -> PressPick {
        guard n >= 2, let a = slots.pressAction(n) else { return .nothing }
        if a.hasPrefix("pin"), let k = Int(a.dropFirst(3)), k >= 1 { return .pin(k - 1) }
        if a == "next" || a == "prev" {
            guard ctx.pinCount > 0 else { return .pin(Int.max / 2) }
            let d = a == "next" ? 1 : -1
            return .pin(ctx.currentPin.map { (($0 + d) % ctx.pinCount + ctx.pinCount) % ctx.pinCount } ?? (d > 0 ? 0 : ctx.pinCount - 1))
        }
        if a == "swap" || a.hasPrefix("agent:") { return .agent(a) }
        return .action(a)
    }
}

/// The press versus hold rule, the same as buttonmap.js (ButtonTiming must match it):
///  - a talk hold (talk, quiet) starts at once on down. With the app in front and the page
///    listening the page does it (its own mic, as the mic button); otherwise (locked, in the
///    background, page frozen) it is a Push to Talk transmission when the channel is joined.
///  - released before minTalkMs it was a press: the recording is dropped; presses on a talk
///    button are the multi-press grammar (below), its press slot is not used.
///  - other buttons: the page runs them when it is awake; with the page frozen the app runs the
///    catalogue's actions it can do itself (stop, cancel, send, send silently, tap to start,
///    pinned agents, next / previous pinned agent, the operator, the agent that last spoke,
///    repeat; hold slot when held holdMs, judged at release); the rest (text field, hands-free,
///    mic) fail with the cue and say why.
/// Keys are "device|button".
///
/// A button whose hold talks (the main button) also speaks the multi-press grammar
/// (PressGrammar): hold = talk to the current target; a single press = nothing; n presses
/// (n >= 2) = select pinned agent n - 1; n presses then a hold = select it and talk to it. Its
/// capture still starts at every down (dropped when the down was a short press).
final class ButtonRunner {
    /// after: a tap of the talk key inside the hold-back window, the page frozen (no capture).
    enum Mode: Equatable { case page, talk, native, failed, gesture, acted, after }
    struct Down { var mode: Mode; var t: Double; var slots: ButtonSlots; var grammar = false; var side = false }
    private(set) var downs: [String: Down] = [:]
    private var grammars: [String: PressGrammar] = [:]
    /// Side keys with the page frozen (SideGesture): their run, their slots at the last down,
    /// and whether a hold's first step acted (its release sound).
    private var sides: [String: SideGesture] = [:]
    private var sideSlots: [String: ButtonSlots] = [:]
    private var sideRoles: [String: String] = [:] // "left" / "right" (SideKeys.role): a single press skips a sentence while a reply speaks
    private var sideHeldActed: [String: Bool] = [:]
    /// The release sound a side key's up decided (the engine plays it instead of the usual rule):
    /// a press that counts toward a run is taken; a hold, as its first step was.
    private(set) var sideSound: [String: PressSound] = [:]
    /// The multi-press timing (the page's gap setting lands here).
    var timing = PressGrammar.Timing()
    /// A run of presses ended (key, n, thud): thud when it was a single press that did nothing
    /// here (no reply to pause or resume, and not the page's to decide).
    var onRunEnd: ((String, Int, Bool) -> Void)?
    /// A side key's single press taken by a reply speaking (key, action run, the saved press).
    var onSpeakingPress: ((String, String, String?) -> Void)?
    /// The single tap rule (the owner, 2026-11-12): per talk button, the reply as it was at the run's
    /// first down, and whether the page decides (it was awake and recording).
    private struct Run { var speech: ButtonSpeech; var page: Bool; var after = false; var listening = false }
    /// The hold-back window after a talk's release (the page's buttonHoldBackSec): taps starting
    /// inside it are about that message (holdback.js), never the single tap rule or an agent.
    var holdBackMs: Double = 500
    /// A long talk's slip window (HoldSlip; the page's slipWindowSec): at least this after its release.
    var slipMs: Double = HoldSlip.defaultMs
    private var lastTalkEnd: [String: Double] = [:]
    private var lastTalkWindow: [String: Double] = [:] // the window that release opened (HoldSlip.releaseWindowMs)
    private var lastTalkLong: [String: Bool] = [:]
    private var lastTalkFrom: [String: Double] = [:]   // when that talk began (its first press, for a continued slip)
    private var afterFrom: [String: Double] = [:]      // a press inside the window: the talk it may continue began here
    private var joinFrom: [String: Double] = [:]       // joined (afterJoin): this talk counts from there
    /// Cancel, Send and Send silently act at the down while something is being dictated.
    static let atDown: Set<String> = ["cancel", "send", "sendQuiet"]
    private var runs: [String: Run] = [:]
    /// The talk button's slots at its last down (its press counts, read when a run ends between presses).
    private var runSlots: [String: ButtonSlots] = [:]

    static let talkActions: Set<String> = ["talk", "quiet"]
    static let nativeActions: Set<String> = ["talk", "quiet", "stop", "cancel"]
    static let labels: [String: String] = ["pin": "Pinned agent", "next": "Next agent", "repeat": "Repeat last reply", "handsfree": "Hands-free on/off",
                                           "stop": "Stop speaking", "cancel": "Cancel", "talk": "Hold to talk", "quiet": "Silent send"]

    var talking: Bool { downs.values.contains { $0.mode == .talk } }

    /// over: what a side key does over a talk held (SideKeys.overTalk, the page frozen): it acts at
    /// its down, whatever its own gestures are. role: a side key's "left" / "right" (SideKeys.role).
    func down(_ key: String, t: Double, slots: ButtonSlots, ctx: ButtonContext, over: String? = nil, role: String? = nil) -> [ButtonEffect] {
        if downs[key] != nil { return [] } // a repeated down: the first one stands
        let talk = slots.hold.map(Self.talkActions.contains) ?? false
        if talk { return grammarDown(key, t: t, slots: slots, ctx: ctx) }
        if !ctx.pageAlive, let a = over {
            downs[key] = Down(mode: .acted, t: t, slots: slots)
            return action(a, ctx)
        }
        if !ctx.pageAlive, let a = slots.press, Self.atDown.contains(a), talking || ctx.recording {
            downs[key] = Down(mode: .acted, t: t, slots: slots) // it acts now, on the talk in progress
            return action(a, ctx)
        }
        if ctx.pageAlive {
            downs[key] = Down(mode: .page, t: t, slots: slots)
            return [.toPage(down: true)]
        }
        sideRoles[key] = role
        return sideDown(key, t: t, slots: slots, ctx: ctx)
    }

    // MARK: side keys, the page frozen (SideGesture; the page's sidekeys.js when awake)

    private func sideDown(_ key: String, t: Double, slots: ButtonSlots, ctx: ButtonContext) -> [ButtonEffect] {
        downs[key] = Down(mode: .native, t: t, slots: slots, side: true)
        sideSlots[key] = slots
        sideHeldActed[key] = nil
        var g = sides[key] ?? SideGesture(gapMs: timing.gapMs)
        if g.idle { g.gapMs = timing.gapMs }
        let over = SideKeys.speakingPress(role: sideRoles[key], speaking: ctx.speech != .none)
        let evs = g.down(t, repeats: SideKeys.speedActions.contains(slots.hold ?? ""), wait: SideKeys.waitsForMore(slots), holds: slots.hold != nil,
                         eager: SideKeys.eagerDouble(slots, over: over))
        sides[key] = g
        return sideEvents(evs, key, slots, ctx, late: true)
    }

    private func sideUp(_ key: String, t: Double, ctx: ButtonContext) -> [ButtonEffect] {
        guard var g = sides[key] else { return [] }
        let held = g.steps > 0
        let evs = g.up(t)
        sides[key] = g
        let fx = sideEvents(evs, key, sideSlots[key] ?? ButtonSlots(), ctx, late: false)
        if held || sideHeldActed[key] != nil { sideSound[key] = sideHeldActed[key] == true ? .release : .nothing }
        else if fx.isEmpty && g.count > 0 { sideSound[key] = .release } // counted toward a run: its thud, if any, at the run's end
        return fx
    }

    /// late: the run ended after its last release (at a down or a tick): a run that did nothing
    /// is heard as the thud now (onRunEnd).
    private func sideEvents(_ evs: [SideGesture.Event], _ key: String, _ slots: ButtonSlots, _ ctx: ButtonContext, late: Bool) -> [ButtonEffect] {
        var out: [ButtonEffect] = []
        for e in evs {
            switch e {
            case .presses(let n):
                // A reply speaking or paused: Left / Right's single press skips a sentence, whatever is saved.
                let over = n == 1 ? SideKeys.speakingPress(role: sideRoles[key], speaking: ctx.speech != .none) : nil
                if let o = over, o != slots.press { onSpeakingPress?(key, o, slots.press) }
                let fx = (over ?? slots.sideCount(n)).map { action($0, ctx) } ?? []
                if late && !fx.contains(where: PressSoundRule.acts) { onRunEnd?(key, 1, true) }
                out += fx
            case .hold(let k):
                guard let a = slots.hold else { if k == 0 { sideHeldActed[key] = false }; continue }
                let fx = (k == 0 || SideKeys.speedActions.contains(a)) ? action(a, ctx) : []
                if k == 0 { sideHeldActed[key] = fx.contains(where: PressSoundRule.acts) }
                out += fx
            case .holdEnd:
                break
            }
        }
        return out
    }

    func up(_ key: String, t: Double, ctx: ButtonContext) -> [ButtonEffect] {
        guard let d = downs.removeValue(forKey: key) else { return [] } // an up without its down
        if d.grammar {
            var g = grammars[key] ?? PressGrammar(timing: timing)
            let evs = g.up(t)
            grammars[key] = g
            let talked = evs.contains { if case .holdEnd(_, let ms) = $0 { return ms >= ButtonTiming.minTalkMs }; return false }
            if talked && (d.mode == .talk || d.mode == .page) {
                // The hold-back window opens; a long talk's is at least the slip window (HoldSlip).
                let from = joinFrom.removeValue(forKey: key) ?? d.t
                lastTalkEnd[key] = t
                lastTalkFrom[key] = from
                lastTalkWindow[key] = HoldSlip.releaseWindowMs(heldMs: t - from, holdBackMs: holdBackMs, slipMs: slipMs)
                lastTalkLong[key] = HoldSlip.long(heldMs: t - from, slipMs: slipMs)
            }
            return evs.flatMap { grammarEvent($0, key, mode: d.mode, slots: d.slots, ctx: ctx) }
        }
        let dur = t - d.t
        switch d.mode {
        case .page: return [.toPage(down: false)]
        case .failed, .gesture, .talk, .acted, .after: return [] // talk buttons go through the grammar; acted at its down
        case .native:
            if d.side { return sideUp(key, t: t, ctx: ctx) }
            let a = (d.slots.hold != nil && dur >= ButtonTiming.holdMs) ? d.slots.hold : d.slots.press
            return a.map { action($0, ctx) } ?? []
        }
    }

    /// The link dropped mid-press: a transmission ends and keeps its words; the page is told.
    func linkLost(prefix: String) -> [ButtonEffect] {
        var out: [ButtonEffect] = []
        for k in grammars.keys.sorted() where k.hasPrefix(prefix) {
            // Two presses or more so far: a capture may have been aimed at a pin; undo, silently.
            if (grammars[k]?.count ?? 0) >= 2 && !out.contains(.restoreTarget) { out.append(.restoreTarget) }
            grammars[k]?.reset()
            runs[k] = nil
        }
        for k in sides.keys where k.hasPrefix(prefix) { sides[k]?.reset() }
        for k in downs.keys.sorted() where k.hasPrefix(prefix) {
            let d = downs.removeValue(forKey: k)!
            if d.mode == .talk { out.append(.end(drop: false)) }
            if d.mode == .page && !out.contains(.pageLinkLost) { out.append(.pageLinkLost) }
        }
        return out
    }

    // MARK: multi-press

    /// When `tick(key)` must run (the hold check or the end of a run), or nil.
    func deadline(_ key: String) -> Double? { grammars[key]?.deadline ?? sides[key]?.deadline }

    /// A side key's press is not its own (a chord of two keys took it): its run is forgotten and
    /// its up runs nothing.
    func sideCancel(_ key: String) {
        sides[key]?.reset()
        if downs[key]?.side == true { downs[key] = nil }
    }

    /// A talk a side key acted on (sent silently or cancelled at its down): its late end opens no
    /// hold-back window (the message is decided already).
    func forgetTalkEnd(_ key: String) { lastTalkEnd[key] = nil }

    /// The window the last talk release of this key opened (ms; ButtonLink.holdBackOpen) and
    /// whether that talk was long (its end cue waits the window). nil window: no talk ended here.
    func releaseWindow(_ key: String) -> (ms: Double, long: Bool) {
        (lastTalkWindow[key] ?? holdBackMs, lastTalkLong[key] ?? false)
    }

    /// The release sound a side key's up decided, taken once (nil: the usual rule).
    func takeSideSound(_ key: String) -> PressSound? { sideSound.removeValue(forKey: key) }

    func tick(_ key: String, t: Double, ctx: ButtonContext) -> [ButtonEffect] {
        if grammars[key] == nil, var s = sides[key] {
            let evs = s.tick(t)
            sides[key] = s
            return sideEvents(evs, key, sideSlots[key] ?? ButtonSlots(), ctx, late: true) // presses ending here ended after their release
        }
        guard var g = grammars[key] else { return [] }
        let evs = g.tick(t)
        grammars[key] = g
        let d = downs[key]
        // Up between presses: the run's own button still says what its counts do.
        return evs.flatMap { grammarEvent($0, key, mode: d?.mode ?? .gesture, slots: d?.slots ?? runSlots[key] ?? ButtonSlots(), ctx: ctx) }
    }

    private func grammarDown(_ key: String, t: Double, slots: ButtonSlots, ctx: ButtonContext) -> [ButtonEffect] {
        runSlots[key] = slots
        var g = grammars[key] ?? PressGrammar(timing: timing)
        if g.idle { g.timing = timing }
        let evs = g.down(t)
        grammars[key] = g
        var out: [ButtonEffect] = []
        for e in evs {
            if case .pressDown(let prior) = e {
                out += captureStart(key, t: t, prior: prior, slots: slots, ctx: ctx)
            } else {
                out += grammarEvent(e, key, mode: .gesture, slots: slots, ctx: ctx)
            }
        }
        return out
    }

    /// Every down of a talk button starts its capture at once (if it turns out to be a short
    /// press the capture is dropped), aimed at the agent the presses so far would select.
    private func captureStart(_ key: String, t: Double, prior: Int, slots: ButtonSlots, ctx: ButtonContext) -> [ButtonEffect] {
        let pick = PressPick.of(prior, slots, ctx)
        if case .pin(let i) = pick, i >= ctx.pinCount {
            downs[key] = Down(mode: .gesture, t: t, slots: slots, grammar: true) // no such agent: no capture
            return prior == 0 && ctx.pauseOthers ? [.pauseOthersAtDown] : []
        }
        let preview: [ButtonEffect]
        switch pick {
        case .pin(let i): preview = [.preview(i)]
        case .agent(let k) where ctx.canPick(k): preview = [.previewAgent(k)]
        default: preview = []
        }
        // The page first whenever it can take it (app in front, page listening), lock screen
        // talk or not: Apple Push to Talk in front fought the page's own mic (2026-11-12, silent
        // captures and the AirPods knocked off). Push to Talk only when the page cannot.
        let page = ctx.pageAlive
        // The single tap rule: the run's first down pauses a reply being spoken at once (never
        // un-paused mid-gesture, so no stutter); the run's end keeps it paused, resumes, or
        // stops it; a hold stops it as talking starts. The page does all of it when it records.
        // A tap starting inside the hold-back window after this button's talk: about that message.
        // A long talk's window is at least the slip window (HoldSlip): a press held again continues it.
        let after = prior == 0 ? (lastTalkEnd[key].map { t - $0 < (lastTalkWindow[key] ?? holdBackMs) } ?? false) : runs[key]?.after == true
        let listening = !page && !after && ctx.pageListening
        if prior == 0 {
            runs[key] = Run(speech: ctx.speech, page: page, after: after, listening: listening)
            afterFrom[key] = after ? lastTalkFrom[key] : nil
            joinFrom[key] = nil
            lastTalkEnd[key] = nil
            lastTalkWindow[key] = nil
            lastTalkLong[key] = nil
        }
        // The page taking words (a "Hey" message): the press is about that, the reply is left alone.
        let pause: [ButtonEffect] = prior == 0 && !page && !after && !listening && ctx.speech == .playing ? [.pauseSpeaking] : []
        // The owner, 2026-12-12: [the owner's words, omitted]
        // . Every run's first down (a hold, a double press,
        // a single press, the page in front or not), the switch on: another app's media pauses.
        // Last, after the press's own effects, so its talk starts first; the host checks on the
        // audio queue whether anything plays (nothing: nothing changes) and only ever pauses.
        let others: [ButtonEffect] = prior == 0 && ctx.pauseOthers ? [.pauseOthersAtDown] : []
        if after && !page {
            // A tap inside the hold-back window, the page frozen: about the held message (its taps
            // decide it, a hold sends it and talks again). No capture starts at the tap.
            downs[key] = Down(mode: .after, t: t, slots: slots, grammar: true)
            return [.afterTap] + others
        }
        if page {
            downs[key] = Down(mode: .page, t: t, slots: slots, grammar: true)
            return preview + [.toPage(down: true)] + others
        }
        if ctx.lockTalkOn && ctx.lockTalkJoined {
            downs[key] = Down(mode: .talk, t: t, slots: slots, grammar: true)
            return pause + preview + [.begin(quiet: slots.hold == "quiet")] + others
        }
        // Talking cannot start (lock screen talk not joined, or off, with the page frozen): the
        // presses still select; a hold gets the failure cue.
        downs[key] = Down(mode: .gesture, t: t, slots: slots, grammar: true)
        return pause + others
    }

    private func talkFailure(_ ctx: ButtonContext) -> String {
        ctx.lockTalkOn ? "lock screen talk is not ready yet; open the app once"
            : "lock screen talk is off (left from the Lock Screen, or not allowed); open the app"
    }

    private func grammarEvent(_ e: PressGrammar.Event, _ key: String, mode: Mode, slots: ButtonSlots, ctx: ButtonContext) -> [ButtonEffect] {
        switch e {
        case .pressDown:
            return [] // handled by captureStart
        case .shortUp:
            if mode == .talk { return [.end(drop: true)] }
            if mode == .page { return [.toPage(down: false)] }
            return []
        case .hold(let prior) where mode == .after:
            // A hold inside the window. The first press there (prior 0) is a slipped finger: the
            // held message goes on in this talk, one message at its release (afterJoin, the page's
            // holdback.js "join"; the host records from the earlier release, OwnMic's pre-roll).
            // After taps: the held message goes now and this hold talks (no capture began at its
            // down). Released already (a late tick): it goes, nothing more.
            runs[key] = nil
            guard downs[key] != nil else { return [.afterRelease(0)] }
            guard ctx.lockTalkOn && ctx.lockTalkJoined else {
                downs[key]?.mode = .gesture
                return [.afterRelease(0), .fail(talkFailure(ctx))]
            }
            downs[key]?.mode = .talk
            if prior == 0 { joinFrom[key] = afterFrom.removeValue(forKey: key) } // one talk: its slip window counts from its start
            return [prior == 0 ? .afterJoin : .afterRelease(0), .begin(quiet: slots.hold == "quiet")]
        case .holdEnd where mode == .after:
            return []
        case .hold(let prior):
            let pick = PressPick.of(prior, slots, ctx)
            if case .pin(let i) = pick, i >= ctx.pinCount { return [.noSuchAgent(prior)] }
            let sel = Self.selection(pick, say: false, ctx)
            if mode == .gesture { runs[key] = nil; return sel + [.fail(talkFailure(ctx))] }
            // Talking. A reply held paused (this run's first down paused it, or he had paused it
            // himself) keeps its place: only a message actually sent stops it, an empty talk resumes
            // the one this press paused and leaves his own pause as it is (rule G; talkpause.js).
            // With nothing held, Stop as every talk's start always did.
            let held = runs[key].map { $0.speech != .none } ?? false
            let stop: [ButtonEffect] = mode == .talk && !held ? [.stopSpeaking] : []
            runs[key] = nil
            // n presses then a hold: another agent, and talk to it. A held reply is set aside (rule F).
            if mode == .talk && held && !sel.isEmpty { return [.parkSpeaking] + sel }
            return stop + sel
        case .holdEnd(let prior, let ms):
            runs[key] = nil
            var out: [ButtonEffect] = []
            if mode == .talk { out.append(.end(drop: ms < ButtonTiming.minTalkMs)) }
            if mode == .page { out.append(.toPage(down: false)) }
            if mode != .gesture { out += Self.selection(PressPick.of(prior, slots, ctx), say: true, ctx) } // after the words: whose they were
            return out
        case .presses(let n):
            let run = runs.removeValue(forKey: key) ?? Run(speech: .none, page: false)
            if run.after { // taps right after a release: about that message, no agent, no pause
                onRunEnd?(key, n, false)
                return run.page ? [.pagePresses(n)] : [.afterRelease(n)]
            }
            if run.page { // the page decides the run (the single tap rule, every press count) and sounds the thud
                onRunEnd?(key, n, false)
                return [.pagePresses(n)]
            }
            if n == 1 && run.listening {
                // It ended the page's listening (a "Hey X" message, the page in the background):
                // only that, the page cancels it. No play, no resume (the owner, 2026-11-22).
                onRunEnd?(key, n, false)
                return [.pageAction("cancel")]
            }
            guard n >= 2 else {
                // A single press (buttonmap.js singlePressAct): pause (already done at its down),
                // resume, or, nothing speaking or paused, the latest message from its start
                // (ButtonLink latestToSay; none: the thud). Since 2026-12-03 another app's media
                // playing comes before the latest message: it pauses (SingleTap, loop L-114).
                // Since 2026-12-12 every press pauses another app's media at its first down: when that
                // paused it, the single press is that pause (SingleTap's step 3, already done).
                let act = ctx.pauseOthers && ctx.othersPausedAtDown && run.speech == .none ? .pauseOtherMedia
                    : SingleTap.decide(speech: run.speech, otherMedia: ctx.otherMedia, pauseOthersOn: ctx.pauseOthers, latestReady: ctx.topReady)
                onRunEnd?(key, n, act == .nothing)
                switch act {
                case .resume: return [.resumeSpeaking]
                case .pauseOtherMedia: return [.pauseOtherMedia] // the host knows whether the down's pause took it
                case .playLatest: return [.playTop]
                case .keepPaused, .nothing: return []
                }
            }
            onRunEnd?(key, n, false)
            // The owner, 2026-11-26: [the owner's words, omitted]
            // , and "Paused should count as not speaking." A reply playing at the
            // run's first down (this app's own speech or the page's, NowPlaying), the setting on:
            // Next message, whatever the double press is set to (buttonmap.js talkPressAction).
            // Paused or nothing speaking: what the double press is set to, below.
            if n == 2 && ctx.doublePressNext && run.speech == .playing {
                return action("msgNext", ctx)
            }
            let stop: [ButtonEffect] = run.speech == .none ? [] : [.stopSpeaking] // another action: the reply ends
            // Another agent is picked: the reply (paused at the first down) is set aside with its
            // place, not stopped (rule F; the page parks it in its agent's chip): switching back and
            // a single press resumes it from the sentence where it stopped.
            let park: [ButtonEffect] = run.speech == .none ? [] : [.parkSpeaking]
            switch PressPick.of(n, slots, ctx) {
            case .nothing: // Nothing set: a reply paused at the first down goes on (one he paused stays paused)
                return run.speech == .playing ? [.resumeSpeaking] : []
            case .pin(let i):
                return i < ctx.pinCount ? park + [.select(i, say: true)] : [.noSuchAgent(n)]
            case .agent(let k):
                if ctx.canPick(k) { return park + [.selectAgent(k, say: true)] }
                return (run.speech == .playing ? [.resumeSpeaking] : []) + [.cannotPick(k, quiet: run.speech != .none)]
            case .action(let a):
                let keep: Set<String> = ["playPrev", "playNext", "msgPrev", "msgNext", "stop", "speedUp", "speedDown"] // they act on the reply themselves
                if (a == "operator" || a == "lastSpoke") && ctx.roles.contains(a) { return park + action(a, ctx) } // a switch too
                return (keep.contains(a) ? [] : stop) + action(a, ctx)
            }
        }
    }

    /// The effects that make a press count's agent the target (say: its name, by ear).
    private static func selection(_ pick: PressPick, say: Bool, _ ctx: ButtonContext) -> [ButtonEffect] {
        switch pick {
        case .pin(let i): return i < ctx.pinCount ? [.select(i, say: say)] : []
        case .agent(let k): return ctx.canPick(k) ? [.selectAgent(k, say: say)] : []
        case .action(let a) where a == "operator" || a == "lastSpoke": return ctx.roles.contains(a) ? [.selectRole(a)] : []
        default: return []
        }
    }

    /// A non-talk action with the page frozen (or a press the page did not take): the catalogue's
    /// actions the app can do itself run here, also locked; the rest need the app open and say
    /// so (the failure cue, and the reason on screen next time).
    private func action(_ a: String, _ ctx: ButtonContext) -> [ButtonEffect] {
        if a.hasPrefix("pin"), let k = Int(a.dropFirst(3)), k >= 1 {
            return k - 1 < ctx.pinCount ? [.select(k - 1, say: true)] : [.noSuchAgent(k + 1)]
        }
        let label = ButtonActions.action(a)?.label ?? Self.labels[a] ?? a
        switch a {
        case "none": return []
        case "stop": return [.stopSpeaking]
        case "cancel": return [.cancel]
        case "send", "sendQuiet":
            // Whoever started it: a talk button, the Action button, Siri, the lock screen.
            return ctx.recording ? [.send(quiet: a == "sendQuiet")] : [.fail("nothing is being dictated")]
        case "toggle":
            // Tap to start, tap to send: a tap with a recording open sends it (whoever started it).
            if ctx.recording { return [.send(quiet: false)] }
            if ctx.lockTalkOn && ctx.lockTalkJoined { return [.stopSpeaking, .begin(quiet: false)] }
            return [.fail(talkFailure(ctx))]
        case "next", "prev":
            guard ctx.pinCount > 0 else { return [.noSuchAgent(2)] }
            let d = a == "next" ? 1 : -1
            let i = ctx.currentPin.map { (($0 + d) % ctx.pinCount + ctx.pinCount) % ctx.pinCount } ?? (d > 0 ? 0 : ctx.pinCount - 1)
            return [.select(i, say: true)]
        case "operator", "lastSpoke":
            return ctx.roles.contains(a) ? [.selectRole(a)] : [.fail("\(label): not known yet, open the app once")]
        case "swap":
            if ctx.pageAlive { return [.pageAction(a)] }
            return ctx.canPick(a) ? [.selectAgent(a, say: true)] : [.cannotPick(a, quiet: ctx.speech != .none)]
        case "playPrev", "playNext":
            if ctx.pageAlive { return [.pageAction(a)] }
            // A reply speaking: a sentence back or on within it (the owner, 2026-11-19); otherwise the
            // lock screen's own back and skip, as before.
            if ctx.speech != .none { return [.sentence(a == "playPrev" ? -1 : 1)] }
            return [.transport(a == "playPrev" ? "previous" : "next")]
        case "msgPrev", "msgNext":
            if ctx.pageAlive { return [.pageAction(a)] }
            // A reply speaking: a message back or on (whoever says it); otherwise the lock screen's
            // own back and skip, as Go back / Skip forward do then.
            if ctx.speech != .none { return [.message(a == "msgPrev" ? -1 : 1)] }
            return [.transport(a == "msgPrev" ? "previous" : "next")]
        case "speedUp", "speedDown":
            if ctx.pageAlive { return [.pageAction(a)] }
            return ctx.speech == .none ? [] : [.speedStep(a == "speedUp" ? 1 : -1)] // nothing speaking: nothing (the thud)
        case "repeat":
            return ctx.pageAlive ? [.pageAction(a)] : [.repeatReply]
        default:
            if ctx.pageAlive { return [.pageAction(a)] }
            return [.fail("\(label) needs the app open")]
        }
    }
}

// MARK: - the link

/// The app side the engine acts through (ButtonLink.swift; a recorder in tests). Main thread.
protocol ButtonHost: AnyObject {
    var context: ButtonContext { get }
    func perform(_ e: ButtonEffect, device: String, key: String, t: Double)
    /// To the page: "devices", "learn", "pairing".
    func emit(_ name: String, _ data: [String: Any])
    /// The owner's answer on the phone (Allow true, Deny false, no answer nil).
    func confirm(_ title: String, _ message: String, _ reply: @escaping (Bool?) -> Void)
    /// Telemetry, no words.
    func note(_ event: String, _ data: [String: Any])
    /// A press or release the app handled itself: its sound (PressSound). Main thread.
    func pressSound(_ s: PressSound, device: String, key: String)
}

extension ButtonHost {
    func pressSound(_ s: PressSound, device: String, key: String) {}
}

final class ButtonLinkEngine: BLETransportDelegate {
    static let debounceMs: Double = 40          // an up followed by a down this soon was a bounce
    static let learnTimeout: TimeInterval = 30
    static let learnSettle: TimeInterval = 0.8  // quiet after the last release before learning ends
    static let retrySteps: [TimeInterval] = [2, 5, 15, 30, 60]
    static let looksLikeButton = try! NSRegularExpression(
        pattern: "ptt|push.?to.?talk|\\bbutton|\\bbtn\\b|clicker|shutter|zello|parrott|pryme|blu-?ptt", options: [.caseInsensitive])

    let transport: BLETransport
    let store: ButtonStore
    weak var host: ButtonHost?
    let runner = ButtonRunner()
    /// The lab's last advertisement for a device (name, services) and whether it scans now.
    var labKnown: (String) -> BLEAdvert? = { _ in nil }
    var labScanning: () -> Bool = { false }
    var now: () -> Double = { Date().timeIntervalSince1970 * 1000 }
    var after: (TimeInterval, @escaping () -> Void) -> () -> Void = { s, body in
        var live = true
        DispatchQueue.main.asyncAfter(deadline: .now() + s) { if live { body() } }
        return { live = false }
    }

    struct Link {
        var connected = false
        var services: [BLEService] = []
        var subscribed: Set<String> = []
        var decoder: ButtonDecoder?
        var pairing: String?
        var problem: String?
        var retries = 0
        var retryCancel: (() -> Void)?
        var connects = 0
    }
    private(set) var links: [String: Link] = [:]
    private(set) var suggested: [String: BLEAdvert] = [:]
    private var pendingUps: [String: () -> Void] = [:]
    /// Events a decoder asked to take later (OmiButtonCodec's taps), by "device|n".
    private var delayed: [String: () -> Void] = [:]
    private var delayedSeq = 0
    private var ticks: [String: () -> Void] = [:] // multi-press timers (hold check, end of a run)
    /// Presses the app sounded at the down (it handled them): their up sounds here too. A press
    /// handed to the page is sounded by the page.
    private var sounded: Set<String> = []
    /// One button at a time (his Pryme, 2026-11-12): holding talk and pressing Left, the device
    /// reports Left without the talk bit, so "talk up" comes with "Left down" in one notification.
    /// That up is not a release: talk key -> the side key it was. When the side key goes up the
    /// talk ends there (late); a talk down the device reports right after starts nothing.
    private var ghosts: [String: String] = [:]
    private var reDownUntil: [String: Double] = [:]
    private var ignoreUps: Set<String> = []
    private var actedGhosts: Set<String> = [] // side keys that acted at their down on the talk they covered
    static let reDownMs: Double = 450
    /// Left and Right together with the page frozen (SideChord); a lone side release waiting out the window.
    private var chord = SideChord()
    private var chordWaits: [String: () -> Void] = [:]
    /// The last down of a side key and the last talk release taken (keys, ms): the two orders of
    /// one button at a time. absorbed: side key -> the talk whose up came just before it.
    private var lastSide: (key: String, t: Double)?
    private var lastTalkUp: (key: String, t: Double)?
    private var absorbed: [String: String] = [:]

    /// A button's label in its profile ("Left", "Right" on his Pryme).
    private func label(_ id: String, _ key: String) -> String? { profile(id)?.buttons.first { $0.key == key }?.label }

    struct Learn {
        let id: String
        let key: String
        let label: String
        let asked: Int
        var log: [NotifyRecord] = []
        var settle: (() -> Void)?
        var timeout: (() -> Void)?
    }
    private(set) var learning: Learn?
    private var finding: (() -> Void)?
    /// The Omi pendant's microphone (OmiPendant.swift): every audio notification of a device whose
    /// profile has an audio characteristic, as it came (device id, value). Main thread.
    var onAudio: ((String, Data) -> Void)?
    /// A device with a microphone connected (true) or went away (false). Main thread.
    var onAudioLink: ((String, Bool) -> Void)?
    /// Extra status for a device (the pendant's firmware and talk mic), merged into its row.
    var deviceExtra: ((String) -> [String: Any]?)?
    /// What a watch shows now (no cue): written to each watch as it connects.
    private(set) var watch: WatchStatus?
    private(set) var watchWrites = 0

    init(transport: BLETransport, prefs: BLEPrefs) {
        self.transport = transport
        self.store = ButtonStore(prefs: prefs)
        setGap(((store.mapState["map"] as? [String: Any])?["gapMs"] as? NSNumber)?.doubleValue)
        setHoldBack((store.mapState["holdBackSec"] as? NSNumber)?.doubleValue)
        runner.slipMs = HoldSlip.windowMs(sec: (store.mapState["slipWindowSec"] as? NSNumber)?.doubleValue)
        // A single press of a talk button does nothing: heard as the thud when its run ends.
        runner.onRunEnd = { [weak self] k, n, thud in
            guard thud, n == 1, let self, let bar = k.firstIndex(of: "|") else { return }
            self.host?.pressSound(.nothing, device: String(k[..<bar]), key: String(k[k.index(after: bar)...]))
        }
        runner.onSpeakingPress = { [weak self] k, a, saved in
            self?.host?.note("button-side-speaking", ["key": String(k.split(separator: "|").last ?? ""), "action": a, "saved": saved ?? "none"])
        }
    }

    func owns(_ id: String) -> Bool { store.get(id) != nil }

    /// The profile a device uses now: its own, else the built-in one for its name or services.
    func profile(_ id: String) -> ButtonProfile? {
        guard let d = store.get(id) else { return nil }
        if let p = d.profile { return p }
        let svcs = (links[id]?.services.map { $0.uuid } ?? []) + (labKnown(id)?.services ?? [])
        return ButtonProfiles.match(name: d.name, services: svcs)
    }

    // MARK: launch

    /// At launch: with a button saved, the radio starts and every button gets a pending connect
    /// (iOS completes it whenever the button is in range, also in the background).
    func boot() {
        guard !store.devices.isEmpty else { return }
        if !transport.started { transport.start() }
        if transport.state == .poweredOn { connectAll() }
    }

    func connectAll() {
        for d in store.devices where links[d.id]?.connected != true { connect(d.id) }
    }

    private func connect(_ id: String) {
        guard owns(id), transport.started, transport.state == .poweredOn else { return }
        var l = links[id] ?? Link()
        l.retryCancel?()
        l.retryCancel = nil
        if !transport.connect(id) {
            l.problem = "the radio does not know it yet; scan once in the Bluetooth lab"
            links[id] = l
            return
        }
        l.connects += 1
        links[id] = l
    }

    // MARK: the owner's choices (the page, after his tap)

    /// [the owner's words, omitted]: blocked devices never; otherwise his Allow on the phone first.
    func use(id: String, name: String?, done: @escaping (Result<[String: Any], BLEFail>) -> Void) {
        let adv = labKnown(id)
        let n = String((name.flatMap { $0.isEmpty ? nil : $0 } ?? adv?.displayName ?? "").prefix(40))
        if let r = adv.flatMap({ BLESafety.blockedReason($0) }) ?? BLESafety.blockedReason(name: n, services: []) {
            host?.note("button-refused", ["reason": r])
            return done(.failure(BLEFail(code: "blocked", message: "Refused: it looks like a \(r).")))
        }
        if owns(id) { return done(.success(["id": id, "already": true])) }
        guard let host else { return done(.failure(BLEFail(code: "failed", message: "No way to ask on this phone."))) }
        let label = n.isEmpty ? "this device" : "'\(n)'"
        host.confirm("Use \(label) as your talk button?",
                     "Agent Operator stays connected to it and listens to its buttons, also while the phone is locked. Agents cannot use it.") { [weak self] answer in
            guard let self else { return }
            guard answer == true else {
                return done(.failure(answer == false ? BLEFail(code: "denied", message: "Not added.")
                                                     : BLEFail(code: "no_answer", message: "No answer on the phone; not added.")))
            }
            let iso = ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: self.now() / 1000))
            self.store.put(ButtonDevice(id: id, name: n, profile: nil, added: iso))
            self.suggested[id] = nil
            self.host?.note("button-added", ["profile": self.profile(id)?.id ?? "none"])
            if !self.transport.started { self.transport.start() }
            self.connect(id)
            self.changed()
            done(.success(["id": id, "name": n, "profile": self.profile(id)?.id ?? ""]))
        }
    }

    @discardableResult
    func forget(_ id: String) -> Bool {
        guard store.remove(id) else { return false }
        if learning?.id == id { _ = learnStop(save: false) }
        links[id]?.retryCancel?()
        perform(runner.linkLost(prefix: id + "|"), id, "")
        links[id] = nil
        transport.disconnect(id)
        host?.note("button-forgotten", [:])
        changed()
        return true
    }

    /// His "Find my button": a short scan (only when the lab is not scanning already). Devices
    /// that look like buttons are suggested; none is connected.
    func find(seconds: TimeInterval = 6) {
        if !transport.started { transport.start() }
        guard transport.state == .poweredOn, !labScanning(), finding == nil else { return }
        let svcs = Array(Set(ButtonProfiles.builtin().map { ButtonProfiles.norm($0.service) }))
        for p in transport.connectedToSystem(services: svcs) where !owns(p.id) {
            suggest(BLEAdvert(id: p.id, name: p.name, localName: nil, rssi: 0, manufacturer: nil, services: [], txPower: nil, connectable: true))
        }
        transport.scan(services: nil, allowDuplicates: false)
        finding = after(seconds) { [weak self] in
            self?.finding = nil
            if self?.labScanning() == false { self?.transport.stopScan() }
            self?.changed()
        }
    }

    private func suggest(_ adv: BLEAdvert) {
        guard !owns(adv.id), BLESafety.blockedReason(adv) == nil else { return }
        let n = adv.displayName
        let named = !n.isEmpty && Self.looksLikeButton.firstMatch(in: n, range: NSRange(n.startIndex..., in: n)) != nil
        guard named || ButtonProfiles.match(name: n, services: adv.services) != nil else { return }
        let fresh = suggested[adv.id] == nil
        suggested[adv.id] = adv
        if fresh { changed() }
    }

    func setMap(_ m: [String: Any]) {
        store.mapState = m
        setGap(((m["map"] as? [String: Any])?["gapMs"] as? NSNumber)?.doubleValue)
        setHoldBack((m["holdBackSec"] as? NSNumber)?.doubleValue)
        runner.slipMs = HoldSlip.windowMs(sec: (m["slipWindowSec"] as? NSNumber)?.doubleValue)
    }

    /// The page's hold-back window after a talk's release (buttonHoldBackSec, 0 to 4 s).
    func setHoldBack(_ sec: Double?) {
        guard let sec, sec.isFinite else { return }
        runner.holdBackMs = min(4, max(0, sec)) * 1000
    }

    func slots(_ id: String, _ key: String) -> ButtonSlots {
        let bs = profile(id)?.buttons ?? []
        let main = bs.first { $0.main == true }?.key ?? bs.first?.key
        return ButtonMapRead.slots(store.mapState["map"] as? [String: Any], device: id, key: key, keys: bs.map(\.key), main: main)
    }

    // MARK: status

    func status() -> [String: Any] {
        let devs: [[String: Any]] = store.devices.map { d in
            let l = links[d.id] ?? Link()
            let p = profile(d.id)
            var o: [String: Any] = ["id": d.id, "name": d.name, "connected": l.connected, "confidence": p?.confidence ?? "none",
                                    "profile": p?.label ?? "", "subscribed": l.subscribed.sorted(),
                                    "buttons": (p?.buttons ?? []).map { ["key": $0.key, "label": $0.label, "main": $0.main == true, "confidence": $0.confidence] }]
            if let x = l.pairing { o["pairing"] = x }
            if let x = l.problem { o["problem"] = x }
            if let omi = l.decoder?.omi {
                o["pendant"] = ["firmware": omi.firmware.rawValue, "lost": omi.lost, "holds": omi.firmware == .custom,
                                "audio": p?.audio.map { l.subscribed.contains(ButtonProfiles.norm($0)) } ?? false]
            }
            if let x = deviceExtra?(d.id) { o.merge(x) { _, b in b } }
            return o
        }
        var s: [String: Any] = [
            "supported": true,
            "radio": transport.started ? transport.state.rawValue : "not started",
            "devices": devs,
            "suggested": suggested.values.sorted { $0.rssi > $1.rssi }.map { a -> [String: Any] in
                ["id": a.id, "name": a.displayName, "rssi": a.rssi, "profile": ButtonProfiles.match(name: a.displayName, services: a.services)?.label ?? ""]
            },
            "finding": finding != nil,
            "map": store.mapState["map"] ?? [:],
            // Multi-press (a new shell): the page shows the grammar and sends its pins.
            // grammar 2: the timing fits a link that delivers on a grid (0 ms presses count, the
            // hold line at 600 ms); the page then leaves the counting to the app (buttonmap.js).
            "multipress": ["gapMs": runner.timing.gapMs, "holdMs": runner.timing.holdMs, "pins": store.pins.count, "grammar": 2, "plan": 1],
            // The app sounds the presses it handles itself (PressSound); the page sounds the rest.
            "pressSounds": true,
            // The Omi pendant (2026-11-21): its button, its microphone (setTalkMic) and its motor.
            "pendant": true,
            // A watch that shows the agent (PineTime): the page sends setWatch; how many are connected.
            "watch": ["supported": true, "connected": watchIds.count],
            // The page frozen, the app follows the page's rules (2026-11-19 parity): what it takes
            // (feature detection). top: setMap's top reply is said by a single press.
            // chord: Left and Right together are the chord (the cannot-do-that failure away).
            // overTalk: Left sends silently and Right cancels while the talk key is held.
            // holdBack: a talk released away is held holdBackSec for its taps (1 silent, 2+ cancel).
            // parked: a switch sets a speaking reply aside ("parked" events, and the list below).
            // pauseOthers (2026-12-03): a single tap with another app's media playing pauses it (SingleTap).
            "away": ["top": true, "chord": true, "overTalk": true, "holdBack": true, "parked": true, "pauseOthers": true],
            "parked": store.parked.map { ["sid": $0.sid, "turn_id": $0.turn, "index": $0.from, "at": $0.at] as [String: Any] },
        ]
        if let sel = store.selection { s["selection"] = sel }
        if let l = learning { s["learning"] = ["id": l.id, "key": l.key, "label": l.label, "asked": l.asked, "presses": learnProgress()] }
        return s
    }

    private func changed() { host?.emit("devices", status()) }

    // MARK: learn a button

    /// He presses and releases one button `presses` times. key nil: a new button.
    func learnStart(id: String, key: String?, label: String?, presses: Int = 3) -> Result<[String: Any], BLEFail> {
        guard owns(id) else { return .failure(BLEFail(code: "not_allowed", message: "Use it as your button first.")) }
        guard let l = links[id], l.connected, !l.services.isEmpty else { return .failure(BLEFail(code: "not_connected", message: "Not connected yet; wait for it to connect (press its button to wake it).")) }
        if learning != nil { _ = learnStop(save: false) }
        let p = profile(id)
        let k = key.flatMap { $0.isEmpty ? nil : $0 } ?? nextKey(p)
        let lab = label.flatMap { $0.isEmpty ? nil : $0 } ?? p?.buttons.first { $0.key == k }?.label ?? "Button \(k.dropFirst())"
        perform(runner.linkLost(prefix: id + "|"), id, "")
        learning = Learn(id: id, key: k, label: lab, asked: max(2, min(6, presses)))
        // Every characteristic that can notify, except the ones that are never a button.
        for s in l.services where !ButtonLearner.ignoredServices.contains(s.uuid) {
            for c in s.chars where (c.props.contains("notify") || c.props.contains("indicate"))
                && !ButtonLearner.ignoredChars.contains(c.uuid) && !(links[id]?.subscribed.contains(c.uuid) ?? false) {
                transport.setNotify(id, service: s.uuid, char: c.uuid, on: true)
            }
        }
        learning?.timeout = after(Self.learnTimeout) { [weak self] in _ = self?.learnStop(save: true) }
        host?.emit("learn", ["phase": "listening", "id": id, "key": k, "label": lab, "asked": learning!.asked])
        host?.note("button-learn-start", ["asked": learning!.asked])
        return .success(["id": id, "key": k, "label": lab, "asked": learning!.asked])
    }

    private func nextKey(_ p: ButtonProfile?) -> String {
        let have = Set(p?.buttons.map(\.key) ?? [])
        var i = 1
        while have.contains("b\(i)") { i += 1 }
        return "b\(i)"
    }

    private func learnProgress() -> Int {
        guard let l = learning else { return 0 }
        return ButtonLearner.learn(l.log, asked: l.asked, minCycles: 1)?.cycles ?? 0
    }

    /// Ends learning. save: keep what was found (2 presses or more). Returns the outcome.
    @discardableResult
    func learnStop(save: Bool) -> [String: Any] {
        guard let l = learning else { return ["phase": "idle"] }
        learning = nil
        l.settle?()
        l.timeout?()
        var out: [String: Any] = ["id": l.id, "key": l.key, "label": l.label]
        let r = ButtonLearner.learn(l.log, asked: l.asked, minCycles: 2)
        if save, let r, var d = store.get(l.id) {
            let base = profile(l.id)
            d.profile = ButtonLearner.add(r, key: l.key, label: l.label, to: base, name: d.name, deviceId: d.id)
            store.put(d)
            out["phase"] = "done"
            out["press"] = r.press
            out["release"] = r.release ?? ""
            out["characteristic"] = r.characteristic
            out["presses"] = r.cycles
            if r.release == nil { out["note"] = "It only sends a press, so it cannot be held: give it a press action." }
            host?.note("button-learned", ["presses": r.cycles, "pressOnly": r.release == nil, "mask": r.mask ?? 0])
        } else {
            out["phase"] = save ? "failed" : "cancelled"
            if save { out["message"] = "No button found. Press and release the same button \(l.asked) times, about a second each." }
            host?.note("button-learn-end", ["phase": out["phase"] as? String ?? ""])
        }
        rebuild(l.id)
        host?.emit("learn", out)
        changed()
        return out
    }

    private func learnNotify(_ rec: NotifyRecord) {
        guard var l = learning else { return }
        l.log.append(rec)
        learning = l
        let r = ButtonLearner.learn(l.log, asked: l.asked, minCycles: 1)
        host?.emit("learn", ["phase": "progress", "id": l.id, "key": l.key, "presses": r?.cycles ?? 0, "asked": l.asked])
        l.settle?()
        guard let r, r.cycles >= l.asked else { return }
        let last = l.log.last { ButtonProfiles.norm($0.characteristic) == ButtonProfiles.norm(r.characteristic) }?.value.uppercased()
        guard r.release == nil || last == r.release else { return } // wait for the release
        learning?.settle = after(Self.learnSettle) { [weak self] in _ = self?.learnStop(save: true) }
    }

    // MARK: subscriptions

    /// The decoder and subscriptions for a connected device, from its profile now.
    private func rebuild(_ id: String) {
        guard var l = links[id], l.connected, !l.services.isEmpty else { return }
        guard let p = profile(id) else {
            l.decoder = nil
            l.problem = "not recognised: learn its buttons"
            links[id] = l
            return changed()
        }
        let dec = ButtonDecoder(p)
        l.decoder = dec
        l.problem = nil
        var want = Set(dec.characteristics)
        // A microphone (the Omi pendant): its stream runs while connected, so a press can start
        // with the moment before it (the pre-roll), as on the phone's always-on mic.
        if let a = p.audio { want.insert(ButtonProfiles.norm(a)) }
        var missing: [String] = []
        for c in want {
            guard let svc = l.services.first(where: { s in s.chars.contains { $0.uuid == c } }) else { missing.append(c); continue }
            if !l.subscribed.contains(c) { transport.setNotify(id, service: svc.uuid, char: c, on: true) }
        }
        // Learning subscribed to more; let go of what the profile does not use.
        for c in l.subscribed where !want.contains(c) {
            if let svc = l.services.first(where: { s in s.chars.contains { $0.uuid == c } }) {
                transport.setNotify(id, service: svc.uuid, char: c, on: false)
            }
        }
        if !missing.isEmpty { l.problem = p.hint ?? "it has no \(missing.joined(separator: ", ")) characteristic: learn its buttons" }
        links[id] = l
        if p.audio != nil { onAudioLink?(id, true) }
        changed()
    }

    // MARK: a pendant's vibration motor (the Omi pendant)

    /// One short buzz (100 ms) on every connected device with a vibration motor. Returns how many.
    @discardableResult
    func buzz() -> Int {
        var n = 0
        for d in store.devices {
            guard let c = profile(d.id)?.haptic, let svc = serviceOf(d.id, c) else { continue }
            transport.write(d.id, service: svc, char: ButtonProfiles.norm(c), data: Data([1]), withResponse: true)
            n += 1
        }
        return n
    }

    /// The connected devices whose profile has a microphone.
    var audioIds: [String] {
        store.devices.map(\.id).filter { serviceOf($0, profile($0)?.audio) != nil }.sorted()
    }

    // MARK: a watch that shows the agent (PineTime)

    /// The service that holds characteristic c on a connected device, or nil.
    private func serviceOf(_ id: String, _ c: String?) -> String? {
        guard let c, let l = links[id], l.connected else { return nil }
        let n = ButtonProfiles.norm(c)
        return l.services.first { s in s.chars.contains { ButtonProfiles.norm($0.uuid) == n } }?.uuid
    }

    /// The connected devices that show the agent (their profile has a display characteristic).
    var watchIds: [String] {
        store.devices.map(\.id).filter { serviceOf($0, profile($0)?.display) != nil }.sorted()
    }

    /// The agent's name and state for every watch. Unchanged and no cue: nothing is written.
    func setWatch(_ s: WatchStatus) {
        if s.cue == .none && s.quiet == watch { return }
        watch = s.quiet
        for id in watchIds { writeWatch(id, s) }
    }

    private func writeWatch(_ id: String, _ s: WatchStatus) {
        guard let p = profile(id), let c = p.display, let svc = serviceOf(id, c) else { return }
        transport.write(id, service: svc, char: ButtonProfiles.norm(c), data: s.bytes, withResponse: true)
        watchWrites += 1
    }

    /// A watch just connected: the phone's time, then what it should show (no vibration).
    private func greetWatch(_ id: String) {
        guard let p = profile(id), p.display != nil else { return }
        if let c = p.clock, let svc = serviceOf(id, c) {
            transport.write(id, service: svc, char: ButtonProfiles.norm(c), data: CurrentTimeBytes.encode(Date(timeIntervalSince1970: now() / 1000)), withResponse: true)
        }
        if let w = watch { writeWatch(id, w) }
        host?.note("watch-greeted", ["display": serviceOf(id, p.display) != nil, "status": watch != nil])
    }

    // MARK: events

    private func handle(_ id: String, _ ev: ButtonEvent, t: Double) {
        let k = "\(id)|\(ev.key)"
        if ev.down {
            if let until = reDownUntil.removeValue(forKey: k), t <= until {
                ignoreUps.insert(k) // the device reporting talk again right after the side button: no new talk
                host?.note("button-ghost", ["act": "re-down ignored"])
                return
            }
            if ghosts.removeValue(forKey: k) != nil {
                host?.note("button-ghost", ["act": "still held"]) // talk is down again: it never went up
                return
            }
            if let cancel = pendingUps.removeValue(forKey: k) {
                cancel() // an up and a down within the debounce: a bounce, the button stayed down
                return
            }
            // Another button down while a talk key's up waits out the debounce (one notification):
            // that up was this button. The talk stays live and this button acts on it.
            if !isTalk(id, ev.key) {
                for (pk, cancel) in pendingUps where pk.hasPrefix(id + "|") && runner.downs[pk] != nil && isTalk(id, String(pk.dropFirst(id.count + 1))) {
                    cancel()
                    pendingUps[pk] = nil
                    ghosts[pk] = k
                    host?.note("button-ghost", ["act": "up is the side button"])
                }
            }
            let c = ctx
            let side = !isTalk(id, ev.key)
            // While the talk key is held, the page frozen: Left sends silently and Right cancels,
            // whatever their own gestures are (buttonmap.js, decision 10). Also when the talk's up
            // was taken just before (the device drops the talk bit as a side key goes down, in
            // either order): that talk ended into its hold-back moment, which this key decides,
            // and the talk down the device reports when this key goes up starts nothing.
            let role = side ? SideKeys.role(key: ev.key, label: label(id, ev.key)) : nil
            let justUp = lastTalkUp.flatMap { $0.key.hasPrefix(id + "|") && t >= $0.t && t - $0.t <= SideKeys.ghostMs ? $0.key : nil }
            let over = !c.pageAlive && role != nil && (runner.talking || justUp != nil) ? SideKeys.overTalk(role) : nil
            if over != nil, !runner.talking, let tk = justUp { absorbed[k] = tk }
            if over != nil { host?.note("button-over-talk", ["role": role ?? "", "order": runner.talking ? "side first" : "talk up first"]) }
            if side { lastSide = (k, t) }
            // Left and Right together, the page frozen (SideChord, the page's CHORD_MS): neither
            // key's own gesture runs. Hands-free cannot run without the page (the catalogue: locked
            // "no"), so the chord gets the usual "cannot do that" failure. Not while a talk is held
            // or the key acts on a dictation (then each side key acts on it).
            if !c.pageAlive && side && over == nil && !runner.talking && runner.downs[k] == nil {
                if let (other, held) = chord.down(k, at: t) {
                    chordWaits.removeValue(forKey: other)?() // its release was waiting out the window: the chord's now
                    runner.sideCancel(other)
                    if !held { sounded.remove(other) }
                    sounded.insert(k)
                    host?.pressSound(.press, device: id, key: ev.key)
                    host?.note("button-chord", ["ms": 0, "held": held])
                    let label = ButtonActions.action("handsfree")?.label ?? "Hands-free"
                    perform([.fail("\(label) needs the app open")], id, ev.key, t: t)
                    armTick(other, id, String(other.dropFirst(id.count + 1)))
                    return
                }
            }
            let repeated = runner.downs[k] != nil
            let fx = runner.down(k, t: t, slots: slots(id, ev.key), ctx: c, over: over, role: role)
            if runner.downs[k]?.mode == .acted { chord.exclude(k) } // it acted on a dictation: never a chord
            // Heard at once: here, unless the page takes the press (it sounds it there).
            if !repeated && !fx.contains(.toPage(down: true)) {
                sounded.insert(k)
                host?.pressSound(PressSoundRule.down(fx), device: id, key: ev.key)
            }
            // It acted on the talk its down covered (Cancel, Send, Send silently): that talk's late
            // end sends nothing more (the talk's up may still come, as the side key's ghost).
            if !repeated, runner.downs[k]?.mode == .acted { actedGhosts.insert(k) }
            perform(fx, id, ev.key, t: t)
            armTick(k, id, ev.key)
        } else {
            if ignoreUps.remove(k) != nil { return } // the ignored re-down's own up
            pendingUps[k]?()
            pendingUps[k] = after(Self.debounceMs / 1000) { [weak self] in
                guard let self else { return }
                self.pendingUps[k] = nil
                // Side key first, then the talk's up (the device drops the talk bit while the side
                // key is down): not a release. The talk ends when that side key goes up (endGhosts).
                if !self.ctx.pageAlive, self.isTalk(id, ev.key), self.runner.downs[k] != nil, let s = self.lastSide,
                   s.key.hasPrefix(id + "|"), self.runner.downs[s.key] != nil, abs(t - s.t) <= SideKeys.ghostMs {
                    self.ghosts[k] = s.key
                    self.host?.note("button-ghost", ["act": "up after the side button"])
                    return
                }
                // A chord key's up (the phantom one too) does nothing; a lone side press shorter
                // than the chord window waits out the rest of it (SideChord).
                switch self.chord.up(k, at: t, now: self.now()) {
                case .chord:
                    self.sounded.remove(k) // the chord's failure was its sound
                    return self.endGhosts(of: k, id: id, t: t)
                case .wait(let ms):
                    self.chordWaits[k] = self.after(ms / 1000) { [weak self] in
                        guard let self else { return }
                        self.chordWaits[k] = nil
                        self.chord.settle(k)
                        self.release(k, id: id, key: ev.key, t: t)
                    }
                    return
                case .own:
                    self.release(k, id: id, key: ev.key, t: t)
                }
            }
        }
    }

    /// A button's up, taken (after its debounce and, for a side key, the chord window).
    private func release(_ k: String, id: String, key: String, t: Double) {
        defer { endGhosts(of: k, id: id, t: t) }
        let d = runner.downs[k]
        let fx = runner.up(k, t: t, ctx: ctx)
        let sideSound = runner.takeSideSound(k)
        if d != nil && isTalk(id, key) { lastTalkUp = (k, t) }
        // A side key that decided a talk whose up came first: he may still hold talk, which the
        // device reports as a new down right after; that down starts nothing.
        if let tk = absorbed.removeValue(forKey: k) { reDownUntil[tk] = t + Self.reDownMs }
        if sounded.remove(k) != nil {
            let short = d.map { t - $0.t < runner.timing.holdMs } ?? false
            // It acted at its down (on a dictation): its release is taken, as the page's.
            let s = d?.mode == .acted ? PressSound.release : PressSoundRule.up(fx, grammar: d?.grammar ?? false, short: short)
            host?.pressSound(sideSound ?? s, device: id, key: key)
        }
        perform(fx, id, key, t: t)
        armTick(k, id, key)
    }

    private var ctx: ButtonContext { host?.context ?? ButtonContext(pageAlive: false, lockTalkOn: false, lockTalkJoined: false) }

    private func isTalk(_ id: String, _ key: String) -> Bool { slots(id, key).hold.map(ButtonRunner.talkActions.contains) ?? false }

    /// The side button `k` is up: a talk its down covered ends now (its action already acted).
    private func endGhosts(of k: String, id: String, t: Double) {
        let acted = actedGhosts.remove(k) != nil
        for (tk, side) in ghosts where side == k {
            ghosts[tk] = nil
            reDownUntil[tk] = t + Self.reDownMs
            var fx = runner.up(tk, t: t, ctx: ctx)
            if acted {
                fx = fx.filter { if case .end = $0 { return false }; return true } // already cancelled or sent
                runner.forgetTalkEnd(tk) // decided: no hold-back window after it
            }
            perform(fx, id, String(tk.dropFirst(id.count + 1)), t: t)
            armTick(tk, id, String(tk.dropFirst(id.count + 1)))
        }
    }

    /// The multi-press timer for one button: at the runner's deadline, tick (a hold is decided,
    /// or a run of presses ends), then re-arm for the next one.
    private func armTick(_ k: String, _ id: String, _ key: String) {
        ticks.removeValue(forKey: k)?()
        guard let at = runner.deadline(k) else { return }
        ticks[k] = after(max(0, at - now()) / 1000) { [weak self] in
            guard let self else { return }
            self.ticks[k] = nil
            let fx = self.runner.tick(k, t: max(self.now(), at), ctx: self.ctx)
            // A hold inside the hold-back window talks from here: its listening cue now.
            if fx.contains(where: { if case .begin = $0 { return true }; return false }) { self.host?.pressSound(.listen, device: id, key: key) }
            self.perform(fx, id, key)
            self.armTick(k, id, key)
        }
    }

    /// The page's multi-press gap (Settings), 450 to 800 ms (ButtonTiming.gapMinMs: one link
    /// step of his Pryme and a margin; his saved 400 rises to it).
    func setGap(_ ms: Double?) {
        guard let ms, ms.isFinite else { return }
        runner.timing.gapMs = min(800, max(ButtonTiming.gapMinMs, ms))
    }

    private func perform(_ effects: [ButtonEffect], _ id: String, _ key: String, t: Double? = nil) {
        let at = t ?? now() // one t for the batch (a press's pause and its capture start are one moment)
        for e in effects { host?.perform(e, device: id, key: key, t: at) }
    }

    /// The link is gone: pending ups land now, held buttons go up (a transmission keeps its words).
    private func lost(_ id: String) {
        sounded = sounded.filter { !$0.hasPrefix(id + "|") }
        ghosts = ghosts.filter { !$0.key.hasPrefix(id + "|") }
        absorbed = absorbed.filter { !$0.key.hasPrefix(id + "|") }
        actedGhosts = actedGhosts.filter { !$0.hasPrefix(id + "|") }
        if lastSide?.key.hasPrefix(id + "|") == true { lastSide = nil }
        if lastTalkUp?.key.hasPrefix(id + "|") == true { lastTalkUp = nil }
        ignoreUps = ignoreUps.filter { !$0.hasPrefix(id + "|") }
        for (k, cancel) in ticks where k.hasPrefix(id + "|") { cancel(); ticks[k] = nil }
        for (k, cancel) in pendingUps where k.hasPrefix(id + "|") {
            cancel()
            pendingUps[k] = nil
            perform(runner.up(k, t: now(), ctx: host?.context ?? ButtonContext(pageAlive: false, lockTalkOn: false, lockTalkJoined: false)), id, String(k.dropFirst(id.count + 1)))
        }
        for (k, cancel) in chordWaits where k.hasPrefix(id + "|") { // a release waiting out the chord window lands now
            cancel()
            chordWaits[k] = nil
            perform(runner.up(k, t: now(), ctx: ctx), id, String(k.dropFirst(id.count + 1)))
        }
        chord.reset(prefix: id + "|")
        _ = links[id]?.decoder?.reset()
        for (k, cancel) in delayed where k.hasPrefix(id + "|") { cancel(); delayed[k] = nil }
        if profile(id)?.audio != nil { onAudioLink?(id, false) }
        perform(runner.linkLost(prefix: id + "|"), id, "")
    }

    // MARK: transport delegate (the lab engine forwards every radio event here)

    func transportState(_ state: BLERadio) {
        if state == .poweredOn { return connectAll() }
        for id in Array(links.keys) where links[id]?.connected == true {
            lost(id)
            links[id]?.connected = false
            links[id]?.subscribed = []
        }
        if !store.devices.isEmpty { changed() }
    }

    func transportDiscovered(_ adv: BLEAdvert) { suggest(adv) }

    func transportConnected(_ id: String) {
        guard owns(id) else { return }
        var l = links[id] ?? Link()
        l.connected = true
        l.retries = 0
        l.problem = nil
        l.subscribed = []
        links[id] = l
        host?.note("button-connected", ["connects": l.connects])
        transport.discover(id)
        changed()
    }

    func transportConnectFailed(_ id: String, _ error: BLEOpError) {
        guard owns(id), var l = links[id] else { return }
        if case .needsPairing(let why) = error { l.pairing = why }
        let wait = Self.retrySteps[min(l.retries, Self.retrySteps.count - 1)]
        l.retries += 1
        l.retryCancel = after(wait) { [weak self] in self?.connect(id) }
        links[id] = l
        host?.note("button-connect-failed", ["error": error.text, "retryS": Int(wait)])
        changed()
    }

    func transportDisconnected(_ id: String, _ error: BLEOpError?) {
        guard owns(id) else { return }
        lost(id)
        var l = links[id] ?? Link()
        l.connected = false
        l.subscribed = []
        if case .needsPairing(let why)? = error { l.pairing = why }
        links[id] = l
        if learning?.id == id { _ = learnStop(save: true) }
        host?.note("button-disconnected", ["error": error?.text ?? ""])
        // Reconnect when it comes back: iOS keeps a connect request pending with no time limit,
        // in the background too (bluetooth-central mode), so no scan is needed.
        connect(id)
        changed()
    }

    func transportServices(_ id: String, _ services: [BLEService]?, _ error: BLEOpError?) {
        guard owns(id) else { return }
        if case .needsPairing(let why)? = error { links[id]?.pairing = why }
        guard let svcs = services else { return changed() }
        if let reason = BLESafety.blockedReason(name: nil, services: svcs.map { $0.uuid }) {
            host?.note("button-refused", ["reason": reason])
            host?.emit("pairing", ["id": id, "message": "Removed: it has a \(reason) service."])
            forget(id)
            return
        }
        links[id]?.services = svcs
        rebuild(id)
        greetWatch(id)
    }

    func transportValue(_ id: String, service: String, char: String, _ value: Data?, notifying: Bool, _ error: BLEOpError?) {
        guard owns(id) else { return }
        if case .needsPairing(let why)? = error { links[id]?.pairing = why; return changed() }
        guard error == nil, let v = value, notifying else { return }
        let t = now()
        if learning?.id == id {
            return learnNotify(NotifyRecord(t: t, service: service, characteristic: char, value: v.map { String(format: "%02X", $0) }.joined()))
        }
        if let a = profile(id)?.audio, ButtonProfiles.norm(a) == ButtonProfiles.norm(char) { onAudio?(id, v); return }
        guard let dec = links[id]?.decoder else { return }
        let evs = dec.feed(characteristic: char, value: v)
        if let omi = dec.omi {
            host?.note("omi-button", ["note": omi.lastNote, "firmware": omi.firmware.rawValue, "lost": omi.lost])
        }
        for ev in evs {
            guard ev.afterMs > 0 else { handle(id, ev, t: t); continue }
            // A tap the device reported as one event: its down and up apart (OmiButtonCodec).
            delayedSeq += 1
            let k = "\(id)|\(delayedSeq)"
            delayed[k] = after(ev.afterMs / 1000) { [weak self] in
                guard let self, self.delayed.removeValue(forKey: k) != nil else { return }
                self.handle(id, ev, t: t + ev.afterMs)
            }
        }
    }

    func transportWrote(_ id: String, service: String, char: String, _ error: BLEOpError?) {}

    func transportNotifyState(_ id: String, service: String, char: String, on: Bool, _ error: BLEOpError?) {
        guard owns(id), links[id] != nil else { return }
        if let e = error {
            if case .needsPairing(let why) = e {
                links[id]?.pairing = why
                host?.emit("pairing", ["id": id, "message": "Your button asked to pair. If iOS shows Pair, tap Pair."])
            } else {
                links[id]?.problem = "could not listen to \(char): \(e.text)"
            }
            host?.note("button-subscribe-failed", ["char": char, "error": e.text])
        } else if on {
            links[id]?.subscribed.insert(char)
            links[id]?.pairing = nil
        } else {
            links[id]?.subscribed.remove(char)
        }
        changed()
    }

    func transportRestored(_ ids: [(id: String, name: String?, connected: Bool)]) {
        for p in ids where owns(p.id) {
            if p.connected {
                var l = links[p.id] ?? Link()
                l.connected = true
                links[p.id] = l
                transport.discover(p.id)
            } else {
                connect(p.id)
            }
        }
        host?.note("button-restored", ["count": ids.filter { owns($0.id) }.count])
    }
}

// MARK: - fake radio with buttons (tests, and the simulator with FV_BLE_FAKE=buttons)

/// Two buttons, scripted: "PTT-M1A2B" as the Pryme BT-PTT-Z-SMART is expected to be (services
/// battery 180F/2A19 and FFE0 with FFE1 read, write, notify; one byte, a bitmask: 01 talk,
/// 10 channel up, 08 channel down, 00 all up) and "Mystery Btn", an unknown button for learn
/// mode (a vendor service; AA01 press, AA00 release on one characteristic, battery notifications
/// besides). Like iOS, a connect to a device out of range stays pending until it comes back.
final class FakeButtonRadio: BLETransport {
    static let pryme = "00000000-0000-0000-0000-0000000B0771"
    static let mystery = "00000000-0000-0000-0000-0000000B0772"
    static let vendorService = "6E400001-B5A3-F393-E0A9-E50E24DCCA9E"
    static let vendorChar = "6E400003-B5A3-F393-E0A9-E50E24DCCA9E"

    struct Device {
        var adv: BLEAdvert
        var services: [BLEService]
        var present = true
        var pairingFor: Set<String> = []
    }

    weak var delegate: BLETransportDelegate?
    var state: BLERadio = .unknown
    var authorization = "allowedAlways"
    private(set) var started = false
    var devices: [String: Device] = [:]
    var delay: TimeInterval = 0.005
    private(set) var connected: Set<String> = []
    private(set) var pending: Set<String> = []
    private(set) var notifying: [String: Set<String>] = [:]
    private(set) var connectCalls: [String] = []
    private(set) var discoverCalls: [String] = []
    private(set) var scans = 0

    private func later(_ body: @escaping () -> Void) { DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: body) }

    func start() {
        guard !started else { return }
        started = true
        later { self.state = .poweredOn; self.delegate?.transportState(.poweredOn) }
    }

    func scan(services: [String]?, allowDuplicates: Bool) {
        scans += 1
        later {
            for d in self.devices.values.sorted(by: { $0.adv.id < $1.adv.id }) where d.present && !self.connected.contains(d.adv.id) {
                self.delegate?.transportDiscovered(d.adv)
            }
        }
    }

    func stopScan() {}
    func connectedToSystem(services: [String]) -> [(id: String, name: String?)] { [] }

    func connect(_ id: String) -> Bool {
        guard devices[id] != nil else { return false }
        connectCalls.append(id)
        pending.insert(id)
        if devices[id]!.present { later { self.complete(id) } }
        return true
    }

    private func complete(_ id: String) {
        guard pending.contains(id), devices[id]?.present == true, state == .poweredOn else { return }
        pending.remove(id)
        connected.insert(id)
        delegate?.transportConnected(id)
    }

    func disconnect(_ id: String) {
        pending.remove(id)
        guard connected.remove(id) != nil else { return }
        notifying[id] = []
        later { self.delegate?.transportDisconnected(id, nil) }
    }

    func discover(_ id: String) {
        discoverCalls.append(id)
        let s = devices[id]?.services
        later { self.delegate?.transportServices(id, s, nil) }
    }

    func read(_ id: String, service: String, char: String) {}
    /// Every write, in order (a watch's status and clock).
    private(set) var writes: [(id: String, service: String, char: String, data: Data)] = []
    func write(_ id: String, service: String, char: String, data: Data, withResponse: Bool) {
        writes.append((id, service, char, data))
        later { self.delegate?.transportWrote(id, service: service, char: char, nil) }
    }
    func canSendWithoutResponse(_ id: String) -> Bool { false }

    func setNotify(_ id: String, service: String, char: String, on: Bool) {
        if devices[id]?.pairingFor.contains(char) == true {
            return later { self.delegate?.transportNotifyState(id, service: service, char: char, on: on, .needsPairing("Encryption is insufficient.")) }
        }
        if on { notifying[id, default: []].insert(char) } else { notifying[id]?.remove(char) }
        later { self.delegate?.transportNotifyState(id, service: service, char: char, on: on, nil) }
    }

    // MARK: scripting

    /// A notification, if the device is connected and he subscribed to that characteristic.
    @discardableResult
    func send(_ id: String, _ hex: String, char: String = "FFE1") -> Bool {
        guard connected.contains(id), notifying[id]?.contains(char) == true, let d = BLEDecode.parseHex(hex) else { return false }
        let svc = devices[id]?.services.first { $0.chars.contains { $0.uuid == char } }?.uuid ?? ""
        later { self.delegate?.transportValue(id, service: svc, char: char, d, notifying: true, nil) }
        return true
    }

    /// Out of range or asleep: the link drops (supervision timeout).
    func vanish(_ id: String) {
        devices[id]?.present = false
        if connected.remove(id) != nil {
            notifying[id] = []
            later { self.delegate?.transportDisconnected(id, .other("The connection has timed out unexpectedly.")) }
        }
    }

    /// Back in range: a pending connect completes.
    func reappear(_ id: String) {
        devices[id]?.present = true
        if pending.contains(id) { later { self.complete(id) } }
    }

    func radio(_ s: BLERadio) {
        state = s
        if s != .poweredOn {
            for id in connected { notifying[id] = [] }
            connected = []
            pending = []
        }
        later { self.delegate?.transportState(s) }
    }

    static let pinetime = "00000000-0000-0000-0000-0000000B0773"
    static let aoService = "A0A00000-6167-4F70-9E2D-506954696D65"

    /// A PineTime with the Agent Operator firmware (stock: no Agent Operator service).
    func addPineTime(stock: Bool = false) {
        var svcs = [BLEService(uuid: "180F", chars: [BLEChar(uuid: "2A19", props: ["read", "notify"], descriptors: ["2902"])]),
                    BLEService(uuid: "1805", chars: [BLEChar(uuid: "2A2B", props: ["read", "write"])])]
        if !stock {
            svcs.append(BLEService(uuid: Self.aoService, chars: [
                BLEChar(uuid: "A0A00001-6167-4F70-9E2D-506954696D65", props: ["read", "notify"], descriptors: ["2902"]),
                BLEChar(uuid: "A0A00002-6167-4F70-9E2D-506954696D65", props: ["write", "writeWithoutResponse"]),
            ]))
        }
        devices[Self.pinetime] = Device(
            adv: BLEAdvert(id: Self.pinetime, name: "InfiniTime", localName: "InfiniTime", rssi: -55, manufacturer: nil, services: [], txPower: nil, connectable: true),
            services: svcs)
    }

    static let omi = "00000000-0000-0000-0000-0000000B0774"
    static let omiButton = "23BA7925-0000-1000-7450-346EAC492E92"
    static let omiAudio = "19B10001-E8F2-537E-4F6C-D104768A1214"
    static let omiHaptic = "CAB1AB96-2EA5-4F4D-BB56-874B72CFC984"
    static let smpChar = "DA2E7828-FBCE-4E01-AE9E-261174997C48"

    /// An Omi pendant (CV1) as its firmware lays it out: button, audio, haptic, settings, battery,
    /// and the firmware update service (SMP), which the app must never write to.
    func addOmi() {
        devices[Self.omi] = Device(
            adv: BLEAdvert(id: Self.omi, name: "Omi", localName: "Omi", rssi: -50, manufacturer: nil, services: [], txPower: nil, connectable: true),
            services: [
                BLEService(uuid: "180F", chars: [BLEChar(uuid: "2A19", props: ["read", "notify"], descriptors: ["2902"])]),
                BLEService(uuid: "23BA7924-0000-1000-7450-346EAC492E92", chars: [BLEChar(uuid: Self.omiButton, props: ["read", "notify"], descriptors: ["2902"])]),
                BLEService(uuid: "19B10000-E8F2-537E-4F6C-D104768A1214", chars: [
                    BLEChar(uuid: Self.omiAudio, props: ["read", "notify"], descriptors: ["2902"]),
                    BLEChar(uuid: "19B10002-E8F2-537E-4F6C-D104768A1214", props: ["read"]),
                ]),
                BLEService(uuid: "CAB1AB95-2EA5-4F4D-BB56-874B72CFC984", chars: [BLEChar(uuid: Self.omiHaptic, props: ["write"])]),
                BLEService(uuid: "8D53DC1D-1DB7-4CD3-868B-8A527460AA84", chars: [BLEChar(uuid: Self.smpChar, props: ["write", "writeWithoutResponse", "notify"], descriptors: ["2902"])]),
            ])
    }

    static func bench() -> FakeButtonRadio {
        let r = FakeButtonRadio()
        let battery = BLEService(uuid: "180F", chars: [BLEChar(uuid: "2A19", props: ["read", "notify"], descriptors: ["2902"])])
        r.devices[pryme] = Device(
            adv: BLEAdvert(id: pryme, name: "PTT-M1A2B", localName: "PTT-M1A2B", rssi: -48, manufacturer: nil, services: [], txPower: nil, connectable: true),
            services: [battery, BLEService(uuid: "FFE0", chars: [BLEChar(uuid: "FFE1", props: ["read", "write", "notify"], descriptors: ["2902"])])])
        r.devices[mystery] = Device(
            adv: BLEAdvert(id: mystery, name: "Mystery Btn", localName: "Mystery Btn", rssi: -61, manufacturer: nil, services: [vendorService], txPower: nil, connectable: true),
            services: [battery, BLEService(uuid: vendorService, chars: [
                BLEChar(uuid: "6E400002-B5A3-F393-E0A9-E50E24DCCA9E", props: ["write"]),
                BLEChar(uuid: vendorChar, props: ["notify"], descriptors: ["2902"]),
            ])])
        return r
    }
}
