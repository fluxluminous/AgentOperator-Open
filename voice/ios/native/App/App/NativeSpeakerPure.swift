// NativeSpeakerPure.swift: the decisions of on-phone speech (NativeSpeaker.swift), with no
// Core ML, UIKit or Capacitor in it, so scripts/test-phonetts.sh compiles it alone on the Mac.
//
//  - which voices the phone speaks (the same rule as web/phonetts.js voiceKind and routeFor):
//    plain English Kokoro voices (af_, am_, bf_, bm_), and since 2026-12-06 blends of them
//    ("my:slug" with its recipe, "mix:a=0.6,b=0.4"). A voice of another language stays on the
//    Mac (the phone has only the English text frontend), and so does a blend whose recipe the
//    phone does not know.
//  - blends (2026-12-06; the owner, Dec 5; Dec 6)
//    the bridge's own
//    recipe rule (blend.py clean_parts) and mix (blend_bytes), float for float, so a blended
//    voice sounds the same from the phone as from the Mac (test-phonetts.sh checks it against
//    the bridge's output for a real recipe, scripts/make-blend-fixture.py).
//  - the bridge's synthesis speed rule (voices.py clamp_synth_speed): 0.5 to 2.0, three
//    decimals. The saved speed goes to 4 (2026-11-12): speedSplit says what part is synthesis
//    and what part is a playback rate on top (web/voicespeed.js splitSpeed, the same rule).
//  - the clip as a 24 kHz mono 16-bit WAV, which both the page (a Blob) and NativeAudio.decode
//    (BgVoice) take.

import Foundation

enum SpeakerVoiceKind: String { case american, british, blend, other }

/// One voice of a blend and its weight (normalised: the weights of a recipe sum to 1).
struct BlendPart: Equatable {
    let voice: String
    let weight: Double
}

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

    /// Where a sentence is made. mode: "phone" or "mac" (his setting); state: the engine's
    /// (only "ready" speaks); britishMac: British voices stay on the Mac (a switch). blend: the
    /// recipe of a saved blend ("my:slug"), when the phone knows it; an inline "mix:" carries
    /// its own. A blend speaks on the phone when every part is an English voice; its lead (the
    /// heaviest part, the bridge's rule for the language) decides the British switch.
    static func route(mode: String, state: String, voice: String?, britishMac: Bool = false, blend: [BlendPart]? = nil) -> SpeakerRoute {
        guard mode == "phone" else { return .mac(why: "mac") }
        let v = (voice?.isEmpty == false) ? voice! : defaultVoice
        switch voiceKind(v) {
        case .blend:
            guard let parts = blend ?? (v.hasPrefix("mix:") ? parseMix(v) : nil) else { return .mac(why: "blend") }
            guard parts.allSatisfy({ [.american, .british].contains(voiceKind($0.voice)) }) else { return .mac(why: "language") }
            if britishMac, voiceKind(blendLead(parts)) == .british { return .mac(why: "british") }
        case .other: return .mac(why: "language")
        case .british where britishMac: return .mac(why: "british")
        default: break
        }
        guard state == "ready" else { return .mac(why: state) }
        return .phone(voice: v)
    }

    // MARK: blends (2026-12-06)

    static let blendMaxParts = 3 // blend.py MAX_PARTS
    static let packRows = 510, packCols = 256 // a Kokoro voice: 510 rows (by phoneme count) of 256 floats
    static var packFloats: Int { packRows * packCols }

    /// The bridge's NAME_RE: two lowercase letters, "_", lowercase letters or digits.
    static func plainName(_ v: String) -> Bool {
        let s = Array(v.unicodeScalars)
        guard s.count >= 4, s[2] == "_", s[0...1].allSatisfy({ ("a"..."z").contains($0) }) else { return false }
        return s[3...].allSatisfy { ("a"..."z").contains($0) || ("0"..."9").contains($0) }
    }

    /// Python's round(x, 4) for these weights: the exact binary value rounded to 4 decimals.
    static func round4(_ x: Double) -> Double { Double(String(format: "%.4f", x)) ?? x }

    /// blend.py clean_parts: 1 to 3 distinct known-shaped voices, a repeated voice's weights added
    /// (first place kept), zero weights dropped, weights normalised to sum 1 and rounded to 4
    /// decimals. nil where the bridge raises (a bad name, a negative weight, none, more than 3).
    static func cleanParts(_ raw: [(String, Double)]) -> [BlendPart]? {
        var order: [String] = []
        var w: [String: Double] = [:]
        for (v, x) in raw {
            guard plainName(v), x.isFinite, x >= 0 else { return nil }
            if w[v] == nil { order.append(v) }
            w[v, default: 0] += x
        }
        let kept = order.filter { (w[$0] ?? 0) > 0 }
        guard !kept.isEmpty, kept.count <= blendMaxParts else { return nil }
        let total = kept.reduce(0.0) { $0 + w[$1]! }
        return kept.map { BlendPart(voice: $0, weight: round4(w[$0]! / total)) }
    }

    /// A recipe as the page or voices.json gives it: [[voice, weight]] or [{voice, weight}].
    static func blendParts(_ any: Any?) -> [BlendPart]? {
        guard let list = any as? [Any], !list.isEmpty, list.count <= 8 else { return nil }
        var raw: [(String, Double)] = []
        for p in list {
            if let a = p as? [Any], a.count == 2, let v = a[0] as? String, let n = a[1] as? NSNumber {
                raw.append((v, n.doubleValue))
            } else if let d = p as? [String: Any], let v = d["voice"] as? String, let n = d["weight"] as? NSNumber {
                raw.append((v, n.doubleValue))
            } else {
                return nil
            }
        }
        return cleanParts(raw)
    }

    /// blend.py parse_mix: "mix:af_heart=0.6,am_michael=0.4" (a part without "=" weighs 1).
    static func parseMix(_ spec: String) -> [BlendPart]? {
        guard spec.hasPrefix("mix:") else { return nil }
        var raw: [(String, Double)] = []
        for item in spec.dropFirst(4).split(separator: ",", omittingEmptySubsequences: false) {
            let kv = item.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            let v = kv[0].trimmingCharacters(in: .whitespaces)
            let ws = kv.count > 1 ? String(kv[1]) : ""
            guard let x = ws.isEmpty ? 1 : Double(ws.trimmingCharacters(in: .whitespaces)) else { return nil }
            raw.append((v, x))
        }
        return cleanParts(raw)
    }

    /// The heaviest part (the first of equals): the bridge picks the blend's language by it.
    static func blendLead(_ parts: [BlendPart]) -> String {
        var best = parts.first?.voice ?? defaultVoice
        var bw = -1.0
        for p in parts where p.weight > bw { best = p.voice; bw = p.weight }
        return best
    }

    /// Phone only (2026-12-17, his rule):
    /// the voice the phone says a sentence in. A voice the phone makes is itself; a blend whose
    /// recipe it knows is itself when every part is English, else its heaviest English part; a
    /// blend it does not know, or another language, is the default voice. swapped: the asked
    /// voice when a stand-in is used (logged tts-local-swap), nil when it is the asked one.
    /// The same rule as web/phonetts.js phoneVoiceFor.
    static func standIn(voice: String?, blend: [BlendPart]? = nil) -> (voice: String, swapped: String?) {
        let v = (voice?.isEmpty == false) ? voice! : defaultVoice
        switch voiceKind(v) {
        case .american, .british: return (v, nil)
        case .blend:
            guard let parts = blend ?? (v.hasPrefix("mix:") ? parseMix(v) : nil) else { return (defaultVoice, v) }
            let english = parts.filter { [.american, .british].contains(voiceKind($0.voice)) }
            if english.count == parts.count, !parts.isEmpty { return (v, nil) }
            return english.isEmpty ? (defaultVoice, v) : (blendLead(english), v)
        case .other: return (defaultVoice, v)
        }
    }

    /// "am_michael=0.5,am_fenrir=0.3,bm_george=0.2": the recipe as one string (the cache key).
    static func recipeKey(_ parts: [BlendPart]) -> String {
        parts.map { "\($0.voice)=\(String(format: "%.4f", $0.weight))" }.joined(separator: ",")
    }

    /// The blended voice's file name on the phone, by recipe ("blend_" + FNV-1a 64 of the key):
    /// letters, digits and "_" only (FluidAudio's voice file rule), so a changed recipe is a new
    /// file and a blend id with the same recipe reuses it.
    static func blendFileName(_ parts: [BlendPart]) -> String {
        var h: UInt64 = 0xcbf2_9ce4_8422_2325
        for b in recipeKey(parts).utf8 { h = (h ^ UInt64(b)) &* 0x0000_0100_0000_01b3 }
        return "blend_" + String(format: "%016llx", h)
    }

    /// blend_bytes: the parts' style vectors summed by weight, element by element, in the
    /// bridge's arithmetic (Python: a float32 element times a double weight, added to the float32
    /// sum in double, stored back as float32), so the result is the bridge's to the bit. nil when
    /// the vectors differ in length or there are none.
    static func mix(_ packs: [[Float]], weights: [Double]) -> [Float]? {
        guard let n = packs.first?.count, n > 0, packs.count == weights.count, packs.allSatisfy({ $0.count == n }) else { return nil }
        var out = [Float](repeating: 0, count: n)
        out.withUnsafeMutableBufferPointer { o in
            for (p, w) in zip(packs, weights) {
                p.withUnsafeBufferPointer { a in
                    for i in 0..<n { o[i] = Float(Double(o[i]) + Double(a[i]) * w) }
                }
            }
        }
        return out
    }

    /// Raw little-endian float32 bytes (a voice pack file, the bridge's /api/voices/pack) as floats.
    static func floats(_ d: Data) -> [Float]? {
        guard d.count % 4 == 0, !d.isEmpty else { return nil }
        var out = [Float](repeating: 0, count: d.count / 4)
        _ = out.withUnsafeMutableBytes { d.copyBytes(to: $0) }
        return out
    }

    static func data(_ f: [Float]) -> Data { f.withUnsafeBufferPointer { Data(buffer: $0) } }

    static func clampSpeed(_ speed: Double?) -> Float {
        let s = (speed?.isFinite == true) ? speed! : 1.0
        return Float((min(2.0, max(0.5, s)) * 1000).rounded() / 1000)
    }

    // A reply's saved speed goes to 4x (the owner, 2026-11-12). The same split as web/voicespeed.js:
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

    // MARK: the Mac's phonemes (2026-11-18)
    // Each live sentence event carries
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

    // MARK: the vocoder's precision (2026-11-30, the garbled starts)
    // FluidAudio issue 1135: on a CPU with SME (A19 Pro, A20, M5) under iOS 27, Core ML
    // computes the fp16 Vocoder wrongly over about the first eighth of a clip (x_pre 25 to 65% off
    // at 26 of 36 lengths tested, 1 s to 23 s of speech); the same models are clean on the GPU and
    // on chips without SME. His phone is on iOS 27.2. FluidAudio 0.18.4 added the fix, the same
    // Vocoder compiled for fp32 (KokoroVocoder_v2, 49 MB, about 2.8x the Vocoder's time). Used
    // where the CPU has SME, and where that cannot be read (the safe side); older chips keep fp16.

    /// sme: the kernel's hw.optional.arm.FEAT_SME (1 or 0), nil when it cannot be read.
    static func vocoderFloat32(sme: Int?) -> Bool {
        guard let s = sme else { return true }
        return s != 0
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

    /// How the last run ended, for the crash guard (2026-11-19: at 11:48 PM Nov 18 the guard took
    /// an iOS background termination mid-sentence for a Core ML crash and rewrote his "On this
    /// phone" to "On the Mac"). inflight: a sentence was being made when the process ended (the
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

// MARK: stopping sentences nobody waits for (2026-12-12)
//
// The page asks for sentences it then no longer wants: Lightning round's clips of a stop he left
// or skipped, a reply his jump or his send cut, and a sentence past the page's 12 s cap that the
// Mac made instead. Each kept a share of the engine (requests run side by side and share it, there
// is no queue in front of it), so the sentence he was waiting for took longer (Dec 12, 2:48 AM).
// synthesize({id, group}) puts its request here; cancel({id}) or cancel({group}) stops it: one not
// started yet never reaches the engine, one being made stops at the engine's next stage boundary
// (FluidAudio checks Task cancellation between its Core ML stages and phoneme passes; a stage
// already running finishes first, it is never cut inside Core ML). Only that request's Swift Task
// is cancelled: the next request, a finished clip already handed to the page, the audio session
// and the mic are never touched (NativeSpeaker makes WAV data only).

/// A cancel that may come before the thing to cancel exists (the Task is made after the request is
/// registered): set(_:) runs it at once if cancel() came first. Thread-safe.
final class TtsCancelBox: @unchecked Sendable {
    private let lock = NSLock()
    private var cancelled = false
    private var action: (() -> Void)?

    var isCancelled: Bool { lock.lock(); defer { lock.unlock() }; return cancelled }

    func set(_ a: @escaping () -> Void) {
        lock.lock()
        if cancelled { lock.unlock(); a(); return }
        action = a
        lock.unlock()
    }

    func cancel() {
        lock.lock()
        if cancelled { lock.unlock(); return }
        cancelled = true
        let a = action
        action = nil
        lock.unlock()
        a?()
    }
}

/// The page's requests in flight, by id, with an optional group (one agent's prefetch, say).
/// Thread-safe; the plugin keeps one (AgentTTSPlugin.requests).
final class TtsRequests: @unchecked Sendable {
    private struct Entry { let group: String?; let box: TtsCancelBox }
    private let lock = NSLock()
    private var live: [String: Entry] = [:]
    private var early: [String] = [] // ids cancelled before they were registered, newest last
    static let earlyMax = 64

    /// Register a request. The box is already cancelled when cancel({id}) came first.
    func add(id: String, group: String?) -> TtsCancelBox {
        let box = TtsCancelBox()
        lock.lock()
        let pre = early.firstIndex(of: id)
        if let i = pre { early.remove(at: i) } else { live[id] = Entry(group: group, box: box) }
        lock.unlock()
        if pre != nil { box.cancel() }
        return box
    }

    /// The request ended (made, failed or stopped): a later cancel of it does nothing.
    func finish(id: String) {
        lock.lock(); live[id] = nil; lock.unlock()
    }

    /// Stop one request. true when it was in flight. An id not seen yet is remembered (the
    /// newest earlyMax) so a request registered after its cancel never starts.
    @discardableResult
    func cancel(id: String) -> Bool {
        lock.lock()
        let e = live.removeValue(forKey: id)
        if e == nil && !early.contains(id) {
            early.append(id)
            if early.count > Self.earlyMax { early.removeFirst(early.count - Self.earlyMax) }
        }
        lock.unlock()
        e?.box.cancel()
        return e != nil
    }

    /// Stop every request of a group; the ids stopped.
    @discardableResult
    func cancel(group: String) -> [String] {
        lock.lock()
        let ids = live.filter { $0.value.group == group }.map(\.key).sorted()
        let boxes = ids.compactMap { live.removeValue(forKey: $0)?.box }
        lock.unlock()
        for b in boxes { b.cancel() }
        return ids
    }

    var count: Int { lock.lock(); defer { lock.unlock() }; return live.count }
    func has(_ id: String) -> Bool { lock.lock(); defer { lock.unlock() }; return live[id] != nil }
}

// MARK: on-phone transcription for the shell's own recordings (2026-12-17)

enum PhoneSttPure {
    /// The 16-bit PCM inside a WAV (the shell's recordings: WavWriter, 16 kHz mono): the bytes of
    /// its "data" chunk, found by walking the chunks (not assuming a 44-byte header). nil: not a WAV.
    static func pcm(fromWav d: Data) -> Data? {
        let b = [UInt8](d)
        guard b.count >= 12, b[0] == 0x52, b[1] == 0x49, b[2] == 0x46, b[3] == 0x46,
              b[8] == 0x57, b[9] == 0x41, b[10] == 0x56, b[11] == 0x45 else { return nil }
        var i = 12
        while i + 8 <= b.count {
            let id = String(bytes: b[i..<i + 4], encoding: .ascii) ?? ""
            let len = Int(b[i + 4]) | Int(b[i + 5]) << 8 | Int(b[i + 6]) << 16 | Int(b[i + 7]) << 24
            let start = i + 8
            if id == "data" {
                // A writer that stopped before fixing the size leaves 0 or too much: take what is there.
                let end = (len <= 0 || start + len > b.count) ? b.count : start + len
                let n = (end - start) / 2 * 2
                return Data(b[start..<start + n])
            }
            i = start + len + (len & 1)
        }
        return nil
    }

    /// Which engine transcribes a recording: the one the page last used for a final clip when it
    /// is usable now, else Parakeet when it is in memory or on disk, else Apple when its model is
    /// installed. nil: none can (the recording is kept and tried again, never sent to the Mac).
    static func engine(last: String?, parakeet: String, apple: String) -> String? {
        let pk = ["ready", "loading", "downloaded"].contains(parakeet)
        let ap = apple == "ready"
        if last == "apple", ap { return "apple" }
        if pk { return "parakeet" }
        if ap { return "apple" }
        return nil
    }
}
