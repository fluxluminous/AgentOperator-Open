// NativeSpeaker.swift: text to speech on the phone, so only text has to come from the Mac.
//
// The Mac's Kokoro takes 1.1 to
// 2.5 s per sentence before any audio is sent; on the phone there is no network in the way and
// replies are spoken with the Mac reachable for text only.
//
// Engine: Kokoro-82M in Core ML through FluidAudio (the pod NativeTranscriber already uses,
// pinned in the Podfile): KokoroAneManager, the 7-stage chain, English frontend (Misaki
// dictionary, a small Core ML model for unknown words). The same model and the same voice ids
// (af_heart, bm_daniel, ...) as the Mac's voice service; the speed is part of the synthesis,
// as on the bridge. Non-English voices are not made here: the page and BgVoice send those
// sentences to the Mac (NativeSpeakerPure.route). Apple's system voice is never used.
//
// Blended voices (2026-12-06).
// Dec 5,
// Dec 6, 2:45 AM:
// That night
// 207 blended clips came from the Mac at about 1.8 s each, against about 0.2 s on the phone.
// A Kokoro voice is a style vector (510 rows by phoneme count, 256 floats); a blend is the
// weighted sum of its parts' vectors (bridge blend.py). The page sends each blend's recipe
// (voices({blends}), synthesize({parts})); it is kept (UserDefaults) for BgVoice. The parts'
// voice files come from the Mac (bridge GET /api/voices/pack/<voice>, never the internet), the
// mix is made here as the bridge makes it (NativeSpeakerPure.mix, equal to the bit) and kept as
// one more voice file named by its recipe (blend_<hash>.bin); synthesis then runs as for a plain
// voice. Log: "blend-built" {ms, parts, fetched}.
//
// Kept loaded (2026-12-06): the night's 8 loads all followed a relaunch of the app by iOS (no
// unload of ours); the model now loads at launch from here (not only when the page boots), comes
// back on return to the foreground after a forced unload (a memory warning), and every load
// and unload is logged with its reason ("tts-local-load" why, "tts-local-unload" why).
//
// Assets: about 90 MB on disk, measured in the simulator 2026-11-12 (the chain, the word-to-sound model, the dictionary) from Hugging Face
// (FluidInference/kokoro-82m-coreml, public), plus about 3 MB per voice on its first use (kept
// as 0.5 MB). Downloaded only when the page asks with prepare({download: true}) (his choice in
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
//  prepare({download, voices, why}), voices({voices, blends: [{id, parts}]}), unload({why}), remove()
//  synthesize({text, voice, speed, ph?, lead?, parts?, id?, group?}) -> {wav: base64 WAV 24 kHz mono 16-bit, ms, sec, voice, g2p}
//    id, group (2026-12-12): the request's name for cancel; rejected ECANCELLED when stopped.
//  cancel({id} | {group}) -> {stopped: [ids]}: stops sentences nobody waits for any more
//    (NativeSpeakerPure TtsRequests): one not started never reaches the engine, one being made
//    stops at the engine's next stage boundary. fvNative.tts.cancel says this shell has it.
//    parts: a blend's recipe [[voice, weight]] (voice "my:slug"); EBLEND when it cannot be made.
//    ph: the Mac's phonemes of the text (bridge phonemes.py, 2026-11-18), spoken as they are
//    (synthesizeFromPhonemes); lead: a preface the phone reads itself; g2p: "mac" or "phone".
//    Without ph (or if they fail) the phone reads the text with its own step, as before.
//  event "engine" {state, progress, error, ...}: unsupported, absent, downloading, downloaded
//  (on disk, not loaded), loading, ready, failed.
// BgVoice (page away), button names, Action button and Push to Talk replies: NativeSpeaker.localClip,
// on the phone only since 2026-12-17 (nil: the phone could not make it; nothing asks the Mac).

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
        CAPPluginMethod(name: "cancel", returnType: CAPPluginReturnPromise),
    ]

    /// The page's sentences in flight that it may stop (cancel), by id and group (2026-12-12).
    static let requests = TtsRequests()

    /// Feature flag for the page, added after window.fvNative is defined (FleetVoiceShell).
    /// blends: this shell makes blended voices itself (2026-12-06); an older shell has none, and
    /// the page keeps sending blends to the Mac there. cancel: synthesize takes an id and group and
    /// cancel() stops them (2026-12-12); an older shell has neither and the page asks as before.
    static let pageScript = WKUserScript(source: """
    if (window.fvNative) window.fvNative.tts = { version: 1, engine: "kokoro", sampleRate: 24000, phonemes: true, blends: true, cancel: true };
    """, injectionTime: .atDocumentStart, forMainFrameOnly: true)

    override public func load() {
        NativeSpeaker.shared.emit = { [weak self] name, data in
            DispatchQueue.main.async { self?.notifyListeners(name, data: data) }
        }
        // The model loads at launch when he chose the phone (2026-12-06), not first when the
        // page boots, so a relaunch by iOS is ready sooner.
        Task { await NativeSpeaker.shared.prepareIfChosen(why: "launch") }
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
    /// (his choice in Settings). Resolves at once; progress comes as events.
    @objc func prepare(_ call: CAPPluginCall) {
        let download = call.getBool("download") ?? false
        let voices = (call.getArray("voices") as? [String]) ?? []
        let why = call.getString("why") ?? (download ? "download" : "page")
        Task {
            await NativeSpeaker.shared.prepare(download: download, voices: voices, why: why)
            call.resolve(await NativeSpeaker.shared.status())
        }
    }

    /// Fetch the voice files that are not on the phone yet (the sessions' voices), and make the
    /// blends among them (blends: their recipes, [{id, parts}], kept for BgVoice).
    @objc func voices(_ call: CAPPluginCall) {
        let voices = (call.getArray("voices") as? [String]) ?? []
        NativeSpeaker.noteBlends(call.getArray("blends"))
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
        // A blend's recipe (the page's copy of voices.json), kept for BgVoice too.
        let parts = NativeSpeakerPure.blendParts(call.getArray("parts"))
        if let v = voice, let p = parts { NativeSpeaker.noteBlend(id: v, parts: p) }
        // A request the page may stop (cancel): registered before its Task exists, so a cancel
        // that comes first still stops it before it starts.
        let id = call.getString("id").flatMap { $0.isEmpty ? nil : String($0.prefix(80)) }
        let box = id.map { Self.requests.add(id: $0, group: call.getString("group")) }
        let task = Task {
            defer { if let id { Self.requests.finish(id: id) } }
            do {
                let r = try await NativeSpeaker.shared.synthesize(text: text, voice: voice, speed: speed, ph: ph, lead: lead, parts: parts)
                call.resolve(["wav": r.wav.base64EncodedString(), "ms": r.ms, "sec": (r.sec * 100).rounded() / 100, "voice": r.voice,
                              "g2p": r.g2p])
            } catch is CancellationError {
                call.reject("cancelled", "ECANCELLED")
            } catch let e as TtsError {
                call.reject(e.message, e.code)
            } catch {
                // A Core ML stage that ends with its own error because the request was stopped.
                if Task.isCancelled { return call.reject("cancelled", "ECANCELLED") }
                call.reject(String(describing: error).prefix(200).description, "EFAILED")
            }
        }
        box?.set { task.cancel() }
    }

    /// Stop sentences the page no longer wants: {id} one request, {group} all of a group.
    /// Resolves {stopped: [ids]} (those in flight; an unknown id is remembered for a moment in
    /// case its synthesize is still on the way). Never touches any other request.
    @objc func cancel(_ call: CAPPluginCall) {
        var stopped: [String] = []
        if let id = call.getString("id"), !id.isEmpty, Self.requests.cancel(id: String(id.prefix(80))) { stopped.append(String(id.prefix(80))) }
        if let g = call.getString("group"), !g.isEmpty { stopped += Self.requests.cancel(group: g) }
        if !stopped.isEmpty { CAPLog.print("AgentTTS: cancelled \(stopped.count) request(s)") }
        call.resolve(["stopped": stopped])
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
    private var foregroundObserver: NSObjectProtocol?
    /// Blends being made now, by file name (one build per recipe at a time).
    private var blendTasks: [String: Task<String, Error>] = [:]
    /// The engine was unloaded by a memory warning: load it again on return to the foreground.
    private var reloadWanted = false

    // MARK: his setting (UserDefaults, so BgVoice can read it with the page frozen)

    private static let modeKey = "fv.tts.mode"
    private static let britishKey = "fv.tts.british"
    private static let inflightKey = "fv.tts.inflight"
    private static let doneKey = "fv.tts.complete" // the download finished and the model loaded once

    /// How the last run ended (read once at first use; NativeSpeakerPure.lastRun). Never rewrites
    /// his setting (2026-11-19): a crash of the speech model holds speech on the Mac for this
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
    /// The Mac speaks for this launch (a crash last run), unless he chose the phone again since.
    private static var holdResumed = false
    static var held: Bool { crashedLastRun && !holdResumed }

    /// The mode to speak with now: his setting, or the Mac while held. His setting is never changed here.
    /// Phone only since 2026-12-17 (his rule)
    /// always "phone", whatever an older page stored and after a crash too (the page no
    /// longer holds on the Mac either, phonetts.js effectiveMode). The stored setting is kept, unused.
    static var mode: String { "phone" }

    static var britishMac: Bool { UserDefaults.standard.string(forKey: britishKey) == "mac" }

    /// resume: he chose "On this phone" again in Settings: the hold after a crash ends now.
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
            forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main
        ) { _ in
            let active = UIApplication.shared.applicationState == .active
            Task { await NativeSpeaker.shared.memoryWarning(active: active) }
        }
        // Back in front: an engine iOS made us drop (a memory warning) loads again now, not at
        // the first sentence (2026-12-06).
        foregroundObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main
        ) { _ in
            Task { await NativeSpeaker.shared.prepareIfChosen(why: "foreground") }
        }
    }

    // MARK: blended voices (2026-12-06)
    // The recipes the page sent ({id: [[voice, weight]]}), kept so BgVoice can make a blend with
    // the page frozen. A recipe sent with a clip replaces the kept one.

    private static let blendsKey = "fv.tts.blends"
    private static let blendLock = NSLock()

    nonisolated static func noteBlend(id: String, parts: [BlendPart]) {
        guard id.hasPrefix("my:") else { return } // an inline "mix:" carries its own
        blendLock.lock(); defer { blendLock.unlock() }
        var all = storedBlends()
        let enc = parts.map { [$0.voice, $0.weight] as [Any] }
        if let old = all[id] as? [[Any]], NativeSpeakerPure.blendParts(old) == parts { return }
        all[id] = enc
        saveBlends(all)
    }

    /// [{id, parts}] from the page (voices.json "blends" through api/voices).
    nonisolated static func noteBlends(_ any: Any?) {
        guard let list = any as? [[String: Any]] else { return }
        for b in list.prefix(40) {
            guard let id = b["id"] as? String, let p = NativeSpeakerPure.blendParts(b["parts"]) else { continue }
            noteBlend(id: id, parts: p)
        }
    }

    private static func storedBlends() -> [String: Any] {
        guard let d = UserDefaults.standard.data(forKey: blendsKey),
              let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] else { return [:] }
        return o
    }

    private static func saveBlends(_ all: [String: Any]) {
        if let d = try? JSONSerialization.data(withJSONObject: all) { UserDefaults.standard.set(d, forKey: blendsKey) }
    }

    /// The recipe of a blend voice: an inline "mix:" spec, or a saved blend the page told us of.
    nonisolated static func recipe(for voice: String?) -> [BlendPart]? {
        guard let v = voice, NativeSpeakerPure.voiceKind(v) == .blend else { return nil }
        if v.hasPrefix("mix:") { return NativeSpeakerPure.parseMix(v) }
        blendLock.lock(); defer { blendLock.unlock() }
        return NativeSpeakerPure.blendParts(storedBlends()[v])
    }

    /// The blend's voice file name, made if needed: its parts' files (from the Mac when missing),
    /// mixed as the bridge mixes them, written once per recipe. Throws EBLEND.
    func ensureBlend(id: String, parts: [BlendPart]) async throws -> String {
        guard let dir = Self.chainDir else { throw TtsError(message: "the phone voice is not downloaded", code: "EBLEND") }
        let name = NativeSpeakerPure.blendFileName(parts)
        if FileManager.default.fileExists(atPath: dir.appendingPathComponent(name + ".bin").path) { return name }
        if let t = blendTasks[name] { return try await t.value }
        let t = Task<String, Error> { try await Self.buildBlend(id: id, parts: parts, name: name, dir: dir) }
        blendTasks[name] = t
        defer { blendTasks[name] = nil }
        return try await t.value
    }

    private static func buildBlend(id: String, parts: [BlendPart], name: String, dir: URL) async throws -> String {
        let t0 = Date()
        let size = NativeSpeakerPure.packFloats * 4
        var packs: [[Float]] = []
        var fetched = 0
        do {
            for p in parts {
                let f = dir.appendingPathComponent(p.voice + ".bin")
                var d = try? Data(contentsOf: f)
                if d?.count != size {
                    let got = try await fetchPack(p.voice)
                    try got.write(to: f, options: .atomic) // also the plain voice's file from now on (the same bytes)
                    d = got
                    fetched += 1
                }
                guard let fl = d.flatMap(NativeSpeakerPure.floats), fl.count == NativeSpeakerPure.packFloats else {
                    throw TtsError(message: "the voice file of \(p.voice) is not a Kokoro voice", code: "EBLEND")
                }
                packs.append(fl)
            }
            guard let m = NativeSpeakerPure.mix(packs, weights: parts.map(\.weight)) else {
                throw TtsError(message: "the parts of \(id) could not be mixed", code: "EBLEND")
            }
            try NativeSpeakerPure.data(m).write(to: dir.appendingPathComponent(name + ".bin"), options: .atomic)
        } catch let e as TtsError {
            DispatchQueue.main.async { NativeEventLog.shared.send("blend-failed", ["id": id, "err": e.message.prefix(160).description, "fetched": fetched]) }
            throw e
        } catch {
            let msg = String(describing: error).prefix(160).description
            DispatchQueue.main.async { NativeEventLog.shared.send("blend-failed", ["id": id, "err": msg, "fetched": fetched]) }
            throw TtsError(message: msg, code: "EBLEND")
        }
        pruneBlends(dir, keep: name)
        let ms = Int(Date().timeIntervalSince(t0) * 1000)
        CAPLog.print("AgentTTS: blend \(id) made in \(ms) ms (\(parts.count) parts, \(fetched) fetched from the Mac)")
        DispatchQueue.main.async {
            NativeEventLog.shared.send("blend-built", ["ms": ms, "parts": parts.count, "fetched": fetched, "id": id,
                                                       "recipe": NativeSpeakerPure.recipeKey(parts), "file": name])
        }
        return name
    }

    /// A stock voice's style vectors from the Mac (bridge GET api/voices/pack/<voice>): the
    /// phone's voice file format, 510 x 256 float32. Never from the internet.
    private static func fetchPack(_ voice: String) async throws -> Data {
        guard NativeSpeakerPure.plainName(voice), let base = NativeEventLog.shared.baseURL,
              let url = URL(string: "api/voices/pack/\(voice)", relativeTo: base) else {
            throw TtsError(message: "the Mac's address is not known yet", code: "EBLEND")
        }
        var r = URLRequest(url: url, timeoutInterval: 20)
        r.setValue(NativeEventLog.shared.userAgent, forHTTPHeaderField: "User-Agent")
        let (d, resp) = try await URLSession.shared.data(for: r)
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard code == 200, d.count == NativeSpeakerPure.packFloats * 4 else {
            throw TtsError(message: "the Mac did not send the voice \(voice) (HTTP \(code), \(d.count) bytes)", code: "EBLEND")
        }
        return d
    }

    /// Keep the 12 newest blend files (0.5 MB each); the one just made always stays.
    private static func pruneBlends(_ dir: URL, keep: String) {
        let fm = FileManager.default
        guard let files = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey]) else { return }
        let blends = files.filter { $0.lastPathComponent.hasPrefix("blend_") && $0.pathExtension == "bin" && $0.lastPathComponent != keep + ".bin" }
            .sorted { a, b in
                let da = (try? a.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                let db = (try? b.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                return da > db
            }
        for f in blends.dropFirst(11) { try? fm.removeItem(at: f) }
    }

    private func log(_ s: String) { CAPLog.print("AgentTTS: \(s)") }

    private func tele(_ ev: String, _ d: [String: Any]) {
        DispatchQueue.main.async {
            var x = d
            // Loads and unloads carry the app's state (read on the main thread), for why they happened.
            if ev == "tts-local-load" || ev == "tts-local-unload" { x["appState"] = PushToTalkLink.appState() }
            NativeEventLog.shared.send(ev, x)
        }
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
        // ended: iOS ended it mid-sentence (not counted); hold: this shell keeps his setting (2026-11-19).
        return ["engine": engineInfo(), "mode": Self.mode, "crashed": Self.crashedLastRun, "held": Self.held,
                "ended": Self.lastRun.verdict == .ended, "signal": Int(Self.lastRun.signal), "hold": true, "version": 1]
    }

    /// why: what asked for it ("launch", "foreground", "boot", "settings", "first-sentence",
    /// "offline", "retry", "sentence", "bg-sentence"), logged with the load.
    func prepare(download: Bool, voices: [String], why: String = "page") {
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
        reloadWanted = false
        task = Task { await self.runLoad(download: !onDisk, voices: voices, why: why) }
    }

    /// Load the model now if he chose the phone and it is on the phone (never downloads): at
    /// launch, and back in the foreground. Not while held after a crash (mode is then "mac").
    func prepareIfChosen(why: String) {
        observeMemory()
        guard Self.mode == "phone", manager == nil, task == nil, Self.onDisk() else { return }
        if state == "failed" && why == "foreground" { return } // a failed load waits for Retry, not every return
        prepare(download: false, voices: [], why: why == "foreground" && reloadWanted ? "foreground after memory warning" : why)
    }

    /// hw.optional.arm.FEAT_SME (1 or 0), nil when the kernel does not say.
    static let sme: Int? = {
        var v: Int32 = 0
        var size = MemoryLayout<Int32>.size
        return sysctlbyname("hw.optional.arm.FEAT_SME", &v, &size, nil, 0) == 0 ? Int(v) : nil
    }()

    /// The phone's model id ("iPhone18,2"), for the load event.
    static let hardware: String = {
        var u = utsname()
        uname(&u)
        return withUnsafeBytes(of: &u.machine) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
    }()

    /// The fp32 vocoder fixes the garbled starts on SME CPUs (NativeSpeakerPure.vocoderFloat32).
    static var vocoderPrecision: KokoroAneVocoderPrecision {
        NativeSpeakerPure.vocoderFloat32(sme: sme) ? .float32 : .float16
    }

    private func runLoad(download: Bool, voices: [String], why: String) async {
        let t0 = Date()
        let before = Self.footprintMB()
        var precision = Self.vocoderPrecision
        do {
            if download {
                log("downloading Kokoro to \(Self.root?.path ?? "?")")
                let extra: Set<String> = precision == .float32 ? [ModelNames.KokoroAne.vocoderFloat32] : []
                _ = try await KokoroAneResourceDownloader.ensureModels(variant: .english, additionalModelNames: extra) { p in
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
            // A phone that downloaded before the fp32 vocoder fetches it here (49 MB, once, inside
            // initialize). If that fails (offline), it speaks with the fp16 one for now: the old
            // sound rather than no phone voice; the next load tries again.
            var m = KokoroAneManager(variant: .english, vocoderPrecision: precision)
            do {
                try await m.initialize()
            } catch let e where precision == .float32 && !(e is CancellationError) {
                log("the fp32 vocoder did not load (\(e)), using fp16 for now")
                tele("tts-local-vocoder-fallback", ["error": String(describing: e).prefix(160).description])
                precision = .float16
                m = KokoroAneManager(variant: .english, vocoderPrecision: .float16)
                try await m.initialize()
            }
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
            log("ready in \(ms) ms (\(why), download: \(download), first sentence \(warmMs) ms, memory \(before) -> \(Self.footprintMB()) MB, disk \(sizeMB) MB)")
            tele("tts-local-load", ["ms": ms, "download": download, "warmMs": warmMs, "memBeforeMB": before,
                                    "memAfterMB": Self.footprintMB(), "diskMB": sizeMB, "why": why,
                                    "vocoder": precision.rawValue, "sme": Self.sme ?? -1, "hw": Self.hardware])
        } catch {
            let ns = error as NSError
            let network = ns.domain == NSURLErrorDomain || "\(error)".contains("NSURLErrorDomain") || error is DownloadError
            let noSpace = ns.domain == NSCocoaErrorDomain && ns.code == NSFileWriteOutOfSpaceError
            self.error = NativeSpeakerPure.plainError("\(error)", network: network, noSpace: noSpace, download: download)
            state = "failed"
            log("failed: \(error)")
            // Files that were never known whole and do not load: gone, so Retry fetches them again.
            if !UserDefaults.standard.bool(forKey: Self.doneKey) && !network && Self.filesPresent() { Self.deleteFiles() }
            tele("tts-local-load", ["ok": false, "download": download, "why": why, "error": String(describing: error).prefix(200).description])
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
    /// Blends among them (2026-12-06) are made now, their parts fetched from the Mac.
    func wantVoices(_ voices: [String]) {
        guard let dir = Self.chainDir, Self.onDisk() else { return }
        for v in Set(voices) where NativeSpeakerPure.voiceKind(v) == .blend {
            guard let parts = Self.recipe(for: v),
                  parts.allSatisfy({ [.american, .british].contains(NativeSpeakerPure.voiceKind($0.voice)) }) else { continue }
            Task { _ = try? await self.ensureBlend(id: v, parts: parts) }
        }
        guard manager != nil else { return }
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
        tele("tts-local-unload", ["why": why, "memMB": Self.footprintMB()])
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

    /// iOS asks for memory back: the engine goes (else iOS may end the whole app), and comes back
    /// on return to the foreground, or in 30 s when the warning came with the app in front.
    private func memoryWarning(active: Bool) async {
        guard manager != nil || task != nil else { return }
        log("memory warning at \(Self.footprintMB()) MB")
        tele("tts-local-memory", ["loaded": manager != nil, "memMB": Self.footprintMB(), "active": active])
        reloadWanted = Self.mode == "phone"
        if task != nil { unloadWhenIdle = true; return }
        await unload(why: "memory warning")
        if active && reloadWanted {
            Task {
                try? await Task.sleep(nanoseconds: 30_000_000_000)
                await self.reloadAfterWarning()
            }
        }
    }

    private func reloadAfterWarning() {
        guard reloadWanted, manager == nil, task == nil else { return }
        prepare(download: false, voices: [], why: "after memory warning")
    }

    // MARK: synthesize

    /// One sentence as a WAV. Throws ENOTREADY (and starts loading, if the model is on the
    /// phone) when it is not in memory, EVOICE for a voice the phone does not make.
    /// ph: the Mac's phonemes of the text (else the ones kept for it, if any); lead: a preface
    /// before it that the phone reads itself. g2p in the result: "mac" when spoken from the Mac's
    /// phonemes, "phone" when the phone's own step read the text (none, or they failed).
    /// parts: a blend's recipe (else the kept one, Self.recipe); the blend is made (or reused)
    /// and spoken as a plain voice. EBLEND when its recipe is unknown or it cannot be made.
    func synthesize(text: String, voice: String?, speed: Double?, background: Bool = false,
                    ph: [String]? = nil, lead: String? = nil, parts: [BlendPart]? = nil) async throws
        -> (wav: Data, ms: Int, sec: Double, voice: String, g2p: String) {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { throw TtsError(message: "text is empty", code: "EINVAL") }
        try Task.checkCancellation() // stopped before it started (cancel): never reaches the engine
        let v = (voice?.isEmpty == false) ? voice! : NativeSpeakerPure.defaultVoice
        let kind = NativeSpeakerPure.voiceKind(v)
        var recipe: [BlendPart]?
        if kind == .blend {
            guard let r = parts ?? Self.recipe(for: v) else {
                throw TtsError(message: "the phone does not know the recipe of \(v)", code: "EBLEND")
            }
            guard r.allSatisfy({ [.american, .british].contains(NativeSpeakerPure.voiceKind($0.voice)) }) else {
                throw TtsError(message: "the phone does not make a part of \(v)", code: "EVOICE")
            }
            recipe = r
        } else if ![.american, .british].contains(kind) {
            throw TtsError(message: "the phone does not make the voice \(v)", code: "EVOICE")
        }
        guard let m = manager else {
            if task == nil && Self.onDisk() { prepare(download: false, voices: [v], why: background ? "bg-sentence" : "sentence") }
            throw TtsError(message: "the phone voice is \(state == "loading" ? "loading" : "not ready")", code: "ENOTREADY")
        }
        busy += 1
        defer {
            busy -= 1
            if busy == 0 {
                UserDefaults.standard.set(false, forKey: Self.inflightKey)
                if unloadWhenIdle { Task { await self.unload(why: "memory warning (after use)") } }
            }
        }
        // A blend: its voice file (made once per recipe, its parts from the Mac).
        var pack = v
        if let r = recipe { pack = try await ensureBlend(id: v, parts: r) }
        try Task.checkCancellation() // stopped while its blend was made: the blend is kept, the sentence is not
        _ = Self.lastRun // the last run's marks are read before this run's are written
        TtsFaultMark.arm()
        UserDefaults.standard.set(true, forKey: Self.inflightKey)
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
                    let r = try await m.synthesizeFromPhonemesDetailed(p, voice: pack, speed: spd)
                    samples += r.samples
                    rate = r.sampleRate
                }
                g2p = "mac"
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                if Task.isCancelled { throw CancellationError() } // stopped, not a failure: no second try from the text
                samples = []
                log("the Mac's phonemes failed, reading the text: \(error)")
                tele("tts-local-ph-failed", ["err": String(describing: error).prefix(120).description, "voice": recipe != nil ? "blend" : v])
            }
        }
        if samples.isEmpty {
            try Task.checkCancellation()
            let r = try await m.synthesizeDetailed(text: t, voice: pack, speed: spd)
            samples = r.samples
            rate = r.sampleRate
            g2p = "phone"
        }
        guard !samples.isEmpty else { throw TtsError(message: "no audio", code: "EFAILED") }
        let ms = Int(Date().timeIntervalSince(t0) * 1000)
        let sec = Double(samples.count) / Double(rate)
        if background {
            var d: [String: Any] = ["ms": ms, "chars": t.count, "voice": recipe != nil ? "blend" : v, "cached": false, "where": "phone", "bg": true,
                                    "sec": (sec * 100).rounded() / 100, "g2p": g2p]
            if recipe != nil { d["blend"] = v }
            tele("tts-local", d)
        }
        return (NativeSpeakerPure.wav(samples: samples, sampleRate: rate), ms, sec, v, g2p)
    }

    // MARK: the shell's own speech (the page is away, buttons, Push to Talk)

    /// One sentence for BgVoice: made on the phone, never the Mac (2026-12-17). done(nil): the
    /// phone could not make it (logged tts-phone-only-failed); the caller moves on.
    nonisolated static func backgroundClip(text: String, voice: String?, speed: Double, done: @escaping (Data?) -> Void) {
        localClip(text: text, voice: voice, speed: speed, path: "native-bgvoice", done: done)
    }

    nonisolated(unsafe) private static var downloadAsked = false
    private static let readyWaitNs: UInt64 = 5_000_000_000 // a model on disk loads in about 0.5 s
    private static let clipCap: TimeInterval = 12 // as the page's PHONE_TIMEOUT_MS

    func loaded() -> Bool { manager != nil }

    /// Every clip the shell makes by itself (BgVoice, an agent's name on a button switch, the
    /// Action button, slot words, Push to Talk replies): on the phone only (2026-12-17; until
    /// then from the Mac's api/tts). A voice the phone cannot make is said in a stand-in
    /// (NativeSpeakerPure.standIn, logged tts-local-swap). Not in memory: loaded from disk and
    /// waited for up to 5 s; never downloaded: the download starts (once a launch) and this
    /// clip fails. path: who asks, logged with the clip (tts-native) or the failure
    /// (tts-phone-only-failed, why loading|failed|timeout). done on any thread.
    nonisolated static func localClip(text: String, voice: String?, speed: Double?, path: String, done: @escaping (Data?) -> Void) {
        let pick = NativeSpeakerPure.standIn(voice: voice, blend: recipe(for: voice))
        let lock = NSLock()
        var fired = false
        let t0 = Date()
        func ms() -> Int { Int(Date().timeIntervalSince(t0) * 1000) }
        func send(_ ev: String, _ d: [String: Any]) { DispatchQueue.main.async { NativeEventLog.shared.send(ev, d) } }
        let once: (Data?, String?) -> Void = { d, why in
            lock.lock(); let f = fired; fired = true; lock.unlock()
            if f { return }
            if let why {
                send("tts-phone-only-failed", ["path": path, "why": why, "chars": text.count, "ms": ms(),
                                               "voice": NativeSpeakerPure.voiceKind(pick.voice) == .blend ? "blend" : pick.voice])
            }
            done(d)
        }
        if let was = pick.swapped {
            send("tts-local-swap", ["path": path, "asked": NativeSpeakerPure.voiceKind(was) == .blend ? "blend" : was, "voice": pick.voice])
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + clipCap) { once(nil, "timeout") }
        Task {
            for attempt in 0..<2 {
                do {
                    let r = try await shared.synthesize(text: text, voice: pick.voice, speed: speed, background: true)
                    send("tts-native", ["path": path, "ms": ms(), "chars": text.count, "where": "phone", "g2p": r.g2p])
                    return once(r.wav, nil)
                } catch let e as TtsError where e.code == "ENOTREADY" && attempt == 0 {
                    if !onDisk() {
                        let first: Bool = { lock.lock(); defer { lock.unlock() }; let f = !downloadAsked; downloadAsked = true; return f }()
                        if first { await shared.prepare(download: true, voices: [pick.voice], why: "retry") }
                        return once(nil, "loading")
                    }
                    // synthesize started the load from disk: wait for it.
                    var waited: UInt64 = 0
                    while waited < readyWaitNs, !(await shared.loaded()) {
                        try? await Task.sleep(nanoseconds: 250_000_000)
                        waited += 250_000_000
                    }
                } catch let e as TtsError {
                    return once(nil, e.code == "ENOTREADY" ? "loading" : "failed")
                } catch {
                    return once(nil, "failed")
                }
            }
            once(nil, "loading")
        }
    }

}

