// NowPlayingPure.swift: who answers a system media command, and what the lock screen shows
// (system media controls for agent speech). Decision logic only (no MediaPlayer,
// no audio), compiled alone by ios/scripts/test-nowplaying.sh.
//
// Pause in Control Center, from inside another app, silences whichever agent is speaking.
//
// Rules:
//  - Shown only while a reply is speaking or paused mid-reply. Status sounds (thinking,
//    sending, listening) are not media: never shown, and a command that arrives while only
//    a status sound plays is ignored (the targets are removed once nothing is shown, so it
//    rarely arrives at all).
//  - Owner (2026-11-12, one speech owner): whoever holds the speech floor (SpeechOwner.swift):
//    the page, BgVoice ("bgvoice"), the Action button's reply ("action"), Push to Talk's
//    ("ptt"). Every command acts on that one current item; no command can start a second
//    voice. A page that never asked for the floor (an older page) still owns its own reply.
//  - Next and Previous are offered only when the owner has one (MPRemoteCommand.isEnabled):
//    with nothing next, Next is greyed out and a press does nothing.
//  - A command the page owns while the app is not active also pauses the page's speaking
//    clip natively at once (pause and stop only): a frozen page acts when it wakes, the
//    sound stops now.
//  - An interruption (call, Siri, another app's audio) shows as paused; Play resumes.

import Foundation

enum NPState: String, Equatable {
    case none, playing, paused
}

enum NPCommand: String, CaseIterable {
    case play, pause, toggle, stop, next, previous
}

enum NPHandler: String, Equatable {
    case page, native, ignore
}

struct NPDecision: Equatable {
    let handler: NPHandler
    let act: String // pause, resume, stop, next, previous, or none
    let nativePause: Bool // the page owns it but may be frozen: pause its clip natively now
    var who: String = "" // the native owner that acts (bgvoice, action, ptt)
}

struct NowPlayingModel {
    var enabled = true
    var owner: String? // who holds the speech floor (SpeechOwner)
    var page: NPState = .none // the page's reply (it reports it)
    var pageBackend = "native" // "webkit": WebKit plays it and fills the card itself
    var pageSkips = SpeechSkips()
    var native: [String: NPState] = [:] // each native speaker's reply state
    var nativeSkips: [String: SpeechSkips] = [:]
    var interrupted = false

    /// Who the lock screen talks to: the floor's holder; with nobody on the floor, a page that
    /// plays without asking (older page).
    var who: String? {
        if let o = owner { return o }
        return page == .none ? nil : "page"
    }

    /// The reply state that commands act on.
    var state: NPState {
        guard enabled, let w = who else { return .none }
        if w == "page" { return pageBackend == "webkit" ? .none : page }
        return native[w] ?? .none
    }

    var skips: SpeechSkips {
        guard let w = who, state != .none else { return SpeechSkips() }
        return w == "page" ? pageSkips : nativeSkips[w] ?? SpeechSkips()
    }

    /// What the card says: an interruption shows as paused.
    var shown: NPState {
        let s = state
        return s == .playing && interrupted ? .paused : s
    }

    var rate: Double { shown == .playing ? 1 : 0 }

    func decide(_ cmd: NPCommand, appActive: Bool) -> NPDecision {
        let s = shown
        let act: String
        switch cmd {
        case .pause: act = s == .playing ? "pause" : "none"
        case .play: act = s == .paused ? "resume" : "none"
        case .toggle: act = s == .playing ? "pause" : s == .paused ? "resume" : "none"
        case .stop: act = s == .none ? "none" : "stop"
        case .next: act = s == .none || !skips.next ? "none" : "next"
        case .previous: act = s == .none || !skips.previous ? "none" : "previous"
        }
        guard act != "none", let w = who else { return NPDecision(handler: .ignore, act: "none", nativePause: false) }
        if w != "page" { return NPDecision(handler: .native, act: act, nativePause: false, who: w) }
        return NPDecision(handler: .page, act: act, nativePause: !appActive && (act == "pause" || act == "stop"))
    }
}

/// Clearing waits a moment: between two sentences (the next one still being fetched) the
/// reply is briefly not playing, and the card should not flicker away.
struct NPClearDelay {
    static let seconds: Double = 2
}
