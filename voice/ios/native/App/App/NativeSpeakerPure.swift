// NativeSpeakerPure.swift: the decisions of on-phone speech (NativeSpeaker.swift), with no
// Core ML, UIKit or Capacitor in it, so scripts/test-phonetts.sh compiles it alone on the Mac.
//
//  - which voices the phone speaks (the same rule as web/phonetts.js voiceKind and routeFor):
//    plain English Kokoro voices (af_, am_, bf_, bm_). A blend ("my:slug", "mix:a=0.6,b=0.4")
//    stays on the Mac (blends are not worth rebuilding on the phone), and so
//    does a voice of another language (the phone has only the English text frontend).
//  - the bridge's synthesis speed rule (voices.py clamp_synth_speed): 0.5 to 2.0, three
//    decimals. The saved speed goes to 4 (2026-11-12): speedSplit says what part is synthesis
//    and what part is a playback rate on top (web/voicespeed.js splitSpeed, the same rule).
//  - the clip as a 24 kHz mono 16-bit WAV, which both the page (a Blob) and NativeAudio.decode
//    (BgVoice) take.

import Foundation

enum SpeakerVoiceKind: String { case american, british, blend, other }

enum SpeakerRoute: Equatable {
    case phone(voice: String)
    case mac(why: String)
}

enum NativeSpeakerPure {
    static let defaultVoice = "af_heart" // the bridge's DEFAULT_VOICE

    static func voiceKind(_ voice: String) -> SpeakerVoiceKind {
        if voice.hasPrefix("my:") || voice.hasPrefix("mix:") { return .blend }
        let s = Array(voice.unicodeScalars)
        guard s.count >= 4, s[2] == "_", s[1] == "f" || s[1] == "m" else { return .other }
        let rest = s[3...]
        guard rest.allSatisfy({ ("a"..."z").contains($0) || ("0"..."9").contains($0) }) else { return .other }
        if s[0] == "a" { return .american }
        if s[0] == "b" { return .british }
        return .other
    }

    /// Where a sentence is made. mode: "phone" or "mac" (the user's setting); state: the engine's
    /// (only "ready" speaks); britishMac: British voices stay on the Mac (a switch).
    static func route(mode: String, state: String, voice: String?, britishMac: Bool = false) -> SpeakerRoute {
        guard mode == "phone" else { return .mac(why: "mac") }
        let v = (voice?.isEmpty == false) ? voice! : defaultVoice
        switch voiceKind(v) {
        case .blend: return .mac(why: "blend")
        case .other: return .mac(why: "language")
        case .british where britishMac: return .mac(why: "british")
        default: break
        }
        guard state == "ready" else { return .mac(why: state) }
        return .phone(voice: v)
    }

    static func clampSpeed(_ speed: Double?) -> Float {
        let s = (speed?.isFinite == true) ? speed! : 1.0
        return Float((min(2.0, max(0.5, s)) * 1000).rounded() / 1000)
    }

    // A reply's saved speed goes to 4x. The same split as web/voicespeed.js:
    // the clip is made at `synth` (Kokoro blurs words above about 1.25) and played at `rate`,
    // pitch kept. rateMax is the player's own limit: AVAudioPlayer stops at 2 (the locked
    // phone's reply speakers, PTTReplyPush and ActionReply), so there 4x is made at 2, played at 2.
    static let speedMax = 4.0
    static let synthMax = 2.0 // the bridge's synthesis cap (voices.py SYNTH_MAX)
    static let synthPref = 1.25 // made at the speed itself up to here (voicespeed.js SYNTH_PREF)

    static func speedSplit(_ speed: Double?, rateMax: Double = 2) -> (synth: Double, rate: Float) {
        let r3 = { (v: Double) in (v * 1000).rounded() / 1000 }
        let s = r3(min(speedMax, max(0.5, (speed?.isFinite == true) ? speed! : 1.0)))
        let synth = r3(min(synthMax, s, max(synthPref, s / max(1, rateMax))))
        return (synth, Float(r3(s / synth)))
    }

    /// Mono float samples in [-1, 1] as a 16-bit PCM WAV file.
    static func wav(samples: [Float], sampleRate: Int) -> Data {
        let n = samples.count
        var d = Data(capacity: 44 + n * 2)
        func u32(_ v: UInt32) { var x = v.littleEndian; withUnsafeBytes(of: &x) { d.append(contentsOf: $0) } }
        func u16(_ v: UInt16) { var x = v.littleEndian; withUnsafeBytes(of: &x) { d.append(contentsOf: $0) } }
        d.append(contentsOf: Array("RIFF".utf8)); u32(UInt32(36 + n * 2))
        d.append(contentsOf: Array("WAVE".utf8))
        d.append(contentsOf: Array("fmt ".utf8)); u32(16); u16(1); u16(1)
        u32(UInt32(sampleRate)); u32(UInt32(sampleRate * 2)); u16(2); u16(16)
        d.append(contentsOf: Array("data".utf8)); u32(UInt32(n * 2))
        var pcm = [Int16](repeating: 0, count: n)
        for i in 0..<n {
            var s = samples[i]
            if s.isNaN { s = 0 }
            s = max(-1, min(1, s))
            pcm[i] = Int16((s < 0 ? s * 32768 : s * 32767).rounded()).littleEndian
        }
        pcm.withUnsafeBytes { d.append(contentsOf: $0) }
        return d
    }

    // MARK: the Mac's phonemes
    // The Mac's word-to-sound step is used, with no duplicate code on the phone doing the same
    // thing. Each live sentence event carries
    // "ph": misaki's phonemes for it, made on the Mac (bridge phonemes.py) and sent inside the
    // event that brings the text. The phone's Kokoro speaks them as they are; the audio is still
    // made here. Kokoro's limit is 510 phonemes a pass (FluidAudio maxPhonemeLength).
    static let maxPhonemes = 510

    /// Kokoro's 114 symbols (the model's vocab: the Mac's config.json and the phone's Core ML
    /// vocab.json are the same, 2026-11-18). A symbol outside it is dropped by the model, so a
    /// pass with one is not spoken from (simulator, 2026-11-19: junk symbols made 0.8 s of noise
    /// for a 3.9 s sentence); the phone's own step reads the text instead.
    static let vocab: Set<Unicode.Scalar> = Set(" !\"(),.:;?AIOQSTWYabcdefhijklmnopqrstuvwxyz\u{e6}\u{e7}\u{f0}\u{f8}\u{14b}\u{153}\u{250}\u{251}\u{252}\u{254}\u{255}\u{256}\u{259}\u{25a}\u{25b}\u{25c}\u{25f}\u{261}\u{263}\u{264}\u{265}\u{268}\u{26a}\u{26f}\u{270}\u{272}\u{273}\u{274}\u{278}\u{279}\u{27b}\u{27d}\u{27e}\u{281}\u{282}\u{283}\u{288}\u{28a}\u{28b}\u{28c}\u{28e}\u{292}\u{294}\u{29d}\u{2a3}\u{2a4}\u{2a5}\u{2a6}\u{2a7}\u{2a8}\u{2b0}\u{2b2}\u{2c8}\u{2cc}\u{2d0}\u{303}\u{3b2}\u{3b8}\u{3c7}\u{1d4a}\u{1d5d}\u{1d7b}\u{2014}\u{201c}\u{201d}\u{2026}\u{2192}\u{2193}\u{2197}\u{2198}\u{ab67}".unicodeScalars)

    /// Usable phonemes from an event or a page call: 1 to 8 passes, none empty or over 510, every
    /// symbol in Kokoro's vocab.
    static func validPhonemes(_ any: Any?) -> [String]? {
        guard let ps = any as? [String], !ps.isEmpty, ps.count <= 8,
              ps.allSatisfy({ !$0.isEmpty && $0.unicodeScalars.count <= maxPhonemes && $0.unicodeScalars.allSatisfy { vocab.contains($0) } })
        else { return nil }
        return ps
    }

    /// The passes to speak for a clip with a preface: the lead's phonemes go in front of the
    /// first pass when they fit, else as a pass of their own.
    static func withLead(_ lead: String?, _ ps: [String]) -> [String] {
        guard let l = lead?.trimmingCharacters(in: .whitespaces), !l.isEmpty, !ps.isEmpty else { return ps }
        let joined = l + " " + ps[0]
        if joined.unicodeScalars.count <= maxPhonemes { return [joined] + ps.dropFirst() }
        return [l] + ps
    }

    /// A clip's text and the sentences known by their text: the phonemes of the text itself,
    /// or of a known sentence after a short preface ("From earlier:", "Fable speaking."), with
    /// the preface as lead (web/phonetts.js phonemesFor, the same rule).
    static func lookup(_ text: String, in known: [String: [String]]) -> (ph: [String], lead: String)? {
        if let ph = known[text] { return (ph, "") }
        let chars = Array(text)
        var i = 0
        while i < chars.count && i <= 60 {
            if chars[i] == " ", i > 0, let ph = known[String(chars[(i + 1)...])] {
                return (ph, String(chars[..<i]))
            }
            i += 1
        }
        return nil
    }

    /// Short and plain, for Settings.
    static func plainError(_ description: String, network: Bool, noSpace: Bool, download: Bool) -> String {
        if noSpace { return "Not enough free space on the phone (it needs about 300 MB)." }
        if network { return "Download stopped. Check the connection and tap Retry." }
        return download ? "Download failed. Tap Retry." : "Could not load the voice. Tap Retry."
    }

    /// iOS builds on which FluidAudio itself warns that Kokoro can crash inside Core ML
    /// (KokoroAneManager.isBnnsCrashProneOS: 26.4 and later, all of 27). Shown in Settings.
    static func crashProneOS(major: Int, minor: Int) -> Bool {
        if major >= 27 { return true }
        return major == 26 && minor >= 4
    }

    /// How the last run ended, for the crash guard (once the guard took an iOS background
    /// termination mid-sentence for a Core ML crash and rewrote the user's "On this phone" to
    /// "On the Mac"). inflight: a sentence was being made when the process ended (the
    /// breadcrumb set before synthesis and cleared after). faultSignal: the signal the app's own
    /// fault handler wrote down as it crashed (0: none). iOS ends an app with SIGKILL (a suspended
    /// app reclaimed, memory, a swipe-away, an install), which no handler sees, so no signal
    /// with the breadcrumb set means iOS ended it: not counted. Only a fault while a sentence was
    /// being made counts as the speech model's crash.
    static let faultSignals: [Int32] = [4, 5, 6, 8, 10, 11] // SIGILL, SIGTRAP, SIGABRT, SIGFPE, SIGBUS, SIGSEGV (Darwin)
    enum LastRun: String { case clean, ended, crashed }
    static func lastRun(inflight: Bool, faultSignal: Int32) -> LastRun {
        guard inflight else { return .clean }
        return faultSignals.contains(faultSignal) ? .crashed : .ended
    }
}

// MARK: - the fault mark (the crash guard's evidence, 2026-11-19)

/// A crash of the app (a fault signal: Core ML's BNNS crash is one) writes its signal number into
/// a small file before the process dies; iOS's own ends (SIGKILL) cannot be seen and write nothing.
/// The next launch reads it (NativeSpeakerPure.lastRun). The handler only writes one byte to a
/// file opened beforehand (async-signal-safe) and is installed only where no handler was set;
/// then it raises the signal again with the default action, so iOS reports the crash as before.
enum TtsFaultMark {
    private static var armed = false
    /// The file (Application Support; a test points it elsewhere).
    static var url: URL? = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?.appendingPathComponent("tts-fault-mark")

    /// The signal written by the last run (0: none); the file is emptied.
    static func readAndClear() -> Int32 {
        guard let u = url, let d = try? Data(contentsOf: u) else { return 0 }
        try? Data().write(to: u)
        return d.first.map { Int32($0) } ?? 0
    }

    /// From synthesize (NativeSpeaker is serial): once per process.
    static func arm() {
        guard !armed, let u = url else { return }
        armed = true
        try? FileManager.default.createDirectory(at: u.deletingLastPathComponent(), withIntermediateDirectories: true)
        let fd = open(u.path, O_WRONLY | O_CREAT | O_TRUNC, 0o600)
        guard fd >= 0 else { return }
        ttsFaultFD = fd
        for sig in NativeSpeakerPure.faultSignals {
            var old = sigaction()
            guard sigaction(sig, nil, &old) == 0, old.__sigaction_u.__sa_handler == nil, old.sa_flags & SA_SIGINFO == 0 else { continue } // someone else's: left alone
            var act = sigaction()
            act.__sigaction_u.__sa_handler = ttsFaultHandler
            act.sa_flags = SA_RESETHAND | SA_NODEFER
            sigemptyset(&act.sa_mask)
            sigaction(sig, &act, nil)
        }
    }
}

private var ttsFaultFD: Int32 = -1
/// Async-signal-safe only: one pwrite, then the default action and the same signal again, so the
/// process ends by it as it would have (and iOS reports the crash). Returning instead is not safe:
/// a Swift trap (brk, SIGTRAP) returned from was measured to spin at 100% CPU on macOS.
private func ttsFaultHandler(_ sig: Int32) {
    var b = UInt8(truncatingIfNeeded: sig)
    if ttsFaultFD >= 0 { _ = pwrite(ttsFaultFD, &b, 1, 0) }
    signal(sig, SIG_DFL)
    raise(sig)
}
