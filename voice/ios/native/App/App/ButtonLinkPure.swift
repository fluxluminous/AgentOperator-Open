// ButtonLinkPure.swift: the pure parts of the Bluetooth push-to-talk button link (Foundation only).
//
// - ButtonProfiles: known buttons as data (name prefixes, GATT service and characteristic, how
//   each button's press and release look), each marked confirmed (a published source for this
//   model or a sibling) or guessed. The Pryme BT-PTT-Z-SMART is in here.
// - ButtonDecoder: notifications in, "button X down / up" out, per profile.
// - ButtonLearner: "Learn a button". He presses and releases one button a few times; from the
//   notify log it finds the characteristic and the two values that toggle (battery and other
//   noise ignored) and returns a profile entry for it.
// - ButtonRoute and ButtonNativePress: where a press goes (the page, or Apple Push to Talk when
//   the page is frozen) and the press versus hold rule for talking natively.
//
// The CoreBluetooth side (the Bluetooth lab's central manager) feeds these; nothing here
// touches Bluetooth. Unit tested on macOS: ios/scripts/test-buttons.sh. The web mirror of the
// map and the press rule is voice/web/buttonmap.js (MIN_TALK_MS, HOLD_MS must match).

import Foundation

// MARK: profiles

struct ButtonDef: Codable, Equatable {
    var key: String
    var label: String
    var main: Bool? = nil
    /// Bitmask encoding: the bit this button sets in the first byte (release = bit cleared).
    var mask: Int? = nil
    /// Value encoding: the exact notify values (hex) for press and release (release nil: press only).
    var press: String? = nil
    var release: String? = nil
    /// Another characteristic than the profile's (a learned button can live elsewhere).
    var characteristic: String? = nil
    /// "confirmed" (a published source), "guessed", or "learned" (seen on his device).
    var confidence: String
}

struct ButtonProfile: Codable, Equatable {
    var id: String
    var label: String
    /// Advertised name prefixes, case-insensitive ("PTT-M" matches "PTT-M123").
    var names: [String]
    var service: String
    var characteristic: String
    var buttons: [ButtonDef]
    /// Bits to ignore in a bitmask (a heartbeat bit, for instance).
    var ignoreMask: Int? = nil
    var sources: [String]? = nil
    /// A watch the app writes to (the PineTime with Agent Operator firmware): the agent's name
    /// and state (WatchStatus) go to this characteristic, in the same service.
    var display: String? = nil
    /// The standard Current Time characteristic (1805 / 2A2B): the phone's time on each connect.
    var clock: String? = nil
    /// Said when the profile's characteristic is missing (stock firmware, for instance).
    var hint: String? = nil
    /// How the notifications read: nil, bitmask or exact values (ButtonDef); "omi": the Omi
    /// pendant's two little-endian int32s, event code then sequence (OmiButtonCodec).
    var encoding: String? = nil
    /// A microphone stream the app listens to (the Omi pendant: Opus frames, OmiPendantPure.swift).
    var audio: String? = nil
    /// A vibration motor the app may write to (the Omi pendant: 1 = 100 ms).
    var haptic: String? = nil

    /// The weakest button's confidence is the profile's.
    var confidence: String {
        let c = buttons.map(\.confidence)
        if c.contains("guessed") { return "guessed" }
        if c.allSatisfy({ $0 == "learned" }) && !c.isEmpty { return "learned" }
        return c.contains("learned") ? "learned" : "confirmed"
    }
}

enum ButtonProfiles {
    /// Short 16-bit form for Bluetooth base UUIDs, upper case otherwise.
    static func norm(_ uuid: String) -> String {
        let u = uuid.uppercased().trimmingCharacters(in: .whitespaces)
        let base = "-0000-1000-8000-00805F9B34FB"
        if u.count == 36, u.hasSuffix(base), u.hasPrefix("0000") {
            return String(u.dropFirst(4).prefix(4))
        }
        if u.hasPrefix("0X") { return String(u.dropFirst(2)) }
        return u
    }

    /// Built in. Sources for each claim: the pryme-prep handoff (2026-11-11).
    static let builtinJSON = #"""
    [
      {"id": "pryme-smart", "label": "Pryme BT-PTT-Z-SMART", "names": ["PTT-M"],
       "service": "FFE0", "characteristic": "FFE1",
       "buttons": [
         {"key": "ptt", "label": "Talk (big button)", "main": true, "mask": 1, "confidence": "confirmed"},
         {"key": "ch_up", "label": "Left", "mask": 16, "confidence": "confirmed"},
         {"key": "ch_down", "label": "Right", "mask": 8, "confidence": "confirmed"}
       ],
       "sources": ["Zello Android assets/ble/list.json: name PTT-M, service 0xFFE0, characteristic 0xFFE1",
                   "FCC XTS-SMART-PTT user manual: advertises as PTT-Mxxx",
                   "PTT 01 press / 00 release: sibling PTT-Z (rallytac/pub, TAK-XVoice, Sonoran docs)",
                   "channel bits 0x10 / 0x08: Zello partner bitmask",
                   "owner's device, Nov 12 2026: big button 0x01, left 0x10, right 0x08 (his presses at 12:30 PM); minus and plus are the phone's volume keys, never on FFE1",
                   "owner's device, Nov 12 2026: every notification lands on a 390 ms grid (presses measure 0, 390 or 780 ms)"]},
      {"id": "pryme-z", "label": "Pryme BT-PTT-Z / ZU / Super Mini / Ring", "names": ["PTT-Z", "PTT-U"],
       "service": "FFE0", "characteristic": "FFE1",
       "buttons": [{"key": "ptt", "label": "Talk", "main": true, "mask": 1, "confidence": "confirmed"}],
       "sources": ["Zello Android list.json (PTT-Z, PTT-U)", "rallytac/pub MyBleReader.java: 01 press, 00 release",
                   "TAK-XVoice docs/hardware/pryme-bt-ptt-z.md: services 1800, 1801, FFE0; FFE1 write+notify",
                   "owner's device, Nov 16 2026: the BT-PTT-ZU ring advertises as PTT-Z, 01 press, 00 release"]},
      {"id": "btech-bs-ptt", "label": "BTECH BS-PTT", "names": ["PTT-1"],
       "service": "FFE0", "characteristic": "FFE1",
       "buttons": [{"key": "ptt", "label": "Talk", "main": true, "press": "0100", "release": "0000", "confidence": "confirmed"}],
       "sources": ["owner's device, Nov 16 2026: advertises as PTT-1; services 180A, 180F, FFE0, F000FFC0 (TI OAD firmware update, never write), CCC0; FFE1 notify, 0100 press, 0000 release (reads 0000 idle); notifications on a 195 ms grid",
                   "BTECH BS-PTT user manual (manualslib 3590711): the paired list shows PTT-1"]},
      {"id": "klein-blu-ptt", "label": "Klein Blu-PTT / B02PTT", "names": ["Blu-PTT", "B02PTT", "CODA"],
       "service": "89A8591D-BB19-485B-9F59-58492BC33E24", "characteristic": "894C8042-E841-461C-A5C9-5A73D25DB08E",
       "buttons": [{"key": "ptt", "label": "Talk", "main": true, "press": "01", "release": "00", "confidence": "confirmed"}],
       "sources": ["Zello Android list.json", "b4x.com forum ble-manager-scan2.110849"]},
      {"id": "blueparrott", "label": "BlueParrott / Jabra button", "names": ["BlueParrott"],
       "service": "95665A00-8704-11E5-960C-0002A5D5C51B", "characteristic": "66339E60-D55A-11E5-B7CB-0002A5D5C51B",
       "buttons": [{"key": "ptt", "label": "Parrott button", "main": true, "press": "01", "release": "00", "confidence": "confirmed"}],
       "sources": ["Zello Android list.json"]},
      {"id": "anytone-bp02", "label": "AnyTone BP-02", "names": ["BP-02", "ANYTONE"],
       "service": "FF01", "characteristic": "FF02",
       "buttons": [{"key": "ptt", "label": "Talk", "main": true, "press": "454C455431", "release": "454C455432", "confidence": "confirmed"}],
       "sources": ["github.com/f4inu/anytone-ptt: ELET1 press, ELET2 release"]},
      {"id": "pinetime-ao", "label": "PineTime (Agent Operator firmware)", "names": ["InfiniTime", "Pinetime-JF"],
       "service": "A0A00000-6167-4F70-9E2D-506954696D65", "characteristic": "A0A00001-6167-4F70-9E2D-506954696D65",
       "display": "A0A00002-6167-4F70-9E2D-506954696D65", "clock": "2A2B",
       "hint": "it runs stock InfiniTime: flash the Agent Operator firmware",
       "buttons": [{"key": "talk", "label": "Side button, or touch and hold the face", "main": true, "mask": 3, "confidence": "confirmed"}],
       "sources": ["our own InfiniTime fork (~/code/InfiniTime-AO, branch agent-operator): mask bit 0x01 side button, 0x02 touch hold on the Agent face; either held is one talk",
                   "stock InfiniTime advertises as InfiniTime (Pinetime-JF before 1.0)"]},
      {"id": "omi-cv1", "label": "Omi pendant", "names": ["Omi"],
       "service": "23BA7924-0000-1000-7450-346EAC492E92", "characteristic": "23BA7925-0000-1000-7450-346EAC492E92",
       "encoding": "omi", "audio": "19B10001-E8F2-537E-4F6C-D104768A1214", "haptic": "CAB1AB96-2EA5-4F4D-BB56-874B72CFC984",
       "buttons": [{"key": "ptt", "label": "Pendant button", "main": true, "confidence": "confirmed"}],
       "sources": ["BasedHardware/omi tag Omi_CV1_v3.0.24, omi/firmware/omi/src/lib/core/button.c: service 23BA7924, characteristic 23BA7925 read + notify, 8 bytes (int32 event, int32 0); 1 single tap, 2 double tap, 5 only right after a 1 or 2; no press-down; a 3 s hold powers off",
                   "our firmware (branch ptt-button in ~/code/omi-firmware): 6 down, 7 up on every edge, the second int32 a sequence from 1 on every notification; power off is a double tap then a third press held 3 s",
                   "transport.c and config.h: audio 19B10001 notify, Opus 16 kHz mono 20 ms frames, a 3-byte header (uint16 packet id, uint8 fragment index)",
                   "haptic.c: CAB1AB96 write 1 = 100 ms, 2 = 300 ms, 3 = 500 ms"]},
      {"id": "generic-ffe0", "label": "Generic Zello button (PTT-Z01, YPC21)", "names": ["PTT-Z01"],
       "service": "FFE0", "characteristic": "FFE1",
       "buttons": [{"key": "ptt", "label": "Talk", "main": true, "mask": 1, "confidence": "confirmed"}],
       "sources": ["github.com/dannymcc/android-ble-ptt: FFE0/FFE1, 01/00"]}
    ]
    """#

    static func builtin() -> [ButtonProfile] {
        (try? JSONDecoder().decode([ButtonProfile].self, from: Data(builtinJSON.utf8))) ?? []
    }

    /// The profile for an advertised name (longest prefix wins), or, with no name match, one
    /// whose service is advertised and unique to it.
    static func match(name: String?, services: [String] = [], in list: [ButtonProfile] = builtin()) -> ButtonProfile? {
        let n = (name ?? "").uppercased()
        var best: (ButtonProfile, Int)?
        for p in list {
            for pre in p.names where !pre.isEmpty && n.hasPrefix(pre.uppercased()) {
                if best == nil || pre.count > best!.1 { best = (p, pre.count) }
            }
        }
        if let best { return best.0 }
        let adv = Set(services.map(norm))
        let bySvc = list.filter { adv.contains(norm($0.service)) }
        return bySvc.count == 1 ? bySvc[0] : nil
    }
}

// MARK: a watch that shows the agent (PineTime, Agent Operator firmware)

/// What the watch shows: the agent's name, its state, and a cue (a vibration pattern on the
/// watch). Wire format, protocol v1 (the firmware's AgentService): version 1, state, cue, the
/// name in UTF-8 (32 bytes at most), then 0x00 and a reply preview (120 bytes at most).
struct WatchStatus: Equatable {
    enum State: UInt8 { case idle = 0, listening, sending, thinking, replied, failed }
    enum Cue: UInt8 { case none = 0, listening, sent, replied, failed }
    static let version: UInt8 = 1
    static let maxName = 32
    static let maxPreview = 120

    var name: String
    var state: State
    var cue: Cue = .none
    var preview: String = ""

    var bytes: Data {
        var d = Data([Self.version, state.rawValue, cue.rawValue])
        d.append(Self.clip(name, Self.maxName))
        let p = Self.clip(preview, Self.maxPreview)
        if !p.isEmpty { d.append(0); d.append(p) }
        return d
    }

    /// The same status with no cue (what a watch gets when it connects: no stale vibration).
    var quiet: WatchStatus { var s = self; s.cue = .none; return s }

    /// UTF-8, whitespace folded, no 0x00, cut at a character boundary.
    static func clip(_ s: String, _ max: Int) -> Data {
        let folded = s.replacingOccurrences(of: "\u{0}", with: "")
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
        var out = Data()
        for ch in folded {
            let b = Data(String(ch).utf8)
            if out.count + b.count > max { break }
            out.append(b)
        }
        return out
    }

    /// The page's {name, state, cue, preview} (pinewatch.js), or nil.
    init?(page o: [String: Any]) {
        let states: [String: State] = ["idle": .idle, "listening": .listening, "sending": .sending, "thinking": .thinking, "replied": .replied, "failed": .failed]
        let cues: [String: Cue] = ["listening": .listening, "sent": .sent, "replied": .replied, "failed": .failed]
        guard let st = states[(o["state"] as? String) ?? ""] else { return nil }
        self.init(name: (o["name"] as? String) ?? "", state: st, cue: cues[(o["cue"] as? String) ?? ""] ?? .none,
                  preview: (o["preview"] as? String) ?? "")
    }

    init(name: String, state: State, cue: Cue = .none, preview: String = "") {
        self.name = name
        self.state = state
        self.cue = cue
        self.preview = preview
    }
}

/// The standard Current Time value (2A2B, Exact Time 256 plus adjust reason, 10 bytes): local
/// year (little endian), month, day, hours, minutes, seconds, weekday (1 Monday ... 7 Sunday),
/// fractions of 1/256 s, adjust reason (1: manual update).
enum CurrentTimeBytes {
    static func encode(_ date: Date, timeZone: TimeZone = .current) -> Data {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = timeZone
        let c = cal.dateComponents([.year, .month, .day, .hour, .minute, .second, .weekday, .nanosecond], from: date)
        let y = UInt16(c.year ?? 2026)
        let wd = ((c.weekday ?? 1) + 5) % 7 + 1 // Calendar: 1 Sunday; Bluetooth: 1 Monday, 7 Sunday
        let frac = UInt8(min(255, (c.nanosecond ?? 0) / 3_906_250))
        let fields: [Int] = [c.month ?? 1, c.day ?? 1, c.hour ?? 0, c.minute ?? 0, c.second ?? 0, wd]
        var d = Data([UInt8(y & 0xFF), UInt8(y >> 8)])
        d.append(contentsOf: fields.map { UInt8(clamping: $0) })
        d.append(contentsOf: [frac, 1])
        return d
    }
}

// MARK: decoding

struct ButtonEvent: Equatable {
    let key: String
    let down: Bool
    /// Taken this long after the notification (a tap the device reports as one event, played as
    /// a down and an up far enough apart that the debounce keeps them both).
    var afterMs: Double = 0
}

/// Notifications to button events for one connected device.
final class ButtonDecoder {
    let profile: ButtonProfile
    private var lastMask: [String: Int] = [:] // per characteristic
    private var downKeys: Set<String> = []
    /// The Omi pendant's events (profile encoding "omi").
    let omi: OmiButtonCodec?

    init(_ p: ButtonProfile) {
        profile = p
        omi = p.encoding == "omi" ? OmiButtonCodec(key: p.buttons.first { $0.main == true }?.key ?? p.buttons.first?.key ?? "ptt") : nil
    }

    /// Every characteristic to subscribe to.
    var characteristics: [String] {
        Array(Set(profile.buttons.map { ButtonProfiles.norm($0.characteristic ?? profile.characteristic) })).sorted()
    }

    func feed(characteristic: String, value: Data) -> [ButtonEvent] {
        let ch = ButtonProfiles.norm(characteristic)
        let hex = value.map { String(format: "%02X", $0) }.joined()
        let mine = profile.buttons.filter { ButtonProfiles.norm($0.characteristic ?? profile.characteristic) == ch }
        guard !mine.isEmpty, !value.isEmpty else { return [] }
        if let omi { return omi.feed(value) }
        var out: [ButtonEvent] = []
        let masked = mine.filter { $0.mask != nil }
        if !masked.isEmpty {
            let known = masked.reduce(0) { $0 | ($1.mask ?? 0) } & ~(profile.ignoreMask ?? 0)
            let bits = Int(value[value.startIndex]) & known
            let was = lastMask[ch] ?? 0
            for b in masked {
                let m = b.mask ?? 0
                if (was & m) == 0 && (bits & m) != 0 { out.append(ButtonEvent(key: b.key, down: true)) }
                if (was & m) != 0 && (bits & m) == 0 { out.append(ButtonEvent(key: b.key, down: false)) }
            }
            lastMask[ch] = bits
        }
        for b in mine where b.mask == nil {
            if let p = b.press, p.uppercased() == hex, !downKeys.contains(b.key) {
                out.append(ButtonEvent(key: b.key, down: true))
            } else if let r = b.release, r.uppercased() == hex, downKeys.contains(b.key) {
                out.append(ButtonEvent(key: b.key, down: false))
            } else if let p = b.press, p.uppercased() == hex, b.release == nil {
                out.append(ButtonEvent(key: b.key, down: true)) // press only: a down each time
            }
        }
        for e in out { if e.down { downKeys.insert(e.key) } else { downKeys.remove(e.key) } }
        // A press-only button is never held.
        for b in mine where b.mask == nil && b.release == nil { downKeys.remove(b.key) }
        return out
    }

    /// The link dropped: every button held is up.
    func reset() -> [ButtonEvent] {
        if let omi { return omi.reset() }
        let ups = downKeys.sorted().map { ButtonEvent(key: $0, down: false) }
        downKeys = []
        lastMask = [:]
        return ups
    }
}

// MARK: the Omi pendant's button (profile encoding "omi")

/// The Omi pendant's button characteristic (23BA7925): 8 bytes, two little-endian int32s, the
/// event code then a sequence number.
///  - Stock firmware (3.0.24) sends 1 single tap (about 300 ms after a short press), 2 double tap,
///    and 0 as the second int32. Its 5 comes only right after a 1 or a 2 (the same press again),
///    so it is ignored; a hold of 0.3 to 3 s sends nothing, a 3 s hold powers the pendant off: it
///    cannot hold to talk. Each 1 or 2 is played as quick presses (a down, then an up 60 ms later;
///    two for a double tap), so single and double presses do what the button map gives them.
///  - Our firmware (our omi firmware fork, branch ptt-button) keeps those and adds 6 down and 7 up
///    on every edge, with a sequence number from 1 in the second int32. Then only 6 and 7 count
///    (the app counts presses itself, the same as every Bluetooth talk key), and a gap in the
///    sequence says events were lost: an up that never came is played before the next down, an
///    up whose down never came is dropped.
final class OmiButtonCodec {
    enum Firmware: String { case unknown, stock, custom }
    static let singleTap: Int32 = 1
    static let doubleTap: Int32 = 2
    static let release: Int32 = 5
    static let down: Int32 = 6
    static let up: Int32 = 7
    /// A synthesized tap: its up this long after its down (over ButtonLinkEngine.debounceMs).
    static let tapUpMs = 60.0
    /// A synthesized double tap: the second down this long after the first.
    static let tapGapMs = 160.0

    let key: String
    private(set) var firmware: Firmware = .unknown
    private(set) var isDown = false
    private(set) var lastSeq: UInt32?
    /// Events the sequence says never arrived, since launch.
    private(set) var lost = 0
    /// What the last notification did, for telemetry ("down", "up", "tap", "lost up", ...).
    private(set) var lastNote = ""

    init(key: String) { self.key = key }

    static func parse(_ v: Data) -> (code: Int32, seq: UInt32)? {
        let b = [UInt8](v)
        guard b.count >= 4 else { return nil }
        let code = Int32(bitPattern: UInt32(b[0]) | UInt32(b[1]) << 8 | UInt32(b[2]) << 16 | UInt32(b[3]) << 24)
        let seq: UInt32 = b.count >= 8 ? UInt32(b[4]) | UInt32(b[5]) << 8 | UInt32(b[6]) << 16 | UInt32(b[7]) << 24 : 0
        return (code, seq)
    }

    /// The next sequence number after s (0 is never used).
    static func next(_ s: UInt32) -> UInt32 { s == UInt32.max ? 1 : s + 1 }

    private func tap(at ms: Double) -> [ButtonEvent] {
        [ButtonEvent(key: key, down: true, afterMs: ms), ButtonEvent(key: key, down: false, afterMs: ms + Self.tapUpMs)]
    }

    func feed(_ v: Data) -> [ButtonEvent] {
        guard let (code, seq) = Self.parse(v) else { lastNote = "short"; return [] }
        if seq != 0 || code == Self.down || code == Self.up {
            firmware = .custom
        } else if firmware == .unknown && (1...5).contains(code) {
            firmware = .stock
        }
        if firmware == .custom && seq != 0 {
            if let l = lastSeq {
                if seq == l { lastNote = "repeat"; return [] }
                let want = Self.next(l)
                // Forward: the gap was lost. Backward (not a wrap): the pendant restarted, no loss.
                if seq != want && (seq > l || l > UInt32.max - 1000) {
                    lost += Int(min(seq &- want, 1000))
                }
            }
            lastSeq = seq
        }
        switch (firmware, code) {
        case (.custom, Self.down):
            if isDown {
                lastNote = "lost up"
                return [ButtonEvent(key: key, down: false), ButtonEvent(key: key, down: true, afterMs: Self.tapUpMs)]
            }
            isDown = true
            lastNote = "down"
            return [ButtonEvent(key: key, down: true)]
        case (.custom, Self.up):
            guard isDown else { lastNote = "lost down"; return [] }
            isDown = false
            lastNote = "up"
            return [ButtonEvent(key: key, down: false)]
        case (.custom, _):
            lastNote = "ignored \(code)" // taps and releases: counted from the downs and ups
            return []
        case (.stock, Self.singleTap):
            lastNote = "tap"
            return tap(at: 0)
        case (.stock, Self.doubleTap):
            lastNote = "double tap"
            return tap(at: 0) + tap(at: Self.tapGapMs)
        default:
            lastNote = "ignored \(code)"
            return []
        }
    }

    /// The link dropped: a held button is up; the sequence starts again with the next connect.
    func reset() -> [ButtonEvent] {
        lastSeq = nil
        guard isDown else { return [] }
        isDown = false
        return [ButtonEvent(key: key, down: false)]
    }
}

// MARK: learning

struct NotifyRecord: Equatable {
    let t: Double // ms
    let service: String
    let characteristic: String
    let value: String // hex
}

struct LearnResult: Equatable {
    let service: String
    let characteristic: String
    let press: String
    let release: String? // nil: the button sends only on press (no hold possible)
    let cycles: Int // presses seen
    /// The press as a bitmask bit when release is all zeros and press is one byte with one bit.
    var mask: Int? {
        guard let r = release, r.count == 2, Int(r, radix: 16) == 0, press.count == 2, let v = Int(press, radix: 16) else { return nil }
        return v != 0 && (v & (v - 1)) == 0 ? v : nil
    }
}

enum ButtonLearner {
    /// Standard characteristics and services that are never a button (battery, device info,
    /// generic access, heart rate).
    static let ignoredChars: Set<String> = ["2A19", "2A00", "2A01", "2A04", "2A05", "2A37", "2A29", "2A24", "2A25", "2A26", "2A27", "2A28"]
    static let ignoredServices: Set<String> = ["180F", "180A", "1800", "1801", "180D"]

    /// The characteristic and the two values that toggled, or nil when no pair toggled at
    /// least minCycles times. He was asked to press and release one button `asked` times.
    static func learn(_ log: [NotifyRecord], asked: Int = 3, minCycles: Int? = nil) -> LearnResult? {
        let need = minCycles ?? max(2, asked - 1)
        var byChar: [String: (svc: String, values: [String])] = [:]
        var order: [String] = []
        for r in log {
            let ch = ButtonProfiles.norm(r.characteristic)
            let svc = ButtonProfiles.norm(r.service)
            if ignoredChars.contains(ch) || ignoredServices.contains(svc) || r.value.isEmpty { continue }
            if byChar[ch] == nil { byChar[ch] = (svc, []); order.append(ch) }
            byChar[ch]!.values.append(r.value.uppercased())
        }
        struct Cand { let ch: String; let svc: String; let a: String; let b: String?; let cycles: Int; let balance: Double; let zero: Bool; let distinct: Int; let firstIdx: Int; let endsUp: Bool }
        var cands: [Cand] = []
        for ch in order {
            guard let entry = byChar[ch] else { continue }
            let vals = entry.values
            var distinct: [String] = []
            for v in vals where !distinct.contains(v) { distinct.append(v) }
            if distinct.count > 16 { continue } // a data stream, not a button
            if distinct.count == 1 {
                // Press only: one value, once per press.
                if vals.count >= need { cands.append(Cand(ch: ch, svc: entry.svc, a: distinct[0], b: nil, cycles: vals.count, balance: 1, zero: false, distinct: 1, firstIdx: 0, endsUp: true)) }
                continue
            }
            for x in distinct {
                for y in distinct where y != x {
                    // Keep only x and y, collapse repeats, count x -> y.
                    var seq: [String] = []
                    for v in vals where v == x || v == y { if seq.last != v { seq.append(v) } }
                    var k = 0
                    for i in 1..<max(1, seq.count) where seq[i - 1] == x && seq[i] == y { k += 1 }
                    guard k >= need else { continue }
                    let cx = Double(vals.filter { $0 == x }.count), cy = Double(vals.filter { $0 == y }.count)
                    let zero = isZero(y)
                    cands.append(Cand(ch: ch, svc: entry.svc, a: x, b: y, cycles: k, balance: min(cx, cy) / max(cx, cy), zero: zero,
                                      distinct: distinct.count, firstIdx: vals.firstIndex(of: x) ?? 0, endsUp: seq.last == y))
                }
            }
        }
        // Best: most toggles, then the most even counts (a heartbeat is uneven), then a release
        // of all zeros, then the release is the value the log ends on (he finishes with the
        // button up), then the value seen first is the press, then a quieter characteristic.
        let best = cands.sorted { l, r in
            if l.cycles != r.cycles { return l.cycles > r.cycles }
            if abs(l.balance - r.balance) > 0.2 { return l.balance > r.balance }
            if l.zero != r.zero { return l.zero }
            if isZero(l.a) != isZero(r.a) { return !isZero(l.a) }
            if l.endsUp != r.endsUp { return l.endsUp }
            if l.firstIdx != r.firstIdx { return l.firstIdx < r.firstIdx }
            return l.distinct < r.distinct
        }.first
        guard let c = best else { return nil }
        return LearnResult(service: c.svc, characteristic: c.ch, press: c.a, release: c.b, cycles: c.cycles)
    }

    static func isZero(_ hex: String) -> Bool { !hex.isEmpty && hex.allSatisfy { $0 == "0" } }

    /// The device's profile with this button added (or relearned). A one-bit press with a zero
    /// release becomes a mask bit, so two buttons held together still work.
    static func add(_ r: LearnResult, key: String, label: String, to p: ButtonProfile?, name: String, deviceId: String) -> ButtonProfile {
        var prof = p ?? ButtonProfile(id: "learned-\(deviceId)", label: name.isEmpty ? "Learned button" : name,
                                      names: [], service: r.service, characteristic: r.characteristic, buttons: [])
        var b = ButtonDef(key: key, label: label, confidence: "learned")
        if let m = r.mask { b.mask = m } else { b.press = r.press; b.release = r.release }
        if ButtonProfiles.norm(r.characteristic) != ButtonProfiles.norm(prof.characteristic) { b.characteristic = r.characteristic }
        if prof.buttons.isEmpty { b.main = true }
        // Relearning: the same key, or another key with the very same signal, is replaced.
        prof.buttons.removeAll { $0.key == key || ($0.mask != nil && $0.mask == b.mask && ($0.characteristic ?? prof.characteristic) == (b.characteristic ?? prof.characteristic)) }
        if let i = prof.buttons.firstIndex(where: { $0.key == key }) { prof.buttons[i] = b } else { prof.buttons.append(b) }
        if !prof.buttons.contains(where: { $0.main == true }), !prof.buttons.isEmpty { prof.buttons[0].main = true }
        return prof
    }
}

// MARK: routing

/// Must match voice/web/buttonmap.js (MIN_TALK_MS, HOLD_MS, GAP_MIN_MS).
///
/// minTalkMs is 600, not 350 (2026-11-12, his Pryme BT-PTT-Z-SMART): its notifications reach the
/// phone only on a 390 ms grid, so a quick press measures 0 ms (down and up in one delivery) or
/// 390 ms (across one), never its real length, and a real hold a multiple of 390. Every press and
/// every gap in his log was 0, 390 or 780 ms. At 350 a quick press read as a hold (a 0.39 s talk,
/// and no double press ever selected); 600 sits between one step and two. A talk still records
/// from the down, so it loses nothing.
enum ButtonTiming {
    static let minTalkMs: Double = 600
    static let holdMs: Double = 600
    static let linkStepMs: Double = 390
    /// Multi-press gap floor: one link step and a margin (a fast double press measures 390 ms).
    static let gapMinMs: Double = 450
    /// A side key's hold line and its down to down multi-press window (sidekeys.js SIDE_HOLD_MS,
    /// SIDE_DOWN_GAP_MS; his Pryme PTT-MA28 ring, 2026-11-21): quick taps read 43, 430 or 821 ms
    /// held, real holds 1212 ms or more, so 1000 splits them; a double press read 777 ms down to
    /// down (735 ms from the release, past the gap), separate taps 1123 ms or more: 950.
    static let sideHoldMs: Double = 1000
    static let sideDownGapMs: Double = 950
}

enum ButtonRoute: Equatable {
    case page // the page runs: it gets the event and acts (every action)
    case lockTalk // the page is frozen: Apple Push to Talk records and the app sends it
    case drop(String) // nothing can act now (why)

    /// appActive: the app is in front. pageAlive: the page answered recently. lockTalkJoined:
    /// the lock screen switch is on and the channel joined. holdAction: the button's hold slot.
    static func decide(appActive: Bool, pageAlive: Bool, lockTalkJoined: Bool, holdAction: String?) -> ButtonRoute {
        if appActive && pageAlive { return .page }
        guard let a = holdAction, a == "talk" || a == "quiet" else { return .drop("needs the app open") }
        return lockTalkJoined ? .lockTalk : .drop("lock screen talk is off")
    }
}

/// A Push to Talk capture a button began that brought nothing back is never dropped silently
/// (2026-11-12: in front with AirPods, one came back as pure silence, the next was deactivated
/// under his thumb). Pure silence is the -120 dB floor: not even room noise, a dead input.
enum PTTCaptureCheck {
    static let floorDb = -119
    /// Why it is dead, in plain words, or nil (fine, not a button's, or a press it dropped).
    static func dead(source: String, why: String, discard: Bool, capturing: Bool, samples: Int, peakDb: Int) -> String? {
        guard source == "ble", !discard else { return nil }
        if why == "deactivated" { return "the audio was taken away while you talked; press again" }
        if !capturing || samples == 0 { return "the microphone did not start; press again" }
        if peakDb <= floorDb { return "the microphone gave no sound; press again" }
        return nil
    }
}

/// A talk press that failed while the button is still held (the owner, 2026-11-28: [the owner's words, omitted]
///
///
/// ). The press's one fail cue (ButtonLink.fail: two vibrations 0.5 s
/// apart, the btn_nothing thud away from the app) plays again every everyMs while the talk key
/// stays down. It stops at the release, the moment a recording really starts again, a new talk,
/// and at the cap (a lost release never buzzes on). Never for a press that records, a muted press
/// (its own taps say why) or an interruption (a call or Siri has the audio). A hand-over that
/// recovers inside PTTPress.handOverWaitMs never comes here: it is not a failure. Clock-free:
/// times in ms from the caller.
struct DeadPressRepeat: Equatable {
    /// The cue is about 0.9 s (vibrations at 0 and 0.5 s, each about 0.4 s; the thud 80 ms), then
    /// a 0.3 s gap: the next one never overlaps it.
    static let everyMs: Double = 1200
    static let capMs: Double = 60_000
    enum Tick: Equatable { case play, stop(String) }
    private(set) var since: Double?
    private(set) var count = 0 // cues played again (the first one is fail()'s)
    var on: Bool { since != nil }

    /// A failure now repeats: the talk key is held, not muted, not interrupted.
    static func wanted(held: Bool, reason: String) -> Bool {
        held && reason != "muted" && reason != "interrupted"
    }

    /// The failure's own cue just played. false: already repeating.
    mutating func start(at t: Double) -> Bool {
        guard since == nil else { return false }
        since = t
        count = 0
        return true
    }

    /// The timer, every everyMs. held: the talk key is still down; recording: a recording runs
    /// again (Push to Talk or the always-on mic).
    mutating func tick(at t: Double, held: Bool, recording: Bool) -> Tick {
        guard let s = since else { return .stop("off") }
        if !held { return .stop("released") }
        if recording { return .stop("recording") }
        if t - s >= Self.capMs { return .stop("cap") }
        count += 1
        return .play
    }

    /// Over: how many cues played again and for how long; nil when it was not on.
    mutating func stop(at t: Double) -> (count: Int, ms: Int)? {
        guard let s = since else { return nil }
        let r = (count, Int(t - s))
        since = nil
        count = 0
        return r
    }
}

/// The hold-back after a talk key's release with the page frozen (the page's holdback.js, its
/// buttonHoldBackSec, 0.5 s by default; 0 sends at once). The recording that release ends waits
/// for a verdict: one quick tap of the talk key sends it silently, two or more cancel it (deleted,
/// nothing sent), a new hold sends it now, a side key's Cancel or Send silently decides it, and
/// with none it goes when the window closes. A tap starting inside the window holds it until its
/// taps decide (at most extendMs more). The recording may finish (Push to Talk ends a moment
/// after the release) before or after the verdict: whichever comes second releases it.
/// A slipped finger (2026-11-22, his BTECH at 7:17 PM: released 51 ms, pressed again, one thought
/// sent as three messages): the first press inside the window held past the tap line is "join".
/// The held recording is never released on its own: it is carried (or owed, while it has not
/// finished) into the next recording, which goes in front of it as one message (takeCarried),
/// with that recording's own window at its release.
/// Clock-free: times in ms from the caller.
struct HoldBackGate: Equatable {
    enum Verdict: String, Equatable { case send, quiet, cancel, join }
    enum Act: Equatable { case release(uid: String, Verdict), wait }
    static let extendMs: Double = 3000
    static let staleMs: Double = 8000 // a release whose recording never finishes stops counting
    private(set) var until: Double?          // the window's end; nil: nothing held back
    private(set) var extendedUntil: Double?  // a tap began inside: held until its taps decide
    private(set) var verdict: Verdict?
    private(set) var uid: String?            // the recording, once finished
    private(set) var owed = 0                 // joined releases whose recordings have not finished yet
    private(set) var carried: [String] = []   // finished joined recordings: they go in front of the next one
    private(set) var owedFate: Verdict?       // the next one ended unmerged: owed ones get this when they finish

    /// When `tick` must run (the window or its extension ends), or nil.
    var deadline: Double? {
        guard let u = until, verdict == nil else { return nil }
        return max(u, extendedUntil ?? u)
    }

    /// A press starting now is about the held message (a tap of the talk key).
    func windowOpen(at t: Double) -> Bool { deadline.map { t < $0 } ?? false }

    /// A verdict can still reach it (the window, or its recording not finished yet).
    func reachable(at t: Double) -> Bool {
        guard let u = until else { return false }
        return t < u + Self.staleMs
    }

    /// A finished "ble" recording belongs to this release (and waits).
    func pending(at t: Double) -> Bool { uid == nil && reachable(at: t) }

    /// A finished "ble" recording is the gate's: owed to a join, or the window's.
    func takes(at t: Double) -> Bool { owed > 0 || pending(at: t) }

    /// A talk's release: the next recording to finish waits ms (0: none). An older one still
    /// waiting goes now (returned). Joined parts stay carried (or owed) for the next recording.
    mutating func open(at t: Double, ms: Double) -> Act? {
        var out: Act?
        if let id = uid { out = .release(uid: id, verdict ?? .send) }
        let (o, c, f) = (owed, carried, owedFate)
        self = HoldBackGate()
        (owed, carried, owedFate) = (o, c, f)
        if ms > 0 { until = t + ms }
        return out
    }

    /// The window's own state goes (a join moved its recording on); joined parts stay.
    private mutating func clearWindow() {
        until = nil
        extendedUntil = nil
        verdict = nil
        uid = nil
    }

    /// The recording finishing now takes the carried parts in front of it (it goes for all).
    mutating func takeCarried() -> [String] {
        let c = carried
        carried = []
        return c
    }

    /// The recording the parts were joined into ended without them (cancelled: v .cancel;
    /// nothing recorded: .send, they go alone). Returns the carried ones to act on now; the
    /// owed ones get v when they finish.
    mutating func settleCarried(_ v: Verdict) -> [String] {
        if owed > 0 { owedFate = v }
        return takeCarried()
    }

    /// A tap of the talk key began inside the window: held until its taps decide.
    @discardableResult
    mutating func extend(at t: Double) -> Bool {
        guard windowOpen(at: t) else { return false }
        extendedUntil = t + Self.extendMs
        return true
    }

    /// A verdict (taps, a new hold, a side key). nil: nothing to decide (no window, or long gone).
    /// .wait: decided, the recording has not finished yet. A plain send never overrides one made.
    mutating func decide(_ v: Verdict, at t: Double) -> Act? {
        guard reachable(at: t) else { return nil }
        if v == .join {
            // A slipped finger: only an undecided message joins the hold now running.
            guard verdict == nil else { return nil }
            if let id = uid { carried.append(id) } else { owed += 1 }
            clearWindow()
            return .wait
        }
        if !(v == .send && verdict != nil) { verdict = v }
        guard let id = uid else { return .wait }
        return finish(id)
    }

    /// The recording finished (its uid).
    mutating func attach(_ id: String, at t: Double) -> Act {
        if owed > 0 {
            owed -= 1
            if let f = owedFate {
                if owed == 0 { owedFate = nil }
                return .release(uid: id, f)
            }
            carried.append(id)
            return .wait
        }
        guard pending(at: t) else { return .release(uid: id, .send) }
        uid = id
        return verdict == nil ? .wait : finish(id)
    }

    /// A recording the gate would take (`takes`) ended without being kept: thrown away (no
    /// voice, too short, cancelled) or left open. Nothing of it waits (2026-11-22, 11:11 PM: a
    /// voiceless first press was discarded, the slipped finger after it joined it as "owed", and
    /// the real message then paid that debt and sat carried for a recording that never came,
    /// sent only when he opened the app 7 minutes later). Owed to a join: the join owes one less.
    /// The window's own: the window closes, so a tap or a slipped finger after it decides
    /// nothing and the next talk is a message of its own.
    mutating func dropped(at t: Double) {
        if owed > 0 {
            owed -= 1
            if owed == 0 { owedFate = nil }
            return
        }
        guard pending(at: t) else { return }
        clearWindow()
    }

    /// At the deadline: no verdict came, so it goes.
    mutating func tick(at t: Double) -> Act? {
        guard verdict == nil, let d = deadline, t >= d else { return nil }
        verdict = .send
        guard let id = uid else { return nil }
        return finish(id)
    }

    private mutating func finish(_ id: String) -> Act {
        let v = verdict ?? .send
        clearWindow()
        return .release(uid: id, v)
    }
}

/// A long talk let go by accident (the owner, 2026-11-30, driving; the page's holdback.js
/// SLIP_LONG_HOLD_MS): a talk of longMs or more (counted from the first press of a continued
/// slip) gets a window of at least the slip window after its release, whatever the hold-back
/// (0 included), so a press held again inside it continues the same message (afterJoin). The page's
/// hidden setting slipWindowSec (setMap) sets it; 0 turns it off. Shorter talks: the hold-back as before.
enum HoldSlip {
    static let longMs: Double = 3000
    static let defaultMs: Double = 500 // a slip is caught quickly in practice
    static let maxMs: Double = 2000

    /// Milliseconds from the page's slipWindowSec (nil, or not a number: the default).
    static func windowMs(sec: Double?) -> Double {
        guard let s = sec, s.isFinite else { return defaultMs }
        return min(maxMs, max(0, (s * 10).rounded() / 10 * 1000))
    }

    static func long(heldMs: Double, slipMs: Double) -> Bool { slipMs > 0 && heldMs >= longMs }

    /// The window after a talk's release: the hold-back, at least the slip window for a long talk.
    static func releaseWindowMs(heldMs: Double, holdBackMs: Double, slipMs: Double) -> Double {
        let hb = max(0, holdBackMs)
        return long(heldMs: heldMs, slipMs: slipMs) ? max(hb, slipMs) : hb
    }
}

/// A long talk's end cue (listen_stop), held for its slip window (the page's endCueOnSettle):
/// it plays when the window lets the message go, or once taps decide it; never for a press held
/// again that continues it. A press beginning inside the window holds it until that press is
/// decided (at most HoldBackGate.extendMs). Clock-free: times in ms from the caller.
struct SlipCue: Equatable {
    private(set) var until: Double?     // pending: plays at this time (nil: nothing pending)
    private(set) var pressAt: Double?   // a press began inside the window: wait for its verdict

    var pending: Bool { until != nil }

    /// When `tick` must run, or nil.
    var deadline: Double? {
        guard let u = until else { return nil }
        if let p = pressAt { return max(u, p + HoldBackGate.extendMs) }
        return u
    }

    /// A long talk was released: its cue waits ms. An older one still pending plays now (true).
    mutating func arm(at t: Double, ms: Double) -> Bool {
        let older = until != nil
        until = t + ms
        pressAt = nil
        return older
    }

    /// A press began inside the window (afterTap): the cue waits for what it turns out to be.
    mutating func press(at t: Double) {
        guard until != nil, pressAt == nil else { return }
        pressAt = t
    }

    /// The press held again: the same message goes on; this cue never plays.
    mutating func join() { until = nil; pressAt = nil }

    /// Decided (taps, a new talk, a side key) or dropped: true when the cue plays now.
    mutating func flush() -> Bool {
        let had = until != nil
        until = nil
        pressAt = nil
        return had
    }

    /// Cancelled: nothing plays (the cancel cue says it).
    mutating func drop() { until = nil; pressAt = nil }

    /// At the deadline: true when the cue plays now.
    mutating func tick(at t: Double) -> Bool {
        guard let d = deadline, t >= d else { return false }
        until = nil
        pressAt = nil
        return true
    }
}

/// The press rule for a native talk (phone locked): begin on down; on release, a press
/// shorter than minTalkMs is dropped, anything longer is sent.
struct ButtonNativePress {
    enum Effect: Equatable { case begin(quiet: Bool), end, endDrop }
    private var downAt: [String: Double] = [:]

    mutating func down(_ key: String, at t: Double, hold: String?) -> Effect? {
        guard hold == "talk" || hold == "quiet", downAt[key] == nil else { return nil }
        downAt[key] = t
        return .begin(quiet: hold == "quiet")
    }

    mutating func up(_ key: String, at t: Double) -> Effect? {
        guard let t0 = downAt.removeValue(forKey: key) else { return nil }
        return t - t0 >= ButtonTiming.minTalkMs ? .end : .endDrop
    }

    var talking: Bool { !downAt.isEmpty }
}

/// The page's map (buttonmap.js shape), as the app reads it with the page frozen.
enum ButtonMapNative {
    static func holdAction(_ map: [String: Any]?, device: String, key: String) -> String? {
        let devices = map?["devices"] as? [String: Any]
        let dev = devices?[device] as? [String: Any]
        let buttons = dev?["buttons"] as? [String: Any]
        let b = buttons?[key] as? [String: Any]
        return b?["hold"] as? String
    }
}

// MARK: - multi-press grammar (one button: hold, presses, presses then hold)

/// The press grammar of one button, pure and clock-free (times in ms from the caller), so the
/// Bluetooth talk button (ButtonRunner) and the iPhone Action button can share it. Self
/// contained: it can move to its own file unchanged.
///
///  - HOLD: down for holdMs or longer. Decided at holdMs (`tick`), or at release if the tick
///    came late. The caller starts its capture at `pressDown`, so the first word is never lost,
///    and drops it at `shortUp`.
///  - a short press: released before holdMs. Presses chain while each next down comes within
///    gapMs of the previous release. The run ends when gapMs passes after the last release
///    (`presses(n)`), or when the next down becomes a hold (`hold(prior: n)`: n presses, then a
///    hold, one gesture).
///  - a down shorter than minPressMs is contact noise: not counted (minPressMs is 0 by default:
///    a link that batches can deliver a real press's down and up together).
/// Feed down, up and tick; call tick at `deadline` (a timer). Repeated downs or ups are ignored.
struct PressGrammar: Equatable {
    struct Timing: Equatable {
        var holdMs: Double = ButtonTiming.minTalkMs // 600: the same line as "a talk under it was a press"
        var gapMs: Double = ButtonTiming.gapMinMs
        /// 0: every down counts. It was 20 (a contact blip), but on his Pryme a quick press often
        /// arrives as down and up in the same delivery (0 to 4 ms apart): a real press. A bounce
        /// (up then down within 40 ms) is still merged by ButtonLinkEngine.debounceMs.
        var minPressMs: Double = 0
    }

    enum Event: Equatable {
        case pressDown(prior: Int)            // down, after `prior` short presses of this run
        case shortUp(count: Int)              // a short press ended (count so far; the capture is dropped)
        case hold(prior: Int)                 // held holdMs: a hold, after `prior` presses
        case holdEnd(prior: Int, ms: Double)  // that hold was released after ms
        case presses(Int)                     // the run ended with n short presses and no hold
    }

    var timing = Timing()
    private(set) var downAt: Double?
    private(set) var held = false
    private(set) var count = 0
    private(set) var lastUp: Double?

    init(timing: Timing = Timing()) { self.timing = timing }

    /// When `tick` must run next, or nil (nothing pending).
    var deadline: Double? {
        if let d = downAt { return held ? nil : d + timing.holdMs }
        if count > 0, let u = lastUp { return u + timing.gapMs }
        return nil
    }

    var idle: Bool { downAt == nil && count == 0 }

    /// The pinned agent a run selects: 2 presses the first (index 0), 3 the second, ...
    static func pinIndex(presses n: Int) -> Int? { n >= 2 ? n - 2 : nil }

    mutating func down(_ t: Double) -> [Event] {
        guard downAt == nil else { return [] }
        var out: [Event] = []
        if count > 0, let u = lastUp, t - u >= timing.gapMs { out += endRun() } // the gap tick came late
        downAt = t
        held = false
        out.append(.pressDown(prior: count))
        return out
    }

    mutating func up(_ t: Double) -> [Event] {
        guard let d = downAt else { return [] }
        downAt = nil
        let ms = t - d
        if held || ms >= timing.holdMs {
            let p = count
            let late = !held
            held = false
            count = 0
            lastUp = nil
            return (late ? [.hold(prior: p)] : []) + [.holdEnd(prior: p, ms: ms)]
        }
        if timing.minPressMs > 0 && ms < timing.minPressMs { return [.shortUp(count: count)] } // noise: not a press
        count += 1
        lastUp = t
        return [.shortUp(count: count)]
    }

    mutating func tick(_ t: Double) -> [Event] {
        if let d = downAt {
            guard !held, t - d >= timing.holdMs else { return [] }
            held = true
            return [.hold(prior: count)]
        }
        if count > 0, let u = lastUp, t - u >= timing.gapMs { return endRun() }
        return []
    }

    /// The link dropped: the run is forgotten (nothing selected).
    mutating func reset() {
        downAt = nil
        held = false
        count = 0
        lastUp = nil
    }

    private mutating func endRun() -> [Event] {
        let n = count
        count = 0
        lastUp = nil
        return [.presses(n)]
    }
}

/// Where a capture that begins now goes (ButtonLink .begin). A press count's pin (the runner's
/// .preview at a down) counts only for the capture that begins at that same down; any later hold
/// goes to the page's talk target, the session on screen. The owner, 2026-11-22: three presses the
/// page decided (pin 2) left pin 1 previewed from the third down, and every later background
/// hold went to pin 1 (the operator), not the session on screen.
struct TalkTargetKeeper {
    private(set) var preview: ButtonPin?
    private var previewAt: Double?

    mutating func setPreview(_ p: ButtonPin, at t: Double) { preview = p; previewAt = t }
    mutating func clear() { preview = nil; previewAt = nil }

    /// The capture beginning at t: the pin previewed at this same down, else nil (the talk
    /// target). A preview from an earlier down is stale and dropped.
    mutating func begin(at t: Double) -> ButtonPin? {
        if let p = preview, previewAt == t { return p }
        clear()
        return nil
    }
}

/// A pinned agent as the app keeps it for the button (the page sends the ordered list:
/// ButtonLink.setPins). Number k (1 based) is selected by k + 1 presses.
struct ButtonPin: Codable, Equatable {
    var sid: String
    var name: String
    var voice: String?
    var speed: Double?

    /// Cache file name of its spoken-name clip: changes when the name or the voice does.
    var clipKey: String {
        let s = "\(name.lowercased())|\(voice ?? "")|\(speed ?? 1)"
        var h: UInt64 = 0xcbf2_9ce4_8422_2325 // FNV-1a
        for b in s.utf8 { h = (h ^ UInt64(b)) &* 0x0000_0100_0000_01b3 }
        return String(format: "%016llx", h)
    }

    /// The page's JSON, cleaned: entries without a session id are dropped.
    static func list(_ raw: [[String: Any]]) -> [ButtonPin] {
        raw.compactMap { o in
            guard let sid = o["sid"] as? String, !sid.isEmpty else { return nil }
            let name = String(((o["name"] as? String) ?? "").prefix(60))
            return ButtonPin(sid: sid, name: name, voice: (o["voice"] as? String).flatMap { $0.isEmpty ? nil : $0 },
                             speed: (o["speed"] as? NSNumber)?.doubleValue)
        }
    }
}

/// Short cues as WAV data (16 bit mono), so they play with no file and no network:
/// N - 1 rising beeps confirm the Nth pinned agent when its name clip is not cached yet;
/// a low falling pair says "no such agent".
enum ButtonTones {
    static let rate = 22_050.0

    /// tones: (Hz, ms); 0 Hz is silence.
    static func wav(_ tones: [(Double, Double)], volume: Double = 0.5) -> Data {
        var samples: [Int16] = []
        for (hz, ms) in tones {
            let n = Int(rate * ms / 1000)
            let fade = min(n / 4, Int(rate * 0.008))
            for i in 0..<n {
                var v = hz > 0 ? sin(2 * Double.pi * hz * Double(i) / rate) : 0
                if fade > 0 { v *= min(1, Double(min(i, n - 1 - i)) / Double(fade)) }
                samples.append(Int16(max(-1, min(1, v * volume)) * 32_000))
            }
        }
        var d = Data()
        func u32(_ x: UInt32) { withUnsafeBytes(of: x.littleEndian) { d.append(contentsOf: $0) } }
        func u16(_ x: UInt16) { withUnsafeBytes(of: x.littleEndian) { d.append(contentsOf: $0) } }
        let bytes = UInt32(samples.count * 2)
        d.append(contentsOf: Array("RIFF".utf8)); u32(36 + bytes); d.append(contentsOf: Array("WAVE".utf8))
        d.append(contentsOf: Array("fmt ".utf8)); u32(16); u16(1); u16(1); u32(UInt32(rate)); u32(UInt32(rate * 2)); u16(2); u16(16)
        d.append(contentsOf: Array("data".utf8)); u32(bytes)
        for s in samples { u16(UInt16(bitPattern: s)) }
        return d
    }

    /// The pattern for pinned agent `index` (0 based): index + 1 beeps (2 presses: 1 beep).
    static func count(_ index: Int) -> [(Double, Double)] {
        let n = max(1, min(index + 1, 9))
        var t: [(Double, Double)] = []
        for i in 0..<n { t += [(880 + Double(i) * 60, 90), (0, i == n - 1 ? 0 : 110)] }
        return t
    }

    static let noSuchAgent: [(Double, Double)] = [(392, 160), (0, 60), (262, 300)]
}

// MARK: - side keys (Left and Right on his Pryme; any button whose hold does not talk)

/// The owner, 2026-11-19: Left and Right get their own single, double, triple and more presses and a
/// hold, from the one action list. While a reply speaks Left / Right skip a sentence back / on,
/// and holding them steps the speed by 0.5x for the rest of that reply. The same rules as
/// voice/web/sidekeys.js (the page does them while it is awake; these with the page frozen).
enum SideKeys {
    static let speedStep = 0.5
    static let repeatMs: Double = 800          // another step clicks in this often while held
    static let speedMin = 0.5
    static let speedMax = 3.0
    static let speedActions: Set<String> = ["speedUp", "speedDown"]

    /// One step from the speed now: (speed, limit). limit: it cannot go further (speed unchanged).
    static func step(_ cur: Double, _ dir: Int) -> (speed: Double, limit: Bool) {
        let r2 = { (v: Double) in (v * 100).rounded() / 100 }
        if dir > 0 { return cur >= speedMax - 1e-9 ? (cur, true) : (r2(min(speedMax, cur + speedStep)), false) }
        return cur <= speedMin + 1e-9 ? (cur, true) : (r2(max(speedMin, cur - speedStep)), false)
    }

    /// Where a skip goes in a reply: an index, or nil (forward past the last: the reply ends).
    /// Back is always the sentence before, however far into this one (the owner, 2026-11-21); at
    /// the first sentence, the first again.
    static func skipTarget(_ dir: Int, index: Int, count: Int) -> Int? {
        if dir > 0 { return index + 1 < count ? index + 1 : nil }
        return max(0, index - 1)
    }

    /// "left" or "right" (his Pryme's Left and Right, by their label, else the channel keys), or
    /// nil (the same as buttonmap.js sideRole).
    static func role(key: String, label: String?) -> String? {
        let l = (label ?? "").lowercased()
        if l == "left" || l == "right" { return l }
        return key == "ch_up" ? "left" : key == "ch_down" ? "right" : nil
    }

    /// A single press of Left or Right while a reply speaks or is paused in place: a sentence back
    /// (Left, playPrev) or on (Right, playNext), whatever is saved for the plain press (the owner,
    /// 2026-11-21: [the owner's words, omitted]; his map had Previous / Next pinned agent).
    /// nil: the saved press runs. The same as sidekeys.js speakingPress.
    static func speakingPress(role: String?, speaking: Bool) -> String? {
        guard speaking else { return nil }
        return role == "left" ? "playPrev" : role == "right" ? "playNext" : nil
    }

    /// While the talk key is held (the owner, 2026-11-19: [the owner's words, omitted]
    /// ), whatever the keys' own gestures are.
    static func overTalk(_ role: String?) -> String? { role == "left" ? "sendQuiet" : role == "right" ? "cancel" : nil }

    /// A talk key's up this close (ms) to a side key's down is that key's (one button at a time):
    /// buttonmap.js GHOST_MS.
    static let ghostMs: Double = 100

    /// Any count from a double press up does something: a single press then waits out the gap.
    static func waitsForMore(_ s: ButtonSlotsLike) -> Bool { (2...10).contains { s.sideCount($0) != nil } }

    /// A message back or on (the owner, 2026-11-21: a double press of Left / Right [the owner's words, omitted]
    /// ): by reply, never by sentence.
    static let messageActions: Set<String> = ["msgPrev", "msgNext"]
    private static let playbackSingles: Set<String> = ["playPrev", "playNext", "msgPrev", "msgNext"]

    /// Each press decided at its release, no wait (no delay on the single press): the double is a
    /// message skip, nothing from three up, and the single moves through the reply (over: the
    /// speaking press) or is a playback step or Nothing. An agent switch with nothing speaking
    /// waits as before. The same as sidekeys.js eagerDouble.
    static func eagerDouble(_ s: ButtonSlotsLike, over: String?) -> Bool {
        guard let d = s.sideCount(2), messageActions.contains(d) else { return false }
        if (3...10).contains(where: { s.sideCount($0) != nil }) { return false }
        guard over == nil, let p = s.sideCount(1) else { return true }
        return playbackSingles.contains(p)
    }
}

/// Left and Right together, the page frozen (the same rule as buttonmap.js onButton, CHORD_MS):
/// two side keys of one device down within `ms` of each other are a chord. His Pryme
/// (2026-11-19 8:22 PM): both downs 0 to 2 ms apart, then the first key's bit drops about 40 ms
/// later while both are held (the device's own debounce), a phantom up. Neither key's own gesture
/// runs, nor any up of a chord key. A lone side key whose release comes sooner than `ms` after
/// its down waits out the rest (at most `ms`), so a second key can still make the chord.
/// Keys are "device|button". Clock-free: times in ms from the caller.
struct SideChord: Equatable {
    static let ms: Double = 80 // twice the 40 ms debounce, far under the link's 390 ms step
    enum Up: Equatable { case chord, wait(Double), own }
    private(set) var downs: [String: Double] = [:] // side keys down that may still chord, at
    private(set) var waiting: Set<String> = []     // released, their up waiting out the window
    private(set) var chord: Set<String> = []       // keys of a chord still held: their ups do nothing

    static func device(_ k: String) -> Substring { k.split(separator: "|", maxSplits: 1).first ?? "" }

    /// A side key down (only while nothing is talking, and not acting on a dictation). Returns
    /// the other key when this makes a chord; held false: that key is up already (its release
    /// was waiting out the window: the caller drops that wait).
    mutating func down(_ key: String, at t: Double) -> (other: String, held: Bool)? {
        let dev = Self.device(key)
        if let o = downs.filter({ $0.key != key && Self.device($0.key) == dev && abs(t - $0.value) <= Self.ms })
            .min(by: { $0.key < $1.key })?.key {
            downs[o] = nil
            let held = waiting.remove(o) == nil
            if held { chord.insert(o) }
            chord.insert(key)
            return (o, held)
        }
        downs[key] = t
        return nil
    }

    /// A side key that acted at its down (on a dictation): never part of a chord.
    mutating func exclude(_ key: String) {
        downs[key] = nil
        waiting.remove(key)
    }

    /// Its release at t (now: the caller's clock as the up is handled, after its debounce).
    mutating func up(_ key: String, at t: Double, now: Double) -> Up {
        if chord.remove(key) != nil { return .chord }
        guard let d = downs[key] else { return .own }
        if t - d < Self.ms, now < d + Self.ms {
            waiting.insert(key)
            return .wait(d + Self.ms - now)
        }
        settle(key)
        return .own
    }

    /// Its wait is over with no chord: its own up runs now.
    mutating func settle(_ key: String) {
        downs[key] = nil
        waiting.remove(key)
    }

    /// The link dropped: this device's keys are forgotten.
    mutating func reset(prefix: String) {
        downs = downs.filter { !$0.key.hasPrefix(prefix) }
        waiting = waiting.filter { !$0.hasPrefix(prefix) }
        chord = chord.filter { !$0.hasPrefix(prefix) }
    }
}

/// What SideGesture needs of a button's slots (ButtonSlots in ButtonLinkCore.swift).
protocol ButtonSlotsLike {
    func sideCount(_ n: Int) -> String?
}

/// The gesture grammar of one side key, clock-free (ms from the caller), the same as
/// sidekeys.js SideGesture: a hold fires hold(0) at holdMs, then (repeat: a speed action) hold(k)
/// every repeatMs while down; presses end gapMs after the last release (or downGapMs after the last
/// press's down, whichever is later), or at the release itself
/// when no count from 2 up is set (wait off: as the side keys always were). Eager (eagerDouble,
/// set at a run's first down): every release is decided at once as the count so far, and the
/// run's end says nothing more.
struct SideGesture: Equatable {
    enum Event: Equatable { case presses(Int), hold(Int), holdEnd(Int) }
    var holdMs: Double = ButtonTiming.sideHoldMs
    var gapMs: Double = ButtonTiming.gapMinMs
    var downGapMs: Double = ButtonTiming.sideDownGapMs
    var repeatMs: Double = SideKeys.repeatMs
    private(set) var downAt: Double?
    private(set) var steps = 0
    private(set) var repeats = false
    private(set) var holds = true // a hold action is set (none: every release is a press, as before)
    private(set) var wait = false
    private(set) var eager = false
    private(set) var count = 0
    private(set) var lastUp: Double?
    private(set) var lastDown: Double? // the down of the run's last press

    init(holdMs: Double = ButtonTiming.sideHoldMs, gapMs: Double = ButtonTiming.gapMinMs, downGapMs: Double = ButtonTiming.sideDownGapMs,
         repeatMs: Double = SideKeys.repeatMs) {
        self.holdMs = holdMs
        self.gapMs = gapMs
        self.downGapMs = downGapMs
        self.repeatMs = repeatMs
    }

    var idle: Bool { downAt == nil && count == 0 }

    /// When the run of presses ends: gapMs after the last release or downGapMs after its down.
    var runEnd: Double? {
        guard count > 0, let u = lastUp else { return nil }
        return max(u + gapMs, (lastDown ?? -Double.infinity) + downGapMs)
    }

    var deadline: Double? {
        if let d = downAt { return !holds || (steps > 0 && !repeats) ? nil : d + holdMs + Double(steps) * repeatMs }
        return runEnd
    }

    mutating func down(_ t: Double, repeats r: Bool, wait w: Bool, holds h: Bool = true, eager e: Bool = false) -> [Event] {
        guard downAt == nil else { return [] }
        var out: [Event] = []
        if let re = runEnd, t >= re { out += close() }
        if count == 0 { eager = e } // a run's first down decides
        downAt = t
        steps = 0
        repeats = r
        holds = h
        wait = w || count > 0
        return out
    }

    mutating func up(_ t: Double) -> [Event] {
        guard let d = downAt else { return [] }
        downAt = nil
        if steps > 0 || (holds && t - d >= holdMs) {
            var out: [Event] = []
            if steps == 0 { out += holdStep() } // the tick came late
            out.append(.holdEnd(steps))
            steps = 0
            return out
        }
        count += 1
        lastUp = t
        lastDown = d
        if eager { return [.presses(count)] }
        return wait ? [] : [end()]
    }

    mutating func tick(_ t: Double) -> [Event] {
        if downAt != nil {
            guard let due = deadline, t >= due else { return [] }
            return holdStep()
        }
        if let re = runEnd, t >= re { return close() }
        return []
    }

    mutating func reset() {
        downAt = nil; steps = 0; repeats = false; holds = true; wait = false; eager = false; count = 0; lastUp = nil; lastDown = nil
    }

    /// The run ends: its count (an eager run said each press already: nothing more).
    private mutating func close() -> [Event] {
        let e = end()
        return eager ? [] : [e]
    }

    private mutating func holdStep() -> [Event] {
        var out: [Event] = []
        if steps == 0 && count > 0 { out += close() }
        out.append(.hold(steps))
        steps += 1
        return out
    }

    private mutating func end() -> Event {
        let n = count
        count = 0
        lastUp = nil
        lastDown = nil
        return .presses(n)
    }
}
