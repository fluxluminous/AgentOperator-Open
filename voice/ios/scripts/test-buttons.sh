#!/bin/bash
# Unit test of ButtonLinkPure.swift (Bluetooth push-to-talk buttons): the profile table and
# matching, the decoder (bitmask and value buttons), "Learn a button" against scripted notify
# logs (clean, noisy with battery notifications, a heartbeat on the same characteristic,
# duplicates, press only, nothing pressed), adding learned buttons, and the native routing and
# press rule. Pure Foundation, compiled for macOS with a small test main (no XCTest target).
#   ios/scripts/test-buttons.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
{
    cat "$IOS/native/App/App/ButtonLinkPure.swift"
    cat <<'SWIFT'
var fails = 0
func check(_ ok: Bool, _ what: String) { print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }
func d(_ hex: String) -> Data {
    var out = Data(); var s = Substring(hex)
    while s.count >= 2 { out.append(UInt8(s.prefix(2), radix: 16)!); s = s.dropFirst(2) }
    return out
}
func rec(_ t: Double, _ ch: String, _ v: String, svc: String = "FFE0") -> NotifyRecord { NotifyRecord(t: t, service: svc, characteristic: ch, value: v) }
func presses(_ n: Int, ch: String = "FFE1", press: String = "01", release: String = "00", start: Double = 0, svc: String = "FFE0") -> [NotifyRecord] {
    (0..<n).flatMap { i -> [NotifyRecord] in
        let t = start + Double(i) * 2000
        return [rec(t, ch, press, svc: svc), rec(t + 700, ch, release, svc: svc)]
    }
}

// Profiles
let all = ButtonProfiles.builtin()
check(all.count >= 6, "the built-in table parses (\(all.count) profiles)")
check(ButtonProfiles.match(name: "PTT-M123")?.id == "pryme-smart", "PTT-M... is the SMART")
check(ButtonProfiles.match(name: "ptt-m")?.id == "pryme-smart", "name match ignores case")
check(ButtonProfiles.match(name: "PTT-Z01")?.id == "generic-ffe0", "longest prefix wins (PTT-Z01 over PTT-Z)")
check(ButtonProfiles.match(name: "PTT-Z")?.id == "pryme-z" && ButtonProfiles.match(name: "PTT-U")?.id == "pryme-z", "PTT-Z and PTT-U are the Pryme siblings")
check(ButtonProfiles.match(name: "PTT-1")?.id == "btech-bs-ptt" && ButtonProfiles.match(name: "ptt-1")?.id == "btech-bs-ptt", "PTT-1 is the BTECH BS-PTT")
check(ButtonProfiles.match(name: "PTT-Z")?.id != "btech-bs-ptt" && ButtonProfiles.match(name: "PTT-U")?.id != "btech-bs-ptt" && ButtonProfiles.match(name: "PTT-M")?.id != "btech-bs-ptt", "PTT-1 never takes a Pryme name")
check(ButtonProfiles.match(name: "PTT-")?.id == nil && ButtonProfiles.match(name: "PTT-2") == nil, "PTT- alone or PTT-2: no guess")
check(ButtonProfiles.match(name: "PTT-1")?.confidence == "confirmed", "the BTECH is confirmed (his device, Nov 16 2026)")
check(ButtonProfiles.match(name: "Phone", services: ["0000FF01-0000-1000-8000-00805F9B34FB"])?.id == "anytone-bp02", "no name: a service unique to one profile")
check(ButtonProfiles.match(name: "Phone", services: ["FFE0"]) == nil, "no name, a shared service: no guess")
check(ButtonProfiles.match(name: "HYSHIKRA") == nil, "unknown button: nil (learn it)")
let smart = ButtonProfiles.match(name: "PTT-M")!
check(smart.confidence == "confirmed", "the SMART profile is confirmed (his device, 2026-11-12: big 0x01, left 0x10, right 0x08)")
check(smart.buttons.map(\.label) == ["Talk (big button)", "Left", "Right"] && smart.buttons.map(\.key) == ["ptt", "ch_up", "ch_down"], "its small buttons are Left and Right (keys unchanged: his saved map keeps working)")
check(ButtonTiming.minTalkMs == 600 && ButtonTiming.holdMs == 600 && ButtonTiming.gapMinMs == 450, "timing: the hold line at 600 ms (one 390 ms link step is a press), the gap floor 450 ms")
let dec2 = ButtonDecoder(smart)
check(dec2.feed(characteristic: "FFE1", value: d("10")) == [ButtonEvent(key: "ch_up", down: true)] && dec2.feed(characteristic: "FFE1", value: d("00")) == [ButtonEvent(key: "ch_up", down: false)], "left: 10 then 00")
check(dec2.feed(characteristic: "FFE1", value: d("08")) == [ButtonEvent(key: "ch_down", down: true)] && dec2.feed(characteristic: "FFE1", value: d("00")) == [ButtonEvent(key: "ch_down", down: false)], "right: 08 then 00")
check(smart.buttons.first(where: { $0.key == "ptt" })?.confidence == "confirmed", "its PTT bit is confirmed (sibling sources)")
// PineTime (Agent Operator firmware): one talk button, side or touch hold; status and clock
let pine = ButtonProfiles.match(name: "InfiniTime")
check(pine?.id == "pinetime-ao" && ButtonProfiles.match(name: "Pinetime-JF")?.id == "pinetime-ao", "InfiniTime (and the old Pinetime-JF) is the PineTime")
check(pine?.display == "A0A00002-6167-4F70-9E2D-506954696D65" && pine?.clock == "2A2B" && pine?.hint != nil, "it has a display, a clock and a stock-firmware hint")
check(ButtonProfiles.match(name: "PTT-M")?.display == nil, "buttons have no display")
let pdec = ButtonDecoder(pine!)
check(pdec.characteristics == ["A0A00001-6167-4F70-9E2D-506954696D65"], "subscribe to the Agent Operator button characteristic")
let PB = "A0A00001-6167-4F70-9E2D-506954696D65"
check(pdec.feed(characteristic: PB, value: d("01")) == [ButtonEvent(key: "talk", down: true)], "side down: talk down")
check(pdec.feed(characteristic: PB, value: d("03")) == [], "touch too: still one talk")
check(pdec.feed(characteristic: PB, value: d("02")) == [], "side up, touch held: still talking")
check(pdec.feed(characteristic: PB, value: d("00")) == [ButtonEvent(key: "talk", down: false)], "both up: talk up")
check(pdec.feed(characteristic: PB, value: d("02")) == [ButtonEvent(key: "talk", down: true)] && pdec.feed(characteristic: PB, value: d("00")) == [ButtonEvent(key: "talk", down: false)], "touch hold alone talks")
let ws = WatchStatus(name: "Operator", state: .listening, cue: .listening)
check(ws.bytes == Data([1, 1, 1]) + Data("Operator".utf8), "status: version, state, cue, name")
let wr = WatchStatus(name: "Ops", state: .replied, cue: .replied, preview: "Done,\n  all   green.")
check(wr.bytes == Data([1, 4, 3]) + Data("Ops".utf8) + Data([0]) + Data("Done, all green.".utf8), "a preview follows a 0x00, whitespace folded")
check(WatchStatus(name: String(repeating: "x", count: 50), state: .idle).bytes.count == 3 + 32, "the name is cut at 32 bytes")
check(WatchStatus(name: "a", state: .idle, preview: String(repeating: "é", count: 100)).bytes.count == 3 + 1 + 1 + 120, "the preview is cut at 120 bytes, never inside a character")
check(WatchStatus.clip("a\u{0}b", 10) == Data("ab".utf8), "no 0x00 inside a field")
check(WatchStatus(page: ["name": "X", "state": "thinking"]) == WatchStatus(name: "X", state: .thinking), "the page's status")
check(WatchStatus(page: ["name": "X", "state": "replied", "cue": "replied", "preview": "p"])?.bytes == Data([1, 4, 3, 88, 0, 112]), "the page's status with a cue")
check(WatchStatus(page: ["name": "X", "state": "dancing"]) == nil, "an unknown state: nil")
check(wr.quiet.cue == .none && wr.quiet.preview == wr.preview, "quiet: the same without its cue")
var utc = TimeZone(identifier: "UTC")!
let ct = CurrentTimeBytes.encode(Date(timeIntervalSince1970: 1_794_787_200.5), timeZone: utc) // Mon 2026-11-16 00:00:00.5 UTC
check(ct == Data([0xEA, 0x07, 11, 16, 0, 0, 0, 1, 128, 1]), "current time: 2026-11-16 00:00:00.5, Monday (\(ct.map { $0 }))")
utc = TimeZone(identifier: "America/Boise")!
check(CurrentTimeBytes.encode(Date(timeIntervalSince1970: 1_794_787_200), timeZone: utc)[3...7] == Data([15, 17, 0, 0, 7]), "local time: the evening before in Boise, a Sunday (7)")
check(ButtonProfiles.norm("0000ffe1-0000-1000-8000-00805f9b34fb") == "FFE1" && ButtonProfiles.norm("0xFFE1") == "FFE1", "UUIDs normalise")

// Decoder: bitmask
let dec = ButtonDecoder(smart)
check(dec.characteristics == ["FFE1"], "subscribe to FFE1")
check(dec.feed(characteristic: "FFE1", value: d("01")) == [ButtonEvent(key: "ptt", down: true)], "01: PTT down")
check(dec.feed(characteristic: "FFE1", value: d("01")) == [], "01 again: nothing (a repeat)")
check(dec.feed(characteristic: "FFE1", value: d("11")) == [ButtonEvent(key: "ch_up", down: true)], "11: channel up down while PTT held")
check(dec.feed(characteristic: "FFE1", value: d("00")) == [ButtonEvent(key: "ptt", down: false), ButtonEvent(key: "ch_up", down: false)], "00: both up")
check(dec.feed(characteristic: "2A19", value: d("64")) == [], "battery: ignored")
check(dec.feed(characteristic: "FFE1", value: d("80")) == [], "an unknown bit: ignored")
_ = dec.feed(characteristic: "FFE1", value: d("08"))
check(dec.reset() == [ButtonEvent(key: "ch_down", down: false)], "link lost: held buttons go up")

// Decoder: values (AnyTone)
let any = ButtonDecoder(ButtonProfiles.match(name: "BP-02")!)
check(any.feed(characteristic: "FF02", value: Data("ELET1".utf8)) == [ButtonEvent(key: "ptt", down: true)], "ELET1: down")
check(any.feed(characteristic: "FF02", value: Data("ELET1".utf8)) == [], "ELET1 again: nothing")
check(any.feed(characteristic: "FF02", value: Data("ELET2".utf8)) == [ButtonEvent(key: "ptt", down: false)], "ELET2: up")
check(any.feed(characteristic: "FF02", value: Data("ELET2".utf8)) == [], "ELET2 again: nothing")

// Decoder: two-byte values (BTECH BS-PTT: 0100 press, 0000 release, reads 0000 idle)
let bt = ButtonDecoder(ButtonProfiles.match(name: "PTT-1")!)
check(bt.characteristics == ["FFE1"], "BTECH: subscribe to FFE1 only (never the OAD service)")
check(bt.feed(characteristic: "FFE1", value: d("0000")) == [], "BTECH: the idle read 0000 is nothing")
check(bt.feed(characteristic: "FFE1", value: d("0100")) == [ButtonEvent(key: "ptt", down: true)], "BTECH: 0100 down")
check(bt.feed(characteristic: "FFE1", value: d("0100")) == [], "BTECH: 0100 again: nothing")
check(bt.feed(characteristic: "FFE1", value: d("01")) == [], "BTECH: a one-byte 01 is not its press")
check(bt.feed(characteristic: "FFE1", value: d("0000")) == [ButtonEvent(key: "ptt", down: false)], "BTECH: 0000 up")
check(bt.feed(characteristic: "F000FFC1-0451-4000-B000-000000000000", value: d("0100")) == [], "BTECH: the OAD characteristic is ignored")
_ = bt.feed(characteristic: "FFE1", value: d("0100"))
check(bt.reset() == [ButtonEvent(key: "ptt", down: false)], "BTECH: link lost while held: up")
var btl: [NotifyRecord] = [rec(0, "FFE1", "0000")]
btl += presses(4, press: "0100", release: "0000", start: 1000)
let btr = ButtonLearner.learn(btl, asked: 4)
check(btr?.press == "0100" && btr?.release == "0000" && btr?.mask == nil, "BTECH learned: 0100/0000, not a mask (\(String(describing: btr)))")

// Learn: clean
var r = ButtonLearner.learn(presses(3), asked: 3)
check(r == LearnResult(service: "FFE0", characteristic: "FFE1", press: "01", release: "00", cycles: 3), "clean 01/00 x3")
check(r?.mask == 1, "01/00 is a mask bit")

// Learn: noisy (battery every 500 ms, device info read, duplicates)
var noisy = presses(3, press: "10")
for i in 0..<14 { noisy.append(rec(Double(i) * 500 + 13, "2A19", String(format: "%02X", 90 - i), svc: "180F")) }
noisy.append(rec(50, "2A29", "5072796D65", svc: "180A"))
noisy.append(rec(1, "FFE1", "10")) // a duplicate notify on the first press
noisy.sort { $0.t < $1.t }
r = ButtonLearner.learn(noisy, asked: 3)
check(r?.characteristic == "FFE1" && r?.press == "10" && r?.release == "00", "noisy: battery and device info ignored (\(String(describing: r)))")
check(r?.mask == 16, "channel up style 10/00 is mask 0x10")

// Learn: heartbeat on the same characteristic (AINA style 0x80 every 300 ms)
var hb = presses(4, ch: "127FBEEF-CB21-11E5-93D0-0002A5D5C51B", press: "01", release: "00", svc: "127FACE1-CB21-11E5-93D0-0002A5D5C51B")
for i in 0..<30 { hb.append(rec(Double(i) * 300 + 7, "127FBEEF-CB21-11E5-93D0-0002A5D5C51B", "80", svc: "127FACE1-CB21-11E5-93D0-0002A5D5C51B")) }
hb.sort { $0.t < $1.t }
r = ButtonLearner.learn(hb, asked: 4)
check(r?.press == "01" && r?.release == "00", "heartbeat 80 interleaved: still 01/00 (\(String(describing: r)))")

// Learn: two characteristics, he pressed the button on the second one
var two = presses(3, ch: "FFE1", press: "01")
two.append(rec(100, "FFE2", "01")) // a single stray on another characteristic
r = ButtonLearner.learn(two + presses(1, ch: "FFE1", start: 9000), asked: 3)
check(r?.characteristic == "FFE1" && (r?.cycles ?? 0) >= 3, "the characteristic that toggles wins")

// Learn: values that are not 00 (AnyTone ELET1/ELET2), release first in the log is not the press
var elet = [rec(0, "FF02", "454C455432", svc: "FF01")] // a release left from before
elet += presses(3, ch: "FF02", press: "454C455431", release: "454C455432", start: 500, svc: "FF01")
r = ButtonLearner.learn(elet, asked: 3)
check(r?.press == "454C455431" && r?.release == "454C455432", "ELET1 is the press though ELET2 came first (\(String(describing: r)))")
check(r?.mask == nil, "multi-byte values are not a mask")

// Learn: press only, nothing pressed, a single press
let only = (0..<3).map { rec(Double($0) * 1000, "FFF1", "AA", svc: "FFF0") }
r = ButtonLearner.learn(only, asked: 3)
check(r?.press == "AA" && r?.release == nil, "press only: one value per press, release nil")
check(ButtonLearner.learn([], asked: 3) == nil, "nothing pressed: nil")
check(ButtonLearner.learn(presses(1), asked: 3) == nil, "one press of three asked: not enough, nil")
let battOnly = (0..<10).map { rec(Double($0) * 100, "2A19", String(format: "%02X", 50 + $0 % 2), svc: "180F") }
check(ButtonLearner.learn(battOnly, asked: 3) == nil, "battery toggling alone: nil")

// Learned profile
let r1 = ButtonLearner.learn(presses(3), asked: 3)!
var lp = ButtonLearner.add(r1, key: "b1", label: "Button 1", to: nil, name: "HYSHIKRA", deviceId: "DEV")
let r2 = ButtonLearner.learn(presses(3, press: "02"), asked: 3)!
lp = ButtonLearner.add(r2, key: "b2", label: "Button 2", to: lp, name: "HYSHIKRA", deviceId: "DEV")
check(lp.buttons.map(\.key) == ["b1", "b2"] && lp.buttons[0].main == true && lp.buttons[1].mask == 2, "two learned mask buttons, first is main")
check(lp.confidence == "learned", "a learned profile says learned")
lp = ButtonLearner.add(r2, key: "b2", label: "Button 2", to: lp, name: "HYSHIKRA", deviceId: "DEV")
check(lp.buttons.count == 2, "relearning replaces, never duplicates")
let ld = ButtonDecoder(lp)
check(ld.feed(characteristic: "FFE1", value: d("03")) == [ButtonEvent(key: "b1", down: true), ButtonEvent(key: "b2", down: true)], "learned: both held at once")
let rv = ButtonLearner.learn(elet, asked: 3)!
let vp = ButtonLearner.add(rv, key: "b1", label: "B", to: nil, name: "", deviceId: "X")
check(vp.buttons[0].press == "454C455431" && vp.buttons[0].release == "454C455432" && vp.label == "Learned button", "learned value button")
var smartFix = ButtonLearner.add(ButtonLearner.learn(presses(3, press: "04"), asked: 3)!, key: "ch_up", label: "Channel up", to: smart, name: "PTT-M", deviceId: "S")
check(smartFix.buttons.first(where: { $0.key == "ch_up" })?.mask == 4 && smartFix.buttons.first(where: { $0.key == "ch_up" })?.confidence == "learned", "learning fixes a wrong guess on the SMART")
smartFix.buttons.removeAll()
_ = smartFix

// Routing
check(ButtonRoute.decide(appActive: true, pageAlive: true, lockTalkJoined: true, holdAction: "talk") == .page, "app in front: the page acts")
check(ButtonRoute.decide(appActive: false, pageAlive: false, lockTalkJoined: true, holdAction: "talk") == .lockTalk, "locked, switch on: Push to Talk")
check(ButtonRoute.decide(appActive: false, pageAlive: false, lockTalkJoined: true, holdAction: "quiet") == .lockTalk, "locked: silent send too")
check(ButtonRoute.decide(appActive: false, pageAlive: false, lockTalkJoined: false, holdAction: "talk") == .drop("lock screen talk is off"), "locked, lock screen talk off: dropped, says why")
check(ButtonRoute.decide(appActive: false, pageAlive: false, lockTalkJoined: true, holdAction: "next") == .drop("needs the app open"), "locked: next agent needs the page")
check(ButtonRoute.decide(appActive: true, pageAlive: false, lockTalkJoined: true, holdAction: "talk") == .lockTalk, "in front but the page is stuck: Push to Talk")

// A button's Push to Talk capture that recorded nothing is reported (his phone, 2026-11-12)
check(PTTCaptureCheck.dead(source: "ble", why: "end", discard: false, capturing: true, samples: 35_000, peakDb: -120) != nil, "pure silence (-120 floor): dead mic, said")
check(PTTCaptureCheck.dead(source: "ble", why: "deactivated", discard: false, capturing: false, samples: 0, peakDb: -120) != nil, "deactivated under his thumb: said")
check(PTTCaptureCheck.dead(source: "ble", why: "end", discard: false, capturing: true, samples: 35_000, peakDb: -60) == nil, "quiet room, no words: not dead (the guard handles it)")
check(PTTCaptureCheck.dead(source: "ble", why: "end", discard: true, capturing: true, samples: 0, peakDb: -120) == nil, "a quick press it dropped: nothing")
check(PTTCaptureCheck.dead(source: "lockscreen", why: "deactivated", discard: false, capturing: false, samples: 0, peakDb: -120) == nil, "not a button's: nothing")

// Native press rule
var np = ButtonNativePress()
check(np.down("ptt", at: 0, hold: "talk") == .begin(quiet: false), "down: begin")
check(np.down("ptt", at: 10, hold: "talk") == nil, "a repeated down: nothing")
check(np.talking, "talking")
check(np.up("ptt", at: 1200) == .end, "long: end (send)")
_ = np.down("ptt", at: 2000, hold: "talk")
check(np.up("ptt", at: 2100) == .endDrop, "quick press: end and drop")
check(np.down("x", at: 0, hold: "next") == nil && np.up("x", at: 100) == nil, "non-talk buttons: nothing natively")
check(np.down("q", at: 0, hold: "quiet") == .begin(quiet: true), "silent send: begin quiet")

// The page's map as the app reads it
let map: [String: Any] = ["target": "screen", "devices": ["dev1": ["buttons": ["ptt": ["press": NSNull(), "hold": "talk"], "ch_up": ["press": "next"]]]]]
check(ButtonMapNative.holdAction(map, device: "dev1", key: "ptt") == "talk", "map: ptt holds to talk")
check(ButtonMapNative.holdAction(map, device: "dev1", key: "ch_up") == nil, "map: channel up has no hold")
check(ButtonMapNative.holdAction(nil, device: "dev1", key: "ptt") == nil, "no map: nil")

// Side keys (Casey, 2026-11-19): speed steps and their limits, sentence skips, the gesture grammar.
check(SideKeys.step(1, 1) == (1.5, false) && SideKeys.step(1.3, 1) == (1.8, false), "a step up: +0.5x from the speed now")
check(SideKeys.step(2.8, 1) == (3, false) && SideKeys.step(3, 1) == (3, true), "up to 3x, then the limit (speed unchanged)")
check(SideKeys.step(1, -1) == (0.5, false) && SideKeys.step(0.5, -1) == (0.5, true) && SideKeys.step(0.7, -1) == (0.5, false), "down to 0.5x, then the limit")
check(SideKeys.step(4, -1) == (3.5, false) && SideKeys.step(4, 1) == (4, true), "a normal speed above 3x: up is the limit, down a step")
check(SideKeys.skipTarget(1, index: 2, count: 5) == 3 && SideKeys.skipTarget(1, index: 4, count: 5) == nil, "on: the next; past the last: the reply ends")
check(SideKeys.skipTarget(-1, index: 2, count: 5) == 1, "back mid-sentence: the sentence before (Casey, 2026-11-21)")
check(SideKeys.skipTarget(-1, index: 3, count: 5) == 2 && SideKeys.skipTarget(-1, index: 2, count: 5) == 1 && SideKeys.skipTarget(-1, index: 1, count: 5) == 0, "back repeated: one sentence each")
check(SideKeys.skipTarget(-1, index: 0, count: 5) == 0, "back at the first: it again")
var sg = SideGesture(holdMs: 600, gapMs: 450, downGapMs: 0, repeatMs: 800)
check(sg.down(0, repeats: true, wait: false).isEmpty && sg.deadline == 600, "side: a down waits for the hold line")
check(sg.tick(599).isEmpty && sg.tick(600) == [.hold(0)] && sg.deadline == 1400, "hold: step 0 at 0.6 s, the next due at 1.4 s")
check(sg.tick(1400) == [.hold(1)] && sg.up(1500) == [.holdEnd(2)] && sg.idle, "held on: step 1 at 1.4 s; released: two steps")
_ = sg.down(2000, repeats: false, wait: false)
check(sg.tick(2600) == [.hold(0)] && sg.deadline == nil, "a one-shot hold fires once")
_ = sg.up(3000)
check(sg.down(4000, repeats: false, wait: false).isEmpty && sg.up(4100) == [.presses(1)], "no counts set: a press acts at its release")
_ = sg.down(5000, repeats: false, wait: true)
check(sg.up(5100).isEmpty && sg.deadline == 5550, "counts set: a press waits out the gap")
_ = sg.down(5400, repeats: false, wait: true)
check(sg.up(5500).isEmpty && sg.tick(5949).isEmpty && sg.tick(5950) == [.presses(2)], "a double press ends at the gap")
_ = sg.down(7000, repeats: true, wait: true)
_ = sg.up(7100)
_ = sg.down(7300, repeats: true, wait: true)
check(sg.tick(7900) == [.presses(1), .hold(0)], "a press then a hold: the press first, then the hold")
_ = sg.up(8000)
_ = sg.down(9000, repeats: false, wait: false)
check(sg.up(9700) == [.hold(0), .holdEnd(1)], "a late tick: the hold is decided at the release")

// His Pryme PTT-MA28 ring (2026-11-21 4:44 to 4:47 PM): releases on a ~390 ms grid, so taps read
// 43, 430 or 821 ms held and holds 1212+; a double read 777 ms down to down (735 after the release).
check(ButtonTiming.sideHoldMs == 1000 && ButtonTiming.sideDownGapMs == 950, "side timing: hold at 1 s, doubles within 950 ms down to down")
var rg = SideGesture(gapMs: 450)
check(rg.holdMs == 1000 && rg.downGapMs == 950, "side defaults: the ring's lines")
_ = rg.down(0, repeats: true, wait: false)
check(rg.tick(821).isEmpty && rg.up(821) == [.presses(1)], "ring: an 821 ms tap is a press, not a speed step")
_ = rg.down(3000, repeats: true, wait: false)
check(rg.tick(3999).isEmpty && rg.tick(4000) == [.hold(0)] && rg.up(4212) == [.holdEnd(1)], "ring: a 1212 ms hold steps at 1 s")
func ringRun(_ ps: [(Double, Double)]) -> [SideGesture.Event] {
    var g = SideGesture(gapMs: 450)
    var out: [SideGesture.Event] = []
    for (d, u) in ps {
        out += g.tick(d); out += g.down(d, repeats: true, wait: true, eager: true)
        out += g.tick(u); out += g.up(u)
    }
    return out + g.tick(1e9)
}
check(ringRun([(0, 42), (777, 818)]) == [.presses(1), .presses(2)], "ring 4:44:57: 735 ms after the release, 777 down to down: a double")
check(ringRun([(0, 43), (394, 822)]) == [.presses(1), .presses(2)], "ring 4:45:27: 394 down to down: a double")
check(ringRun([(0, 430), (778, 1212)]) == [.presses(1), .presses(2)], "ring 4:46:45: 778 down to down: a double")
check(ringRun([(0, 429), (1171, 1601)]) == [.presses(1), .presses(1)], "ring 4:45:10: 1171 down to down: two singles")
check(ringRun([(0, 821), (1171, 1214)]) == [.presses(1), .presses(2)], "an 821 tap then a down 350 after its release: a double")
var wg = SideGesture(gapMs: 450)
_ = wg.down(0, repeats: false, wait: true)
_ = wg.up(43)
check(wg.deadline == 950 && wg.tick(949).isEmpty && wg.tick(950) == [.presses(1)], "a waiting single: the later of the two windows")

// The hold-back after a talk's release, the page frozen (HoldBackGate, holdback.js)
var gate = HoldBackGate()
check(gate.open(at: 0, ms: 500) == nil && gate.windowOpen(at: 499) && !gate.windowOpen(at: 500), "hold-back: the window is 0.5 s from the release")
check(gate.attach("u1", at: 300) == .wait, "the recording finishes inside the window: it waits")
check(gate.tick(at: 499) == nil && gate.tick(at: 500) == .release(uid: "u1", .send) && gate.until == nil, "no tap: it goes when the window closes")
_ = gate.open(at: 1000, ms: 500)
check(gate.extend(at: 1400) && gate.deadline == 4400 && gate.windowOpen(at: 2000), "a tap inside: held until its taps decide (3 s at most)")
check(gate.decide(.quiet, at: 1900) == .wait, "one tap (quiet) before the recording finished: decided, waiting for it")
check(gate.attach("u2", at: 2000) == .release(uid: "u2", .quiet), "then it finishes: it goes silently")
_ = gate.open(at: 5000, ms: 500)
check(gate.attach("u3", at: 5100) == .wait && gate.decide(.cancel, at: 5300) == .release(uid: "u3", .cancel), "two taps: cancelled (deleted, nothing sent)")
_ = gate.open(at: 6000, ms: 500)
_ = gate.attach("u4", at: 6050)
check(gate.decide(.send, at: 6200) == .release(uid: "u4", .send), "a new hold: it goes now")
_ = gate.open(at: 7000, ms: 500)
check(gate.tick(at: 7500) == nil && gate.verdict == .send, "the window closed before the recording finished: decided send")
check(gate.decide(.cancel, at: 7700) == .wait && gate.attach("u5", at: 7800) == .release(uid: "u5", .cancel), "a side key's Cancel still reaches it until it finished")
_ = gate.open(at: 9000, ms: 500)
_ = gate.decide(.cancel, at: 9100)
check(gate.decide(.send, at: 9200) == .wait && gate.verdict == .cancel, "a plain send never overrides a verdict")
check(gate.open(at: 9300, ms: 500) == nil, "a new release: the old one (no recording yet) is dropped")
_ = gate.attach("u6", at: 9350)
check(gate.open(at: 9400, ms: 500) == .release(uid: "u6", .send), "a new release while one waits: the older goes now")
// A slipped finger (2026-11-22, his BTECH at 7:17 PM): the first press inside the window, held,
// joins. The held recording is carried into the next one, never released alone.
var gj = HoldBackGate()
_ = gj.open(at: 0, ms: 500)
check(gj.extend(at: 51) && gj.attach("p1", at: 320) == .wait, "the re-press inside the window extends it; the release's recording is held")
check(gj.decide(.join, at: 651) == .wait && gj.carried == ["p1"] && gj.until == nil && !gj.reachable(at: 700), "join: p1 carried, the window gone (Cancel acts on the live talk)")
check(gj.tick(at: 5000) == nil, "nothing goes on its own at the old deadline")
check(gj.open(at: 2000, ms: 500) == nil && gj.carried == ["p1"], "the joined talk's release: p1 stays carried, a new window")
check(gj.takes(at: 2100) && gj.takeCarried() == ["p1"] && gj.attach("p2", at: 2100) == .wait, "p2 finishes: it takes p1 in front, then waits its window")
check(gj.tick(at: 2500) == .release(uid: "p2", .send) && gj.carried.isEmpty, "one message goes")
var go = HoldBackGate()
_ = go.open(at: 0, ms: 500)
check(go.decide(.join, at: 650) == .wait && go.owed == 1 && go.takes(at: 9_000_000), "join before p1 finished: owed")
check(go.attach("p1", at: 900) == .wait && go.carried == ["p1"] && go.owed == 0, "p1 finishes: carried, not released")
_ = go.open(at: 0, ms: 500); _ = go.attach("q1", at: 100)
check(go.decide(.quiet, at: 200) == .release(uid: "q1", .quiet) && go.carried == ["p1"], "the next talk's own taps decide it alone")
var gc = HoldBackGate()
_ = gc.open(at: 0, ms: 500)
_ = gc.decide(.join, at: 650)
check(gc.settleCarried(.cancel) == [] && gc.owed == 1, "cancelled before p1 finished: p1 owes the cancel")
check(gc.attach("p1", at: 900) == .release(uid: "p1", .cancel) && gc.owed == 0 && gc.owedFate == nil, "p1 finishes: cancelled with it")
var gd = HoldBackGate()
_ = gd.open(at: 0, ms: 500)
_ = gd.decide(.cancel, at: 100)
check(gd.decide(.join, at: 200) == nil, "decided already: no join")
// A voiceless first press thrown away, then a slipped finger (2026-11-22, 11:11 PM): the real
// message was carried for a recording that never came and sat 7 minutes until he opened the app.
var gv = HoldBackGate()
_ = gv.open(at: 0, ms: 500)
check(gv.takes(at: 5), "the release's recording is the gate's")
gv.dropped(at: 5) // discarded (low speech) at the release
check(gv.until == nil && !gv.takes(at: 6) && gv.decide(.join, at: 650) == nil && gv.owed == 0, "discarded: the window closes, a slipped finger after it joins nothing")
_ = gv.open(at: 9000, ms: 500)
check(gv.attach("real", at: 9005) == .wait && gv.tick(at: 9500) == .release(uid: "real", .send) && gv.carried.isEmpty, "the next talk is a message of its own: it goes when its window closes")
var gw = HoldBackGate()
_ = gw.open(at: 0, ms: 500)
check(gw.decide(.join, at: 650) == .wait && gw.owed == 1, "join before the first recording finished: owed")
gw.dropped(at: 700) // then it finishes with nothing to send
check(gw.owed == 0 && gw.carried.isEmpty, "the owed one was thrown away: nothing owed, nothing carried")
_ = gw.open(at: 3000, ms: 500)
check(gw.takes(at: 3005) && gw.attach("real", at: 3005) == .wait && gw.tick(at: 3500) == .release(uid: "real", .send), "the joined talk's recording is not stranded: it goes")
var gx = HoldBackGate()
_ = gx.open(at: 0, ms: 500)
_ = gx.decide(.join, at: 650)
_ = gx.settleCarried(.cancel)
gx.dropped(at: 700)
check(gx.owed == 0 && gx.owedFate == nil, "a fate owed to a recording that was thrown away is forgotten")
var hz = HoldBackGate()
check(hz.open(at: 0, ms: 0) == nil && !hz.pending(at: 1) && hz.attach("u7", at: 1) == .release(uid: "u7", .send), "0 s: nothing is held, it goes at once")
check(hz.decide(.quiet, at: 2) == nil && !hz.extend(at: 2), "no window: a tap decides nothing")
_ = hz.open(at: 100, ms: 500)
check(!hz.pending(at: 100 + 500 + 8000) && hz.attach("u8", at: 8700) == .release(uid: "u8", .send), "a release long gone: a recording finishing later is not held")

// A long talk's end cue, held for its slip window (SlipCue, 2026-11-30)
var sc = SlipCue()
check(!sc.arm(at: 1000, ms: 500) && sc.deadline == 1500 && !sc.tick(at: 1499), "armed: no end cue inside the window")
check(sc.tick(at: 1500) && !sc.pending && sc.deadline == nil, "no press: the end cue at the window's end, once")
var sj = SlipCue()
_ = sj.arm(at: 0, ms: 500)
sj.press(at: 300)
check(sj.deadline == 3300 && !sj.tick(at: 600), "a press began inside: the cue waits for what it is (not at the window's end)")
sj.join()
check(!sj.pending && !sj.tick(at: 5000) && !sj.flush(), "held again (a join): never an end cue in between")
var stp = SlipCue()
_ = stp.arm(at: 0, ms: 500)
stp.press(at: 200)
check(stp.flush() && !stp.pending, "taps decided it (silent): the end cue now")
var sx = SlipCue()
_ = sx.arm(at: 0, ms: 500)
sx.drop()
check(!sx.pending && !sx.tick(at: 1000), "cancelled: no end cue (the cancel cue says it)")
var so = SlipCue()
_ = so.arm(at: 0, ms: 500)
check(so.arm(at: 100, ms: 500) && so.deadline == 600, "a second long talk while one waits: the older cue plays now")
var sl = SlipCue()
_ = sl.arm(at: 0, ms: 500)
sl.press(at: 100)
check(!sl.tick(at: 3000) && sl.tick(at: 3100), "a press that never decides: the cue plays after the extension, nothing stuck")

// Left and Right together (SideChord, buttonmap.js CHORD_MS 80 ms), the page frozen
var ch = SideChord()
check(ch.down("d|l", at: 0) == nil, "chord: the first key alone is nothing yet")
let made = ch.down("d|r", at: 2)
check(made?.other == "d|l" && made?.held == true, "chord: the second key 2 ms later makes it (8:22 PM: 0 to 2 ms apart)")
check(ch.up("d|l", at: 42, now: 82) == .chord, "chord: the first key's phantom up 40 ms later does nothing")
check(ch.up("d|r", at: 700, now: 740) == .chord && ch.chord.isEmpty, "chord: the real release does nothing either")
var c2 = SideChord()
_ = c2.down("d|l", at: 1000)
check(c2.up("d|l", at: 1000, now: 1040) == .wait(40), "a lone press of 0 ms (down and up in one delivery): waits the rest of the 80 ms (40 after the debounce)")
let late = c2.down("d|r", at: 1060)
check(late?.other == "d|l" && late?.held == false && !c2.chord.contains("d|l") && c2.chord.contains("d|r"), "the other key inside the window: a chord; the first one is up already")
var c3 = SideChord()
_ = c3.down("d|l", at: 2000)
check(c3.up("d|l", at: 2000, now: 2040) == .wait(40), "lone press: waits")
c3.settle("d|l")
check(c3.down("d|r", at: 2100) == nil, "settled with no chord: a later key is its own press")
var c4 = SideChord()
_ = c4.down("d|l", at: 3000)
check(c4.down("d|r", at: 3081) == nil, "81 ms apart: two presses, no chord")
check(c4.up("d|l", at: 3300, now: 3340) == .own, "a press longer than 80 ms: its own up at once, no wait")
var c5 = SideChord()
_ = c5.down("a|l", at: 0)
check(c5.down("b|r", at: 1) == nil, "two devices: never a chord")
var c6 = SideChord()
_ = c6.down("d|l", at: 0); c6.exclude("d|l")
check(c6.down("d|r", at: 5) == nil, "a key that acted at its down (on a dictation): never in a chord")
_ = c6.down("d|x", at: 10); c6.reset(prefix: "d|")
check(c6.downs.isEmpty && c6.waiting.isEmpty && c6.chord.isEmpty, "link lost: forgotten")

// A dead press under his thumb: the same fail cue again until the release (2026-11-28)
check(DeadPressRepeat.everyMs == 1200, "repeat interval 1.2 s: the 0.9 s cue plus a 0.3 s gap")
check(DeadPressRepeat.wanted(held: true, reason: "the audio was taken away while you talked; press again"), "held, dead: repeats")
check(!DeadPressRepeat.wanted(held: false, reason: "the microphone gave no sound"), "already released: the one cue only")
check(!DeadPressRepeat.wanted(held: true, reason: "muted"), "muted: its own taps, once")
check(!DeadPressRepeat.wanted(held: true, reason: "interrupted"), "a call or Siri took the audio: once")
var dr = DeadPressRepeat()
check(dr.start(at: 0) && dr.on && !dr.start(at: 10), "starts once")
check(dr.tick(at: 1200, held: true, recording: false) == .play && dr.tick(at: 2400, held: true, recording: false) == .play, "held: again every 1.2 s")
check(dr.tick(at: 3600, held: false, recording: false) == .stop("released"), "released: stops")
let st = dr.stop(at: 3600)
check(st?.count == 2 && st?.ms == 3600 && !dr.on, "stop: count 2, 3.6 s")
check(dr.stop(at: 4000) == nil, "a second stop: nothing (no second log line)")
_ = dr.start(at: 0)
check(dr.tick(at: 1200, held: true, recording: true) == .stop("recording"), "recording really started: stops at once")
_ = dr.stop(at: 1200)
_ = dr.start(at: 0)
var t = 0.0
var plays = 0
while case .play = dr.tick(at: t + DeadPressRepeat.everyMs, held: true, recording: false) { t += DeadPressRepeat.everyMs; plays += 1 }
check(t + DeadPressRepeat.everyMs >= DeadPressRepeat.capMs && t < DeadPressRepeat.capMs && plays == 49, "a lost release: stops at the 60 s cap (\(plays) more cues)")
check(dr.tick(at: t + 2400, held: true, recording: false) == .stop("cap"), "past the cap: stop")
var off = DeadPressRepeat()
check(off.tick(at: 5, held: true, recording: false) == .stop("off"), "never started: never plays")

print(fails == 0 ? "\nall passed" : "\n\(fails) failed")
exit(fails == 0 ? 0 : 1)
SWIFT
} > "$TMP/main.swift"
swiftc -O -o "$TMP/t" "$TMP/main.swift" 2>&1 | grep -v "^$" || true
"$TMP/t"
