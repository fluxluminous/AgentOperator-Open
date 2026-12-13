// BgVoicePure.swift: what the app says while the page is away (2026-11-11, background audio).
//
// The owner: "being able to work while in other apps or while in lock screen is the entire purpose
// of this application". When the page goes hidden with a turn in flight (or a reply playing),
// it hands the turn to the shell (BgVoice.swift): the shell plays the thinking sound itself,
// listens to the bridge's stream for the reply, and speaks it through VoiceCore's player, so
// nothing depends on WebKit keeping the page awake. This file is the decision logic only (no
// audio, no network), compiled alone by ios/scripts/test-bgvoice.sh.
//
// Rules:
//  - One turn is spoken: the one the page was waiting for (its id, or the first turn that
//    starts after the hand-over while a reply is awaited). Replies to turns he did not start
//    are never spoken here; the page shows them on return.
//  - A confirm-only (quiet) turn and talk-back muted: nothing spoken.
//  - What the page had queued at the hand-over is played first, in order.
//  - Each sentence (turn:index) at most once; "spoken" means played to its end.
//  - Thinking plays while the turn is awaited and nothing is speaking; it stops at the first
//    sentence of the turn and at its end.
//  - A play that VoiceCore holds (the headset went away) stops everything: nothing goes on the
//    speaker, the rest stays unheard for the page.
//  - speakExternal (2026-11-11, routine-replies handoff; the page sends it for the session on
//    screen): another turn in the handed-over session (a sub-agent's message, a routine) is
//    spoken too when its reply is real: its sentences wait while the reply so far is short
//    (<= 40 characters and <= 6 words); at its end a no-op (<= 20 letters, digits and spaces)
//    or a twin of the previous short reply is dropped, anything else is said in order after
//    the target's. With it the plan does not finish when the target ends (cancel or the job's
//    time limit ends it).
//  - Acknowledgements (2026-12-06, the page's acksilent.js; the owner: [the owner's words, omitted]): a reply its
//    agent declared [ack] (the stream's `declared`) is shown, never spoken, here too, from the
//    sentence that declares it (the rest of that turn is dropped). A turn he did not start (its
//    turn_start's origin is not his message, and it is not [attention] or quiet: `gated`) waits
//    while it is still short (at most 200 characters and 2 sentences) with no question for him;
//    it goes out in order once it is longer or asks him, and at its end only when it is not an
//    acknowledgement. A turn his own message started is spoken as before, however short.

import Foundation

/// The page's reply-kind tests (web/replykind.js isShort, asksHim; acksilent.js toHisMessage),
/// for the background voice. Pure.
enum BgAck {
    static let shortChars = 200, shortSentences = 2

    /// Did his own message start this turn (origin "him", "answer" or none; a voice follow-up)?
    static func toHisMessage(origin: String?, followup: Bool = false) -> Bool {
        if followup { return true }
        let o = origin ?? ""
        return o.isEmpty || o == "him" || o == "answer"
    }

    /// A turn whose short "got it" stays silent (the page's ackGate.open rule).
    static func gated(origin: String?, followup: Bool, quiet: Bool, attention: Bool) -> Bool {
        !quiet && !attention && !toHisMessage(origin: origin, followup: followup)
    }

    private static func re(_ p: String, _ o: NSRegularExpression.Options = []) -> NSRegularExpression {
        try! NSRegularExpression(pattern: p, options: o)
    }
    private static let code = re("```[\\s\\S]*?```|`[^`\\n]*`")
    private static let link = re("\\w+://\\S+|\\[[^\\]\\n]*\\]\\([^)\\n]*\\)")
    private static let quoted = re("\"[^\"\\n]*\"|\u{201c}[^\u{201d}\\n]*\u{201d}|^\\s*>.*$", [.anchorsMatchLines])
    private static let question = re("\\w[\\w)\\]'\u{2019}\"]*\\?+(?=[\\s)*_\"'\u{2019}\u{201d}]|$)")
    private static let split = re("(?<=[.?!])\\s+|\\n+")
    private static let forHim = re("\\b(?:for|to|ask|tell|asks|tells|asking|telling|waiting for|waiting on) him\\b", [.caseInsensitive])
    private static let marks = re("[*_`#>]+")
    private static let space = re("\\s+")
    private static let word = re("\\w")

    private static func sub(_ r: NSRegularExpression, _ s: String, _ with: String) -> String {
        r.stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: with)
    }
    private static func has(_ r: NSRegularExpression, _ s: String) -> Bool {
        r.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil
    }
    private static func parts(_ s: String) -> [String] {
        var out: [String] = []
        var last = s.startIndex
        for m in split.matches(in: s, range: NSRange(s.startIndex..., in: s)) {
            guard let r = Range(m.range, in: s) else { continue }
            out.append(String(s[last..<r.lowerBound]))
            last = r.upperBound
        }
        out.append(String(s[last...]))
        return out
    }

    /// At most 200 characters (markdown marks and spacing folded) and 2 sentences.
    static func isShort(_ texts: [String]) -> Bool {
        let joined = texts.filter { !$0.isEmpty }.joined(separator: "\n")
        let plain = sub(space, sub(marks, joined, ""), " ").trimmingCharacters(in: .whitespaces)
        if plain.count > shortChars { return false }
        return parts(sub(code, joined, " x ")).filter { has(word, $0) }.count <= shortSentences
    }

    /// Ends by asking him something: a question mark (outside code, links, quotes) in one of
    /// the last two sentences, not a sentence about him in the third person.
    static func asksHim(_ texts: [String], name: String = "") -> Bool {
        let joined = texts.filter { !$0.isEmpty }.joined(separator: "\n")
        let clean = sub(quoted, sub(link, sub(code, joined, " "), " "), " ")
        let ps = parts(clean).map { $0.trimmingCharacters(in: .whitespaces) }.filter { has(word, $0) }
        return ps.suffix(2).contains { has(question, $0) && !aboutHim($0, name: name) }
    }

    private static func aboutHim(_ s: String, name: String) -> Bool {
        if has(forHim, s) { return true }
        let n = name.trimmingCharacters(in: .whitespaces)
        if n.isEmpty { return false } // no name configured: only "for him" and the like count (as web/replykind.js)
        let r = re("\\b" + NSRegularExpression.escapedPattern(for: n) + "\\b", [.caseInsensitive])
        let greet = re("^\\W*(?:(?:hi|hey|hello|ok|okay|thanks)\\W*)?$", [.caseInsensitive])
        for m in r.matches(in: s, range: NSRange(s.startIndex..., in: s)) {
            guard let rr = Range(m.range, in: s) else { continue }
            if !has(greet, String(s[s.startIndex..<rr.lowerBound])) { return true }
        }
        return false
    }
}

struct BgSentence: Equatable {
    let turn: String
    let index: Int
    let text: String
    var key: String? = nil // a buffer VoiceCore already has (the clip the page was playing)
    var at: Double = 0 // start position in that buffer, seconds
    var id: String { "\(turn):\(index)" }

    /// A whole reply said again away from the page (a Bluetooth button's single press: the reply
    /// on top of the page's screen, or one a switch of agents set aside): its sentences in index
    /// order, blanks and repeats dropped.
    static func reply(turn: String, lines: [(Int, String)]) -> [BgSentence] {
        var seen = Set<Int>()
        return lines.sorted { $0.0 < $1.0 }.compactMap { i, t in
            let x = t.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !x.isEmpty, seen.insert(i).inserted else { return nil }
            return BgSentence(turn: turn, index: i, text: x)
        }
    }
}

enum BgAction: Equatable {
    case thinking(Bool)
    case speak(BgSentence)
    case finish(String)
}

struct BgTurnPlan {
    let speakOn: Bool
    let thinkingOn: Bool
    let quiet: Set<String>
    private(set) var target: String?
    private(set) var awaiting: Bool
    private(set) var pending: [BgSentence] = []
    private(set) var playing: BgSentence?
    private(set) var spoken: [String] = []
    private(set) var seen: Set<String> = []
    private(set) var ended = false
    private(set) var held = false
    private(set) var finished: String?
    private(set) var thinkingNow = false
    private(set) var targetSentences = 0
    let speakExternal: Bool
    private struct Other { var held: [BgSentence] = []; var released = false }
    private var others: [String: Other] = [:]
    private(set) var lastShort: String? // the previous short reply (folded), for twins
    private(set) var dropped: [String] = [] // other turns dropped as no-ops or twins
    // System media controls (2026-11-11, NowPlaying.swift): Pause holds, Next skips the rest of
    // a turn, Previous says the turn again from its start.
    private(set) var paused = false
    private(set) var skipped: Set<String> = [] // turns Next skipped: the rest is never said here (nor on return)
    private(set) var history: [BgSentence] = [] // sentences started, oldest first (for Previous)
    // A talk the app records is open (NativeTalkGate, 2026-11-28): nothing new starts until his
    // message has gone; then what waited goes on, in order. Speech already playing is left alone.
    private(set) var talkHolding = false
    // Acknowledgements (2026-12-06, BgAck): turns kept silent, and why (for the log); turns he did
    // not start, held while they could still be a "got it".
    struct AckNote: Equatable { let turn: String; let how: String; let why: String }
    private(set) var silentTurns: Set<String> = []
    private(set) var ackNotes: [AckNote] = []
    private struct Gate { var held: [BgSentence] = []; var real = false }
    private var gates: [String: Gate] = [:]
    var name = "" // the owner's name as the page sent it, for "a question about him" (BgAck.asksHim)

    init(target: String?, awaiting: Bool, speakOn: Bool, thinkingOn: Bool, quiet: Set<String>, items: [BgSentence], alreadySpoken: Set<String> = [],
         speakExternal: Bool = false) {
        self.speakExternal = speakExternal
        self.target = target
        self.awaiting = awaiting
        self.speakOn = speakOn
        self.thinkingOn = thinkingOn
        self.quiet = quiet
        seen = alreadySpoken
        for s in items where !seen.contains(s.id) && speakOn {
            seen.insert(s.id)
            pending.append(s)
            if s.turn == target { targetSentences += 1 }
        }
    }

    /// Speaking the target is allowed (not quiet, talk-back on).
    private var speakTarget: Bool { speakOn && !(target.map { quiet.contains($0) } ?? false) }

    mutating func start() -> [BgAction] { advance() }

    /// A stream event (bridge: turn_open, turn_start, typed, sentence, turn_end, error, detached).
    /// declared: the reply kind its agent declared (the stream's `declared`: "ack", "news",
    /// "needs"); gated: a turn_start of a turn he did not start (BgAck.gated).
    mutating func event(_ type: String, turn: String?, index: Int? = nil, text: String? = nil, external: Bool = false,
                        declared: String? = nil, gated: Bool = false) -> [BgAction] {
        guard finished == nil else { return [] }
        let dec = declared?.lowercased()
        switch type {
        case "turn_start", "turn_open", "typed":
            if target == nil, awaiting, let t = turn, !external { target = t }
            if gated, let t = turn, gates[t] == nil, !silentTurns.contains(t) { gates[t] = Gate() }
        case "sentence":
            guard let t = turn, let i = index, let x = text else { return [] }
            if target == nil, awaiting, !external { target = t }
            guard !skipped.contains(t), !silentTurns.contains(t) else { return [] }
            if dec == "ack" { return silence(t, how: "declared", why: "declared") }
            let s = BgSentence(turn: t, index: i, text: x)
            if var g = gates[t], !g.real {
                guard !seen.contains(s.id), !g.held.contains(where: { $0.id == s.id }) else { return [] }
                g.held.append(s)
                let texts = g.held.map(\.text)
                if dec != "news" && dec != "needs" && BgAck.isShort(texts) && !BgAck.asksHim(texts, name: name) {
                    gates[t] = g // still could be a "got it": held
                    return advance()
                }
                g.real = true
                gates[t] = g
                var out: [BgAction] = []
                for h in g.held { out += accept(h) }
                return out
            }
            return accept(s)
        case "turn_end":
            guard let t = turn else { return [] }
            var out: [BgAction] = []
            if let g = gates.removeValue(forKey: t), !g.real, !g.held.isEmpty, !silentTurns.contains(t) {
                let texts = g.held.map(\.text)
                if dec == "ack" {
                    out += silence(t, how: "declared", why: "declared")
                } else if dec != "news" && dec != "needs" && BgAck.isShort(texts) && !BgAck.asksHim(texts, name: name) {
                    out += silence(t, how: "guessed", why: "not-his-message")
                } else {
                    for h in g.held { out += accept(h) }
                }
            }
            guard t == target else { return out + otherEnded(t) }
            ended = true
            awaiting = false
            return out + advance()
        case "error", "detached":
            ended = true
            awaiting = false
        default:
            return []
        }
        return advance()
    }

    /// A sentence that may be said (not silent, not held): the target's in order, another turn's
    /// by the speakExternal rules.
    private mutating func accept(_ s: BgSentence) -> [BgAction] {
        guard s.turn == target else { return otherSentence(s) }
        targetSentences += 1
        guard speakTarget else { return stopThinkingIfQuietReply() }
        guard !seen.contains(s.id) else { return [] }
        seen.insert(s.id)
        pending.append(s)
        return advance()
    }

    /// An acknowledgement: shown, never spoken. What of the turn is waiting is dropped (a sentence
    /// already playing ends as it is); the wait for the target is over.
    private mutating func silence(_ t: String, how: String, why: String) -> [BgAction] {
        guard !silentTurns.contains(t) else { return [] }
        silentTurns.insert(t)
        ackNotes.append(AckNote(turn: t, how: how, why: why))
        gates[t] = nil
        pending.removeAll { $0.turn == t }
        others[t] = nil
        if t == target { return stopThinkingIfQuietReply() }
        return advance()
    }

    // MARK: other turns (speakExternal)

    static func fold(_ s: String) -> String {
        s.lowercased().unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) || $0 == " " }.map(String.init).joined()
            .trimmingCharacters(in: .whitespaces)
    }
    static func isShort(_ s: String) -> Bool {
        s.count <= 40 && s.split(whereSeparator: { $0.isWhitespace }).count <= 6
    }
    static func isNoop(_ s: String) -> Bool { fold(s).count <= 20 }

    private mutating func otherSentence(_ s: BgSentence) -> [BgAction] {
        guard speakExternal, speakOn, !quiet.contains(s.turn), !seen.contains(s.id) else { return [] }
        seen.insert(s.id)
        var o = others[s.turn] ?? Other()
        if o.released {
            pending.append(s)
        } else {
            o.held.append(s)
            let joined = o.held.map(\.text).joined(separator: " ")
            if !Self.isShort(joined) { // long enough to be a real reply: say it
                o.released = true
                pending.append(contentsOf: o.held)
                o.held = []
            }
        }
        others[s.turn] = o
        return advance()
    }

    private mutating func otherEnded(_ t: String) -> [BgAction] {
        guard speakExternal, var o = others[t] else { return [] }
        others[t] = nil
        if !o.released, !o.held.isEmpty {
            let joined = o.held.map(\.text).joined(separator: " ")
            let key = Self.fold(joined)
            if Self.isNoop(joined) || key == lastShort {
                dropped.append(t)
            } else {
                pending.append(contentsOf: o.held)
            }
            lastShort = key
            o.held = []
        }
        return advance()
    }

    /// A quiet (or muted) reply arrived: the wait is over, nothing is said.
    private mutating func stopThinkingIfQuietReply() -> [BgAction] {
        awaiting = false
        return advance()
    }

    /// The clip being played ended. played: it rendered to its end.
    mutating func clipEnded(played: Bool) -> [BgAction] {
        guard let p = playing else { return [] }
        playing = nil
        if played { spoken.append(p.id) }
        return advance()
    }

    /// VoiceCore refused to play (the headset went away): stop, say nothing more.
    mutating func playHeld() -> [BgAction] {
        held = true
        if let p = playing { pending.insert(p, at: 0) }
        playing = nil
        var out: [BgAction] = []
        if thinkingNow { thinkingNow = false; out.append(.thinking(false)) }
        finished = "held"
        out.append(.finish("held"))
        return out
    }

    // MARK: media commands (the clip itself is paused, stopped or replaced by BgVoice)

    /// Pause: the clip playing holds (still `playing`), nothing new starts.
    mutating func pause() -> [BgAction] {
        guard finished == nil, !paused else { return [] }
        paused = true
        return advance()
    }

    /// Play after a pause: the held clip goes on (BgVoice), then the rest in order.
    mutating func resume() -> [BgAction] {
        guard finished == nil, paused else { return [] }
        paused = false
        return advance()
    }

    /// Next: the rest of the turn speaking now is dropped (never said here, unheard for the
    /// page); the next turn queued goes on. Returns no speak when there is none.
    mutating func skipTurn() -> [BgAction] {
        guard finished == nil, let t = playing?.turn ?? pending.first?.turn else { return [] }
        skipped.insert(t)
        playing = nil
        pending.removeAll { $0.turn == t }
        if t == target { awaiting = false; ended = true }
        paused = false
        return advance()
    }

    /// Previous: the turn speaking now again from its first sentence heard here.
    mutating func restartTurn() -> [BgAction] {
        guard finished == nil, let cur = playing ?? history.last else { return [] }
        let t = cur.turn
        var again: [BgSentence] = []
        var ids = Set<String>()
        for s in history.filter({ $0.turn == t }).sorted(by: { $0.index < $1.index }) where !ids.contains(s.id) {
            ids.insert(s.id)
            var x = s
            x.at = 0 // from the start of the clip
            again.append(x)
        }
        pending.removeAll { ids.contains($0.id) }
        pending.insert(contentsOf: again, at: 0)
        playing = nil
        paused = false
        return advance()
    }

    // MARK: side keys (2026-11-19): a sentence back or on within the turn speaking

    /// A sentence on: the one playing ends here (counted as said: he chose to skip it) and the
    /// next goes; past the turn's last one the turn ends as if it finished (the next turn, if
    /// any, goes on).
    mutating func sentenceForward() -> [BgAction] {
        guard finished == nil, let p = playing else { return [] }
        playing = nil
        spoken.append(p.id)
        paused = false
        return advance()
    }

    /// A sentence back: the one before it in this turn, then this one, however far into this
    /// one (the owner, 2026-11-21). At the turn's first sentence heard here: this one again.
    mutating func sentenceBack() -> [BgAction] {
        guard finished == nil, let cur = playing ?? (paused ? history.last : nil) else { return [] }
        let prev = history.filter { $0.turn == cur.turn && $0.index < cur.index }.max { $0.index < $1.index }
        var again: [BgSentence] = []
        for s in [prev, cur].compactMap({ $0 }) {
            var x = s
            x.at = 0
            again.append(x)
        }
        let ids = Set(again.map(\.id))
        pending.removeAll { ids.contains($0.id) }
        pending.insert(contentsOf: again, at: 0)
        playing = nil
        paused = false
        return advance()
    }

    /// A message back (a double press of Left, 2026-11-21): the turn heard before this one, from
    /// its first sentence heard here, then this one again from the sentence it was on (nothing of
    /// it is lost). No turn before it here: this turn from its start (restartTurn). Never by sentence.
    mutating func turnBack() -> [BgAction] {
        guard finished == nil, let cur = playing ?? (paused ? history.last : nil) else { return [] }
        var order: [String] = []
        for s in history where !order.contains(s.turn) { order.append(s.turn) }
        guard let i = order.firstIndex(of: cur.turn), i > 0 else { return restartTurn() }
        let prev = order[i - 1]
        var again: [BgSentence] = []
        var ids = Set<String>()
        for s in history.filter({ $0.turn == prev }).sorted(by: { $0.index < $1.index }) where !ids.contains(s.id) {
            ids.insert(s.id)
            var x = s
            x.at = 0
            again.append(x)
        }
        var c = cur
        c.at = 0
        if ids.insert(c.id).inserted { again.append(c) }
        pending.removeAll { ids.contains($0.id) }
        pending.insert(contentsOf: again, at: 0)
        playing = nil
        paused = false
        return advance()
    }

    /// A talk the app records opened (true) or every one closed (false). Opening while a clip is
    /// playing (or paused mid-clip) changes nothing: speech already going keeps today's rules.
    mutating func talk(_ open: Bool) -> [BgAction] {
        guard finished == nil, open != talkHolding else { return [] }
        if open && playing != nil { return [] }
        talkHolding = open
        return advance()
    }

    /// The page is back (or the job is cancelled): stop now.
    mutating func cancel(_ why: String) -> [BgAction] {
        guard finished == nil else { return [] }
        if let p = playing { pending.insert(p, at: 0) }
        playing = nil
        var out: [BgAction] = []
        if thinkingNow { thinkingNow = false; out.append(.thinking(false)) }
        finished = why
        out.append(.finish(why))
        return out
    }

    private mutating func advance() -> [BgAction] {
        guard finished == nil else { return [] }
        var out: [BgAction] = []
        if paused { // held by a media command: nothing starts, no thinking sound
            if thinkingNow { thinkingNow = false; out.append(.thinking(false)) }
            return out
        }
        if talkHolding && playing == nil { // his talk is open: no sentence and no thinking sound starts
            if thinkingNow { thinkingNow = false; out.append(.thinking(false)) }
            return out
        }
        if playing == nil, !held, !pending.isEmpty {
            let s = pending.removeFirst()
            playing = s
            history.append(s)
            if history.count > 400 { history.removeFirst() }
            if thinkingNow { thinkingNow = false; out.append(.thinking(false)) }
            out.append(.speak(s))
            return out
        }
        let wantThinking = thinkingOn && awaiting && playing == nil && pending.isEmpty && !(targetSentences > 0 && speakTarget)
        if wantThinking != thinkingNow {
            thinkingNow = wantThinking
            out.append(.thinking(wantThinking))
        }
        if playing == nil, pending.isEmpty, !awaiting, !speakExternal {
            finished = ended ? "turn ended" : "nothing awaited"
            out.append(.finish(finished!))
        }
        return out
    }
}

/// One native speaker of a session's reply while the page is away (phone test 2026-11-11,
/// 6:29 PM: BgVoice and the Action button's reply speaker said the same reply at once).
/// Speakers: "bgvoice" (BgVoice: armed by the page on hide; it has the hand-over, heard
/// marking, route-lost and mute rules), "action" (ActionReply), "ptt" (PTTReplyWatcher).
///  - BgVoice armed for a session holds it, and takes it over from anyone (they stop at once).
///  - A native send (Action button, Push to Talk, Bluetooth button) asks who speaks its reply:
///    BgVoice when armed for that session (it adopts the new turn), else the sender's speaker.
///  - Every speaker asks right before each player starts; only the holder may play.
/// So two players for one session's reply cannot be scheduled.
struct ReplySpeechOwners {
    private(set) var armed: String?                   // the session BgVoice is armed for
    private(set) var holders: [String: String] = [:]  // session -> who speaks its reply

    /// BgVoice armed for sid (nil: disarmed). Returns a speaker it displaced (stop it now).
    mutating func bgArmed(_ sid: String?) -> String? {
        if let old = armed, old != sid, holders[old] == "bgvoice" { holders[old] = nil }
        armed = sid
        guard let sid, !sid.isEmpty else { return nil }
        let was = holders[sid]
        holders[sid] = "bgvoice"
        return was == "bgvoice" ? nil : was
    }

    /// A native send in sid by `who` ("action" or "ptt"): who speaks the reply.
    mutating func assign(sid: String, from who: String) -> String {
        let o = armed == sid ? "bgvoice" : who
        holders[sid] = o
        return o
    }

    /// Right before a player starts: true only for the holder (a free session is taken).
    mutating func mayPlay(_ who: String, sid: String) -> Bool {
        if holders[sid] == nil { holders[sid] = who }
        return holders[sid] == who
    }

    func holder(_ sid: String) -> String? { holders[sid] }

    mutating func release(_ who: String, sid: String) {
        if holders[sid] == who { holders[sid] = nil }
    }
}

/// The talks the app records (Push to Talk, the always-on mic, the Action button), open from their
/// begin until his message has gone (the owner, 2026-11-28: [the owner's words, omitted]
///
/// ). The native twin of the page's NativeTalks (web/nativehold.js), fed by
/// the same "ptt" events, the page's done with a clip it took, and a sweep of the app's own store.
/// BgVoice starts no speech while one is open. Times in ms on the caller's clock.
struct NativeTalkGate: Equatable {
    static let openMaxMs = 31 * 60 * 1000.0 // no word for this long: a lost end (past the 30 minute hold cap, PTTPress.maxOpenMs; was 10)
    static let sendMaxMs = 30 * 1000.0      // released and being sent: speech waits at most this long
    static let goneGraceMs = 5000.0         // missing from the store this soon after its begin: not saved yet
    struct Talk: Equatable { var at: Double; var sending: Double? }
    private(set) var talks: [String: Talk] = [:]

    /// A "ptt" event. Returns true when the last open talk just closed.
    mutating func event(_ type: String, uid: String?, kept: Bool?, now: Double) -> Bool {
        let was = !talks.isEmpty
        guard let uid, !uid.isEmpty else { return false }
        if type == "begin" {
            for k in talks.keys where talks[k]?.sending == nil { talks[k]?.sending = now } // one recording at a time: an older one missed its end
            talks[uid] = Talk(at: now, sending: nil)
        } else if talks[uid] != nil {
            if type == "recording" || type == "offer" || (type == "end" && kept == true) {
                if talks[uid]?.sending == nil { talks[uid]?.sending = now }
            } else if ["end", "discarded", "stale", "sent", "failed"].contains(type) {
                talks[uid] = nil
            }
        }
        return was && talks.isEmpty
    }

    /// The page is done with a clip it took (sent it, or found no message in it).
    mutating func done(_ uid: String) -> Bool {
        let was = !talks.isEmpty
        talks[uid] = nil
        return was && talks.isEmpty
    }

    /// The app's own view of each open talk: "live" (still recording), its stored state, or nil
    /// (gone from the store). Returns true when the last open talk just closed.
    mutating func sweep(now: Double, state: (String) -> String?) -> Bool {
        let was = !talks.isEmpty
        for (uid, t) in talks {
            switch state(uid) {
            case "live"?, "recording"?: continue
            case nil: if now - t.at > Self.goneGraceMs { talks[uid] = nil }
            case "sent"?: talks[uid] = nil
            default: if t.sending == nil { talks[uid]?.sending = now }
            }
        }
        return was && talks.isEmpty
    }

    /// Open now (past its caps a talk is taken as over).
    mutating func open(now: Double) -> Bool {
        for (uid, t) in talks where t.sending.map({ now - $0 > Self.sendMaxMs }) ?? (now - t.at > Self.openMaxMs) { talks[uid] = nil }
        return !talks.isEmpty
    }
}
