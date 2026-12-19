// grokaudio: the Mac end of the Grok voice pipe (F-182, experiment, off by default).
// Built by voice/bridge/app/grokpipe.py with the system's own swiftc (no install), run by the
// bridge with pipes. Audio on the pipes: raw 16 kHz mono signed 16 bit little endian.
//
//   grokaudio list                      devices as JSON (name, uid, inputs, outputs, bluetooth); no dialog
//   grokaudio default-output [NAME]     print the system output device; with NAME, switch to it
//   grokaudio default-input [NAME]      the same for the system input device (no dialog: choosing a
//                                       default device is not recording)
//   grokaudio running NAME              1 when some program uses device NAME now, else 0 (Grok Bot
//                                       in a voice chat keeps its microphone device running)
//   grokaudio hold IN OUT JOURNAL       switch the system input to IN and output to OUT ("-" leaves
//                                       one alone), note what was there in JOURNAL, print "ready",
//                                       and put both back when stdin ends or on TERM, INT or HUP.
//                                       stdin ends also when the bridge is killed hard (the kernel
//                                       closes its pipe), so the put back does not need the bridge.
//   grokaudio restore JOURNAL           put back what a hold killed outright left in JOURNAL
//   grokaudio safe-back PREV BT BUILTIN the put back rule alone, for tests: prints the device a
//                                       put back would choose (BT 1 = PREV is Bluetooth)
//
// Bluetooth rule (2026-12-18, his AirPods were pulled off his iPhone): this helper never selects,
// restores or leaves a default on a Bluetooth device. A hold refuses a Bluetooth target, and when
// the device to put back is Bluetooth it puts back the Mac's built in speakers or microphone.
//   grokaudio play NAME                 stdin -> output device NAME (silence whenever stdin has
//                                       nothing: Grok's mic hears silence between his presses)
//   grokaudio capture NAME              input device NAME -> stdout (reading any input device
//                                       needs macOS microphone permission, asked once)
import AVFoundation
import CoreAudio
import Foundation

let rate = 16000.0

func prop<T>(_ id: AudioObjectID, _ sel: AudioObjectPropertySelector,
             _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal, _ empty: T) -> T? {
    var addr = AudioObjectPropertyAddress(mSelector: sel, mScope: scope, mElement: kAudioObjectPropertyElementMain)
    var v = empty
    var size = UInt32(MemoryLayout<T>.size)
    return AudioObjectGetPropertyData(id, &addr, 0, nil, &size, &v) == noErr ? v : nil
}

func deviceIDs() -> [AudioObjectID] {
    var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices,
                                          mScope: kAudioObjectPropertyScopeGlobal,
                                          mElement: kAudioObjectPropertyElementMain)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size) == noErr else { return [] }
    var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &ids) == noErr else { return [] }
    return ids
}

func name(_ id: AudioObjectID, _ sel: AudioObjectPropertySelector = kAudioObjectPropertyName) -> String {
    var addr = AudioObjectPropertyAddress(mSelector: sel, mScope: kAudioObjectPropertyScopeGlobal,
                                          mElement: kAudioObjectPropertyElementMain)
    var s: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    guard AudioObjectGetPropertyData(id, &addr, 0, nil, &size, &s) == noErr, let v = s else { return "" }
    return v.takeRetainedValue() as String
}

func channels(_ id: AudioObjectID, _ scope: AudioObjectPropertyScope) -> Int {
    var addr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreamConfiguration, mScope: scope,
                                          mElement: kAudioObjectPropertyElementMain)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(id, &addr, 0, nil, &size) == noErr, size > 0 else { return 0 }
    let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: 16)
    defer { raw.deallocate() }
    guard AudioObjectGetPropertyData(id, &addr, 0, nil, &size, raw) == noErr else { return 0 }
    let list = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
    return list.reduce(0) { $0 + Int($1.mNumberChannels) }
}

func find(_ want: String) -> AudioObjectID? {
    deviceIDs().first { name($0) == want || name($0, kAudioDevicePropertyDeviceUID) == want }
}

func transport(_ id: AudioObjectID) -> UInt32 {
    prop(id, kAudioDevicePropertyTransportType, kAudioObjectPropertyScopeGlobal, UInt32(0)) ?? 0
}

func isBluetooth(_ id: AudioObjectID) -> Bool {
    let t = transport(id)
    return t == kAudioDeviceTransportTypeBluetooth || t == kAudioDeviceTransportTypeBluetoothLE
}

/// The Mac's own speakers (output) or microphone (input), "" when it has none.
func builtIn(_ scope: AudioObjectPropertyScope) -> String {
    deviceIDs().first { transport($0) == kAudioDeviceTransportTypeBuiltIn && channels($0, scope) > 0 }
        .map { name($0) } ?? ""
}

/// The put back rule: never a Bluetooth headset. A Bluetooth PREV becomes the built in device;
/// with no built in device nothing is put back ("" = leave the default where it is).
func safeBack(_ prev: String, _ prevIsBluetooth: Bool, _ builtInName: String) -> String {
    prevIsBluetooth ? builtInName : prev
}

func die(_ msg: String, _ code: Int32 = 2) -> Never {
    FileHandle.standardError.write((msg + "\n").data(using: .utf8)!)
    exit(code)
}

func useDevice(_ unit: AudioUnit?, _ dev: AudioObjectID) {
    guard let unit = unit else { die("no audio unit") }
    var d = dev
    let st = AudioUnitSetProperty(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0,
                                  &d, UInt32(MemoryLayout<AudioObjectID>.size))
    if st != noErr { die("cannot use device (\(st))") }
}

/// A lock-guarded byte queue from the stdin reader to the render callback.
final class Ring {
    private var buf = [Int16]()
    private let lock = NSLock()
    private let cap = Int(rate) * 4  // at most 4 s waiting: older audio is dropped, never late
    func push(_ s: [Int16]) {
        lock.lock(); buf.append(contentsOf: s)
        if buf.count > cap { buf.removeFirst(buf.count - cap) }
        lock.unlock()
    }
    func pop(_ n: Int, into out: UnsafeMutablePointer<Float>) {
        lock.lock()
        let k = min(n, buf.count)
        for i in 0..<k { out[i] = Float(buf[i]) / 32768.0 }
        if k > 0 { buf.removeFirst(k) }
        lock.unlock()
        for i in k..<n { out[i] = 0 }  // nothing to say: silence
    }
}

func play(_ devName: String) {
    guard let dev = find(devName) else { die("no device named \(devName)", 3) }
    let ring = Ring()
    let engine = AVAudioEngine()
    useDevice(engine.outputNode.audioUnit, dev)
    let fmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 1, interleaved: false)!
    let src = AVAudioSourceNode(format: fmt) { _, _, frames, abl in
        let list = UnsafeMutableAudioBufferListPointer(abl)
        if let p = list[0].mData?.assumingMemoryBound(to: Float.self) { ring.pop(Int(frames), into: p) }
        return noErr
    }
    engine.attach(src)
    engine.connect(src, to: engine.mainMixerNode, format: fmt)
    do { try engine.start() } catch { die("cannot start output: \(error)") }
    print("ready"); fflush(stdout)
    let input = FileHandle.standardInput
    var carry = Data()
    while true {
        let d = input.availableData
        if d.isEmpty { break }  // the bridge closed the pipe: the call is over
        carry.append(d)
        let n = carry.count / 2
        if n == 0 { continue }
        let chunk = Data(carry.prefix(n * 2))
        carry = Data(carry.dropFirst(n * 2))  // fresh Data: indices start at 0 again
        var s = [Int16](repeating: 0, count: n)
        _ = s.withUnsafeMutableBytes { chunk.copyBytes(to: $0) }
        ring.push(s.map { Int16(littleEndian: $0) })
    }
    usleep(200_000)
    engine.stop()
}

func capture(_ devName: String) {
    guard let dev = find(devName) else { die("no device named \(devName)", 3) }
    let engine = AVAudioEngine()
    let node = engine.inputNode
    useDevice(node.audioUnit, dev)
    let inFmt = node.outputFormat(forBus: 0)
    let outFmt = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: rate, channels: 1, interleaved: true)!
    guard let conv = AVAudioConverter(from: inFmt, to: outFmt) else { die("no converter for \(inFmt)") }
    let out = FileHandle.standardOutput
    node.installTap(onBus: 0, bufferSize: 1024, format: inFmt) { buf, _ in
        let cap = AVAudioFrameCount(Double(buf.frameLength) * rate / inFmt.sampleRate) + 32
        guard let o = AVAudioPCMBuffer(pcmFormat: outFmt, frameCapacity: cap) else { return }
        var given = false
        _ = conv.convert(to: o, error: nil) { _, status in
            if given { status.pointee = .noDataNow; return nil }
            given = true; status.pointee = .haveData; return buf
        }
        if o.frameLength > 0, let p = o.int16ChannelData?[0] {
            out.write(Data(bytes: p, count: Int(o.frameLength) * 2))
        }
    }
    do { try engine.start() } catch { die("cannot start capture: \(error)") }
    signal(SIGPIPE, SIG_IGN)
    dispatchMain()
}

func defaultDevice(_ sel: AudioObjectPropertySelector) -> String {
    let cur: AudioObjectID? = prop(AudioObjectID(kAudioObjectSystemObject), sel, kAudioObjectPropertyScopeGlobal,
                                   AudioObjectID(0))
    return cur.map { name($0) } ?? ""
}

/// Switch the system default (input or output) to the device named want. False when it cannot.
func setDefault(_ sel: AudioObjectPropertySelector, _ want: String) -> Bool {
    var addr = AudioObjectPropertyAddress(mSelector: sel, mScope: kAudioObjectPropertyScopeGlobal,
                                          mElement: kAudioObjectPropertyElementMain)
    guard var dev = find(want) else { return false }
    return AudioObjectSetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil,
                                      UInt32(MemoryLayout<AudioObjectID>.size), &dev) == noErr
}

func defaultCmd(_ sel: AudioObjectPropertySelector, _ set: String?) {
    if let want = set {
        guard let dev = find(want) else { die("no device named \(want)", 3) }
        if isBluetooth(dev) { die("will not select the Bluetooth device \(want)", 4) }
        if !setDefault(sel, want) { die("cannot switch to \(want)") }
    }
    print(defaultDevice(sel))
}

func running(_ devName: String) {
    guard let dev = find(devName) else { die("no device named \(devName)", 3) }
    let v: UInt32? = prop(dev, kAudioDevicePropertyDeviceIsRunningSomewhere, kAudioObjectPropertyScopeGlobal, UInt32(0))
    print((v ?? 0) != 0 ? "1" : "0")
}

let kinds: [(String, AudioObjectPropertySelector)] = [("input", kAudioHardwarePropertyDefaultInputDevice),
                                                      ("output", kAudioHardwarePropertyDefaultOutputDevice)]

func scope(_ sel: AudioObjectPropertySelector) -> AudioObjectPropertyScope {
    sel == kAudioHardwarePropertyDefaultInputDevice ? kAudioObjectPropertyScopeInput : kAudioObjectPropertyScopeOutput
}

/// What to put back for a remembered default: the rule above, checked against the device now.
func backTarget(_ sel: AudioObjectPropertySelector, _ prev: String, _ prevBT: Bool) -> String {
    let bt = prevBT || (find(prev).map { isBluetooth($0) } ?? false)
    return safeBack(prev, bt, builtIn(scope(sel)))
}

/// Put back each default the journal holds, but only while it is still the device we chose: a
/// change he made himself during the call is his and stays. The journal is removed after.
func restore(_ journal: String) {
    guard let d = FileManager.default.contents(atPath: journal),
          let j = try? JSONSerialization.jsonObject(with: d) as? [String: [String: String]] else { return }
    for (kind, sel) in kinds {
        guard let e = j[kind], let prev = e["prev"], let set = e["set"], !prev.isEmpty else { continue }
        let back = backTarget(sel, prev, e["bt"] == "1")
        if !back.isEmpty, defaultDevice(sel) == set, back != set { _ = setDefault(sel, back) }
    }
    try? FileManager.default.removeItem(atPath: journal)
}

func hold(_ inDev: String, _ outDev: String, _ journal: String) {
    restore(journal)  // a hold killed outright before this one: its put back first
    var j = [String: [String: String]]()
    for ((kind, sel), want) in zip(kinds, [inDev, outDev]) where want != "-" {
        guard let dev = find(want) else { die("no device named \(want)", 3) }
        if isBluetooth(dev) { die("will not select the Bluetooth device \(want)", 4) }
        let prev = defaultDevice(sel)
        let prevBT = find(prev).map { isBluetooth($0) } ?? false
        j[kind] = ["prev": prev, "set": want, "bt": prevBT ? "1" : "0"]
    }
    // The journal is on disk before anything is switched, so even a kill right after can be undone.
    let data = try! JSONSerialization.data(withJSONObject: j, options: [.sortedKeys])
    FileManager.default.createFile(atPath: journal, contents: data)
    for (kind, sel) in kinds {
        if let want = j[kind]?["set"], !setDefault(sel, want) {
            restore(journal)
            die("cannot switch the \(kind) to \(want)")
        }
    }
    let done = DispatchQueue(label: "grokaudio.hold")
    var finished = false
    func finish() { done.sync { if !finished { finished = true; restore(journal); exit(0) } } }
    var sources = [DispatchSourceSignal]()
    for sig in [SIGTERM, SIGINT, SIGHUP] {
        signal(sig, SIG_IGN)
        let s = DispatchSource.makeSignalSource(signal: sig, queue: .global())
        s.setEventHandler { finish() }
        s.resume()
        sources.append(s)
    }
    signal(SIGPIPE, SIG_IGN)
    print("ready"); fflush(stdout)
    Thread.detachNewThread {
        while !FileHandle.standardInput.availableData.isEmpty {}  // the bridge holds this pipe open
        finish()
    }
    withExtendedLifetime(sources) { dispatchMain() }
}

let args = CommandLine.arguments
switch args.count > 1 ? args[1] : "" {
case "list":
    let rows = deviceIDs().map { id -> [String: Any] in
        ["name": name(id), "uid": name(id, kAudioDevicePropertyDeviceUID),
         "inputs": channels(id, kAudioObjectPropertyScopeInput),
         "outputs": channels(id, kAudioObjectPropertyScopeOutput), "bluetooth": isBluetooth(id)]
    }
    let d = try! JSONSerialization.data(withJSONObject: rows, options: [.sortedKeys])
    print(String(data: d, encoding: .utf8)!)
case "default-output": defaultCmd(kAudioHardwarePropertyDefaultOutputDevice, args.count > 2 ? args[2] : nil)
case "default-input": defaultCmd(kAudioHardwarePropertyDefaultInputDevice, args.count > 2 ? args[2] : nil)
case "running" where args.count > 2: running(args[2])
case "hold" where args.count > 4: hold(args[2], args[3], args[4])
case "restore" where args.count > 2: restore(args[2])
case "safe-back" where args.count > 4: print(safeBack(args[2], args[3] == "1", args[4]))
case "play" where args.count > 2: play(args[2])
case "capture" where args.count > 2: capture(args[2])
default: die("usage: grokaudio list | default-output [NAME] | default-input [NAME] | running NAME | play NAME | capture NAME | hold IN OUT JOURNAL | restore JOURNAL | safe-back PREV BT BUILTIN")
}
