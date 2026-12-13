// OmiPendant.swift: the Omi pendant as the owner's talk button and microphone (2026-11-21).
//
// The pendant is one of his Bluetooth buttons (ButtonLinkEngine, profile "omi-cv1", added under
// Settings > Connect a button): its button runs every press rule of the shared button model, in
// the app, in the background and locked. This file adds its microphone:
//  - while a pendant is linked its audio stream (19B10001) runs; notifications come here from the
//    engine, are put back into Opus frames (OmiAudioAssembler) and decoded to 16 kHz Int16 with
//    Apple's decoder (OmiOpusDecoder) on a queue of their own;
//  - with the talk mic on Pendant (the default; TalkMic, UserDefaults "talk_mic") the samples go
//    to NativeAudio.pendantPCM, which passes them on instead of the phone's or the headset's: the
//    page while it listens, a press's recording (from 0.5 s before the down, the pre-roll ring)
//    and the on-device transcription, unchanged. The audio session is never touched for it (the
//    one audio owner rule): the pendant's audio arrives over Bluetooth LE, not through the session.
//  - when listening truly starts (a press's listening cue, or the page's capture) the pendant
//    buzzes once (its motor, CAB1AB96 = 1, 100 ms): a silent "I am listening".
// Replies and cues play where they always do (AirPods when connected, else the phone): the CV1
// has no speaker.
//
// Telemetry (client.log): omi-link {on}, omi-audio (every 30 s while streaming: packets, frames,
// lost, dropped, decode failures), omi-buzz {why}, omi-talk-mic {mic}.

import Foundation

final class OmiPendant {
    static let shared = OmiPendant()

    private let q = DispatchQueue(label: "omi.audio", qos: .userInitiated)
    private var assembler = OmiAudioAssembler() // q
    private var decoder: OmiOpusDecoder?         // q
    private var lastReport = Date()               // q
    private var linked: Set<String> = []          // main
    private var source: String?                   // main: the pendant whose audio is used
    private var buzz = BuzzGate()                 // main
    private var attached = false

    private init() {}

    static var talkMic: TalkMic { TalkMic.parse(UserDefaults.standard.string(forKey: TalkMic.key)) }

    /// ButtonLink's init: the engine's audio, link and status hooks.
    func attach(_ engine: ButtonLinkEngine) {
        guard !attached else { return }
        attached = true
        engine.onAudio = { [weak self] id, v in self?.audio(id, v) }
        engine.onAudioLink = { [weak self] id, on in self?.link(id, on) }
        engine.deviceExtra = { [weak self] id in
            guard let self, engine.profile(id)?.audio != nil else { return nil }
            return ["talkMic": Self.talkMic.rawValue, "micLive": self.linked.contains(id) && NativeAudio.shared.pendantLive]
        }
    }

    /// The page's Settings choice (ButtonLink plugin setTalkMic). Main thread.
    func setTalkMic(_ m: TalkMic) {
        UserDefaults.standard.set(m.rawValue, forKey: TalkMic.key)
        apply()
        PushToTalkLink.tele("omi-talk-mic", ["mic": m.rawValue, "linked": !linked.isEmpty])
    }

    private func apply() {
        NativeAudio.shared.setPendant(wanted: PendantMic.wanted(mic: Self.talkMic, linked: source != nil))
    }

    private func link(_ id: String, _ on: Bool) {
        let was = linked.contains(id)
        if on { linked.insert(id) } else { linked.remove(id) }
        if source == nil || !linked.contains(source!) { source = linked.sorted().first }
        if was != on {
            q.async {
                self.assembler.reset()
                self.decoder?.reset()
            }
            if !on { NativeAudio.shared.pendantGone() }
            PushToTalkLink.tele("omi-link", ["on": on, "talkMic": Self.talkMic.rawValue])
        }
        apply()
    }

    /// An audio notification (main thread, as the radio delivers it): decoded off main.
    private func audio(_ id: String, _ v: Data) {
        guard id == source else { return } // one pendant's stream at a time
        q.async { [self] in
            if decoder == nil { decoder = OmiOpusDecoder() }
            guard let dec = decoder else { return }
            for f in assembler.feed(v) {
                NativeAudio.shared.pendantPCM(dec.decode(f))
            }
            if Date().timeIntervalSince(lastReport) >= 30 {
                lastReport = Date()
                let d: [String: Any] = ["packets": assembler.packets, "frames": assembler.frames, "lost": assembler.lostPackets,
                                        "dropped": assembler.dropped, "decoded": dec.decoded, "failed": dec.failed,
                                        "filled": dec.filled, "err": dec.lastError]
                DispatchQueue.main.async { PushToTalkLink.tele("omi-audio", d) }
            }
        }
    }

    /// Listening truly started (a press's cue, or the page's capture). With the pendant as the
    /// talk mic and its audio arriving, it buzzes once. Main thread.
    func listening(why: String) {
        guard source != nil, Self.talkMic == .pendant, NativeAudio.shared.pendantLive else { return }
        guard buzz.allow(at: Date().timeIntervalSince1970 * 1000) else { return }
        let n = ButtonLink.shared.engine.buzz()
        PushToTalkLink.tele("omi-buzz", ["why": why, "devices": n])
    }
}
