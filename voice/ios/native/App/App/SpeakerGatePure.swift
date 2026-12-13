// SpeakerGatePure.swift: the one speaker gate on the phone, decision logic only (2026-11-30).
// Compiled alone by ios/scripts/test-speakergate.sh; SpeakerGate.swift is the live wrapper.
//
// The owner, 2026-11-30 8:40 AM: [the owner's words, omitted]
//
// 
// His client.log: AirPods gone 8:34:28 (device gone), the page held, "Play on this phone" never
// pressed; a swipe home at 8:35:08 released the shell's own unplug hold, whose _release posted
// routeOK, and VoiceCore took that as "speaker chosen". BgVoice then said a held reply (8:35:13)
// and the operator's [attention] message (8:36:52, 30 s) on the speaker. The old native guard
// also expired 10 minutes after the loss, and never covered the AVAudioPlayer speakers.
//
// Rules (the page's routewatch.js says the same):
//  1. The output was a headset and becomes the built-in speaker (or receiver) without his
//     choice: hold. Nothing new starts on the speaker: speech, cues, loops, from any producer.
//     What is sounding stops at once (the wrapper).
//  2. No expiry: the hold lasts until (3) or (4).
//  3. His choice ends it: "Play on this phone" (the page posts routeOK) or a dictated message of
//     his sent after the hold began (voice). Then the speaker is fine until a headset is back.
//     A touch, a key, a press, typed text, a listen or a stalled clip never do.
//  4. A headset is the output again: the hold ends (and a later loss holds again).
//  5. A route that is not the speaker (a headset, CarPlay, AirPlay) is never held.
//  6. Speaker from the start (no headset since launch): nothing holds.

import Foundation

enum GateRoute: String, Equatable {
    case headset // headphones, AirPods, a Bluetooth or USB headset, a car, AirPlay
    case builtin // the phone's own speaker or receiver
    case other   // nothing, or something unknown
}

struct SpeakerGate: Equatable {
    enum Change: Equatable {
        case none
        case hold
        case release(String) // "headset" | "phone" | "voice"
    }

    private(set) var holding = false
    private(set) var accepted = false // he chose the speaker (3), until a headset is back
    private(set) var heldAt: Double = 0
    private(set) var lastHeadset = false

    /// A route report (every change, and the current route at start). headsetBefore: the route
    /// before this change had a headset (nil: as this gate last saw it). guardOn: the switch
    /// (fleetvoice.routeGuard); off, nothing new holds.
    mutating func route(_ r: GateRoute, headsetBefore: Bool? = nil, now: Double, guardOn: Bool = true) -> Change {
        let before = headsetBefore ?? lastHeadset
        lastHeadset = r == .headset
        if r == .headset {
            accepted = false
            guard holding else { return .none }
            holding = false
            return .release("headset")
        }
        guard guardOn, r == .builtin, before, !accepted, !holding else { return .none }
        holding = true
        heldAt = now
        return .hold
    }

    /// His choice (3). why: "phone" (Play on this phone) or "voice" (a dictated message sent).
    /// saidAt: when the words were said; words said before the hold began do not end it.
    mutating func choose(_ why: String, saidAt: Double? = nil) -> Change {
        guard why == "phone" || why == "voice" else { return .none }
        if why == "voice", let s = saidAt, holding, s < heldAt { return .none }
        if why == "voice" && !holding { return .none } // nothing to end: the next loss still holds
        accepted = true
        guard holding else { return .none }
        holding = false
        return .release(why)
    }

    /// May a sound start now on this output? (1, 5)
    func allows(_ output: GateRoute) -> Bool { !(holding && output == .builtin) }
}

/// The native sound paths, each checks SpeakerGuard.shared.allows before it starts and is stopped
/// by SpeakerGuard.stopAll at a hold. test-speakergate.sh fails on a sound start in a file not
/// listed here, or a listed start with no allows() check before it.
enum SpeakerPaths {
    static let producers: [String: String] = [
        "voicecore": "AgentAudio.swift NativeAudio.play: the page's clips, BgVoice's speech, thinking and silence, the action name cue",
        "speechowner": "SpeechOwner.claim: every producer asks for the floor; held means wait",
        "action-cue": "ActionTalk.swift ActionCues.player: the Action button's cues",
        "action-loop": "ActionTalk.swift ActionSounds: the listening and sending loops",
        "status-think": "ActionTalk.swift StatusCues: the thinking pad while away",
        "action-reply": "ActionTalk.swift ActionReply: the Action button's spoken reply",
        "button-say": "ButtonLink.swift ButtonSay: an agent's name, tones, phrases",
        "button-listen": "ButtonLink.swift the listening sound (a system sound)",
        "ptt-push": "PTTReplyPush.swift: a pushed reply on a locked phone",
        "ptt-tone": "PushToTalkLink.swift: the listening tone and the cue on the capture engine",
        "ptt-reply": "PushToTalkLink.swift PTTReplyWatcher: the reply after a transmission",
    ]
}

// MARK: - the listening and thinking loops by route and driving mode (2026-11-30)
//
// The owner, by voice while driving: [the owner's words, omitted]
//
//
// The page's twin is web/cueplan.js: same ports, same table, same numbers.
//
// Routes (output port types): headset = a personal headset the mic does not hear (Headphones,
// BluetoothA2DPOutput, BluetoothHFP, BluetoothLE, USBAudio; any of them among the outputs wins);
// open = a loudspeaker the mic hears (Speaker, Receiver, CarAudio, AirPlay, LineOut; the gate
// above counts the last three as "headset" since they are not the phone's speaker); unknown =
// anything else. A car joined by plain Bluetooth (not CarPlay) reports BluetoothHFP: a headset.
//
//   listening  headset: play, +listeningDb in driving mode   open: silent   unknown: play, 0
//   thinking   headset: +thinkingDb in driving mode   open: +thinkingDb   unknown: as headset
// The gain is a plain factor on the same samples (PTTTone.gainFactor: peak at most -12 dBFS),
// under the system volume. Every other cue (the bloop, listen_stop, sending, fail) is untouched.

enum CueRoute: String, Equatable { case headset, open, unknown }
enum CueLoop: String, Equatable { case listening, thinking }

enum CueLoud {
    static let thinkingSpeakerDb = 6.0  // thinking on an open route
    static let thinkingDrivingDb = 6.0  // thinking in driving mode, any route
    static let listeningDrivingDb = 6.0 // listening in driving mode on a headset
    static let maxDb = 30.0             // the hidden tunables (cueLouderThinkingDb, cueLouderListeningDb) go 0 to this

    static let personalPorts: Set<String> = ["Headphones", "BluetoothA2DPOutput", "BluetoothHFP", "BluetoothLE", "USBAudio"]
    static let openPorts: Set<String> = ["Speaker", "Receiver", "CarAudio", "AirPlay", "LineOut"]

    /// The route of these output port types (AVAudioSession.Port raw values).
    static func route(_ outputs: [String]) -> CueRoute {
        if outputs.contains(where: { personalPorts.contains($0) }) { return .headset }
        if outputs.contains(where: { openPorts.contains($0) }) { return .open }
        return .unknown
    }

    /// A tunable as used: 0 to maxDb, nil or not finite: the fallback.
    static func clamp(_ v: Double?, _ fallback: Double) -> Double {
        guard let v, v.isFinite else { return fallback }
        return min(maxDb, max(0, v))
    }

    /// Whether the loop plays and its gain in dB.
    static func plan(_ loop: CueLoop, route: CueRoute, driving: Bool, thinkingDb: Double? = nil, listeningDb: Double? = nil) -> (play: Bool, gainDb: Double) {
        switch loop {
        case .listening:
            if route == .open { return (false, 0) }
            return (true, driving && route == .headset ? clamp(listeningDb, listeningDrivingDb) : 0)
        case .thinking:
            if route == .open { return (true, clamp(thinkingDb, thinkingSpeakerDb)) }
            return (true, driving ? clamp(thinkingDb, thinkingDrivingDb) : 0)
        }
    }
}
