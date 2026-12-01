#!/bin/bash
# Unit test of VoiceCore's mic recovery decisions (MicRecoveryPure.swift), compiled alone for
# macOS: a silent (all-zero) input climbs restart, rebuild, phone mic, give up, once per
# episode; sound or a press ends it; a muted input is reported, never repaired.
#   ios/scripts/test-micrecovery.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp "$IOS/native/App/App/MicRecoveryPure.swift" "$TMP/"
cat > "$TMP/main.swift" <<'SWIFT'
import Foundation

var fails = 0
var n = 0
func check(_ ok: Bool, _ what: String) { n += 1; print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }

// Run the ladder once a second from `from` to `to` (inclusive), all silent; the actions seen.
func run(_ l: inout SilentInputLadder, _ from: Int, _ to: Int, capturing: Bool = true, headset: Bool = true, muted: Bool = false) -> [(Int, SilentInputLadder.Action)] {
    var out: [(Int, SilentInputLadder.Action)] = []
    for t in from...to {
        let a = l.tick(Double(t), capturing: capturing, headsetInput: headset, muted: muted)
        if a != .none { out.append((t, a)) }
        // What NativeAudio does after a step: the input starts again.
        switch a { case .restart, .rebuild, .phoneMic: l.inputStarted(Double(t)); default: break }
    }
    return out
}
func kinds(_ a: [(Int, SilentInputLadder.Action)]) -> [String] {
    a.map { t, x in
        switch x {
        case .restart: return "restart@\(t)"
        case .rebuild: return "rebuild@\(t)"
        case .phoneMic: return "phone@\(t)"
        case .giveUp: return "giveup@\(t)"
        case .muted: return "muted@\(t)"
        case .recovered(let s, _): return "recovered(\(s))@\(t)"
        case .none: return "none"
        }
    }
}

// 1. A working mic: sound every second, nothing happens.
var l = SilentInputLadder(now: 0)
var acts: [String] = []
for t in 0...60 { l.sound(Double(t)); acts += kinds([(t, l.tick(Double(t), capturing: true, headsetInput: true, muted: false))]).filter { $0 != "none" } }
check(acts.isEmpty, "sound every second for 60 s: no action")

// 2. Silent from the start: grace 1.5 s, then 2.5 s: first restart at 4 s.
l = SilentInputLadder(now: 0)
var a = run(&l, 1, 60)
check(kinds(a) == ["restart@4", "rebuild@9", "phone@14", "giveup@19"], "dead headset mic: restart, rebuild, phone mic, give up, each once (\(kinds(a)))")
if case .restart(let ms) = a.first?.1 { check(ms == 2500, "restart says how long it was silent (\(ms) ms)") }
check(l.step == .gaveUp, "after giving up the ladder stays put (no loop)")
a = run(&l, 61, 300)
check(a.isEmpty, "4 more minutes of silence: nothing more (no rebuild loop)")

// 3. Not a headset (already the phone's mic): no phone-mic step.
l = SilentInputLadder(now: 0)
a = run(&l, 1, 40, headset: false)
check(kinds(a) == ["restart@4", "rebuild@9", "giveup@14"], "dead built-in mic: restart, rebuild, give up (\(kinds(a)))")

// 4. Sound comes back after the restart: recovered, no rebuild.
l = SilentInputLadder(now: 0)
a = run(&l, 1, 5)
l.sound(5.5)
let r = l.tick(6, capturing: true, headsetInput: true, muted: false)
if case .recovered(let s, let ms) = r { check(s == .restarted && ms == 4000, "sound after the restart: recovered after step restart (\(ms) ms of silence)") } else { check(false, "sound after the restart: recovered (\(r))") }
check(l.step == .none, "episode over")
a = run(&l, 7, 8)
check(kinds(a) == ["restart@8"], "zeros after the recovery (sound at 5.5 s) start a new episode only after a full 2.5 s (\(kinds(a)))")

// 5. A second episode within 60 s: no second rebuild (straight to the phone mic).
l = SilentInputLadder(now: 0)
_ = run(&l, 1, 10) // restart@4, rebuild@9
l.sound(10.5)
_ = l.tick(11, capturing: true, headsetInput: true, muted: false) // recovered
a = run(&l, 12, 40)
check(kinds(a) == ["restart@13", "phone@18", "giveup@23"], "second episode within a minute skips the rebuild (\(kinds(a)))")
// After the gap, a rebuild is allowed again.
l.reset(100)
a = run(&l, 101, 130)
check(kinds(a).contains("rebuild@109"), "an episode a minute later may rebuild again (\(kinds(a)))")

// 6. Not capturing (gate closed between turns): nothing, however long.
l = SilentInputLadder(now: 0)
a = run(&l, 1, 120, capturing: false)
check(a.isEmpty, "gate closed: silence is not judged")

// 7. Our own playback counts as sound (echo cancellation zeroes the mic).
l = SilentInputLadder(now: 0)
for t in 1...30 { l.sound(Double(t)); _ = l.tick(Double(t), capturing: true, headsetInput: true, muted: false) }
a = run(&l, 31, 33)
check(kinds(a) == ["restart@33"], "silence after a reply ends (at 30 s) counts from its end (\(kinds(a)))")

// 8. Muted by the user: reported once, never restarted, rebuilt or switched.
l = SilentInputLadder(now: 0)
a = run(&l, 1, 120, muted: true)
check(kinds(a) == ["muted@4"], "muted input: one report, no repair (\(kinds(a)))")
a = run(&l, 121, 140, muted: false)
check(kinds(a).first == "restart@121", "unmuted and still silent: the ladder starts (\(kinds(a)))")

// 9. A press resets an episode that gave up.
l = SilentInputLadder(now: 0)
_ = run(&l, 1, 25, headset: false)
check(l.step == .gaveUp, "gave up")
l.reset(200)
a = run(&l, 201, 205, headset: false)
check(kinds(a) == ["restart@204"], "a press tries again from the first step (\(kinds(a)))")

// 10. Short dropouts (under 2.5 s) never act.
l = SilentInputLadder(now: 0)
var acted = false
var t = 0.0
while t < 120 { if Int(t) % 2 == 0 { l.sound(t) }; if l.tick(t, capturing: true, headsetInput: true, muted: false) != .none { acted = true }; t += 0.5 }
check(!acted, "zeros for up to 1.5 s at a time: no action")

// 11. The page's request: acts only after the same 2.5 s of silence, and only once.
l = SilentInputLadder(now: 0)
check(l.pageAsked(3, headsetInput: true, muted: false) == .none, "page asks 3 s in (1.5 s past the grace): too early")
if case .restart = l.pageAsked(4.5, headsetInput: true, muted: false) { check(true, "page asks after 3 s of counted silence: restart now") } else { check(false, "page asks after 3 s: restart now") }
check(l.pageAsked(6, headsetInput: true, muted: false) == .none, "page asks again during the episode: nothing extra")
var lm = SilentInputLadder(now: 0)
check(lm.pageAsked(10, headsetInput: true, muted: true) == .none, "page asks while muted: nothing")

// 11b. Bluetooth hands-free (AirPods): exact zeros in plain quiet are normal, so 10 s first.
func runHFP(_ l: inout SilentInputLadder, _ from: Int, _ to: Int) -> [(Int, SilentInputLadder.Action)] {
    var out: [(Int, SilentInputLadder.Action)] = []
    for t in from...to {
        let a = l.tick(Double(t), capturing: true, headsetInput: true, muted: false, hfp: true)
        if a != .none { out.append((t, a)) }
        switch a { case .restart, .rebuild, .phoneMic: l.inputStarted(Double(t)); default: break }
    }
    return out
}
l = SilentInputLadder(now: 0)
a = runHFP(&l, 1, 11)
check(a.isEmpty, "HFP: 9.5 s of counted zeros (to 11 s): no restart (\(kinds(a)))")
a = runHFP(&l, 12, 12)
check(kinds(a) == ["restart@12"], "HFP: restart only after 10 s of zeros past the grace (\(kinds(a)))")
if case .restart(let ms) = a.first?.1 { check(ms == 10500, "HFP restart says 10.5 s of silence (\(ms) ms)") }
// The 22-restarts-an-hour pattern: zeros for 2 to 9 s between bits of sound, an hour long.
l = SilentInputLadder(now: 0)
var hfpActs = 0
var tt = 0.0
var gap = 2.0
while tt < 3600 {
    l.sound(tt)
    var q = tt + 0.5
    while q < tt + gap { if l.tick(q, capturing: true, headsetInput: true, muted: false, hfp: true) != .none { hfpActs += 1 }; q += 0.5 }
    tt += gap
    gap = gap >= 9 ? 2 : gap + 1
}
check(hfpActs == 0, "HFP: an hour of quiet runs of 2 to 9 s: 0 restarts (\(hfpActs))")
// The same pattern on the phone's own mic still acts at 2.5 s (unchanged).
l = SilentInputLadder(now: 0)
a = run(&l, 1, 4, headset: false)
check(kinds(a) == ["restart@4"], "built-in mic keeps the 2.5 s restart (\(kinds(a)))")
// A real dead headset mic (Nov 11: 10 to 15 s): still repaired, the ladder climbs as before.
l = SilentInputLadder(now: 0)
a = runHFP(&l, 1, 60)
check(kinds(a) == ["restart@12", "rebuild@17", "phone@22", "giveup@27"], "HFP dead for a minute: restart at 12 s, then the same ladder (\(kinds(a)))")
// The page's request on HFP waits for the same 10 s.
l = SilentInputLadder(now: 0)
check(l.pageAsked(6, headsetInput: true, muted: false, hfp: true) == .none, "HFP: page asks 4.5 s in: nothing")
if case .restart = l.pageAsked(11.5, headsetInput: true, muted: false, hfp: true) { check(true, "HFP: page asks after 10 s: restart") } else { check(false, "HFP: page asks after 10 s: restart") }
// Never a step while the capture is live with sound in the last second, even if the counters
// say otherwise (a clock that moved, a step already under way).
l = SilentInputLadder(now: 0)
l.zeroAfter = 0
l.grace = 0
l.sound(5.4)
check(l.tick(6, capturing: true, headsetInput: true, muted: false) == .none, "sound 0.6 s ago, capture live: no restart even with a zero threshold")
check(l.pageAsked(6, headsetInput: true, muted: false) == .none, "sound 0.6 s ago: the page's request does nothing either")
if case .restart = l.tick(6.5, capturing: true, headsetInput: true, muted: false) { check(true, "1.1 s after the sound: the step may come") } else { check(false, "1.1 s after the sound: the step may come") }

// 12. Interruption with no end.
typealias IC = InterruptionCheck
var f = IC.Facts(interrupted: true, appActive: true, wanted: true, otherAudio: true, inputAvailable: false, needInput: true)
check(IC.decide(.press, f) == .reactivate, "a press during an interruption with no end: take the audio back now (or say who has it)")
check(IC.decide(.poll, f) == .wait && IC.decide(.route, f) == .wait && IC.decide(.hintEnded, f) == .wait, "another app still plays: poll, route and hint wait")
f.otherAudio = false
check(IC.decide(.poll, f) == .wait, "other audio stopped but no mic on the route yet: wait")
f.inputAvailable = true
check(IC.decide(.poll, f) == .reactivate && IC.decide(.route, f) == .reactivate && IC.decide(.hintEnded, f) == .reactivate, "other audio stopped and a mic is there: take it back (poll, route, hint)")
f.needInput = false
f.inputAvailable = false
check(IC.decide(.poll, f) == .reactivate, "only playback wanted: no mic needed to resume")
f.wanted = false
check(IC.decide(.poll, f) == .wait && IC.decide(.route, f) == .wait, "nothing wanted: never take the audio from another app by itself")
check(IC.decide(.foreground, f) == .forget, "back in front with nothing wanted: forget the flag, the next start activates")
f.wanted = true
check(IC.decide(.foreground, f) == .reactivate, "back in front with the mic wanted: take it back")
f.appActive = false
check(IC.decide(.press, f) == .wait && IC.decide(.poll, f) == .wait && IC.decide(.foreground, f) == .wait, "app not active: wait (the hardware starts only in front)")
f.interrupted = false
check(IC.decide(.press, f) == .nothing, "not interrupted: nothing")

// 13. Every start answers in time, in the page's words.
check(StartLimit.seconds < 12, "a start answers before the page's own 12 s timeout (\(StartLimit.seconds) s)")
check(StartLimit.failure("interrupted").message.contains("interrupt") && StartLimit.failure("interrupted").code == "EINTERRUPTED", "interrupted: the page says another app or a call has the audio")
check(StartLimit.failure("input").message.contains("no microphone input"), "no input: the page says so")
check(StartLimit.failure("background").message.contains("background"), "background: the page says so")
check(StartLimit.failure("hung:captureStart").code == "EHUNG", "a stuck engine call: EHUNG")
check(StartLimit.failure("").message.contains("timed out"), "anything else: timed out")

// 14. Reply link telemetry (ReplyLinkMeter): one report per reply, never an action.
typealias RL = ReplyLinkMeter
let r12 = RL.Reply(token: 12, who: "page", turn: "672837e51e9b")
let r13 = RL.Reply(token: 13, who: "page", turn: "5d240f34456e")
func tk(_ now: Double, _ r: RL.Reply?, sounding: Bool = true, bufs: Int = 31, zero: Int = 0, out: String = "BluetoothHFP", muted: Bool = false) -> RL.Tick {
    RL.Tick(now: now, reply: r, sounding: sounding, bufs: bufs, zeroBufs: zero, hfp: true, output: out, muted: muted)
}
// The Nov 23 shape: a 22 s reply with the mic all zeros, then 10 s of zeros after it.
var m = RL()
var reps: [RL.Report] = []
for s in 0..<22 { if let x = m.tick(tk(Double(s), r12, zero: 31)) { reps.append(x) } }
for s in 22..<40 { if let x = m.tick(tk(Double(s), nil, sounding: false, zero: 31)) { reps.append(x) } }
check(reps.count == 1, "one reply, one report (\(reps.count))")
if let x = reps.first {
    check(x.cut == "" && x.speakSec == 22 && x.micSec == 22 && x.zeroSec == 22 && x.zeroRun == 22, "reply all zeros: 22 s sounding, 22 zero (\(x.fields))")
    check(x.afterSec == 10 && x.afterZeroSec == 10 && x.afterSoundSec == -1, "10 s watched after it, all zeros, no sound")
    check(x.zeroAll && x.afterDead, "both hypotheses flagged (logged only)")
    check((x.fields["zeroPct"] as? Int) == 100 && (x.fields["turn"] as? String) == "672837e51e9b", "zeroPct 100, the turn named")
}
// A heard-looking reply: some buffers carry sound, the mic answers 2 s after the end.
m = RL()
reps = []
for s in 0..<10 { if let x = m.tick(tk(Double(s), r12, zero: s % 3 == 0 ? 20 : 31)) { reps.append(x) } }
for s in 10..<21 { if let x = m.tick(tk(Double(s), nil, sounding: false, zero: s == 11 ? 25 : 31)) { reps.append(x) } }
if let x = reps.first {
    check(!x.zeroAll && x.zeroSec == 6 && x.zeroRun == 2, "sound in some seconds: not zeroAll, longest zero run 2 s (\(x.zeroSec), \(x.zeroRun))")
    check(x.afterSoundSec == 2 && !x.afterDead, "sound 2 s after the end: afterSoundSec 2, not dead")
    check((x.fields["zeroPct"] as? Int) == Int((Double(6 * 31 + 4 * 20) * 100 / 310).rounded()), "zeroPct counts buffers (\(x.fields["zeroPct"] ?? ""))")
} else { check(false, "heard-looking reply reported") }
// Paused seconds (held, not sounding) are not counted; no mic (bufs 0) is not zero.
m = RL()
reps = []
for s in 0..<4 { _ = m.tick(tk(Double(s), r12, zero: 31)) }
for s in 4..<8 { _ = m.tick(tk(Double(s), r12, sounding: false, zero: 31)) }
for s in 8..<10 { _ = m.tick(tk(Double(s), r12, bufs: 0)) }
for s in 10..<21 { if let x = m.tick(tk(Double(s), nil, sounding: false, bufs: 0)) { reps.append(x) } }
if let x = reps.first {
    check(x.speakSec == 6 && x.micSec == 4 && x.zeroSec == 4, "paused seconds skipped, no-buffer seconds not zero (\(x.speakSec)/\(x.micSec)/\(x.zeroSec))")
    check(x.afterMicSec == 0 && !x.afterDead, "no mic after it: not dead (nothing to judge)")
} else { check(false, "paused reply reported") }
// A new reply inside the watch: the first is reported at once, cut "next".
m = RL()
reps = []
for s in 0..<5 { _ = m.tick(tk(Double(s), r12)) }
for s in 5..<8 { _ = m.tick(tk(Double(s), nil, sounding: false)) }
if let x = m.tick(tk(8, r13)) { reps.append(x) }
check(reps.count == 1 && reps[0].cut == "next" && reps[0].afterSec == 3 && reps[0].reply == r12, "next reply cuts the watch (\(reps.map { $0.cut }))")
check(m.report?.reply == r13 && m.report?.speakSec == 1, "the next reply is measured from its first tick")
// Ticks stop (engine stopped): the next tick reports the old reply cut "gap", counts dropped.
m = RL()
for s in 0..<5 { _ = m.tick(tk(Double(s), r12, zero: 31)) }
let g = m.tick(tk(30, r13, zero: 31))
check(g?.cut == "gap" && g?.speakSec == 5, "a gap in ticks reports the reply so far, cut gap")
check(m.report?.reply == r13 && m.report?.speakSec == 0, "the gap tick's counts are dropped; the new reply starts fresh")
// A route change during the reply is counted and both outputs named; a muted mic is marked.
m = RL()
reps = []
for s in 0..<3 { _ = m.tick(tk(Double(s), r12)) }
for s in 3..<6 { _ = m.tick(tk(Double(s), r12, out: "Speaker", muted: s == 4)) }
for s in 6..<17 { if let x = m.tick(tk(Double(s), nil, sounding: false, out: "Speaker")) { reps.append(x) } }
if let x = reps.first {
    check(x.routeChanges == 1 && x.outputs == ["BluetoothHFP", "Speaker"] && x.muted, "route change counted, outputs named, muted marked (\(x.outputs))")
} else { check(false, "route-change reply reported") }
// No reply on the floor: nothing, ever.
m = RL()
var none = 0
for s in 0..<60 { if m.tick(tk(Double(s), nil, sounding: false, zero: 31)) != nil { none += 1 } }
check(none == 0 && m.report == nil, "no reply: no report")
// The session it played into: a snapshot at the first and last tick on the floor, the volume's
// range, and route notifications and interruptions counted only while it was on the floor.
func au(_ v: Double, out: String = "BluetoothHFP", name: String = "AirPods Pro", other: Bool = false) -> RL.Audio {
    RL.Audio(volume: v, out: out, outName: name, input: "BluetoothHFP", inName: name, rate: 24000, otherAudio: other, silenceHint: other)
}
m = RL()
reps = []
func tka(_ now: Double, _ r: RL.Reply?, _ a: RL.Audio?, routes: Int = 7, ints: Int = 2) -> RL.Tick {
    var t = tk(now, r, sounding: r != nil)
    t.audio = a; t.routeNotes = routes; t.interruptions = ints
    return t
}
_ = m.tick(tka(0, r12, au(0.4)))
_ = m.tick(tka(1, r12, au(0.25), routes: 8))
_ = m.tick(tka(2, r12, au(0.25, other: true), routes: 9, ints: 3))
_ = m.tick(tka(3, r12, au(0.5, out: "Speaker", name: "Speaker"), routes: 9, ints: 3))
for s in 4..<15 { if let x = m.tick(tka(Double(s), nil, au(0.1), routes: 20, ints: 5)) { reps.append(x) } }
if let x = reps.first {
    check(x.start == au(0.4) && x.end == au(0.5, out: "Speaker", name: "Speaker"), "start and end snapshots: first and last tick on the floor")
    check(x.volMin == 0.25 && x.volMax == 0.5, "volume range while on the floor, not after (\(x.volMin) to \(x.volMax))")
    check(x.routeNotes == 2 && x.interruptions == 1, "route notes and interruptions counted from the reply's start, not after it (\(x.routeNotes), \(x.interruptions))")
    let f = x.fields
    check((f["startVolume"] as? Double) == 0.4 && (f["startOutName"] as? String) == "AirPods Pro" && (f["startIn"] as? String) == "BluetoothHFP", "start fields logged (\(f["startVolume"] ?? ""))")
    check((f["endOut"] as? String) == "Speaker" && (f["endRate"] as? Int) == 24000 && (f["endOtherAudio"] as? Bool) == false, "end fields logged")
    check((f["volMin"] as? Double) == 0.25 && (f["routeNotes"] as? Int) == 2 && (f["interruptions"] as? Int) == 1, "range and counts logged")
    check(f["token"] as? Int == 12 && f["zeroPct"] != nil, "the existing fields stay")
} else { check(false, "session reply reported") }
// No snapshot read (audio nil): no start/end fields, volume range -1.
m = RL()
reps = []
for s in 0..<3 { _ = m.tick(tk(Double(s), r12)) }
for s in 3..<14 { if let x = m.tick(tk(Double(s), nil, sounding: false)) { reps.append(x) } }
if let x = reps.first {
    check(x.start == nil && x.end == nil && x.volMin == -1 && x.fields["startVolume"] == nil && (x.fields["volMax"] as? Double) == -1, "no snapshot: no start/end fields, volume -1")
} else { check(false, "snapshot-less reply reported") }

// System session lapse (a phone report): Push to Talk's session gone with no
// didDeactivate, the app in front waiting for an input that never comes.
func lapseAt(_ ticks: [(Double, Bool, Bool, Bool)]) -> [Double] { // (t, systemOwns, appActive, inputReady)
    var l = SystemSessionLapse()
    return ticks.compactMap { t, o, a, i in l.tick(t, systemOwns: o, appActive: a, inputReady: i) ? t : nil }
}
let wait = stride(from: 0.0, through: 3.0, by: 0.25).map { ($0, true, true, false) }
check(lapseAt(wait) == [2.0], "10:18:42: in front, system-owned, no input for 2 s of one input wait: take the session back once")
check(lapseAt(wait.map { ($0.0, false, true, false) }).isEmpty, "the app owns the session: its own wait, never a lapse")
check(lapseAt(wait.map { ($0.0, true, false, false) }).isEmpty, "in the background: the system's to give back, never a lapse")
check(lapseAt(wait.map { ($0.0, true, true, true) }).isEmpty, "the system's session has its input (the kept HFP session): nothing")
check(lapseAt([(0, true, true, false), (1, true, true, true), (1.5, true, true, false), (3, true, true, false), (3.5, true, true, false)]) == [3.5],
      "input back in between: the count starts again")
check(lapseAt([(0, true, true, false), (1.5, true, true, false), (10, true, true, false), (11, true, true, false), (12, true, true, false)]) == [12],
      "a look after a long gap belongs to a new wait: counted from there")
check(lapseAt(stride(from: 0.0, through: 6.0, by: 0.25).map { ($0, true, true, false) }) == [2.0, 4.25],
      "still none after taking it back (refused): asked again, never every tick")
check(SystemSessionLapse.reclaim(transmitting: false, systemOwns: true, appActive: true), "no transmission: the app takes it back")
check(!SystemSessionLapse.reclaim(transmitting: true, systemOwns: true, appActive: true), "a transmission's hand-over (no input for a moment): never")
check(!SystemSessionLapse.reclaim(transmitting: false, systemOwns: false, appActive: true), "a didDeactivate came meanwhile: nothing to take back")
check(!SystemSessionLapse.reclaim(transmitting: false, systemOwns: true, appActive: false), "gone to the background meanwhile: never")

print(fails == 0 ? "PASS \(n) checks" : "FAIL \(fails) of \(n)")
exit(fails == 0 ? 0 : 1)
SWIFT
cd "$TMP"
swiftc -O -o micrecovery MicRecoveryPure.swift main.swift
./micrecovery
