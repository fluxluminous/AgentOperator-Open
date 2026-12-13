// NavPausePure.swift: pause the spoken reply while a navigation app says a direction, and
// continue it from the same spot when the direction ends (2026-12-01). Decision logic only
// (no AVFoundation), compiled alone by ios/scripts/test-navpause.sh. The shell is NavPause.swift.
//
// The owner, driving with Apple Maps: the agent's voice and the directions talked at once. Asked
// whether to build the pause, he said: "Yes, please."
//
// What iOS gives (Apple docs, 2026-12-01): a nav app speaks with duckOthers and
// interruptSpokenAudioAndMixWithOthers. Our session is mixable and never spokenAudio, so we get
// no interruption, only ducking. Two readable values: isOtherAudioPlaying (any other app plays
// audio) and secondaryAudioShouldBeSilencedHint. On his drive (Dec 1, 6:10 PM, AirPods) every
// Maps direction set BOTH true, so the hint cannot tell a direction from music and is only logged.
// A direction: other audio that starts while a reply plays. Other audio already playing on the
// first reading of a poll (his music) latches: ignored until it stops. Known gaps, kept honest: a
// direction over his music is not seen; music he starts mid-reply pauses it up to maxHoldSec.
//
// Rules:
//  - Setting pauseForNav: "driving" (default: page driving mode or motion), "always", "off".
//  - A direction seen while a reply plays: pause it (one reading). Owners: the page (only with
//    the app in front; a page away may be frozen and could not resume), BgVoice, the Action
//    button's reply. Not Push to Talk: its pause stops the reply, which would skip it.
//  - Clear for resumeBeatSec: resume, only while our pause still holds (same owner, still
//    paused). Any other command (his tap, a button) drops the hold: his choice wins.
//  - That resume starts the interrupted sentence again (page and BgVoice; resumeAt). Every
//    other resume (his tap, a button, the lock screen) goes on from the spot.
//  - His own talking is never blocked: nothing here touches the mic; a resume due while he talks
//    is dropped (his talk decides the reply).
//  - At most maxHoldSec paused: then resume anyway and ignore that stretch of other audio until
//    it stops (a stuck reading or a mixable app that keeps playing never holds a reply).

import Foundation

enum NavPauseMode: String, Equatable {
    case driving, always, off

    /// From the synced setting; anything unknown or unset is the default (driving).
    static func parse(_ v: String?) -> NavPauseMode { NavPauseMode(rawValue: v ?? "") ?? .driving }

    func on(driving: Bool) -> Bool {
        switch self {
        case .always: return true
        case .driving: return driving
        case .off: return false
        }
    }
}

enum NavPauseRules {
    static let pollSec = 0.25
    static let resumeBeatSec = 0.8
    static let maxHoldSec = 20.0
    /// The owner reports its pause a moment later (BgVoice on its own queue): a reply still
    /// shown playing this soon after our pause is not someone else's resume.
    static let settleSec = 1.0
    /// Owners whose pause keeps the spot (resume continues it).
    static let owners: Set<String> = ["page", "bgvoice", "action"]

    /// A direction, or any other app's audio: the silence hint is ignored (a Maps direction sets
    /// it too). Audio already playing when the poll starts is kept out by the machine's latch.
    static func prompt(otherAudio: Bool, hint: Bool) -> Bool { otherAudio }

    /// Where a resume starts in the paused clip (seconds). A nav resume starts the interrupted
    /// sentence again (the owner, 2026-12-01: [the owner's words, omitted]
    /// ): BgVoice's clip is one sentence, so its start. Any other resume: from the spot.
    /// The page does the same in app.js (navRewinds); the Action button's clips hold several
    /// sentences (ReplyChunks, up to 280 characters) and keep the spot.
    static func resumeAt(pausedAt: Double, nav: Bool) -> Double { nav ? 0 : pausedAt }
}

enum NavAct: Equatable {
    case none
    case pause(owner: String)
    /// cap: resumed at maxHoldSec while the other audio still played.
    case resume(owner: String, heldMs: Int, cap: Bool)
    /// The hold ended without a resume (someone else acted, the reply ended, he is talking).
    case drop(owner: String, why: String)
    /// A direction seen but this reply is left alone (once per stretch of other audio).
    case skip(owner: String, why: String)
}

struct NavPauseMachine: Equatable {
    struct Hold: Equatable {
        var owner: String
        var at: Double
    }

    private(set) var hold: Hold?
    private(set) var clearSince: Double?
    /// After a cap resume: no new pause until the other audio stops.
    private(set) var latched = false
    /// A skip was logged in this stretch of other audio.
    private(set) var skipped = false
    /// The next reading is the first of a poll (the reply just started or resumed).
    private(set) var fresh = false

    /// The shell started its poll: other audio on the first reading was there before the reply.
    mutating func pollStarted() { fresh = true }

    /// Poll while this is true (the shell starts and stops its timer on it).
    static func wantsPoll(enabled: Bool, reply: NPState, owner: String?, holding: Bool) -> Bool {
        holding || (enabled && reply == .playing && owner != nil)
    }

    var holding: Bool { hold != nil }

    /// Another command reached the reply (his tap, a button, the lock screen): the hold is his now.
    mutating func otherCommand() -> NavAct {
        guard let h = hold else { return .none }
        hold = nil
        clearSince = nil
        return .drop(owner: h.owner, why: "command")
    }

    /// One reading. enabled: the setting with driving now. appActive: the app is in front.
    mutating func step(now: Double, prompt: Bool, enabled: Bool, reply: NPState, owner: String?,
                       appActive: Bool, talkOpen: Bool) -> NavAct {
        if !prompt { skipped = false; latched = false }
        let first = fresh
        fresh = false
        if let h = hold {
            if reply == .playing, owner == h.owner, now - h.at < NavPauseRules.settleSec { return .none }
            guard reply == .paused, owner == h.owner else {
                hold = nil
                clearSince = nil
                return .drop(owner: h.owner, why: reply == .none ? "ended" : reply == .playing ? "resumed" : "owner")
            }
            let held = Int(((now - h.at) * 1000).rounded())
            if now - h.at >= NavPauseRules.maxHoldSec - 0.01 {
                hold = nil
                clearSince = nil
                if talkOpen { return .drop(owner: h.owner, why: "talk") }
                latched = prompt
                return .resume(owner: h.owner, heldMs: held, cap: prompt)
            }
            if prompt { clearSince = nil; return .none }
            let since = clearSince ?? now
            clearSince = since
            guard now - since >= NavPauseRules.resumeBeatSec - 0.01 else { return .none } // timer jitter
            hold = nil
            clearSince = nil
            if talkOpen { return .drop(owner: h.owner, why: "talk") }
            return .resume(owner: h.owner, heldMs: held, cap: false)
        }
        guard prompt else { return .none }
        let o = owner ?? ""
        if first {
            // Playing before this reply (his music): not a direction, ignored until it stops.
            latched = true
            skipped = true
            return .skip(owner: o, why: "latched: audio at start")
        }
        let why: String? = latched ? "latched" : !enabled ? "off" : reply != .playing ? "not playing"
            : owner == nil ? "no owner" : !NavPauseRules.owners.contains(o) ? "owner"
            : (o == "page" && !appActive) ? "page away" : talkOpen ? "talk" : nil
        if let why {
            if skipped { return .none }
            skipped = true
            return .skip(owner: o, why: why)
        }
        hold = Hold(owner: o, at: now)
        clearSince = nil
        return .pause(owner: o)
    }
}
