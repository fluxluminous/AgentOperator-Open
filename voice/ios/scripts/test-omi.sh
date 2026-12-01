#!/bin/bash
# Unit test of the Omi pendant (2026-11-21): the button codec (ButtonLinkPure.swift
# OmiButtonCodec: stock taps, our firmware's downs and ups, lost and repeated events, a restart),
# the profile, the audio assembler (OmiPendantPure.swift: single and fragmented frames, a lost
# notification), Apple's Opus decoder on frames made with libopus at the firmware's own settings
# (OmiOpus.swift; scripts/omi/omi-frames.bin from scripts/omi/make-omi-frames.c), the talk mic
# setting and the buzz gate. Compiled for macOS with a small test main (no XCTest target).
#   ios/scripts/test-omi.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
APP="$IOS/native/App/App"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp "$APP/ButtonLinkPure.swift" "$APP/OmiPendantPure.swift" "$APP/OmiOpus.swift" "$TMP/"
cat > "$TMP/main.swift" <<SWIFT
import Foundation
let fixture = "$IOS/scripts/omi/omi-frames.bin"
SWIFT
cat >> "$TMP/main.swift" <<'SWIFT'
var fails = 0
func check(_ ok: Bool, _ what: String) { print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }
func ev(_ code: Int32, _ seq: UInt32 = 0) -> Data {
    var d = Data()
    for v in [UInt32(bitPattern: code), seq] { d.append(contentsOf: [UInt8(v & 0xFF), UInt8(v >> 8 & 0xFF), UInt8(v >> 16 & 0xFF), UInt8(v >> 24)]) }
    return d
}
func s(_ es: [ButtonEvent]) -> String { es.map { "\($0.down ? "d" : "u")\(Int($0.afterMs))" }.joined(separator: " ") }

// The profile
let p = ButtonProfiles.match(name: "Omi")
check(p?.id == "omi-cv1" && p?.encoding == "omi", "the name Omi is the Omi pendant, encoding omi")
check(ButtonProfiles.match(name: nil, services: ["23BA7924-0000-1000-7450-346EAC492E92"])?.id == "omi-cv1", "or its button service alone")
check(p?.audio == "19B10001-E8F2-537E-4F6C-D104768A1214" && p?.haptic == "CAB1AB96-2EA5-4F4D-BB56-874B72CFC984", "audio and haptic characteristics")
check(ButtonProfiles.match(name: "PTT-1")?.encoding == nil, "other buttons keep their encoding (none)")

// Stock firmware 3.0.24
let st = OmiButtonCodec(key: "ptt")
check(st.firmware == .unknown, "unknown before the first event")
check(s(st.feed(ev(1))) == "d0 u60", "stock single tap: a down then an up 60 ms later")
check(st.firmware == .stock, "stock once a 1 with sequence 0 came")
check(s(st.feed(ev(2))) == "d0 u60 d160 u220", "stock double tap: two quick presses")
check(s(st.feed(ev(5))) == "" && st.lastNote == "ignored 5", "stock 5 (sent only right after a 1 or 2, the same press): nothing more")
check(s(st.feed(ev(3))) == "" && s(st.feed(ev(4))) == "", "3 and 4 (never sent by stock) do nothing")
check(s(st.feed(Data([1, 0]))) == "", "a short value does nothing")
check(s(st.feed(Data([1, 0, 0, 0]))) == "d0 u60", "4 bytes only (no sequence) still read")
check(!st.isDown && s(st.reset()) == "", "stock is never held; reset gives nothing")

// Our firmware: 6 down, 7 up, a sequence from 1
let c = OmiButtonCodec(key: "ptt")
check(s(c.feed(ev(6, 1))) == "d0" && c.firmware == .custom && c.isDown, "custom down")
check(s(c.feed(ev(7, 2))) == "u0" && !c.isDown, "custom up")
check(s(c.feed(ev(1, 3))) == "", "custom: the old single tap is ignored (presses counted from downs and ups)")
check(s(c.feed(ev(5, 4))) == "" && s(c.feed(ev(2, 5))) == "", "custom: old release and double tap ignored")
check(c.lost == 0, "no loss so far")
check(s(c.feed(ev(6, 6))) == "d0", "a hold begins")
check(s(c.feed(ev(6, 6))) == "" && c.lastNote == "repeat", "the same notification twice: once")
check(s(c.feed(ev(6, 8))) == "u0 d60" && c.lost == 1, "lost up (seq 7 missing): an up, then the new down 60 ms later")
check(s(c.feed(ev(7, 9))) == "u0", "its up")
check(s(c.feed(ev(7, 11))) == "" && c.lastNote == "lost down" && c.lost == 2, "lost down (seq 10 missing): its up does nothing")
check(s(c.feed(ev(6, 12))) == "d0", "down")
check(s(c.reset()) == "u0" && !c.isDown && c.lastSeq == nil, "the link dropped while held: up")
check(s(c.feed(ev(6, 1))) == "d0" && c.lost == 2, "after a reconnect the sequence starts at 1 again, no loss counted")
check(s(c.feed(ev(7, 2))) == "u0", "up")
_ = c.feed(ev(6, 1)) // the pendant restarted without a disconnect seen
check(c.lost == 2 && c.isDown, "a sequence going back (pendant restart) counts no loss")
_ = c.feed(ev(7, 2))
let w = OmiButtonCodec(key: "ptt")
_ = w.feed(ev(6, UInt32.max - 1)); _ = w.feed(ev(7, UInt32.max))
check(s(w.feed(ev(6, 1))) == "d0" && w.lost == 0, "the sequence wraps past 0 (never used) with no loss")
check(OmiButtonCodec.next(UInt32.max) == 1 && OmiButtonCodec.next(5) == 6, "next sequence number")
let firstUp = OmiButtonCodec(key: "ptt")
check(s(firstUp.feed(ev(7, 3))) == "" && firstUp.firmware == .custom, "an up first (connected mid-press): nothing")

// Through ButtonDecoder (the engine's path)
let dec = ButtonDecoder(p!)
check(dec.omi != nil && dec.characteristics == ["23BA7925-0000-1000-7450-346EAC492E92"], "decoder: one button characteristic")
check(s(dec.feed(characteristic: "23ba7925-0000-1000-7450-346eac492e92", value: ev(6, 1))) == "d0", "decoder hands Omi values to the codec")
check(dec.feed(characteristic: "19B10001-E8F2-537E-4F6C-D104768A1214", value: ev(6, 2)).isEmpty, "not the audio characteristic")
check(s(dec.reset()) == "u0", "decoder reset: up")

// Audio assembler
var id: UInt16 = 65530
let f1 = Data((0..<80).map { UInt8($0) }), f2 = Data((0..<150).map { UInt8(255 - $0) }), f3 = Data([9, 9, 9])
var asm = OmiAudioAssembler()
var got: [Data?] = []
for f in [f1, f2, f3] { for pk in OmiAudioAssembler.packets(f, id: &id) { got += asm.feed(pk) } }
if let last = asm.flush() { got.append(last) }
check(got.count == 3 && got[0] == f1 && got[1] == f2 && got[2] == f3, "one notification per frame (MTU 185), across the id wrap")
asm.reset()
id = 10
got = []
for f in [f1, f2, f3] { for pk in OmiAudioAssembler.packets(f, id: &id, mtu: 23) { got += asm.feed(pk) } }
if let last = asm.flush() { got.append(last) }
check(got.count == 3 && got[0] == f1 && got[1] == f2 && got[2] == f3, "fragmented frames (MTU 23, 17-byte pieces) put back together")
asm.reset()
id = 0
var pk: [Data] = []
for f in [f1, f2, f3, f1] { pk += OmiAudioAssembler.packets(f, id: &id) }
got = []
for (i, x) in pk.enumerated() where i != 1 { got += asm.feed(x) } // f2 lost
if let last = asm.flush() { got.append(last) }
check(got.count == 4 && got[0] == f1 && got[1] == nil && got[2] == f3 && got[3] == f1 && asm.lostPackets == 1, "a lost notification: its frame filled (nil), the rest in order")
asm.reset()
id = 0
pk = []
for f in [f2, f1] { pk += OmiAudioAssembler.packets(f, id: &id, mtu: 23) }
got = []
for (i, x) in pk.enumerated() where i != 3 { got += asm.feed(x) } // a middle fragment of f2 lost
if let last = asm.flush() { got.append(last) }
check(got.count == 2 && got[0] == nil && got[1] == f1 && asm.dropped >= 1, "a frame missing a fragment is dropped, not decoded broken")
check(OmiAudioAssembler().packets == 0, "fresh assembler")
var tiny = OmiAudioAssembler()
check(tiny.feed(Data([1, 0, 0])).isEmpty, "a header with no body does nothing")

// Opus: frames made by libopus at the firmware's settings
let raw = [UInt8]((try? Data(contentsOf: URL(fileURLWithPath: fixture))) ?? Data())
var frames: [Data] = []
var i = 0
while i + 2 <= raw.count { let n = Int(raw[i]) | Int(raw[i + 1]) << 8; frames.append(Data(raw[(i + 2)..<(i + 2 + n)])); i += 2 + n }
check(frames.count == 100 && frames.allSatisfy { $0.count > 0 && $0.count <= 160 }, "fixture: 100 frames, each 1 to 160 bytes (\(frames.map(\.count).min() ?? 0) to \(frames.map(\.count).max() ?? 0))")
guard let opus = OmiOpusDecoder() else { print("FAIL Apple's Opus decoder is missing"); exit(1) }
// Through the radio's packets, so the whole path is tested.
id = 0
asm.reset()
var pcm: [Int16] = []
var counts: [Int] = []
for f in frames { for x in OmiAudioAssembler.packets(f, id: &id) { for fr in asm.feed(x) { let o = opus.decode(fr); counts.append(o.count); pcm += o } } }
if let last = asm.flush() { let o = opus.decode(last); counts.append(o.count); pcm += o }
check(opus.failed == 0, "every frame decoded (failed \(opus.failed), \(opus.lastError))")
check(counts.allSatisfy { $0 == 320 }, "320 samples (20 ms at 16 kHz) per frame (\(Set(counts).sorted()))")
check(pcm.count == 32000, "2 s of audio out (\(pcm.count) samples)")
func crossings(_ a: ArraySlice<Int16>) -> Int { var n = 0; var prev = a.first ?? 0; for v in a { if (prev < 0) != (v < 0) { n += 1 }; prev = v }; return n }
func rms(_ a: ArraySlice<Int16>) -> Double { sqrt(a.reduce(0.0) { $0 + Double($1) * Double($1) } / Double(max(1, a.count))) }
let hz1 = Double(crossings(pcm[4000..<12000])) / 2 / 0.5
let hz2 = Double(crossings(pcm[20000..<28000])) / 2 / 0.5
check(abs(hz1 - 440) < 15, "the first second is the 440 Hz tone (\(Int(hz1)) Hz)")
check(abs(hz2 - 300) < 15, "the second is the 300 Hz tone (\(Int(hz2)) Hz)")
let level = rms(pcm[4000..<12000])
check(level > 3500 && level < 8000, "level kept (rms \(Int(level)), sent about 5650)")
let lost = opus.decode(nil)
check(lost.count == 320 && lost.allSatisfy { $0 == 0 } && opus.filled == 1, "a lost frame: 20 ms of silence")
check(opus.decode(Data([0xFF, 0xFF, 0xFF])).count == 320, "garbage still gives 20 ms (never a short recording)")

// The talk mic setting and the buzz
check(TalkMic.parse(nil) == .pendant && TalkMic.parse("") == .pendant && TalkMic.parse("headset") == .headset, "talk mic: Pendant unless he chose Headset or phone")
check(TalkMic.pendant.label == "Pendant" && TalkMic.headset.label == "Headset or phone", "labels")
check(PendantMic.wanted(mic: .pendant, linked: true) && !PendantMic.wanted(mic: .pendant, linked: false) && !PendantMic.wanted(mic: .headset, linked: true), "pendant frames wanted only when chosen and linked")
var g = BuzzGate()
check(g.allow(at: 1000) && !g.allow(at: 2000) && g.allow(at: 2600), "one buzz per listening start (1.5 s apart)")

print(fails == 0 ? "PASS" : "FAILED \(fails)")
exit(fails == 0 ? 0 : 1)
SWIFT
cd "$TMP" && swiftc -O -o t ButtonLinkPure.swift OmiPendantPure.swift OmiOpus.swift main.swift 2>&1 | grep -E "error" || true
"$TMP/t"
