#!/bin/bash
# Unit test of the one audio owner (build 18, OwnMicPure.swift: AudioLock, SessionPlan, SessionLedger,
# PTTTapGate, StemPress, RouteDuringPress), compiled alone for macOS. Includes the count the brief
# asks for: arming, 10 presses in front, the app to the background, 10 presses there, 3 quick taps,
# mute, unmute, a reply spoken and a replay, through the same decisions the shell makes
# (AudioSessionGuard.configure: the shape wanted from role, lock and setting, applied only when it
# differs, every change counted with its reason). Expected: no configuration change and no engine
# rebuild after arming except mute and unmute, for every audio lock.
#   ios/scripts/test-oneaudio.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp "$IOS/native/App/App/OwnMicPure.swift" "$IOS/native/App/App/SpeechOwnerPure.swift" "$TMP/"
cat > "$TMP/main.swift" <<'SWIFT'
import Foundation

var fails = 0
var n = 0
func check(_ ok: Bool, _ what: String) { n += 1; print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }

// MARK: the shapes
let call = SessionPlan.shape(.armed, lock: .call, outside: .always)
check(call.category == .playAndRecord && call.mode == .voiceChat && call.hfp && call.a2dp && call.speaker && call.mix && call.voiceProcessing,
      "call: playAndRecord/voiceChat, HFP (the AirPods mic), A2DP for mic-less devices, speaker, mixable, voice processing (\(call))")
let solo = SessionPlan.shape(.armed, lock: .callSolo, outside: .always)
check(solo.hfp && !solo.mix && solo.voiceProcessing && solo.mode == .voiceChat, "callSolo: call mode, not mixable (Now Playing, Push to Talk ready) (\(solo))")
let plain = SessionPlan.shape(.armed, lock: .callPlain, outside: .always)
check(plain.hfp && plain.mix && !plain.voiceProcessing && plain.mode == .default, "callPlain: HFP held with no voiceChat and no voice processing (\(plain))")
let music = SessionPlan.shape(.armed, lock: .music, outside: .always)
check(!music.hfp && music.a2dp && music.mix && !music.voiceProcessing && music.mode == .default, "music: no HFP (iPhone mic, AirPods in A2DP), mixable (\(music))")
let msolo = SessionPlan.shape(.armed, lock: .musicSolo, outside: .always)
check(!msolo.hfp && !msolo.mix && msolo.mode == .default, "musicSolo: A2DP, not mixable (\(msolo))")
check(Set(AudioLock.allCases.map { SessionPlan.shape(.armed, lock: $0, outside: .always) }).count == 5, "the five locks are five different configurations")
for l in AudioLock.allCases {
    let p = SessionPlan.shape(.armed, lock: l, outside: .ptt)
    let f = SessionPlan.shape(.fallback, lock: l, outside: .always)
    check(!p.mix && !f.mix, "\(l.rawValue): outside_capture ptt and the Push to Talk fallback are never mixable (DTS 812592)")
    check(p.hfp == l.headsetMic && f.hfp == l.headsetMic && f.voiceProcessing == l.voiceProcessing,
          "\(l.rawValue): the fallback keeps the lock's mic and processing (only mixWithOthers goes)")
    check(SessionPlan.shape(.muted, lock: l, outside: .always) == SessionShape(category: .playback, mode: .default, mix: true),
          "\(l.rawValue): muted is a plain mixable playback session (no HFP: the headset goes back to A2DP)")
    check(!l.label.isEmpty && l.detail.count > 30 && !l.detail.contains("\u{2014}"), "\(l.rawValue): a label and a one-line detail, no em dash")
    check((l.mixes && l.detail.contains("go to the music app")) || (!l.mixes && l.detail.contains("presses talk")),
          "\(l.rawValue): its detail says where AirPods presses go")
    check(SessionPlan.shape(.armed, lock: l, outside: .always).voiceProcessing == (SessionPlan.shape(.armed, lock: l, outside: .always).mode == .voiceChat),
          "\(l.rawValue): voice processing exactly with voiceChat (the engine and the session agree)")
}
check(AudioLock.parse(nil) == .call && AudioLock.parse("x") == .call && AudioLock.parse("music") == .music, "lock: missing or unknown is call (the default)")

// MARK: the ledger
var lg = SessionLedger()
check(lg.change(from: nil, to: call, reason: "arm") && lg.changes == 1 && lg.unexpected == 0, "before arming: any change is expected")
lg.arm()
check(lg.change(from: call, to: call, reason: "restore") && lg.changes == 1, "the same shape is no change")
check(!lg.change(from: call, to: music, reason: "restore") && lg.unexpected == 1, "armed: a change with no deliberate reason is counted as unexpected")
for r in ["mute", "unmute", "lock", "setting", "ptt fallback", "rearm", "media reset"] {
    var l2 = SessionLedger(); l2.arm()
    check(l2.change(from: call, to: music, reason: r) && l2.unexpected == 0, "armed: \(r) is a deliberate change")
}
var lr = SessionLedger(); lr.arm()
check(lr.rebuild("mute") && lr.rebuild("unmute: page") && lr.rebuild("lock: voice processing off") && lr.rebuild("media services reset")
      && lr.rebuild("no input 6000 ms") && lr.rebuildsUnexpected == 0, "rebuilds for mute, unmute, a lock, a media reset, the watchdog: expected")
check(!lr.rebuild("always-on mic hands the mic to the page") && !lr.rebuild("idle: capture stop") && lr.rebuildsUnexpected == 2,
      "the old hand-off rebuild and an idle release are unexpected")

// MARK: the count across normal use (the brief's sequence), for every lock
/// The shell's decisions in miniature: AudioSessionGuard.configure (role, lock, setting -> shape,
/// applied only when different, reason from what changed) and NativeAudio (coreShape at every
/// coreEnsure in front; the duplex engine destroyed only for mute, rebuilt at unmute or for a
/// voice processing change).
struct Shell {
    var lock: AudioLock
    var outside: OutsideCapture = .always
    var role: SessionRole = .armed
    var front = true
    var session: SessionShape? = nil
    var last: (SessionRole, AudioLock, OutsideCapture)? = nil
    var ledger = SessionLedger()
    var duplexVP: Bool? = nil
    var engineRunning = false
    var pressOpen = false

    mutating func configure(_ why: String) {
        let want = SessionPlan.shape(role, lock: lock, outside: outside)
        let prev = last
        last = (role, lock, outside)
        guard session != want else { if role == .armed && front { ledger.arm() }; return }
        var kind = "restore"
        if let p = prev {
            if p.0 != role { kind = role == .muted ? "mute" : p.0 == .muted ? "unmute" : role == .fallback ? "ptt fallback" : "rearm" }
            else if p.1 != lock { kind = "lock" } else if p.2 != outside { kind = "setting" }
        } else { kind = "arm" }
        ledger.change(from: session, to: want, reason: kind)
        session = want
        if role == .armed && front { ledger.arm() }
    }
    /// NativeAudio.coreEnsure with the input wanted (the always-on mic, a press, a reply on the duplex engine).
    mutating func ensure(_ why: String) {
        guard role != .muted else { return }
        if front { configure(why) }
        let vp = SessionPlan.shape(.armed, lock: lock, outside: outside).voiceProcessing
        if let d = duplexVP, d != vp, front, !pressOpen { ledger.rebuild("lock: voice processing"); duplexVP = nil }
        if duplexVP == nil, front { duplexVP = vp; engineRunning = true }
    }
    mutating func launch() { configure("launch"); ensure("always-on mic on") }
    mutating func press(_ ms: Int) { pressOpen = true; ensure("capture start"); pressOpen = false; ensure("capture stop") }
    mutating func pressAway() { pressOpen = true; pressOpen = false } // frames sink only: no session or engine call
    mutating func tap() { press(150) }
    mutating func toBackground() { front = false }
    mutating func toFront() { front = true; ensure("resume") }
    mutating func mute() { role = .muted; if duplexVP != nil { ledger.rebuild("mute"); duplexVP = nil; engineRunning = false }; configure("mute") }
    mutating func unmute() { role = .armed; if front { configure("unmute"); ensure("unmute") } }
    mutating func reply() { ensure("play") }
    mutating func replay() { ensure("play") }
}
for l in AudioLock.allCases {
    var sh = Shell(lock: l)
    sh.launch()
    let armedAt = (sh.ledger.changes, sh.ledger.rebuilds)
    check(sh.ledger.armed && armedAt.0 == 1, "\(l.rawValue): armed at launch with one configuration")
    for i in 0..<10 { sh.press(1000 + i * 300) }
    let fg = sh.ledger.changes
    sh.toBackground()
    for i in 0..<10 { sh.pressAway(); _ = i }
    for _ in 0..<3 { sh.pressAway() }
    let beforeMute = (sh.ledger.changes, sh.ledger.rebuilds)
    sh.toFront()
    for _ in 0..<3 { sh.tap() }
    let beforeMute2 = (sh.ledger.changes, sh.ledger.rebuilds)
    sh.mute()
    sh.unmute()
    let afterUnmute = (sh.ledger.changes, sh.ledger.rebuilds)
    sh.reply()
    sh.replay()
    check(fg == armedAt.0, "\(l.rawValue): 10 presses in front: no configuration change")
    check(beforeMute == armedAt && beforeMute2 == armedAt, "\(l.rawValue): background, 10 presses and 3 quick taps there, back in front, 3 taps: no change, no rebuild")
    check(afterUnmute.0 == armedAt.0 + 2 && afterUnmute.1 == armedAt.1 + 1, "\(l.rawValue): mute and unmute: exactly two changes and one rebuild (\(afterUnmute))")
    check((sh.ledger.changes, sh.ledger.rebuilds) == afterUnmute, "\(l.rawValue): a reply and a replay: no change")
    check(sh.ledger.unexpected == 0 && sh.ledger.rebuildsUnexpected == 0, "\(l.rawValue): nothing unexpected (\(sh.ledger.reasons))")
}
// A lock change: one change, a rebuild only when voice processing differs, never inside a press.
var sw = Shell(lock: .call)
sw.launch()
sw.pressOpen = true
sw.lock = .music
sw.ensure("audio lock music")
check(sw.ledger.rebuilds == 0 && sw.ledger.changes == 2, "lock picked during a press: the session follows, the engine waits for the press to end")
sw.pressOpen = false
sw.ensure("press over")
check(sw.ledger.rebuilds == 1 && sw.ledger.unexpected == 0 && sw.ledger.rebuildsUnexpected == 0, "after the press: the one rebuild (voice processing off), counted as the lock's")
var sw2 = Shell(lock: .call); sw2.launch(); sw2.lock = .callSolo; sw2.ensure("audio lock callSolo")
check(sw2.ledger.rebuilds == 0 && sw2.ledger.changes == 2, "call to callSolo: one change (mixWithOthers), no rebuild")
// Unmute in the background waits for the app.
var ub = Shell(lock: .call); ub.launch(); ub.mute(); ub.toBackground(); ub.unmute()
check(ub.ledger.changes == 2 && ub.session == SessionPlan.shape(.muted, lock: .call, outside: .always), "unmute in the background: the session stays muted until the app is open")
ub.toFront()
check(ub.ledger.changes == 3 && ub.ledger.unexpected == 0 && ub.session == call, "back in front: the lock's configuration again, as unmute")
// The Push to Talk fallback.
var pf = Shell(lock: .call); pf.launch(); pf.toBackground(); pf.role = .fallback; pf.configure("ptt fallback")
check(pf.session?.mix == false && pf.ledger.unexpected == 0, "fallback: mixWithOthers off before the transmission, expected")
pf.role = .armed; pf.toFront()
check(pf.session == call && pf.ledger.unexpected == 0 && pf.ledger.changes == 3, "back in front: rearm, expected")
var ps = Shell(lock: .callSolo); ps.launch(); ps.toBackground(); ps.role = .fallback; ps.configure("ptt fallback")
check(ps.ledger.changes == 1, "a lock that does not mix: the fallback changes nothing")

// MARK: route during a press, the tap gate, AirPods presses
check(RouteDuringPress.act(engineStopped: true, pressOpen: true, wantsRebuild: false) == .restartSame, "headset change mid-press: the same engine restarts")
check(RouteDuringPress.act(engineStopped: false, pressOpen: true, wantsRebuild: true) == .rebuildAfterPress, "a rebuild wanted mid-press waits for the press to end")
check(RouteDuringPress.act(engineStopped: false, pressOpen: false, wantsRebuild: false) == .nothing, "no stop, no press: nothing")
check(!PTTTapGate.begins(heldMs: 100, released: true) && !PTTTapGate.begins(heldMs: 249, released: false) && PTTTapGate.begins(heldMs: 250, released: false),
      "tap gate: a press opens a transmission only after 250 ms held")
check([14.0, 93, 174].allSatisfy { !PTTTapGate.begins(heldMs: $0, released: true) }, "the reported taps (14, 93, 174 ms) open no transmission")
check(StemPress.gesture("toggle") == .single && StemPress.gesture("play") == .single && StemPress.gesture("pause") == .single
      && StemPress.gesture("next") == .double && StemPress.gesture("previous") == .triple && StemPress.gesture("stop") == .other, "stem commands to gestures")
let s1 = StemPress.events(.single, open: false), s2 = StemPress.events(.single, open: true)
check(s1.count == 1 && s1[0].down && s2.count == 1 && !s2[0].down, "single: down to start talking, up to finish and send")
let d0 = StemPress.events(.double, open: false)
check(d0.map(\.down) == [true, false, true, false] && zip(d0, d0.dropFirst()).allSatisfy { $1.atMs - $0.atMs >= 40 && $1.atMs - $0.atMs < 450 },
      "double: two quick presses (spaced over the 40 ms debounce, under the 450 ms gap)")
let t0 = StemPress.events(.triple, open: false)
check(t0.filter(\.down).count == 3 && t0.count == 6, "triple: three quick presses")
let d1 = StemPress.events(.double, open: true)
check(d1.first?.down == false && d1.first?.atMs == 0 && d1.filter(\.down).count == 2, "double while talking: the talk ends first, then the presses")
check(StemPress.held(open: true, sinceMs: 0, nowMs: 239_000) && !StemPress.held(open: true, sinceMs: 0, nowMs: 240_000)
      && StemPress.capMs < OwnMicPress.maxOpenMs, "a toggled talk is held for 4 min, then left open (kept unsent), before the 5 min cap that sends")
check(StemPress.held(open: false, sinceMs: nil, nowMs: 1), "no toggle: held as the button says")

// MARK: fuzz: random use never changes the session outside a deliberate act
var rng = SystemRandomNumberGenerator()
var bad = 0
for _ in 0..<2000 {
    var sh = Shell(lock: AudioLock.allCases.randomElement(using: &rng)!)
    sh.launch()
    var deliberate = 0
    for _ in 0..<40 {
        switch Int.random(in: 0..<9, using: &rng) {
        case 0, 1: sh.press(Int.random(in: 50...8000, using: &rng))
        case 2: sh.pressAway()
        case 3: sh.front ? sh.toBackground() : sh.toFront()
        case 4: sh.reply()
        case 5: sh.replay()
        case 6: if sh.role != .muted { sh.mute(); deliberate += 1 }
        case 7: if sh.role == .muted { sh.unmute(); if sh.front { deliberate += 1 } }
        default: sh.tap()
        }
    }
    if sh.ledger.unexpected > 0 || sh.ledger.rebuildsUnexpected > 0 { bad += 1 }
}
check(bad == 0, "fuzz: 2000 runs of 40 random events (presses, taps, background, replies, mute, unmute): no unexpected change or rebuild")

print(fails == 0 ? "PASS (\(n) checks)" : "FAIL (\(fails) of \(n))")
exit(fails == 0 ? 0 : 1)
SWIFT
cd "$TMP" && swiftc -O -o t OwnMicPure.swift SpeechOwnerPure.swift main.swift 2>&1 | grep -v warning || true
"$TMP/t"
