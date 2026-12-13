// SpeechOwnerPure.swift: the one speech owner, decision logic only (2026-11-12). Compiled alone
// by ios/scripts/test-speechowner.sh; SpeechOwner.swift is the live wrapper.
//
// The owner, 2026-11-11, four phone reports in one hour: two voices at once (pause [the owner's words, omitted]
// , the reply after a lock screen talk in two voices, Previous on the lock screen).
// "There should be just structural blocks to ensure that that is never even a possibility."
//
// The cause (his client.log): the page, kept awake in the background by the live microphone,
// spoke each reply as it streamed in, while the Action button's native reply speaker
// (ActionReply) waited for the turn to end and spoke the same reply again. The old token
// (ReplySpeechOwners) covered only the native speakers; the page was never asked.
//
// The floor: exactly one producer may make speech at a time, on the whole device.
// Producers: "page" (the web page's reply queue, in the shell through VoiceCore's players),
// "bgvoice" (BgVoice), "action" (ActionReply), "ptt" (PTTReplyWatcher), "cue" (a spoken cue:
// the agent's name at the start of a talk).
//
// Rules:
//  1. Every start asks first: a reply (automatic), or a replay, previous, resume or spoken cue
//     (he asked for it). Nothing may sound without the current grant (mayStart).
//  2. At most once per device: an automatic reply (sid + turn) that one producer has started is
//     refused to every other producer. Only something he asks for says it again.
//  3. Something he asks for always takes the floor: the current holder is told to stop, and the
//     new one may sound only once the old one confirmed it is silent (confirm).
//  4. An automatic start never cuts another producer: it waits while the floor is held (also
//     while paused: a pause holds the one current item), unless the holder went stale (no sound
//     and no word from it for staleAfter seconds: a page frozen or reloaded mid-reply).
//  5. The same producer moving on (the page's queue to its next reply) keeps the floor.
//  6. Invariant: players report when they start and stop sounding. Two producers sounding at
//     once is reported (and the one without the floor is stopped by the wrapper).
//  7. Started means heard (2026-11-12, report 4): an automatic reply counts as said by a
//     producer once its player is heard (an AVAudioPlayer started, VoiceCore rendered its
//     frames), not when the floor was granted. A producer that took the floor and made no sound
//     never keeps the reply from the others.
//  8. Must sound while away: with the app in the background or locked, the page holding an
//     automatic reply not heard within mustSoundWithin seconds of its grant loses the floor (the
//     wrapper stops it; the page hands the reply to the shell's background voice). It is refused
//     the same reply until the app is in front again.

import Foundation

enum SpeechKind: String, Equatable {
    case reply      // an automatic reply (or a spoken system line)
    case replay     // he asked to hear a reply again (a bubble, Play on the bar, Repeat)
    case previous   // Previous (the bar, the lock screen)
    case resume     // Play after a pause
    case cue        // a spoken cue (the agent's name when a talk starts)

    /// He asked for it: it may take the floor and may say a reply again.
    var asked: Bool { self != .reply }
}

struct SpeechClaim: Equatable {
    let who: String
    let kind: SpeechKind
    let sid: String
    let turn: String // the reply's turn id ("" when not a reply turn)
    var key: String { sid + "|" + turn }
}

struct SpeechGrant: Equatable {
    let token: Int
    let claim: SpeechClaim
    var paused = false
    var seen: Double // the last word from its producer (claim, report, sound)
    var at: Double = 0 // granted at
    var heard = false // its producer was heard since the grant (rule 7)
}

enum SpeechVerdict: Equatable {
    case granted(Int)                  // may sound now
    case afterStop(Int, stop: SpeechGrant) // stop that one first; may sound once it is confirmed
    case wait(String)                  // the floor is held: ask again later
    case deny(String)                  // never: this reply was started here already
}

struct SpeechOverlap: Equatable {
    let who: String     // the producer that just started sounding
    let with: [String]  // who was already sounding
    let holder: String? // who has the floor
}

struct SpeechArbiter {
    private(set) var current: SpeechGrant?
    private(set) var stopping: [Int: SpeechGrant] = [:] // told to stop, silence not confirmed yet
    private(set) var spoken: [String: String] = [:]      // reply key -> the producer that started it
    private var spokenOrder: [String] = []
    private(set) var sounding: [String: Double] = [:]    // producer -> since
    private(set) var silentBy: [String: Set<String>] = [:] // reply key -> producers silent with it while away (rule 8)
    private var nextToken = 0
    var staleAfter: Double = 8
    var mustSoundWithin: Double = 4
    /// Who rule 8 applies to: the page (its sound behind the lock screen is not ensured; the
    /// native speakers are built for the background and keep their own error handling).
    var mustSound: Set<String> = ["page"]
    static let spokenMax = 400
    /// The app is in the background or locked (kept by the wrapper). Back in front, the producers
    /// that were silent away may try again.
    var away = false {
        didSet { if !away { silentBy = [:] } }
    }

    var holder: String? { current?.claim.who }

    /// May the holder of token make sound now (it has the floor and the old one is silent)?
    func mayStart(_ token: Int) -> Bool { current?.token == token && stopping.isEmpty }

    func spokenBy(_ c: SpeechClaim) -> String? { c.turn.isEmpty ? nil : spoken[c.key] }

    mutating func request(_ c: SpeechClaim, now: Double) -> SpeechVerdict {
        if c.kind == .reply, let first = spokenBy(c), first != c.who { return .deny("spoken by \(first)") }
        if c.kind == .reply, away, !c.turn.isEmpty, silentBy[c.key]?.contains(c.who) == true { return .deny("silent here") }
        guard let cur = current else { return .granted(grant(c, now)) }
        if cur.claim.who == c.who { // its own next item: the producer has one player
            current = nil
            return .granted(grant(c, now, paused: false))
        }
        if c.kind.asked || stale(cur, now: now) {
            stopping[cur.token] = cur
            current = nil
            return .afterStop(grant(c, now), stop: cur)
        }
        return .wait(cur.paused ? "paused: \(cur.claim.who)" : "busy: \(cur.claim.who)")
    }

    private mutating func grant(_ c: SpeechClaim, _ now: Double, paused: Bool = false) -> Int {
        nextToken += 1
        current = SpeechGrant(token: nextToken, claim: c, paused: paused, seen: now, at: now)
        // Something he asked for counts at once; an automatic reply once it is heard (rule 7).
        if c.kind == .resume || c.kind == .replay || c.kind == .previous { markSpoken(c) }
        return nextToken
    }

    private mutating func markSpoken(_ c: SpeechClaim) {
        guard !c.turn.isEmpty, spoken[c.key] == nil else { return }
        spoken[c.key] = c.who
        spokenOrder.append(c.key)
        if spokenOrder.count > Self.spokenMax { spoken[spokenOrder.removeFirst()] = nil }
    }

    /// The producer's player is heard (an AVAudioPlayer started, VoiceCore rendered its frames):
    /// the holder's reply has started (rule 7).
    mutating func heard(_ who: String, now: Double) {
        guard var cur = current, cur.claim.who == who else { return }
        cur.seen = now
        if !cur.heard {
            cur.heard = true
            markSpoken(cur.claim)
        }
        current = cur
    }

    /// Rule 8: the holder of an automatic reply not heard mustSoundWithin seconds after its grant
    /// (the wrapper asks only while the app is away).
    func silent(_ token: Int, now: Double) -> Bool {
        guard let g = current, g.token == token, g.claim.kind == .reply, !g.paused, !g.heard,
              mustSound.contains(g.claim.who) else { return false }
        return now - g.at >= mustSoundWithin
    }

    /// Rule 8: the silent holder loses the floor. It is told to stop (it confirms, as on a revoke)
    /// and is refused that reply until the app is in front again. Returns the grant it held.
    mutating func dropSilent(_ token: Int, now: Double) -> SpeechGrant? {
        guard silent(token, now: now), let g = current else { return nil }
        stopping[g.token] = g
        current = nil
        if !g.claim.turn.isEmpty { silentBy[g.claim.key, default: []].insert(g.claim.who) }
        return g
    }

    func stale(_ g: SpeechGrant, now: Double) -> Bool {
        !g.paused && sounding[g.claim.who] == nil && now - g.seen > staleAfter
    }

    /// The producer told to stop is silent now. Returns true when the new holder may start.
    mutating func confirm(_ token: Int) -> Bool {
        stopping[token] = nil
        return stopping.isEmpty && current != nil
    }

    /// The holder is done (finished, stopped, cancelled). Returns true if it held the floor.
    @discardableResult
    mutating func release(_ token: Int) -> Bool {
        stopping[token] = nil
        guard current?.token == token else { return false }
        current = nil
        return true
    }

    /// Everything stops (a talk starts: VoiceBarge). Returns the grant that held the floor.
    mutating func revokeAll() -> SpeechGrant? {
        let cur = current
        if let cur { stopping[cur.token] = cur }
        current = nil
        return cur
    }

    /// The holder says it is alive, paused or not.
    mutating func report(_ token: Int, paused: Bool, now: Double) {
        guard current?.token == token else { return }
        current?.paused = paused
        current?.seen = now
    }

    /// A player of `who` starts (on) or stops sounding. An overlap when another producer was
    /// already sounding. heard: the start is audible as reported (an AVAudioPlayer, the page's
    /// WebKit audio); a VoiceCore player says heard later, once it renders (rule 7).
    mutating func sound(_ who: String, on: Bool, now: Double, heard isHeard: Bool = true) -> SpeechOverlap? {
        guard on else {
            sounding[who] = nil
            if current?.claim.who == who { current?.seen = now }
            return nil
        }
        sounding[who] = sounding[who] ?? now
        if current?.claim.who == who { current?.seen = now }
        if isHeard { heard(who, now: now) }
        let others = sounding.keys.filter { $0 != who }.sorted()
        return others.isEmpty ? nil : SpeechOverlap(who: who, with: others, holder: holder)
    }

    /// The page hands its reply to BgVoice as it goes to the background (and BgVoice hands it
    /// back on return): one speaker in two halves, so what one started the other may finish.
    /// The giver's queue is already silent (it flushed before arming): its grant is dropped.
    mutating func handOver(from: String, to: String) -> SpeechGrant? {
        for (k, v) in spoken where v == from { spoken[k] = to }
        guard let cur = current, cur.claim.who == from else { return nil }
        current = nil
        sounding[from] = nil
        return cur
    }

    /// A page that loaded again holds nothing (its queue is new).
    mutating func reset(_ who: String) -> SpeechGrant? {
        sounding[who] = nil
        guard let cur = current, cur.claim.who == who else { return nil }
        current = nil
        return cur
    }
}

/// What the lock screen's Next and Previous may do for the holder (MPRemoteCommand.isEnabled).
struct SpeechSkips: Equatable {
    var next = false
    var previous = false
}
