// AODictation: system-wide hold-to-dictate helper for the Agent Operator Mac app.
//
// The app (desktop/src-tauri/src/dictation.rs) starts this only while dictation is enabled.
// It runs inside the app bundle (Contents/MacOS/AODictation) as the app's child, so macOS
// attributes its Accessibility and microphone use to Agent Operator.
//
// Hold the dictation key (default fn/Globe): the mic records while held and a small pill with a
// level meter floats at the bottom of the screen. Release: the audio goes to the local Parakeet
// voice service (falling back to the bridge's /api/stt), and the text is pasted into whatever
// field is focused (clipboard, Cmd+V, then the old clipboard is put back). Escape cancels.
// Another key pressed while the dictation key is down (a chord such as Option+Space) aborts
// silently. Holds shorter than 0.2 s are ignored.
//
// Arguments:
//   --key fn|rightOption|rightCommand|rightControl|rightShift
//   --stt URL            repeatable, tried in order (voice service, then bridge api/stt)
//   --punctuate 1|0      0 strips . , ! ? ; : from the transcript
//   --sounds DIR         start.wav, stop.wav, cancel.wav
//   --prompt             explain and ask for Accessibility if not yet trusted
//   --selftest-wav PATH  no key or mic: play PATH through the whole pipeline once, then exit
//   --fake-mic PATH      tests: the key works as usual but "records" PATH instead of the mic
// Output: one JSON object per line on stdout ({"ev": ...}). Input on stdin: "quit", or "abort"
// (the app's Option+Space talk hotkey fired during a hold).

import AppKit
import AVFoundation
import ApplicationServices

// MARK: - arguments and output

var keyName = "fn"
var sttURLs: [String] = []
var punctuate = true
var soundsDir = ""
var wantPrompt = false
var selftestWav: String? = nil
var fakeMic: String? = nil
do {
    var it = CommandLine.arguments.dropFirst().makeIterator()
    while let a = it.next() {
        switch a {
        case "--key": keyName = it.next() ?? keyName
        case "--stt": if let u = it.next(), !u.isEmpty { sttURLs.append(u) }
        case "--punctuate": punctuate = (it.next() ?? "1") != "0"
        case "--sounds": soundsDir = it.next() ?? ""
        case "--prompt": wantPrompt = true
        case "--selftest-wav": selftestWav = it.next()
        case "--fake-mic": fakeMic = it.next()
        default: break
        }
    }
}

func emit(_ ev: String, _ fields: [String: Any] = [:]) {
    var d = fields
    d["ev"] = ev
    if let data = try? JSONSerialization.data(withJSONObject: d), let s = String(data: data, encoding: .utf8) {
        FileHandle.standardOutput.write((s + "\n").data(using: .utf8)!)
    }
}

// MARK: - key table

struct KeySpec { let code: Int64; let flag: CGEventFlags; let device: UInt64; let label: String }
let keyTable: [String: KeySpec] = [
    // device bits are the NX_DEVICE*KEYMASK values, telling right from left modifiers
    "fn": KeySpec(code: 63, flag: .maskSecondaryFn, device: 0, label: "fn"),
    "rightOption": KeySpec(code: 61, flag: .maskAlternate, device: 0x40, label: "Right Option"),
    "rightCommand": KeySpec(code: 54, flag: .maskCommand, device: 0x10, label: "Right Command"),
    "rightControl": KeySpec(code: 62, flag: .maskControl, device: 0x2000, label: "Right Control"),
    "rightShift": KeySpec(code: 60, flag: .maskShift, device: 0x04, label: "Right Shift"),
]
let key = keyTable[keyName] ?? keyTable["fn"]!

// MARK: - sounds

func loadSound(_ name: String) -> NSSound? {
    let s = NSSound(contentsOfFile: (soundsDir as NSString).appendingPathComponent(name), byReference: false)
    s?.volume = 1.0
    return s
}
let startSound = loadSound("start.wav")
let stopSound = loadSound("stop.wav")
let cancelSound = loadSound("cancel.wav")
func play(_ s: NSSound?) { s?.stop(); s?.play() }

// MARK: - pill (non-activating floating panel with a level meter)

final class PillView: NSView {
    var levels: [CGFloat] = Array(repeating: 0, count: 18)
    var text: String? = nil
    override func draw(_ dirty: NSRect) {
        let r = bounds.insetBy(dx: 1, dy: 1)
        NSColor(calibratedRed: 0.07, green: 0.09, blue: 0.16, alpha: 0.94).setFill()
        NSBezierPath(roundedRect: r, xRadius: r.height / 2, yRadius: r.height / 2).fill()
        NSColor(white: 1, alpha: 0.12).setStroke()
        NSBezierPath(roundedRect: r, xRadius: r.height / 2, yRadius: r.height / 2).stroke()
        // red dot while recording, grey while transcribing
        let dot = NSRect(x: 16, y: bounds.midY - 5, width: 10, height: 10)
        (text == nil ? NSColor.systemRed : NSColor(white: 0.6, alpha: 1)).setFill()
        NSBezierPath(ovalIn: dot).fill()
        if let t = text {
            let attrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 13, weight: .medium),
                                                        .foregroundColor: NSColor(white: 0.85, alpha: 1)]
            let s = NSAttributedString(string: t, attributes: attrs)
            s.draw(at: NSPoint(x: 36, y: bounds.midY - s.size().height / 2))
            return
        }
        let w: CGFloat = 4, gap: CGFloat = 3
        var x: CGFloat = 36
        NSColor(calibratedRed: 0.55, green: 0.72, blue: 1.0, alpha: 1).setFill()
        for l in levels {
            let h = max(3, min(bounds.height - 16, 3 + l * (bounds.height - 16)))
            NSBezierPath(roundedRect: NSRect(x: x, y: bounds.midY - h / 2, width: w, height: h), xRadius: 2, yRadius: 2).fill()
            x += w + gap
        }
    }
}

final class Pill {
    let panel: NSPanel
    let view = PillView(frame: NSRect(x: 0, y: 0, width: 170, height: 40))
    init() {
        panel = NSPanel(contentRect: view.frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.level = .statusBar
        panel.ignoresMouseEvents = true
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        panel.contentView = view
    }
    func show() {
        view.text = nil
        view.levels = Array(repeating: 0, count: view.levels.count)
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first { NSMouseInRect(mouse, $0.frame, false) } ?? NSScreen.main
        if let vf = screen?.visibleFrame {
            panel.setFrameOrigin(NSPoint(x: vf.midX - view.frame.width / 2, y: vf.minY + 70))
        }
        view.needsDisplay = true
        panel.orderFrontRegardless() // never activates the app, so focus stays in the target field
    }
    func level(_ l: Float) {
        view.levels.removeFirst()
        view.levels.append(CGFloat(min(1, max(0, l))))
        view.needsDisplay = true
    }
    func say(_ t: String) { view.text = t; view.needsDisplay = true }
    func hide() { panel.orderOut(nil) }
}

// MARK: - recorder (16 kHz mono float)

func loadWav16k(_ path: String) -> [Float]? {
    guard let f = try? AVAudioFile(forReading: URL(fileURLWithPath: path)),
          let buf = AVAudioPCMBuffer(pcmFormat: f.processingFormat, frameCapacity: AVAudioFrameCount(f.length)),
          (try? f.read(into: buf)) != nil else { return nil }
    let target = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false)!
    guard let conv = AVAudioConverter(from: buf.format, to: target),
          let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: AVAudioFrameCount(Double(buf.frameLength) * 16000 / buf.format.sampleRate) + 64)
    else { return nil }
    var fed = false
    conv.convert(to: out, error: nil) { _, st in if fed { st.pointee = .endOfStream; return nil }; fed = true; st.pointee = .haveData; return buf }
    return Array(UnsafeBufferPointer(start: out.floatChannelData![0], count: Int(out.frameLength)))
}

final class Recorder {
    private let engine = AVAudioEngine()
    private var converter: AVAudioConverter?
    private let outFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false)!
    private let lock = NSLock()
    private(set) var samples: [Float] = []
    var onLevel: ((Float) -> Void)?
    private(set) var running = false

    private var fakeTimer: Timer?

    func start() throws {
        lock.lock(); samples.removeAll(keepingCapacity: true); lock.unlock()
        if let p = fakeMic {
            guard let all = loadWav16k(p) else { throw NSError(domain: "AODictation", code: 2, userInfo: [NSLocalizedDescriptionKey: "cannot read \(p)"]) }
            var i = 0
            fakeTimer = Timer.scheduledTimer(withTimeInterval: 0.064, repeats: true) { [weak self] _ in
                let n = min(1024, all.count - i)
                self?.append(n > 0 ? Array(all[i..<(i + n)]) : [Float](repeating: 0, count: 1024))
                i += max(0, n)
            }
            running = true
            return
        }
        let input = engine.inputNode
        let inFormat = input.outputFormat(forBus: 0)
        guard inFormat.sampleRate > 0 else { throw NSError(domain: "AODictation", code: 1, userInfo: [NSLocalizedDescriptionKey: "no microphone"]) }
        converter = AVAudioConverter(from: inFormat, to: outFormat)
        input.removeTap(onBus: 0)
        input.installTap(onBus: 0, bufferSize: 1024, format: inFormat) { [weak self] buf, _ in self?.take(buf) }
        engine.prepare()
        try engine.start()
        running = true
    }

    private func take(_ buf: AVAudioPCMBuffer) {
        guard let conv = converter else { return }
        let cap = AVAudioFrameCount(Double(buf.frameLength) * 16000 / buf.format.sampleRate) + 32
        guard let out = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: cap) else { return }
        var fed = false
        var err: NSError?
        conv.convert(to: out, error: &err) { _, status in
            if fed { status.pointee = .noDataNow; return nil }
            fed = true
            status.pointee = .haveData
            return buf
        }
        guard let ch = out.floatChannelData?[0], out.frameLength > 0 else { return }
        let chunk = Array(UnsafeBufferPointer(start: ch, count: Int(out.frameLength)))
        append(chunk)
    }

    func append(_ chunk: [Float]) {
        var sum: Float = 0
        for s in chunk { sum += s * s }
        let rms = (sum / Float(max(1, chunk.count))).squareRoot()
        lock.lock(); samples.append(contentsOf: chunk); lock.unlock()
        let level = min(1, max(0, (20 * log10(max(rms, 1e-5)) + 55) / 45)) // -55 dB..-10 dB -> 0..1
        DispatchQueue.main.async { self.onLevel?(level) }
    }

    func stop() -> [Float] {
        if let t = fakeTimer { t.invalidate(); fakeTimer = nil; running = false }
        if running {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
            running = false
        }
        lock.lock(); defer { lock.unlock() }
        return samples
    }
}

func wavData(_ samples: [Float], rate: Int = 16000) -> Data {
    var d = Data()
    func u32(_ v: UInt32) { var x = v.littleEndian; d.append(Data(bytes: &x, count: 4)) }
    func u16(_ v: UInt16) { var x = v.littleEndian; d.append(Data(bytes: &x, count: 2)) }
    let bytes = UInt32(samples.count * 2)
    d.append("RIFF".data(using: .ascii)!); u32(36 + bytes); d.append("WAVE".data(using: .ascii)!)
    d.append("fmt ".data(using: .ascii)!); u32(16); u16(1); u16(1); u32(UInt32(rate)); u32(UInt32(rate * 2)); u16(2); u16(16)
    d.append("data".data(using: .ascii)!); u32(bytes)
    var pcm = [Int16](repeating: 0, count: samples.count)
    for (i, s) in samples.enumerated() { pcm[i] = Int16(max(-1, min(1, s)) * 32767) }
    pcm.withUnsafeBufferPointer { d.append(Data(buffer: $0)) }
    return d
}

// MARK: - transcription

func transcribe(_ wav: Data, completion: @escaping (String?, String?) -> Void) {
    var urls = sttURLs[...]
    func next(_ lastErr: String?) {
        guard let u = urls.popFirst(), let url = URL(string: u) else { completion(nil, lastErr ?? "no speech service"); return }
        let boundary = "AODictation-\(UUID().uuidString)"
        var body = Data()
        func field(_ name: String, _ value: String) {
            body.append("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(name)\"\r\n\r\n\(value)\r\n".data(using: .utf8)!)
        }
        if u.contains("/v1/audio/transcriptions") {
            field("model", "mlx-community/parakeet-tdt-0.6b-v2")
            field("response_format", "json")
        }
        body.append("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"speech.wav\"\r\nContent-Type: audio/wav\r\n\r\n".data(using: .utf8)!)
        body.append(wav)
        body.append("\r\n--\(boundary)--\r\n".data(using: .utf8)!)
        var req = URLRequest(url: url, timeoutInterval: 30)
        req.httpMethod = "POST"
        req.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        req.httpBody = body
        URLSession.shared.dataTask(with: req) { data, resp, err in
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            if let data, code == 200 {
                var text: String? = nil
                if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] { text = obj["text"] as? String }
                else { text = String(data: data, encoding: .utf8) }
                DispatchQueue.main.async { completion((text ?? "").trimmingCharacters(in: .whitespacesAndNewlines), nil) }
            } else {
                let why = err?.localizedDescription ?? "HTTP \(code)"
                emit("stt_fail", ["url": u, "error": why])
                DispatchQueue.main.async { next("\(u): \(why)") }
            }
        }.resume()
    }
    next(nil)
}

func clean(_ t: String) -> String {
    var s = t.trimmingCharacters(in: .whitespacesAndNewlines)
    if !punctuate {
        s = s.filter { !".,!?;:".contains($0) }
    }
    return s
}

// MARK: - paste (clipboard + Cmd+V, then restore)

func paste(_ text: String) -> Bool {
    let pb = NSPasteboard.general
    // Save every item and type so images and rich text come back too.
    var saved: [[(NSPasteboard.PasteboardType, Data)]] = []
    for item in pb.pasteboardItems ?? [] {
        var entry: [(NSPasteboard.PasteboardType, Data)] = []
        for t in item.types { if let d = item.data(forType: t) { entry.append((t, d)) } }
        saved.append(entry)
    }
    pb.clearContents()
    let item = NSPasteboardItem()
    item.setString(text, forType: .string)
    // Clipboard managers skip transient content (nspasteboard.org convention).
    item.setString("", forType: NSPasteboard.PasteboardType("org.nspasteboard.TransientType"))
    item.setString("", forType: NSPasteboard.PasteboardType("org.nspasteboard.AutoGeneratedType"))
    pb.writeObjects([item])
    let ours = pb.changeCount

    guard AXIsProcessTrusted() else { return false }
    let src = CGEventSource(stateID: .privateState)
    let down = CGEvent(keyboardEventSource: src, virtualKey: 9, keyDown: true) // kVK_ANSI_V
    let up = CGEvent(keyboardEventSource: src, virtualKey: 9, keyDown: false)
    down?.flags = .maskCommand
    up?.flags = .maskCommand
    down?.post(tap: .cghidEventTap)
    up?.post(tap: .cghidEventTap)

    DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) {
        guard pb.changeCount == ours else { return } // something else wrote the clipboard since
        pb.clearContents()
        let items: [NSPasteboardItem] = saved.map { entry in
            let it = NSPasteboardItem()
            for (t, d) in entry { it.setData(d, forType: t) }
            return it
        }
        if !items.isEmpty { pb.writeObjects(items) }
    }
    return true
}

// MARK: - controller

final class Dictation {
    let pill = Pill()
    let rec = Recorder()
    var keyDown = false
    var armed = false      // held past 0.2 s with no other key: pill and sound are up
    var chord = false
    var busy = false       // transcribing
    var armWork: DispatchWorkItem?

    init() { rec.onLevel = { [weak self] l in if self?.armed == true { self?.pill.level(l) } } }

    func press() {
        guard !keyDown, !busy else { return }
        keyDown = true; chord = false; armed = false
        do { try rec.start() } catch { emit("error", ["msg": "microphone: \(error.localizedDescription)"]); return }
        let w = DispatchWorkItem { [weak self] in
            guard let self, self.keyDown, !self.chord else { return }
            self.armed = true
            play(startSound)
            self.pill.show()
            emit("start")
        }
        armWork = w
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2, execute: w)
    }

    func otherKey() {
        guard keyDown, !armed else { return }
        chord = true // a shortcut such as Option+Space, not dictation
        armWork?.cancel()
        _ = rec.stop()
    }

    func cancel() {
        guard keyDown || armed else { return }
        armWork?.cancel()
        _ = rec.stop()
        if armed { play(cancelSound); emit("cancel") }
        keyDown = false; armed = false
        pill.hide()
    }

    func release() {
        guard keyDown else { return }
        keyDown = false
        armWork?.cancel()
        let samples = rec.stop()
        guard armed, !chord else { armed = false; return }
        armed = false
        finish(samples)
    }

    func finish(_ samples: [Float]) {
        let secs = Double(samples.count) / 16000
        guard secs >= 0.3 else { pill.hide(); play(cancelSound); emit("cancel", ["why": "too short"]); return }
        play(stopSound)
        busy = true
        pill.say("Transcribing")
        emit("stop", ["seconds": (secs * 100).rounded() / 100])
        let t0 = Date()
        transcribe(wavData(samples)) { [weak self] text, err in
            guard let self else { return }
            self.busy = false
            self.pill.hide()
            let ms = Int(Date().timeIntervalSince(t0) * 1000)
            guard let text else { play(cancelSound); emit("error", ["msg": err ?? "transcription failed"]); return }
            let out = clean(text)
            emit("text", ["text": out, "ms": ms])
            guard !out.isEmpty else { return }
            if selftestWav != nil, NSWorkspace.shared.frontmostApplication?.bundleIdentifier != "com.apple.TextEdit" {
                emit("paste_skipped", ["why": "self-test pastes only into TextEdit",
                                       "frontmost": NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? "?"]); return
            }
            if paste(out) {
                emit("pasted", ["chars": out.count])
                if selftestWav != nil || fakeMic != nil { DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { readBack() } }
            }
            else { emit("error", ["msg": "not allowed to paste (Accessibility); the text is on the clipboard"]) }
        }
    }
}

let dictation = Dictation()

/// Self-test: what the focused field of the frontmost app now holds, and the clipboard.
func readBack() {
    let sys = AXUIElementCreateSystemWide()
    var focused: CFTypeRef?
    var value: CFTypeRef?
    var field = "?"
    if AXUIElementCopyAttributeValue(sys, kAXFocusedUIElementAttribute as CFString, &focused) == .success,
       let el = focused, AXUIElementCopyAttributeValue(el as! AXUIElement, kAXValueAttribute as CFString, &value) == .success {
        field = (value as? String) ?? "?"
    }
    emit("readback", ["app": NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? "?", "field": field,
                      "clipboard": NSPasteboard.general.string(forType: .string) ?? ""])
}

// MARK: - event tap

var tap: CFMachPort? = nil

func flagIsDown(_ flags: CGEventFlags) -> Bool {
    guard flags.contains(key.flag) else { return false }
    return key.device == 0 || (flags.rawValue & key.device) != 0
}

let tapCallback: CGEventTapCallBack = { _, type, event, _ in
    switch type {
    case .tapDisabledByTimeout, .tapDisabledByUserInput:
        if let t = tap { CGEvent.tapEnable(tap: t, enable: true) }
        return Unmanaged.passUnretained(event)
    case .flagsChanged:
        let code = event.getIntegerValueField(.keyboardEventKeycode)
        if code == key.code {
            let down = flagIsDown(event.flags)
            DispatchQueue.main.async { down ? dictation.press() : dictation.release() }
        } else if dictation.keyDown {
            DispatchQueue.main.async { dictation.otherKey() } // another modifier: a shortcut
        }
    case .keyDown:
        if dictation.keyDown || dictation.armed {
            let code = event.getIntegerValueField(.keyboardEventKeycode)
            if code == 53 && dictation.armed { // Escape: cancel, and keep it from the app
                DispatchQueue.main.async { dictation.cancel() }
                return nil
            }
            DispatchQueue.main.async { dictation.otherKey() }
        }
    default: break
    }
    return Unmanaged.passUnretained(event)
}

func installTap() -> Bool {
    let mask = (1 << CGEventType.flagsChanged.rawValue) | (1 << CGEventType.keyDown.rawValue)
    guard let t = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .defaultTap,
                                    eventsOfInterest: CGEventMask(mask), callback: tapCallback, userInfo: nil) else { return false }
    tap = t
    let src = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, t, 0)
    CFRunLoopAddSource(CFRunLoopGetMain(), src, .commonModes)
    CGEvent.tapEnable(tap: t, enable: true)
    return true
}

// MARK: - startup

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
// No App Nap: the key listener and the recorder must react at once.
let activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiatedAllowingIdleSystemSleep, .latencyCritical],
                                                     reason: "hold-to-dictate key listener")

// "quit" on stdin, or stdin closing (the app went away), ends the helper.
if selftestWav == nil { DispatchQueue.global().async {
    while let line = readLine() {
        let cmd = line.trimmingCharacters(in: .whitespaces)
        if cmd == "quit" { break }
        // "abort": the app's talk hotkey fired, so this hold was a shortcut, not dictation.
        if cmd == "abort" { DispatchQueue.main.async { dictation.armed ? dictation.cancel() : dictation.otherKey() } }
    }
    DispatchQueue.main.async { exit(0) }
} }

func explainAccessibility() {
    app.activate(ignoringOtherApps: true)
    let a = NSAlert()
    a.messageText = "Allow Agent Operator to paste dictation"
    a.informativeText = """
    Dictation listens for the \(key.label) key in every app and types what you say into the field you are in. \
    macOS calls this Accessibility. On the next screen, turn on Agent Operator under \
    Privacy & Security > Accessibility. Dictation starts working as soon as it is on.
    """
    a.addButton(withTitle: "Continue")
    a.addButton(withTitle: "Not Now")
    if a.runModal() == .alertFirstButtonReturn {
        let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        _ = AXIsProcessTrustedWithOptions(opts)
    }
}

if let path = selftestWav {
    // Self-test: the whole pipeline with a WAV file instead of the key and the mic.
    emit("ready", ["key": key.label, "trusted": AXIsProcessTrusted(), "selftest": true])
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
        guard let all = loadWav16k(path) else { emit("error", ["msg": "cannot read \(path)"]); exit(1) }
        dictation.armed = true
        play(startSound)
        dictation.pill.show()
        emit("start")
        // Feed it in real time so the meter moves like a live recording.
        var i = 0
        Timer.scheduledTimer(withTimeInterval: 0.064, repeats: true) { t in
            let n = min(1024, all.count - i)
            if n > 0 { dictation.rec.append(Array(all[i..<(i + n)])); i += n; return }
            t.invalidate()
            dictation.armed = false
            dictation.finish(dictation.rec.samples)
            DispatchQueue.main.asyncAfter(deadline: .now() + 15) { exit(0) }
        }
    }
} else {
    let trusted = AXIsProcessTrusted()
    emit("ready", ["key": key.label, "trusted": trusted])
    if !trusted && wantPrompt { explainAccessibility() }
    // Wait for Accessibility, then listen. No tap is installed before it is granted.
    func tryTap() {
        if AXIsProcessTrusted() {
            if installTap() { emit("listening", ["key": key.label]) }
            else { emit("error", ["msg": "could not install the key listener"]) }
        } else {
            emit("waiting_accessibility")
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { if tap == nil { tryTapQuiet() } }
        }
    }
    func tryTapQuiet() {
        if AXIsProcessTrusted() { tryTap() }
        else { DispatchQueue.main.asyncAfter(deadline: .now() + 2) { tryTapQuiet() } }
    }
    tryTap()
}

app.run()
