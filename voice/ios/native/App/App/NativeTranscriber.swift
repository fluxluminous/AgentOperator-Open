// NativeTranscriber.swift: speech to text on the phone, so only text has to leave it.
//
// Why (2026-11-11): the owner asked for a setting to transcribe on the phone instead of the Mac
// Two engines:
//  - "parakeet": NVIDIA parakeet-tdt-0.6b-v2 in Core ML through FluidAudio (CocoaPods, pinned
//    in the Podfile), the same model the Mac's voice service runs. About 460 MB, downloaded
//    from Hugging Face only when the page asks (prepare({engine: "parakeet", download: true}),
//    which the Settings choice does), never bundled and never fetched at launch. Resumable:
//    FluidAudio continues a partial file with a byte range. Loaded lazily, unloaded on a
//    memory warning (loaded again on the next prepare or utterance).
//  - "apple": Apple's SpeechAnalyzer with DictationTranscriber (iOS 26+), contextual strings
//    from the agent names. No download in the app (the system may fetch its speech asset once).
//
// Audio: this file never opens the microphone. The page already has every utterance as the
// 16 kHz mono samples AgentAudio sent it (the same clip it would upload to the Mac) and
// passes them in: transcribe({uid, engine, pcm: base64 Int16 LE, partial, context}). That
// keeps the page's endpointing, pre-roll, background backlog and outbox exactly as they are,
// and the phone hears exactly what the Mac would have heard. Live partial text is the same
// call on the clip so far (partial: true), skipped while the engine is busy.
//
// Events to the page (Capacitor listeners on AgentSTT):
//  - "transcript" {uid, text, final, engine, ms}: partial results while a clip is decoded
//    (Apple streams them), then the final one.
//  - "engine" {engine, state, progress, error}: download and load progress for Settings.
//    States: unsupported, absent (needs a download), downloading, downloaded (on disk, not
//    loaded), loading, ready, failed.
//
// The page finds this as Capacitor.Plugins.AgentSTT and window.fvNative.stt (pageScript).

@preconcurrency import AVFoundation
import Capacitor
import FluidAudio
import Speech
import UIKit

@objc(AgentSTTPlugin)
public class AgentSTTPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "AgentSTTPlugin"
    public let jsName = "AgentSTT"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "prepare", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "transcribe", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "unload", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "remove", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancel", returnType: CAPPluginReturnPromise),
    ]

    /// Feature flag for the page, added after window.fvNative is defined (FleetVoiceShell).
    /// cancel: AgentSTT.cancel({uid}) exists (2026-11-12).
    static let pageScript = WKUserScript(source: """
    if (window.fvNative) window.fvNative.stt = { version: 1, engines: ["parakeet", "apple"], sampleRate: 16000, cancel: true };
    """, injectionTime: .atDocumentStart, forMainFrameOnly: true)

    /// The page timed out on a clip ({uid}): stop its work so the next clip is not held up.
    @objc func cancel(_ call: CAPPluginCall) {
        let uid = call.getString("uid") ?? ""
        Task { call.resolve(["cancelled": await NativeTranscriber.shared.cancel(uid: uid)]) }
    }

    override public func load() {
        NativeTranscriber.shared.emit = { [weak self] name, data in
            DispatchQueue.main.async { self?.notifyListeners(name, data: data) }
        }
    }

    @objc func status(_ call: CAPPluginCall) {
        Task { call.resolve(await NativeTranscriber.shared.status()) }
    }

    /// Get an engine ready: load it if it is on the phone; download it first only with
    /// download: true (his choice in Settings). Resolves at once; progress comes as events.
    @objc func prepare(_ call: CAPPluginCall) {
        let engine = call.getString("engine") ?? ""
        let download = call.getBool("download") ?? false
        Task {
            await NativeTranscriber.shared.prepare(engine: engine, download: download)
            call.resolve(await NativeTranscriber.shared.status())
        }
    }

    @objc func transcribe(_ call: CAPPluginCall) {
        guard let engine = call.getString("engine"), let b64 = call.getString("pcm"),
              let data = Data(base64Encoded: b64) else { return call.reject("transcribe needs engine and pcm", "EINVAL") }
        let uid = call.getString("uid") ?? ""
        let partial = call.getBool("partial") ?? false
        let context = (call.getArray("context") as? [String]) ?? []
        // The page's engine (Settings > Transcription), for the shell's own recordings (localText).
        if !partial { UserDefaults.standard.set(engine, forKey: NativeTranscriber.lastEngineKey) }
        Task {
            do {
                let r = try await NativeTranscriber.shared.transcribe(uid: uid, engine: engine, pcm: data, partial: partial, context: context)
                call.resolve(r)
            } catch let e as SttError {
                call.reject(e.message, e.code)
            } catch {
                call.reject(error.localizedDescription, "EFAILED")
            }
        }
    }

    /// Free the engine's memory (tests, and the page when he goes back to the Mac).
    @objc func unload(_ call: CAPPluginCall) {
        Task {
            await NativeTranscriber.shared.unloadParakeet(why: call.getString("why") ?? "page")
            call.resolve(await NativeTranscriber.shared.status())
        }
    }

    /// Delete the downloaded Parakeet model (about 460 MB).
    @objc func remove(_ call: CAPPluginCall) {
        Task {
            await NativeTranscriber.shared.removeParakeet()
            call.resolve(await NativeTranscriber.shared.status())
        }
    }
}

struct SttError: Error {
    let message: String
    let code: String
}

actor NativeTranscriber {
    static let shared = NativeTranscriber()

    /// (event name, data) to the page. Set once by the plugin.
    nonisolated(unsafe) var emit: ((String, [String: Any]) -> Void)?

    // Parakeet (FluidAudio)
    private var asr: AsrManager?
    private var pkState = "absent"
    private var pkProgress = 0.0
    private var pkError: String?
    private var pkTask: Task<Void, Never>?
    private var pkBusy = 0
    private var unloadWhenIdle = false

    // Apple (SpeechAnalyzer)
    private var apState = "absent"
    private var apProgress = 0.0
    private var apError: String?
    private var apTask: Task<Void, Never>?
    private var apBusy = 0
    private var apChecked = false
    // One Apple analyzer at a time (RecognizerGate, at the end of this file).
    private var gate = RecognizerGate()
    private var gateSeq = 0
    private var gateWaiters: [Int: (uid: String, c: CheckedContinuation<Void, Error>)] = [:]
    /// The clip being analyzed: cancelled at its deadline or by cancel({uid}).
    private var apWork: (id: Int, uid: String, task: Task<String, Error>)?

    private var memoryObserver: NSObjectProtocol?

    private init() {
        Task { await self.observeMemory() }
    }

    private func observeMemory() {
        guard memoryObserver == nil else { return }
        memoryObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: nil
        ) { _ in
            Task { await NativeTranscriber.shared.memoryWarning() }
        }
    }

    private func log(_ s: String) { CAPLog.print("AgentSTT: \(s)") }

    private func event(_ name: String, _ data: [String: Any]) { emit?(name, data) }

    private func engineEvent(_ engine: String) {
        event("engine", engineInfo(engine).merging(["engine": engine]) { a, _ in a })
    }

    private func engineInfo(_ engine: String) -> [String: Any] {
        var d: [String: Any]
        if engine == "parakeet" {
            d = ["state": pkState, "progress": (pkProgress * 1000).rounded() / 1000]
            if let e = pkError { d["error"] = e }
            d["sizeMB"] = 460
        } else {
            d = ["state": apState, "progress": (apProgress * 1000).rounded() / 1000]
            if let e = apError { d["error"] = e }
        }
        return d
    }

    // MARK: status

    func status() async -> [String: Any] {
        refreshParakeetDisk()
        await refreshApple()
        return ["engines": ["parakeet": engineInfo("parakeet"), "apple": engineInfo("apple")],
                "version": 1]
    }

    private static var parakeetDir: URL { AsrModels.defaultCacheDirectory(for: .v2) }

    private static func parakeetOnDisk() -> Bool {
        AsrModels.modelsExist(at: parakeetDir, version: .v2)
    }

    /// A state that only says what is on disk follows the disk.
    private func refreshParakeetDisk() {
        guard ["absent", "downloaded", "failed"].contains(pkState), asr == nil, pkTask == nil else { return }
        let on = Self.parakeetOnDisk()
        if pkState == "failed" { if on { pkState = "downloaded" }; return }
        pkState = on ? "downloaded" : "absent"
    }

    private func refreshApple() async {
        guard #available(iOS 26.0, *) else { apState = "unsupported"; return }
        if apTask != nil || apState == "downloading" { return }
        if apChecked && apState == "ready" { return }
        apChecked = true
        guard await AppleEngine.locale() != nil else {
            apState = "unsupported"
            apError = "This phone has no English speech model for it."
            return
        }
        switch await AppleEngine.assetStatus() {
        case .installed: apState = "ready"
        case .downloading: apState = "downloading"
        case .supported: apState = "absent"
        default:
            apState = "unsupported"
            apError = "Not available on this phone."
        }
    }

    // MARK: prepare

    func prepare(engine: String, download: Bool) async {
        if engine == "parakeet" { prepareParakeet(download: download) }
        else if engine == "apple" { await prepareApple(download: download) }
    }

    private func prepareParakeet(download: Bool) {
        if asr != nil || pkTask != nil { engineEvent("parakeet"); return }
        let onDisk = Self.parakeetOnDisk()
        if !onDisk && !download {
            pkState = "absent"
            engineEvent("parakeet")
            return
        }
        pkError = nil
        pkProgress = onDisk ? 1 : 0
        pkState = onDisk ? "loading" : "downloading"
        engineEvent("parakeet")
        unloadWhenIdle = false
        pkTask = Task { await self.runParakeetLoad(download: !onDisk) }
    }

    private func runParakeetLoad(download: Bool) async {
        let t0 = Date()
        do {
            if download {
                log("parakeet: downloading to \(Self.parakeetDir.path)")
                _ = try await AsrModels.download(version: .v2) { p in
                    Task { await NativeTranscriber.shared.downloadProgress(p) }
                }
                Self.excludeFromBackup()
                pkState = "loading"
                pkProgress = 1
                engineEvent("parakeet")
            }
            let models = try await AsrModels.load(from: Self.parakeetDir, version: .v2)
            let m = AsrManager(config: .default)
            try await m.loadModels(models)
            asr = m
            pkState = "ready"
            pkError = nil
            log("parakeet: ready in \(Int(Date().timeIntervalSince(t0) * 1000)) ms (download: \(download))")
            DispatchQueue.main.async {
                NativeEventLog.shared.send("stt-local-load", ["engine": "parakeet", "ms": Int(Date().timeIntervalSince(t0) * 1000), "download": download])
            }
        } catch {
            pkError = Self.plain(error, download: download)
            pkState = "failed"
            log("parakeet: failed: \(error)")
            DispatchQueue.main.async {
                NativeEventLog.shared.send("stt-local-load", ["engine": "parakeet", "ok": false, "download": download, "error": String(describing: error).prefix(200)])
            }
        }
        pkTask = nil
        engineEvent("parakeet")
        if unloadWhenIdle { await unloadParakeet(why: "memory warning (after load)") }
    }

    private func downloadProgress(_ p: DownloadProgress) {
        guard pkState == "downloading" else { return }
        let v = max(0, min(1, p.fractionCompleted))
        // About one event per percent.
        if v - pkProgress >= 0.01 || v >= 1 {
            pkProgress = v
            engineEvent("parakeet")
        }
    }

    /// Short and plain, for Settings.
    private static func plain(_ error: Error, download: Bool) -> String {
        let ns = error as NSError
        if ns.domain == NSURLErrorDomain || "\(error)".contains("NSURLErrorDomain") || error is DownloadError {
            return "Download stopped. Check the connection and tap Retry."
        }
        if ns.domain == NSCocoaErrorDomain && (ns.code == NSFileWriteOutOfSpaceError) {
            return "Not enough free space on the phone (it needs about 1 GB)."
        }
        return download ? "Download failed. Tap Retry." : "Could not load the model. Tap Retry."
    }

    private static func excludeFromBackup() {
        var dir = parakeetDir
        var v = URLResourceValues()
        v.isExcludedFromBackup = true
        try? dir.setResourceValues(v)
    }

    func unloadParakeet(why: String) async {
        guard let m = asr else { return }
        if pkBusy > 0 { unloadWhenIdle = true; return }
        await m.cleanup()
        asr = nil
        unloadWhenIdle = false
        pkState = Self.parakeetOnDisk() ? "downloaded" : "absent"
        log("parakeet: unloaded (\(why))")
        engineEvent("parakeet")
    }

    func removeParakeet() async {
        pkTask?.cancel()
        pkTask = nil
        if let m = asr { await m.cleanup() }
        asr = nil
        try? FileManager.default.removeItem(at: Self.parakeetDir)
        pkState = "absent"
        pkProgress = 0
        pkError = nil
        engineEvent("parakeet")
    }

    private func memoryWarning() async {
        log("memory warning")
        DispatchQueue.main.async { NativeEventLog.shared.send("stt-local-memory", ["loaded": true]) }
        if pkTask != nil { unloadWhenIdle = true; return }
        await unloadParakeet(why: "memory warning")
    }

    private func prepareApple(download: Bool) async {
        await refreshApple()
        guard #available(iOS 26.0, *) else { engineEvent("apple"); return }
        if apState != "absent" || apTask != nil || !download { engineEvent("apple"); return }
        apState = "downloading"
        apProgress = 0
        apError = nil
        engineEvent("apple")
        apTask = Task {
            do {
                try await AppleEngine.install { f in
                    Task { await NativeTranscriber.shared.appleProgress(f) }
                }
                self.appleInstalled(nil)
            } catch {
                self.appleInstalled(error)
            }
        }
    }

    private func appleProgress(_ f: Double) {
        guard apState == "downloading", f - apProgress >= 0.01 || f >= 1 else { return }
        apProgress = f
        engineEvent("apple")
    }

    private func appleInstalled(_ error: Error?) {
        apTask = nil
        if let error {
            apState = "failed"
            apError = "Download failed. Tap Retry."
            log("apple: asset install failed: \(error)")
        } else {
            apState = "ready"
            apProgress = 1
        }
        engineEvent("apple")
    }

    // MARK: transcribe

    func transcribe(uid: String, engine: String, pcm: Data, partial: Bool, context: [String]) async throws -> [String: Any] {
        let samples = Self.floats(pcm)
        let clipSec = Double(samples.count) / 16000
        if samples.count < 1600 { return ["text": "", "engine": engine, "ms": 0, "clipSec": clipSec] }
        let t0 = Date()
        var text: String
        var waitMs = 0
        switch engine {
        case "parakeet":
            guard let m = asr else {
                // Not in memory (first use since launch, or a memory warning): load it now and
                // let this clip go the old way; the page falls back to the Mac.
                if pkTask == nil && Self.parakeetOnDisk() { prepareParakeet(download: false) }
                throw SttError(message: "Parakeet is \(pkState == "loading" ? "loading" : "not ready")", code: "ENOTREADY")
            }
            if partial && pkBusy > 0 { return ["text": "", "skipped": true, "engine": engine] }
            pkBusy += 1
            defer { pkBusy -= 1 }
            var state = TdtDecoderState.make(decoderLayers: await m.decoderLayerCount)
            // Parakeet needs about 1 s of audio; pad short clips with silence at the end.
            let input = samples.count < 16000 ? samples + [Float](repeating: 0, count: 16000 - samples.count) : samples
            let r = try await m.transcribe(input, decoderState: &state)
            text = r.text
            if pkBusy == 1 && unloadWhenIdle { Task { await self.unloadParakeet(why: "memory warning (after use)") } }
        case "apple":
            guard #available(iOS 26.0, *) else { throw SttError(message: "Needs iOS 26", code: "EUNSUPPORTED") }
            if apState != "ready" { await refreshApple() }
            guard apState == "ready" else { throw SttError(message: "Apple speech is \(apState)", code: "ENOTREADY") }
            // One analyzer at a time (RecognizerGate): partials skip, the rest wait their turn.
            gateSeq += 1
            let id = gateSeq
            let deadline = RecognizerGate.deadline(clipSec: clipSec, now: Self.uptime())
            switch gate.arrive(id: id, partial: partial, final: !uid.isEmpty, deadline: deadline) {
            case .skip:
                return ["text": "", "skipped": true, "engine": engine]
            case .wait:
                try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in gateWaiters[id] = (uid, c) }
            case .run:
                break
            }
            defer { gateRelease(id) }
            waitMs = Int(Date().timeIntervalSince(t0) * 1000)
            apBusy += 1
            defer { apBusy -= 1 }
            do {
                text = try await runApple(id: id, uid: uid, samples: samples, context: context, partial: partial, deadline: deadline)
            } catch where RecognizerGate.isLimitError("\(error) \(error.localizedDescription)") && Self.uptime() + 1 < deadline {
                // Should no longer happen from our own calls; one more try after a moment.
                log("apple: recognizer limit; trying once more")
                DispatchQueue.main.async { NativeEventLog.shared.send("stt-local-limit", ["retry": true]) }
                try await Task.sleep(nanoseconds: 400_000_000)
                text = try await runApple(id: id, uid: uid, samples: samples, context: context, partial: partial, deadline: deadline)
            }
        default:
            throw SttError(message: "unknown engine \(engine)", code: "EINVAL")
        }
        text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let ms = Int(Date().timeIntervalSince(t0) * 1000) - waitMs
        let out: [String: Any] = ["uid": uid, "text": text, "engine": engine, "ms": ms, "waitMs": waitMs,
                                  "clipSec": (clipSec * 10).rounded() / 10, "final": !partial]
        event("transcript", out)
        return out
    }

    // MARK: the shell's own recordings (Push to Talk, Action button, Bluetooth button)

    static let lastEngineKey = "fv.stt.lastEngine"

    /// A recording the shell sends by itself, transcribed on the phone only (2026-12-17; until
    /// then its WAV went to the bridge's api/stt). The engine: PhoneSttPure.engine (the page's
    /// last one when usable, else Parakeet, else Apple). Parakeet on disk but not in memory is
    /// loaded and waited for (up to 10 s). Throws SttError ENOTREADY when no engine can (the
    /// caller keeps the recording and tries again), EINVAL for a file that is not a WAV.
    func localText(wav: Data, uid: String) async throws -> (text: String, engine: String, ms: Int, waitMs: Int) {
        guard let pcm = PhoneSttPure.pcm(fromWav: wav) else { throw SttError(message: "not a WAV", code: "EINVAL") }
        refreshParakeetDisk()
        await refreshApple()
        let last = UserDefaults.standard.string(forKey: Self.lastEngineKey)
        guard let engine = PhoneSttPure.engine(last: last, parakeet: asr != nil ? "ready" : pkState, apple: apState) else {
            throw SttError(message: "no engine on the phone (parakeet \(pkState), apple \(apState))", code: "ENOTREADY")
        }
        let t0 = Date()
        if engine == "parakeet" && asr == nil {
            if pkTask == nil { prepareParakeet(download: false) }
            var waited = 0
            while asr == nil && waited < 10_000 && pkState != "failed" {
                try await Task.sleep(nanoseconds: 250_000_000)
                waited += 250
            }
            guard asr != nil else { throw SttError(message: "Parakeet is \(pkState)", code: "ENOTREADY") }
        }
        let waitMs = Int(Date().timeIntervalSince(t0) * 1000)
        let r = try await transcribe(uid: "native-\(uid)", engine: engine, pcm: pcm, partial: false, context: [])
        return ((r["text"] as? String) ?? "", engine, (r["ms"] as? Int) ?? 0, waitMs)
    }

    static func uptime() -> Double { ProcessInfo.processInfo.systemUptime }

    /// The clip's analysis as a task of its own, cancelled at the clip's deadline (the page
    /// has sent it to the Mac by then) so its recognizer is freed for the next clip.
    @available(iOS 26.0, *)
    private func runApple(id: Int, uid: String, samples: [Float], context: [String], partial: Bool, deadline: Double) async throws -> String {
        let emit = self.emit
        let engine = "apple"
        let work = Task { () -> String in
            try await AppleEngine.transcribe(samples: samples, context: context) { p in
                guard !partial else { return }
                emit?("transcript", ["uid": uid, "text": p, "final": false, "engine": engine])
            }
        }
        apWork = (id, uid, work)
        let left = max(0.5, deadline - Self.uptime())
        let limit = Task {
            try await Task.sleep(nanoseconds: UInt64(left * 1_000_000_000))
            work.cancel()
        }
        defer {
            limit.cancel()
            if apWork?.id == id { apWork = nil }
        }
        return try await work.value
    }

    /// The gate's turn passes: the next clip runs, clips that waited past their deadline are
    /// answered (they went to the Mac).
    private func gateRelease(_ id: Int) {
        let (next, expired) = gate.done(id: id, now: Self.uptime())
        for e in expired {
            gateWaiters.removeValue(forKey: e)?.c.resume(throwing: SttError(message: "phone transcription timed out (waited for the recognizer)", code: "ETIMEDOUT"))
        }
        if !expired.isEmpty {
            let n = expired.count
            DispatchQueue.main.async { NativeEventLog.shared.send("stt-local-expired", ["n": n]) }
        }
        if let n = next { gateWaiters.removeValue(forKey: n)?.c.resume() }
    }

    /// The page gave up on a clip (its timeout): stop it, waiting or running, so the
    /// recognizer is free for the next one. Returns how many were stopped.
    func cancel(uid: String) -> Int {
        guard !uid.isEmpty else { return 0 }
        var n = 0
        for (id, w) in gateWaiters where w.uid == uid {
            if gate.drop(id: id) {
                gateWaiters.removeValue(forKey: id)
                w.c.resume(throwing: SttError(message: "phone transcription cancelled", code: "ECANCELLED"))
                n += 1
            }
        }
        if let w = apWork, w.uid == uid {
            w.task.cancel()
            n += 1
        }
        if n > 0 { log("cancelled \(n) for \(uid)") }
        return n
    }

    /// Int16 little endian mono 16 kHz to floats in [-1, 1].
    static func floats(_ d: Data) -> [Float] {
        let n = d.count / 2
        var out = [Float](repeating: 0, count: n)
        d.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
            for i in 0..<n {
                let v = Int16(littleEndian: raw.loadUnaligned(fromByteOffset: i * 2, as: Int16.self))
                out[i] = Float(v) / 32768
            }
        }
        return out
    }
}

/// Apple's on-device recognizer (iOS 26+). One analyzer per clip (about 0.05 to 0.25 s to
/// prepare, measured on a Mac). DictationTranscriber because it takes contextual strings
/// (agent names: 14 of 20 names right instead of 8 in the 2026-11-10 test); SpeechTranscriber
/// ignores them. Its "Hey" often comes out as "K", "Pay", "Play" or "They"; the bridge treats
/// those as a misheard "hey" for text from this engine (wake.py phone_hey).
@available(iOS 26.0, *)
enum AppleEngine {
    static func module(_ locale: Locale) -> DictationTranscriber {
        DictationTranscriber(locale: locale, contentHints: [.shortForm], transcriptionOptions: [.punctuation],
                             reportingOptions: [.volatileResults], attributeOptions: [])
    }

    static func locale() async -> Locale? {
        await DictationTranscriber.supportedLocale(equivalentTo: Locale(identifier: "en-US"))
    }

    static func assetStatus() async -> AssetInventory.Status {
        guard let loc = await locale() else { return .unsupported }
        return await AssetInventory.status(forModules: [module(loc)])
    }

    static func install(progress: @escaping (Double) -> Void) async throws {
        guard let loc = await locale() else { throw SttError(message: "no English model", code: "EUNSUPPORTED") }
        guard let req = try await AssetInventory.assetInstallationRequest(supporting: [module(loc)]) else { return }
        let p = req.progress
        let obs = p.observe(\.fractionCompleted) { pr, _ in progress(pr.fractionCompleted) }
        defer { obs.invalidate() }
        try await req.downloadAndInstall()
    }

    /// One clip through its own analyzer. Every way out (a throw, the task cancelled at the
    /// clip's deadline or by the page) cancels the analyzer and its reader, so the system's
    /// recognizer is released at once instead of lingering (Nov 11: "Maximum number of
    /// recognizers reached").
    static func transcribe(samples: [Float], context: [String], partial: @escaping (String) -> Void) async throws -> String {
        guard let loc = await locale() else { throw SttError(message: "no English model", code: "EUNSUPPORTED") }
        let t = module(loc)
        let analyzer = SpeechAnalyzer(modules: [t])
        let (input, cont) = AsyncStream<AnalyzerInput>.makeStream()
        let reader = Task { () -> String in
            var finals: [String] = []
            var volatile = ""
            for try await r in t.results {
                let s = String(r.text.characters)
                if r.isFinal { finals.append(s); volatile = "" } else { volatile = s }
                partial((finals + [volatile]).joined().trimmingCharacters(in: .whitespaces))
            }
            // A clip whose last words never came back as final keeps its last volatile text.
            return (finals + [volatile]).joined()
        }
        return try await withTaskCancellationHandler {
            do {
                return try await run(analyzer, t, samples: samples, context: context, input: input, cont: cont, reader: reader)
            } catch {
                cont.finish()
                reader.cancel()
                await analyzer.cancelAndFinishNow()
                throw Task.isCancelled ? SttError(message: "phone transcription stopped (timed out or cancelled)", code: "ECANCELLED") : error
            }
        } onCancel: {
            cont.finish()
            reader.cancel()
            Task { await analyzer.cancelAndFinishNow() }
        }
    }

    private static func run(_ analyzer: SpeechAnalyzer, _ t: DictationTranscriber, samples: [Float], context: [String],
                            input: AsyncStream<AnalyzerInput>, cont: AsyncStream<AnalyzerInput>.Continuation,
                            reader: Task<String, Error>) async throws -> String {
        let names = Array(Set(context.filter { !$0.isEmpty })).prefix(100)
        if !names.isEmpty {
            let c = AnalysisContext()
            c.contextualStrings[.general] = Array(names)
            try await analyzer.setContext(c)
        }
        guard let src = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false),
              let fmt = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [t], considering: src) else {
            throw SttError(message: "no audio format", code: "EFAILED")
        }
        try await analyzer.prepareToAnalyze(in: fmt)
        try Task.checkCancellation()
        try await analyzer.start(inputSequence: input)
        let conv = fmt == src ? nil : AVAudioConverter(from: src, to: fmt)
        let chunk = 1600 // 100 ms
        var i = 0
        while i < samples.count {
            try Task.checkCancellation()
            let n = min(chunk, samples.count - i)
            guard let b = AVAudioPCMBuffer(pcmFormat: src, frameCapacity: AVAudioFrameCount(n)) else { break }
            b.frameLength = AVAudioFrameCount(n)
            samples.withUnsafeBufferPointer { p in
                b.floatChannelData![0].update(from: p.baseAddress! + i, count: n)
            }
            if let conv {
                let cap = AVAudioFrameCount(Double(n) * fmt.sampleRate / 16000) + 64
                guard let ob = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: cap) else { break }
                var fed = false
                var err: NSError?
                conv.convert(to: ob, error: &err) { _, st in
                    if fed { st.pointee = .noDataNow; return nil }
                    fed = true
                    st.pointee = .haveData
                    return b
                }
                if err == nil && ob.frameLength > 0 { cont.yield(AnalyzerInput(buffer: ob)) }
            } else {
                cont.yield(AnalyzerInput(buffer: b))
            }
            i += n
        }
        cont.finish()
        try await analyzer.finalizeAndFinishThroughEndOfInput()
        return try await reader.value
    }
}

// MARK: one Apple recognizer at a time (pure; ios/scripts/test-transcriber.sh compiles this part on its own)
// BEGIN RecognizerGate
/// Apple's recognizer refused with "Maximum number of recognizers reached" twice on Nov 11,
/// both at the release of long holds: early wake probes, the wake check and the final were
/// all running at once (the actor lets a call in while another awaits), each with its own
/// SpeechAnalyzer, and a throw left its analyzer running. Now one runs at a time: a live
/// partial is skipped while one runs (as before), any other clip waits its turn, a clip with
/// a uid (the message itself) goes ahead of the probes, and a clip whose page timeout has
/// passed while waiting is answered "timed out" without starting (that clip went to the Mac).
struct RecognizerGate {
    enum Entry: Equatable { case run, skip, wait }
    struct Waiter: Equatable {
        let id: Int
        let final: Bool
        let deadline: Double
    }

    private(set) var running: Int?
    private(set) var queue: [Waiter] = []

    /// The page's own limit for a clip (phonestt.js phoneTimeoutMs): 8 s, or 0.2 s per second.
    static func deadline(clipSec: Double, now: Double) -> Double { now + max(8, clipSec * 0.2) }

    /// The refusal this gate prevents (retried once, should it still come from elsewhere).
    static func isLimitError(_ text: String) -> Bool {
        text.range(of: "maximum number of recognizers", options: .caseInsensitive) != nil
    }

    mutating func arrive(id: Int, partial: Bool, final: Bool, deadline: Double) -> Entry {
        if running == nil {
            running = id
            return .run
        }
        if partial { return .skip }
        queue.append(Waiter(id: id, final: final, deadline: deadline))
        return .wait
    }

    /// `id` finished (or failed, or was cancelled). Who runs next, and who gave up waiting.
    mutating func done(id: Int, now: Double) -> (next: Int?, expired: [Int]) {
        if running == id { running = nil }
        guard running == nil else { return (nil, []) }
        let expired = queue.filter { $0.deadline <= now }.map { $0.id }
        queue.removeAll { $0.deadline <= now }
        guard let i = queue.firstIndex(where: { $0.final }) ?? queue.indices.first else { return (nil, expired) }
        let w = queue.remove(at: i)
        running = w.id
        return (w.id, expired)
    }

    /// A waiting clip the page gave up on: out of the queue. True if it was waiting.
    mutating func drop(id: Int) -> Bool {
        guard let i = queue.firstIndex(where: { $0.id == id }) else { return false }
        queue.remove(at: i)
        return true
    }
}
// END RecognizerGate
