// OmiPendantPure.swift: the pure parts of the Omi pendant as a microphone (2026-11-21).
// Foundation only; unit tested on a Mac by ios/scripts/test-omi.sh. The button side is in
// ButtonLinkPure.swift (OmiButtonCodec), the decoder in OmiOpus.swift, the app side in
// OmiPendant.swift.
//
// The audio characteristic (19B10001-E8F2-537E-4F6C-D104768A1214, notify), from the firmware
// (BasedHardware/omi, tag Omi_CV1_v3.0.24, omi/firmware/omi/src/lib/core/transport.c
// push_to_gatt, config.h): codec id 21, Opus, 16 kHz mono, 20 ms frames (320 samples), CELT
// restricted low delay, 32 kbps VBR, complexity 3. Each Opus frame (at most 160 bytes) goes out
// as one or more notifications, each with a 3-byte header: a uint16 packet id (little endian,
// one more for every notification, wrapping) and a uint8 fragment index (0 for the frame's
// first). With the MTU iOS negotiates (185 or more) a frame is always one notification.

import Foundation

/// Which microphone a talk uses (Settings, under Connect a button; UserDefaults "talk_mic").
enum TalkMic: String {
    /// The Omi pendant's own microphone, whenever a pendant is linked and its audio arrives.
    case pendant
    /// The phone's or the headset's (AirPods), as before.
    case headset

    static let key = "talk_mic"
    /// Pendant unless the owner chose otherwise (it only applies while a pendant is linked).
    static func parse(_ s: String?) -> TalkMic { TalkMic(rawValue: s ?? "") ?? .pendant }
    var label: String { self == .pendant ? "Pendant" : "Headset or phone" }
}

/// Audio notifications in, whole Opus frames out (nil: a frame lost on the way, for the decoder
/// to fill so the recording keeps its timing).
struct OmiAudioAssembler {
    static let headerBytes = 3
    /// At most this many lost frames are filled with silence per gap (100 ms); a longer gap is
    /// a break, not a stutter.
    static let maxFill = 5

    private var lastId: UInt16?
    private var frame = Data()
    private var frameOK = false
    /// A frame came in more than one notification on this link (a small MTU).
    private var fragmented = false
    private(set) var packets = 0
    private(set) var frames = 0
    private(set) var lostPackets = 0
    private(set) var dropped = 0 // frames thrown away (a fragment missing)

    /// One notification. Returns the frames it completed, in order.
    mutating func feed(_ v: Data) -> [Data?] {
        let b = [UInt8](v)
        guard b.count > Self.headerBytes else { return [] }
        packets += 1
        let id = UInt16(b[0]) | UInt16(b[1]) << 8
        let index = b[2]
        let body = Data(b[Self.headerBytes...])
        var out: [Data?] = []
        var gap = 0
        if let l = lastId, id != l &+ 1 {
            gap = Int(id &- (l &+ 1))
            if gap > 30_000 { gap = 0 } // a step back: the pendant restarted its count
            lostPackets += gap
        }
        lastId = id
        if gap > 0 {
            // With one notification per frame (no fragment seen yet) the frame being built is
            // whole: only frames after it went missing. Otherwise it may have lost its tail, and a
            // cut frame is never decoded.
            if frameOK, !frame.isEmpty, !fragmented {
                out.append(frame)
                frames += 1
            } else if !frame.isEmpty {
                dropped += 1
            }
            frame = Data()
            frameOK = false
            out.append(contentsOf: Array(repeating: nil, count: min(gap, Self.maxFill)))
        }
        if index > 0 { fragmented = true }
        if index == 0 {
            if frameOK, !frame.isEmpty { out.append(frame); frames += 1 }
            frame = body
            frameOK = true
        } else if frameOK {
            frame.append(body)
        }
        return out
    }

    /// The frame waiting for the next one to start (the end of a stream).
    mutating func flush() -> Data? {
        defer { frame = Data(); frameOK = false }
        guard frameOK, !frame.isEmpty else { return nil }
        frames += 1
        return frame
    }

    mutating func reset() { self = OmiAudioAssembler() }

    /// The notification a frame becomes (the firmware's packing, for tests and the fake pendant).
    static func packets(_ frame: Data, id: inout UInt16, mtu: Int = 185) -> [Data] {
        let room = max(1, mtu - 3 - headerBytes)
        var out: [Data] = []
        var off = 0
        var index: UInt8 = 0
        let b = [UInt8](frame)
        while off < b.count {
            let n = min(room, b.count - off)
            var p = Data([UInt8(id & 0xFF), UInt8(id >> 8), index])
            p.append(contentsOf: b[off..<off + n])
            out.append(p)
            id &+= 1
            index &+= 1
            off += n
        }
        return out
    }
}

/// The pendant's audio, as the talk mic decides (NativeAudio takes its frames while live).
enum PendantMic {
    /// Pendant chosen and a pendant linked: its frames are wanted.
    static func wanted(mic: TalkMic, linked: Bool) -> Bool { mic == .pendant && linked }
}

/// One buzz per listening start (the page's capture and a press's cue can both say so).
struct BuzzGate: Equatable {
    static let minGapMs = 1500.0
    private(set) var lastMs = -1e12

    mutating func allow(at ms: Double) -> Bool {
        guard ms - lastMs >= Self.minGapMs else { return false }
        lastMs = ms
        return true
    }
}
