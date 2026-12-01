// NativeSpeaker.swift: text to speech on the phone, so only text has to come from the Mac.
//
// Why: voice output is made locally too, so only text ever has to cross the network. The Mac's Kokoro takes 1.1 to
// 2.5 s per sentence before any audio is sent; on the phone there is no network in the way and
// replies are spoken with the Mac reachable for text only.
//
// Engine: Kokoro-82M in Core ML through FluidAudio (the pod NativeTranscriber already uses,
// pinned in the Podfile): KokoroAneManager, the 7-stage chain, English frontend (Misaki
// dictionary, a small Core ML model for unknown words). The same model and the same voice ids
// (af_heart, bm_daniel, ...) as the Mac's voice service; the speed is part of the synthesis,
// as on the bridge. Blended voices and non-English voices are not made here: the page and
// BgVoice send those sentences to the Mac (NativeSpeakerPure.route). Apple's system voice is
// never used.
//
// Assets: about 90 MB on disk, measured in the simulator 2026-11-12 (the chain, the word-to-sound model, the dictionary) from Hugging Face
// (FluidInference/kokoro-82m-coreml, public), plus about 3 MB per voice on its first use (kept
// as 0.5 MB). Downloaded only when the page asks with prepare({download: true}) (the user's choice in
// Settings, or Retry), never bundled, never at launch. Loaded lazily (at launch only if on the
// phone and chosen), unloaded on a memory warning before Parakeet's model matters (a sentence
// then goes to the Mac while it loads again).
//
// Known risk: FluidAudio itself warns that on iOS 26.4 and later (all of iOS 27) Kokoro can
// crash inside Apple's Core ML after long use, uncatchable in the app (its issues 844, 889).
// Guard: a flag is set while a sentence is being made; if the app starts with it still set,
// it died there: the setting goes back to "mac" by itself and the page says so once.
//
// The page: Capacitor.Plugins.AgentTTS and window.fvNative.tts (pageScript).
//  status() -> {engine: {state, progress, error, sizeMB, caution, footprintMB}, mode, crashed}
//  configure({mode: "mac"|"phone", british: "phone"|"mac"}): remembered for BgVoice
//  prepare({download, voices}), voices({voices}), unload({why}), remove()
//  synthesize({text, voice, speed, ph?, lead?}) -> {wav: base64 WAV 24 kHz mono 16-bit, ms, sec, voice, g2p}
//    ph: the Mac's phonemes of the text (bridge phonemes.py, 2026-11-18), spoken as they are
//    (synthesizeFromPhonemes); lead: a preface the phone reads itself; g2p: "mac" or "phone".
//    Without ph (or if they fail) the phone reads the text with its own step, as before.
//  event "engine" {state, progress, error, ...}: unsupported, absent, downloading, downloaded
//  (on disk, not loaded), loading, ready, failed.
// BgVoice (page away): NativeSpeaker.backgroundClip, nil means "ask the bridge as before".

import Capacitor
import FluidAudio
import Foundation
import UIKit

@objc(AgentTTSPlugin)
public class AgentTTSPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "AgentTTSPlugin"
    public let jsName = "AgentTTS"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "configure", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "prepare", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "voices", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "synthesize", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "unload", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "remove", returnType: CAPPluginReturnPromise),
    ]

    /// Feature flag for the page, added after window.fvNative is defined (FleetVoiceShell).
    static let pageScript = WKUserScript(source: """
    if (window.fvNative) window.fvNative.tts = { version: 1, engine: "kokoro", sampleRate: 24000, phonemes: true };
    """, injectionTime: .atDocumentStart, forMainFrameOnly: true)

    override public func load() {
        NativeSpeaker.shared.emit = { [weak self] name, data in
            DispatchQueue.main.async { self?.notifyListeners(name, data: data) }
        }
    }

    @objc func status(_ call: CAPPluginCall) {
        Task { call.resolve(await NativeSpeaker.shared.status()) }
    }

    @objc func configure(_ call: CAPPluginCall) {
        NativeSpeaker.setConfig(mode: call.getString("mode"), british: call.getString("british"), resume: call.getBool("resume") ?? false)
        #if DEBUG
        // Simulator self-test only (simtest-phone-tts.js): make the engine fail ("error") or be
        // slower than the page's 12 s and BgVoice's 10 s limits ("slow"); "" is normal.
        if let f = call.getString("selftestFault") { NativeSpeaker.selftestFault = f }
        #endif
        Task { call.resolve(await NativeSpeaker.shared.status()) }
    }

    /// Load the engine if it is on the phone; download it first only with download: true
    /// (the user's choice in Settings). Resolves at once; progress comes as events.
    @objc func prepare(_ call: CAPPluginCall) {
        let download = call.getBool("download") ?? false
        let voices = (call.getArray("voices") as? [String]) ?? []
        Task {
            await NativeSpeaker.shared.prepare(download: download, voices: voices)
            call.resolve(await NativeSpeaker.shared.status())
        }
    }

    /// Fetch the voice files that are not on the phone yet (the sessions' voices).
    @objc func voices(_ call: CAPPluginCall) {
        let voices = (call.getArray("voices") as? [String]) ?? []
        Task {
            await NativeSpeaker.shared.wantVoices(voices)
            call.resolve([:])
        }
    }

    @objc func synthesize(_ call: CAPPluginCall) {
        guard let text = call.getString("text") else { return call.reject("synthesize needs text", "EINVAL") }
        let voice = call.getString("voice")
        let speed = call.getDouble("speed")
        // The Mac's phonemes of the text (web/phonetts.js synthArgs), and a preface the phone reads.
        let ph = NativeSpeakerPure.validPhonemes(call.getArray("ph"))
        let lead = call.getString("lead")
        Task {
            do {
                let r = try await NativeSpeaker.shared.synthesize(text: text, voice: voice, speed: speed, ph: ph, lead: lead)
                call.resolve(["wav": r.wav.base64EncodedString(), "ms": r.ms, "sec": (r.sec * 100).rounded() / 100, "voice": r.voice,
                              "g2p": r.g2p])
            } catch let e as TtsError {
                call.reject(e.message, e.code)
            } catch {
                call.reject(String(describing: error).prefix(200).description, "EFAILED")
            }
        }
    }

    @objc func unload(_ call: CAPPluginCall) {
        Task {
            await NativeSpeaker.shared.unload(why: call.getString("why") ?? "page")
            call.resolve(await NativeSpeaker.shared.status())
        }
    }

    /// Delete the downloaded model and voices.
    @objc func remove(_ call: CAPPluginCall) {
        Task {
            await NativeSpeaker.shared.remove()
            call.resolve(await NativeSpeaker.shared.status())
        }
    }
}

struct TtsError: Error {
    let message: String
    let code: String
}

actor NativeSpeaker {
    static let shared = NativeSpeaker()

    /// (event name, data) to the page. Set once by the plugin.
    nonisolated(unsafe) var emit: ((String, [String: Any]) -> Void)?

    private var manager: KokoroAneManager?
    #if DEBUG
    nonisolated(unsafe) static var selftestFault = ""
    #endif
    private var state = "absent"
    private var progress = 0.0
    private var error: String?
    private var task: Task<Void, Never>?
    private var busy = 0
    private var unloadWhenIdle = false
    private var sizeMB = 0
    private var memoryObserver: NSObjectProtocol?

    // MARK: the user's setting (UserDefaults, so BgVoice can read it with the page frozen)

    private static let modeKey = "fv.tts.mode"
    private static let britishKey = "fv.tts.british"
    private static let inflightKey = "fv.tts.inflight"
    private static let doneKey = "fv.tts.complete" // the download finished and the model loaded once

    /// How the last run ended (read once at first use; NativeSpeakerPure.lastRun). Never rewrites
    /// the user's setting: a crash of the speech model holds speech on the Mac for this
    /// launch only (crashedLastRun); the next launch tries the phone again. An end by iOS with a
    /// sentence in flight (no fault signal: a suspended app reclaimed, memory, an install) is
    /// logged and not counted.
    private static let lastRun: (verdict: NativeSpeakerPure.LastRun, signal: Int32) = {
        let d = UserDefaults.standard
        let inflight = d.bool(forKey: inflightKey)
        let sig = TtsFaultMark.readAndClear()
        d.set(false, forKey: inflightKey)
        let v = NativeSpeakerPure.lastRun(inflight: inflight, faultSignal: sig)
        switch v {
        case .clean: break
        case .crashed:
            NSLog("[AgentTTS] the speech model crashed the app last time (signal \(sig)): the Mac speaks until the app restarts; the setting is kept")
            DispatchQueue.main.async { NativeEventLog.shared.send("tts-local-crashed", ["native": true, "signal": Int(sig), "held": true]) }
        case .ended:
            NSLog("[AgentTTS] iOS ended the app while speech was being made last time: not a crash, the phone speaks")
            DispatchQueue.main.async { NativeEventLog.shared.send("tts-local-ended", ["native": true, "counted": false]) }
        }
        return (v, sig)
    }()
    private static var crashedLastRun: Bool { lastRun.verdict == .crashed }
    /// The Mac speaks for this launch (a crash last run), unless the user chose the phone again since.
    private static var holdResumed = false
    static var held: Bool { crashedLastRun && !holdResumed }

    /// The mode to speak with now: the user's setting, or the Mac while held. The setting is never changed here.
    static var mode: String {
        if held { return "mac" }
        return UserDefaults.standard.string(forKey: modeKey) == "phone" ? "phone" : "mac"
    }

    static var britishMac: Bool { UserDefaults.standard.string(forKey: britishKey) == "mac" }

    /// resume: the user chose "On this phone" again in Settings: the hold after a crash ends now.
    static func setConfig(mode: String?, british: String?, resume: Bool = false) {
        _ = lastRun
        if resume { holdResumed = true }
        if let m = mode { UserDefaults.standard.set(m == "phone" ? "phone" : "mac", forKey: modeKey) }
        if let b = british { UserDefaults.standard.set(b == "mac" ? "mac" : "phone", forKey: britishKey) }
    }

    private init() {
        Task { await self.observeMemory() }
    }

    // MARK: the Mac's phonemes, kept by sentence text (2026-11-18)
    // BgVoice's own stream, the page's forwarded events and its handover carry them; a clip of
    // that text (or of a preface before it) is spoken from them (synthesize). Bounded.

    private static let phLock = NSLock()
    nonisolated(unsafe) private static var phKnown: [String: [String]] = [:]
    nonisolated(unsafe) private static var phOrder: [String] = []

    nonisolated static func notePhonemes(text: String?, _ any: Any?) {
        guard let t = text?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty,
              let ps = NativeSpeakerPure.validPhonemes(any) else { return }
        phLock.lock(); defer { phLock.unlock() }
        if phKnown.updateValue(ps, forKey: t) == nil { phOrder.append(t) }
        while phOrder.count > 300 { phKnown.removeValue(forKey: phOrder.removeFirst()) }
    }

    nonisolated static func knownPhonemes(_ text: String) -> (ph: [String], lead: String)? {
        phLock.lock(); defer { phLock.unlock() }
        return NativeSpeakerPure.lookup(text, in: phKnown)
    }

    private func observeMemory() {
        guard memoryObserver == nil else { return }
        memoryObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: nil
        ) { _ in
            Task { await NativeSpeaker.shared.memoryWarning() }
        }
    }

    private func log(_ s: String) { CAPLog.print("AgentTTS: \(s)") }

    private func tele(_ ev: String, _ d: [String: Any]) {
        DispatchQueue.main.async { NativeEventLog.shared.send(ev, d) }
    }

    private func engineEvent() { emit?("engine", engineInfo()) }

    private func engineInfo() -> [String: Any] {
        var d: [String: Any] = ["state": state, "progress": (progress * 1000).rounded() / 1000,
                                "caution": Self.caution, "footprintMB": Self.footprintMB()]
        if let e = error { d["error"] = e }
        if sizeMB > 0 { d["sizeMB"] = sizeMB }
        return d
    }

    static var caution: Bool {
        let v = ProcessInfo.processInfo.operatingSystemVersion
        return NativeSpeakerPure.crashProneOS(major: v.majorVersion, minor: v.minorVersion)
    }

    /// The app's memory (phys_footprint, what jetsam counts), in MB.
    static func footprintMB() -> Int {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<integer_t>.size)
        let kr = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
            }
        }
        return kr == KERN_SUCCESS ? Int(info.phys_footprint / 1_048_576) : -1
    }

    // MARK: disk

    private static var root: URL? {
        (try? TtsCacheDirectory.ensure())?.appendingPathComponent(KokoroAneResourceDownloader.modelsSubdirectory)
    }
    private static var chainDir: URL? { root?.appendingPathComponent(Repo.kokoroAne.folderName) }
    private static var g2pDir: URL? { root?.appendingPathComponent(Repo.kokoro.folderName) }

    private static func filesPresent() -> Bool {
        guard let c = chainDir, let g = g2pDir else { return false }
        let fm = FileManager.default
        return ModelNames.KokoroAne.requiredModels.allSatisfy { fm.fileExists(atPath: c.appendingPathComponent($0).path) }
            && ModelNames.G2P.requiredModels.allSatisfy { fm.fileExists(atPath: g.appendingPathComponent($0).path) }
    }

    /// On the phone and known whole (a download that stopped half way leaves folders behind).
    private static func onDisk() -> Bool {
        UserDefaults.standard.bool(forKey: doneKey) && filesPresent()
    }

    private static func diskMB() -> Int {
        var total = 0
        for dir in [chainDir, g2pDir].compactMap({ $0 }) {
            guard let e = FileManager.default.enumerator(at: dir, includingPropertiesForKeys: [.fileSizeKey]) else { continue }
            for case let u as URL in e { total += (try? u.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0 }
        }
        return Int((Double(total) / 1_048_576).rounded())
    }

    private static func excludeFromBackup() {
        for dir in [chainDir, g2pDir].compactMap({ $0 }) {
            var d = dir
            var v = URLResourceValues()
            v.isExcludedFromBackup = true
            try? d.setResourceValues(v)
        }
    }

    private func refreshDisk() {
        guard ["absent", "downloaded", "failed"].contains(state), manager == nil, task == nil else { return }
        let on = Self.onDisk()
        if on && sizeMB == 0 { sizeMB = Self.diskMB() }
        if state == "failed" { if on { state = "downloaded" }; return }
        state = on ? "downloaded" : "absent"
    }

    // MARK: status, prepare

    func status() -> [String: Any] {
        refreshDisk()
        // crashed: the speech model crashed the app last run (held on the Mac for this launch);
        // ended: iOS ended it mid-sentence (not counted); hold: this shell keeps the user's setting.
        return ["engine": engineInfo(), "mode": Self.mode, "crashed": Self.crashedLastRun, "held": Self.held,
                "ended": Self.lastRun.verdict == .ended, "signal": Int(Self.lastRun.signal), "hold": true, "version": 1]
    }

    func prepare(download: Bool, voices: [String]) {
        if manager != nil || task != nil {
            engineEvent()
            if manager != nil { wantVoices(voices) }
            return
        }
        let onDisk = Self.onDisk()
        if !onDisk && !download {
            state = "absent"
            engineEvent()
            return
        }
        error = nil
        progress = onDisk ? 1 : 0
        state = onDisk ? "loading" : "downloading"
        engineEvent()
        unloadWhenIdle = false
        task = Task { await self.runLoad(download: !onDisk, voices: voices) }
    }

    private func runLoad(download: Bool, voices: [String]) async {
        let t0 = Date()
        let before = Self.footprintMB()
        do {
            if download {
                log("downloading Kokoro to \(Self.root?.path ?? "?")")
                _ = try await KokoroAneResourceDownloader.ensureModels(variant: .english) { p in
                    Task { await NativeSpeaker.shared.downloadProgress(p.fractionCompleted * 0.85) }
                }
                try await KokoroAneResourceDownloader.ensureG2PAssets { p in
                    Task { await NativeSpeaker.shared.downloadProgress(0.85 + p.fractionCompleted * 0.1) }
                }
                _ = await KokoroAneResourceDownloader.ensureEnglishLexicon()
                Self.excludeFromBackup()
                state = "loading"
                progress = 1
                engineEvent()
            }
            let m = KokoroAneManager(variant: .english)
            try await m.initialize()
            // One short sentence, so "ready" means the first real one is not the slow one.
            let w0 = Date()
            _ = try await m.synthesizeDetailed(text: "Ready.", voice: NativeSpeakerPure.defaultVoice, speed: 1)
            let warmMs = Int(Date().timeIntervalSince(w0) * 1000)
            manager = m
            UserDefaults.standard.set(true, forKey: Self.doneKey)
            sizeMB = Self.diskMB()
            state = "ready"
            error = nil
            let ms = Int(Date().timeIntervalSince(t0) * 1000)
            log("ready in \(ms) ms (download: \(download), first sentence \(warmMs) ms, memory \(before) -> \(Self.footprintMB()) MB, disk \(sizeMB) MB)")
            tele("tts-local-load", ["ms": ms, "download": download, "warmMs": warmMs, "memBeforeMB": before,
                                    "memAfterMB": Self.footprintMB(), "diskMB": sizeMB])
        } catch {
            let ns = error as NSError
            let network = ns.domain == NSURLErrorDomain || "\(error)".contains("NSURLErrorDomain") || error is DownloadError
            let noSpace = ns.domain == NSCocoaErrorDomain && ns.code == NSFileWriteOutOfSpaceError
            self.error = NativeSpeakerPure.plainError("\(error)", network: network, noSpace: noSpace, download: download)
            state = "failed"
            log("failed: \(error)")
            // Files that were never known whole and do not load: gone, so Retry fetches them again.
            if !UserDefaults.standard.bool(forKey: Self.doneKey) && !network && Self.filesPresent() { Self.deleteFiles() }
            tele("tts-local-load", ["ok": false, "download": download, "error": String(describing: error).prefix(200).description])
        }
        task = nil
        engineEvent()
        if unloadWhenIdle { await unload(why: "memory warning (after load)") } else if manager != nil { wantVoices(voices) }
    }

    private func downloadProgress(_ f: Double) {
        guard state == "downloading" else { return }
        let v = max(0, min(1, f))
        if v - progress >= 0.01 || v >= 1 { // about one event per percent
            progress = v
            engineEvent()
        }
    }

    /// The voice files for these voices, fetched if missing (3 MB each, kept as 0.5 MB), so a
    /// session's first sentence does not wait for one and works without any network later.
    func wantVoices(_ voices: [String]) {
        guard let dir = Self.chainDir, manager != nil else { return }
        let plain = Set(voices.filter { [.american, .british].contains(NativeSpeakerPure.voiceKind($0)) }).sorted()
        guard !plain.isEmpty else { return }
        Task.detached(priority: .utility) {
            for v in plain {
                _ = try? await KokoroAneResourceDownloader.ensureVoicePack(v, repoDirectory: dir, variant: .english)
            }
        }
    }

    func unload(why: String) async {
        guard let m = manager else { return }
        if busy > 0 { unloadWhenIdle = true; return }
        await m.cleanup()
        manager = nil
        unloadWhenIdle = false
        state = Self.onDisk() ? "downloaded" : "absent"
        log("unloaded (\(why)), memory \(Self.footprintMB()) MB")
        engineEvent()
    }

    private static func deleteFiles() {
        for dir in [chainDir, g2pDir].compactMap({ $0 }) { try? FileManager.default.removeItem(at: dir) }
        UserDefaults.standard.set(false, forKey: doneKey)
    }

    func remove() async {
        task?.cancel()
        task = nil
        if let m = manager { await m.cleanup() }
        manager = nil
        Self.deleteFiles()
        state = "absent"
        progress = 0
        error = nil
        sizeMB = 0
        engineEvent()
    }

    private func memoryWarning() async {
        guard manager != nil || task != nil else { return }
        log("memory warning at \(Self.footprintMB()) MB")
        tele("tts-local-memory", ["loaded": manager != nil, "memMB": Self.footprintMB()])
        if task != nil { unloadWhenIdle = true; return }
        await unload(why: "memory warning")
    }

    // MARK: synthesize

    /// One sentence as a WAV. Throws ENOTREADY (and starts loading, if the model is on the
    /// phone) when it is not in memory, EVOICE for a voice the phone does not make.
    /// ph: the Mac's phonemes of the text (else the ones kept for it, if any); lead: a preface
    /// before it that the phone reads itself. g2p in the result: "mac" when spoken from the Mac's
    /// phonemes, "phone" when the phone's own step read the text (none, or they failed).
    func synthesize(text: String, voice: String?, speed: Double?, background: Bool = false,
                    ph: [String]? = nil, lead: String? = nil) async throws
        -> (wav: Data, ms: Int, sec: Double, voice: String, g2p: String) {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { throw TtsError(message: "text is empty", code: "EINVAL") }
        let v = (voice?.isEmpty == false) ? voice! : NativeSpeakerPure.defaultVoice
        guard [.american, .british].contains(NativeSpeakerPure.voiceKind(v)) else {
            throw TtsError(message: "the phone does not make the voice \(v)", code: "EVOICE")
        }
        guard let m = manager else {
            if task == nil && Self.onDisk() { prepare(download: false, voices: [v]) }
            throw TtsError(message: "the phone voice is \(state == "loading" ? "loading" : "not ready")", code: "ENOTREADY")
        }
        _ = Self.lastRun // the last run's marks are read before this run's are written
        TtsFaultMark.arm()
        busy += 1
        UserDefaults.standard.set(true, forKey: Self.inflightKey)
        defer {
            busy -= 1
            if busy == 0 {
                UserDefaults.standard.set(false, forKey: Self.inflightKey)
                if unloadWhenIdle { Task { await self.unload(why: "memory warning (after use)") } }
            }
        }
        let t0 = Date()
        #if DEBUG
        if Self.selftestFault == "error" { throw TtsError(message: "selftest: engine error", code: "EFAILED") }
        if Self.selftestFault == "slow" { try? await Task.sleep(nanoseconds: 15_000_000_000) }
        #endif
        let spd = NativeSpeakerPure.clampSpeed(speed)
        var samples: [Float] = []
        var rate = 24_000
        var g2p = "phone"
        let given: (ph: [String], lead: String)? = ph.map { ($0, lead ?? "") } ?? Self.knownPhonemes(t)
        if let given {
            // The Mac's word-to-sound step (bridge phonemes.py): Kokoro speaks its phonemes as
            // they are. Any failure: the phone reads the text itself, as before.
            do {
                var passes = given.ph
                if !given.lead.isEmpty {
                    passes = NativeSpeakerPure.withLead(try await m.phonemes(for: given.lead), passes)
                }
                for p in passes {
                    try Task.checkCancellation()
                    let r = try await m.synthesizeFromPhonemesDetailed(p, voice: v, speed: spd)
                    samples += r.samples
                    rate = r.sampleRate
                }
                g2p = "mac"
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                samples = []
                log("the Mac's phonemes failed, reading the text: \(error)")
                tele("tts-local-ph-failed", ["err": String(describing: error).prefix(120).description, "voice": v])
            }
        }
        if samples.isEmpty {
            let r = try await m.synthesizeDetailed(text: t, voice: v, speed: spd)
            samples = r.samples
            rate = r.sampleRate
            g2p = "phone"
        }
        guard !samples.isEmpty else { throw TtsError(message: "no audio", code: "EFAILED") }
        let ms = Int(Date().timeIntervalSince(t0) * 1000)
        let sec = Double(samples.count) / Double(rate)
        if background {
            tele("tts-local", ["ms": ms, "chars": t.count, "voice": v, "cached": false, "where": "phone", "bg": true,
                               "sec": (sec * 100).rounded() / 100, "g2p": g2p])
        }
        return (NativeSpeakerPure.wav(samples: samples, sampleRate: rate), ms, sec, v, g2p)
    }

    // MARK: BgVoice (the page is away)

    /// One sentence for BgVoice, made on the phone when Settings > Voice says so and it can:
    /// done(wav) on any thread, or done(nil): ask the bridge as before (the setting is "mac",
    /// a blended or foreign voice, the model not loaded, an error, or slower than 10 s).
    nonisolated static func backgroundClip(text: String, voice: String?, speed: Double, done: @escaping (Data?) -> Void) {
        guard case .phone(let v) = NativeSpeakerPure.route(mode: mode, state: "ready", voice: voice, britishMac: britishMac) else {
            return done(nil)
        }
        let lock = NSLock()
        var fired = false
        let once: (Data?) -> Void = { d in
            lock.lock(); let f = fired; fired = true; lock.unlock()
            if !f { done(d) }
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + 10) { once(nil) }
        Task {
            let r = try? await shared.synthesize(text: text, voice: v, speed: speed, background: true)
            once(r?.wav)
        }
    }

    /// No service (no mobile signal): BgVoice could not get a sentence from the Mac, so it is
    /// made here when the phone voice is on the phone, whatever the setting (the same model and
    /// voice ids, so the voice does not change). A model on disk but not loaded is loaded for it.
    /// done(nil) when it cannot (not downloaded, a blended or foreign voice, a failure, 20 s).
    nonisolated static func offlineClip(text: String, voice: String?, speed: Double, done: @escaping (Data?) -> Void) {
        guard onDisk(), case .phone(let v) = NativeSpeakerPure.route(mode: "phone", state: "ready", voice: voice, britishMac: false) else {
            return done(nil)
        }
        let lock = NSLock()
        var fired = false
        let once: (Data?) -> Void = { d in
            lock.lock(); let f = fired; fired = true; lock.unlock()
            if !f { done(d) }
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + 20) { once(nil) }
        Task {
            for attempt in 0..<2 {
                do {
                    let r = try await shared.synthesize(text: text, voice: v, speed: speed, background: true)
                    return once(r.wav)
                } catch let e as TtsError where e.code == "ENOTREADY" && attempt == 0 {
                    try? await Task.sleep(nanoseconds: 8_000_000_000) // loading from disk (synthesize started it)
                } catch {
                    break
                }
            }
            once(nil)
        }
    }
}

