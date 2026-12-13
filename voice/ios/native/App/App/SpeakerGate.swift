// SpeakerGate.swift: the one speaker gate on the phone, live (2026-11-30). Rules and the list of
// sound paths in SpeakerGatePure.swift; the page's twin is web/routewatch.js.
//
// VoiceCore's route notifications feed it (NativeAudio.noteRoute); every sound start asks
// allows(who) right before it starts (test-speakergate.sh checks each start in the sources);
// SpeechOwner refuses the floor while it holds; at a hold, stopAll() silences every native
// speaker at once (VoiceCore's own players are paused by noteRoute itself). His choice comes from
// the page (routeOK: "Play on this phone" or a dictated send) or from a native send of his
// recording (PushToTalkLink, voice).
//
// Telemetry (to the bridge's client.log): speaker-gate {act: hold | release | blocked | choice |
// ignored, why, who, route, ms}. blocked is logged once per producer per hold.

import AVFoundation
import Foundation

/// The listening and thinking loops' plan now (CueLoud, SpeakerGatePure.swift; the page's
/// cueplan.js): the current output route, driving mode (the page's flag from its last sync, or
/// the motion detector's verdict while it owns driving mode) and the hidden tunables. Any thread.
/// Logged as cue-plan {loop, route, driving, play, gainDb, who} at each use.
enum CueLoudNow {
    static func plan(_ loop: CueLoop, who: String) -> (play: Bool, gainDb: Double) {
        let outs = AVAudioSession.sharedInstance().currentRoute.outputs.map { $0.portType.rawValue }
        let route = CueLoud.route(outs)
        let st = ActionStore.load()
        let driving = st.driving || DrivingMotion.shared.drivingNow
        let p = CueLoud.plan(loop, route: route, driving: driving, thinkingDb: st.cueLouderThinkingDb, listeningDb: st.cueLouderListeningDb)
        DispatchQueue.main.async {
            NativeEventLog.shared.send("cue-plan", ["loop": loop.rawValue, "route": route.rawValue, "out": outs.joined(separator: "+"),
                                                    "driving": driving, "play": p.play, "gainDb": p.gainDb, "who": who])
        }
        return p
    }

    /// The loop's buffer at the plan's gain (PTTCapture.amplified: peak at most -12 dBFS).
    static func louder(_ buf: AVAudioPCMBuffer, db: Double) -> AVAudioPCMBuffer {
        db > 0 ? PTTCapture.amplified(buf, db: db) : buf
    }

    /// The same as WAV data, for a plain AVAudioPlayer (its volume cannot go over 1). Mono.
    static func louderData(_ data: Data, db: Double) -> Data {
        guard db > 0, let buf = try? NativeAudio.decode(data), let c = louder(buf, db: db).floatChannelData else { return data }
        let n = Int(buf.frameLength)
        return NativeSpeakerPure.wav(samples: Array(UnsafeBufferPointer(start: c[0], count: n)), sampleRate: Int(buf.format.sampleRate))
    }
}

final class SpeakerGuard {
    static let shared = SpeakerGuard()
    private let lock = NSLock()
    private var g = SpeakerGate()
    private var blocked: Set<String> = []

    private func with<T>(_ f: (inout SpeakerGate) -> T) -> T { lock.lock(); defer { lock.unlock() }; return f(&g) }
    private static func now() -> Double { Date().timeIntervalSince1970 }

    static func classify(_ r: AVAudioSessionRouteDescription) -> GateRoute {
        if NativeAudio.hasHeadset(r) { return .headset }
        if NativeAudio.speakerOnly(r) { return .builtin }
        return .other
    }

    var holding: Bool { with { $0.holding } }
    var heldAt: Double { with { $0.heldAt } }
    var accepted: Bool { with { $0.accepted } }

    /// A route change (VoiceCore's queue). guardOn: fleetvoice.routeGuard with VoiceCore.
    @discardableResult
    func route(_ r: AVAudioSessionRouteDescription, headsetBefore: Bool?, guardOn: Bool, reason: String) -> SpeakerGate.Change {
        let c = with { $0.route(Self.classify(r), headsetBefore: headsetBefore, now: Self.now(), guardOn: guardOn) }
        switch c {
        case .hold:
            lock.lock(); blocked = []; lock.unlock()
            log(["act": "hold", "why": reason, "route": NativeAudio.routeName(r)])
            stopAll(why: "headset gone")
        case .release(let why):
            lock.lock(); blocked = []; lock.unlock()
            log(["act": "release", "why": why, "route": NativeAudio.routeName(r)])
        case .none: break
        }
        return c
    }

    /// His choice (any thread): "phone" (the page's routeOK) or "voice" (his recording was sent;
    /// saidAt: when it was recorded, seconds since 1970).
    func choose(_ why: String, saidAt: Double? = nil) {
        let (was, c) = with { g -> (Bool, SpeakerGate.Change) in let w = g.holding; return (w, g.choose(why, saidAt: saidAt)) }
        if case .release = c {
            lock.lock(); blocked = []; lock.unlock()
            log(["act": "choice", "why": why])
        } else if was {
            log(["act": "ignored", "why": why, "said": saidAt.map { Int(($0 - heldAt) * 1000) } ?? 0])
        }
    }

    /// May `who` start a sound now (any thread)? False while held and the output is the speaker.
    func allows(_ who: String) -> Bool {
        let out = Self.classify(AVAudioSession.sharedInstance().currentRoute)
        lock.lock()
        let ok = g.allows(out)
        let first = !ok && blocked.insert(who).inserted
        let ms = Int((Self.now() - g.heldAt) * 1000)
        lock.unlock()
        if first { log(["act": "blocked", "who": who, "ms": ms]) }
        return ok
    }

    /// The headset left: every native speaker stops now (VoiceCore's players are paused by
    /// noteRoute on its own queue). Each producer's next start is refused by allows().
    func stopAll(why: String) {
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                ActionTalk.shared.reply.cancel(why: why)
                ActionTalk.shared.speakerHeld()
                StatusCues.shared.speakerHeld()
            }
            PushToTalkLink.shared.stopReply(why: why) // the PTT reply and a pushed reply
            PushToTalkLink.shared.stopTone(why: why)
            ButtonSay.shared.stop()
        }
    }

    /// Simulator self-test (NativeAudio.simulate "headsetBack"): as a headset route.
    func simulateHeadsetBack() {
        if case .release = with({ $0.route(.headset, headsetBefore: false, now: Self.now()) }) {
            lock.lock(); blocked = []; lock.unlock()
            log(["act": "release", "why": "headset", "route": "simulated"])
        }
    }

    func status() -> [String: Any] {
        with { ["holding": $0.holding, "accepted": $0.accepted, "heldAt": $0.heldAt] }
    }

    private func log(_ d: [String: Any]) {
        DispatchQueue.main.async { NativeEventLog.shared.send("speaker-gate", d) }
    }
}
