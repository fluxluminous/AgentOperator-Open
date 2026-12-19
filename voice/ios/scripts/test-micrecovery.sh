#!/bin/bash
# Unit test of VoiceCore's mic recovery decisions (MicRecoveryPure.swift), compiled alone for
# macOS: a silent (all-zero) input climbs restart, rebuild, then on the phone's own mic gives
# up; on a headset it is lost (cue once) and retried with a backoff, never the phone's mic
# (V-068); sound or a press ends an episode; a muted input is reported, never repaired; a
# headset that left the route lets the phone's mic record (HeadsetRoute); only the phone's
# application scene opens a page, an external display mirrors it (ScenePage).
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

// MARK: one page, on the phone only (an HDMI adapter's display mirrors the phone, L-312)
check(ScenePage.opensPage(role: "UIWindowSceneSessionRoleApplication"), "scene: the phone's application scene opens the page")
check(!ScenePage.opensPage(role: "UIWindowSceneSessionRoleExternalDisplayNonInteractive"), "scene: an external display gets no second page (mirrored)")
check(!ScenePage.opensPage(role: "UIWindowSceneSessionRoleExternalDisplay"), "scene: the older external display role gets no page either")
check(!ScenePage.opensPage(role: "CPTemplateApplicationSceneSessionRoleApplication") && !ScenePage.opensPage(role: ""), "scene: any other role gets no page")

// Run the ladder once a second from `from` to `to` (inclusive), all silent; the actions seen.
func run(_ l: inout SilentInputLadder, _ from: Int, _ to: Int, capturing: Bool = true, headset: Bool = true, muted: Bool = false,
         canRebuild: Bool = true) -> [(Int, SilentInputLadder.Action)] {
    var out: [(Int, SilentInputLadder.Action)] = []
    for t in from...to {
        let a = l.tick(Double(t), capturing: capturing, headsetInput: headset, muted: muted, canRebuild: canRebuild)
        if a != .none { out.append((t, a)) }
        // What NativeAudio does after a step: the input starts again.
        switch a { case .restart, .rebuild, .retry: l.inputStarted(Double(t)); default: break }
    }
    return out
}
func kinds(_ a: [(Int, SilentInputLadder.Action)]) -> [String] {
    a.map { t, x in
        switch x {
        case .restart: return "restart@\(t)"
        case .rebuild: return "rebuild@\(t)"
        case .lost(_, let cue): return (cue ? "lost+cue@" : "lost@") + "\(t)"
        case .retry(let n, let rb, _): return "retry\(n)\(rb ? "rebuild" : "")@\(t)"
        case .headsetGone: return "gone@\(t)"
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

// 2. Silent from the start: grace 1.5 s, then 2.5 s: first restart at 4 s. A headset is
// never given up for the phone's mic: lost (cue once), then the headset again with a backoff.
l = SilentInputLadder(now: 0)
var a = run(&l, 1, 60)
check(kinds(a) == ["restart@4", "rebuild@9", "lost+cue@14", "retry1@19", "retry2@29", "retry3@49"],
      "dead headset mic: restart, rebuild, lost with the cue, retries at 5, 10, 20 s (\(kinds(a)))")
check(!kinds(a).contains { $0.hasPrefix("phone") || $0.hasPrefix("giveup") }, "dead headset mic: never the phone's mic, never given up")
if case .restart(let ms) = a.first?.1 { check(ms == 2500, "restart says how long it was silent (\(ms) ms)") }
check(l.step == .lost && l.outage, "lost: the outage is open (frames held back)")
a = run(&l, 61, 200)
check(kinds(a) == ["retry4rebuild@79", "retry5@109", "retry6rebuild@139", "retry7@169", "retry8rebuild@199"],
      "then every 30 s, a rebuild at most once a minute (\(kinds(a)))")
check(kinds(a).filter { $0.hasPrefix("lost") }.isEmpty, "the cue is given once per outage, not per retry")
// In the background: no rebuild for a headset (a new engine's start can be refused there).
l = SilentInputLadder(now: 0)
a = run(&l, 1, 100, canRebuild: false)
check(kinds(a) == ["restart@4", "lost+cue@9", "retry1@14", "retry2@24", "retry3@44", "retry4@74"],
      "background: restart, lost, retries by restart only (\(kinds(a)))")
// The headset mic comes back (its own sound) during the retries: recovered, outage over.
l = SilentInputLadder(now: 0)
_ = run(&l, 1, 30) // ... lost@14, retry1@19, retry2@29
l.sound(30.4)
let rr = l.tick(31, capturing: true, headsetInput: true, muted: false)
if case .recovered(let s, _) = rr { check(s == .lost && !l.outage && l.step == .none, "headset mic sounds after a retry: recovered, the outage ends") } else { check(false, "headset mic sounds: recovered (\(rr))") }
// Our own playback during the outage is no proof of a live mic: no recovery, no retry while it plays.
l = SilentInputLadder(now: 0)
_ = run(&l, 1, 14) // lost@14
var playQuiet = true
for t in 15...25 { l.sound(Double(t), mic: false); if l.tick(Double(t), capturing: true, headsetInput: true, muted: false) != .none { playQuiet = false } }
check(playQuiet, "playback for 10 s during the outage: no false recovery, no retry over it")
check(l.step == .lost && l.outage, "after the playback: still lost")
a = run(&l, 26, 27)
check(kinds(a) == ["retry1@26"], "the retry waits for the playback to end (\(kinds(a)))")

// 3. Not a headset (already the phone's mic): no phone-mic step.
l = SilentInputLadder(now: 0)
a = run(&l, 1, 40, headset: false)
check(kinds(a) == ["restart@4", "rebuild@9", "giveup@14"], "dead built-in mic: restart, rebuild, give up (\(kinds(a)))")
check(l.step == .gaveUp && !l.outage, "after giving up the ladder stays put (no loop), no outage on the phone's mic")
a = run(&l, 41, 300, headset: false)
check(a.isEmpty, "4 more minutes of silence on the phone's mic: nothing more (no rebuild loop)")

// 4. Sound comes back after the restart: recovered, no rebuild.
l = SilentInputLadder(now: 0)
a = run(&l, 1, 5)
l.sound(5.5)
let r = l.tick(6, capturing: true, headsetInput: true, muted: false)
if case .recovered(let s, let ms) = r { check(s == .restarted && ms == 4000, "sound after the restart: recovered after step restart (\(ms) ms of silence)") } else { check(false, "sound after the restart: recovered (\(r))") }
check(l.step == .none, "episode over")
a = run(&l, 7, 8)
check(kinds(a) == ["restart@8"], "zeros after the recovery (sound at 5.5 s) start a new episode only after a full 2.5 s (\(kinds(a)))")

// 5. A second episode within 60 s: no second rebuild (straight to lost, never the phone mic).
l = SilentInputLadder(now: 0)
_ = run(&l, 1, 10) // restart@4, rebuild@9
l.sound(10.5)
_ = l.tick(11, capturing: true, headsetInput: true, muted: false) // recovered
a = run(&l, 12, 40)
check(kinds(a) == ["restart@13", "lost+cue@18", "retry1@23", "retry2@33"], "second episode within a minute skips the rebuild (\(kinds(a)))")
// After the gap, a rebuild is allowed again; the outage is still open: no second cue.
l.reset(100)
a = run(&l, 101, 130)
check(kinds(a).contains("rebuild@109") && kinds(a).contains("lost@114"), "an episode a minute later may rebuild again, lost without a second cue (\(kinds(a)))")

// 5b. A press during an outage: the headset again at once, not 10 s of recorded silence.
l = SilentInputLadder(now: 0)
_ = run(&l, 1, 20) // lost@14, retry1@19
let pr = l.press(40)
if case .retry(let n, let rb, let ms) = pr { check(n == 2 && !rb && ms == 38500, "press in an outage: retry 2 now, by restart (\(n), \(rb), \(ms) ms since it went silent)") } else { check(false, "press in an outage: retry now (\(pr))") }
check(l.step == .lost && l.outage, "the outage stays open across the press (frames held back until the mic sounds)")
l.inputStarted(40)
l.sound(41.2)
if case .recovered(.lost, _) = l.tick(42, capturing: true, headsetInput: true, muted: false) { check(!l.outage, "the headset mic sounds after the press's retry: recovered") } else { check(false, "the headset mic sounds after the press's retry: recovered") }
var lp = SilentInputLadder(now: 0)
check(lp.press(5) == .none, "a press with no outage: just a fresh try (nothing extra)")

// 5c. A silent headset is not a missing headset; a headset that leaves is.
l = SilentInputLadder(now: 0)
_ = run(&l, 1, 20) // lost@14, retry1@19
let gone = l.tick(21, capturing: true, headsetInput: false, muted: false)
check(gone == .headsetGone && !l.outage && l.step == .none, "headset gone mid-recording (case closed): the outage ends, the phone's mic may record")
a = run(&l, 22, 40, headset: false)
check(kinds(a) == ["restart@23", "giveup@28"], "then the phone's own mic is judged as the phone's mic (\(kinds(a)))")
l = SilentInputLadder(now: 0)
a = run(&l, 1, 3, headset: false)
check(a.isEmpty, "no headset at all and no outage: nothing to end (\(kinds(a)))")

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
        switch a { case .restart, .rebuild, .retry: l.inputStarted(Double(t)); default: break }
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
check(kinds(a) == ["restart@12", "rebuild@17", "lost+cue@22", "retry1@27", "retry2@37", "retry3@57"], "HFP dead for a minute: restart at 12 s, then the same ladder (\(kinds(a)))")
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

// 11c. Which mic may record (HeadsetRoute, V-068): a silent headset is not a missing one.
typealias HP = HeadsetRoute.Port
let podsOut = HP(type: "BluetoothA2DPOutput", uid: "AC:3C:0B:11:22:33-tacl", name: "Flex’s AirPods Prooo")
let podsHFPOut = HP(type: "BluetoothHFP", uid: "AC:3C:0B:11:22:33-tsco", name: "Flex’s AirPods Prooo")
let podsMic = HP(type: "BluetoothHFP", uid: "AC:3C:0B:11:22:33-tsco", name: "Flex’s AirPods Prooo")
let phoneMic = HP(type: "MicrophoneBuiltIn", uid: "Built-In Microphone", name: "iPhone Microphone")
let speaker = HP(type: "Speaker", uid: "Speaker", name: "Speaker")
let speakerA2DP = HP(type: "BluetoothA2DPOutput", uid: "00:11:22:33:44:55-tacl", name: "Kitchen speaker")
var hr = HeadsetRoute()
check(hr.choose(outputs: [podsHFPOut], current: [podsMic], available: [phoneMic, podsMic], hfpAllowed: true) == .headset,
      "AirPods in call mode, their mic the input: keep it (silence is the ladder's, never the phone's mic)")
check(hr.choose(outputs: [speaker], current: [phoneMic], available: [phoneMic], hfpAllowed: true) == .phone,
      "no headset at all: the phone's mic is right")
check(hr.choose(outputs: [podsOut], current: [phoneMic], available: [phoneMic, podsMic], hfpAllowed: true) == .select(uid: podsMic.uid),
      "AirPods playing, their mic offered, the input on the phone's mic (the 5:05 PM case): select the AirPods mic")
check(hr.choose(outputs: [podsOut], current: [phoneMic], available: [phoneMic], hfpAllowed: true) == .wait,
      "AirPods playing, known to have a mic, none offered now: wait, never the phone's mic")
check(hr.choose(outputs: [speaker], current: [phoneMic], available: [phoneMic, podsMic], hfpAllowed: true) == .phone,
      "AirPods connected but out of the ears (sound on the phone): the phone's mic is right")
check(hr.choose(outputs: [speaker], current: [phoneMic], available: [phoneMic], hfpAllowed: true) == .phone,
      "case closed (no AirPods on the route at all): the phone's mic")
var hr2 = HeadsetRoute()
check(hr2.choose(outputs: [speakerA2DP], current: [phoneMic], available: [phoneMic], hfpAllowed: true) == .phone,
      "a Bluetooth speaker that never offered a mic: the phone's mic is the only one")
check(hr2.choose(outputs: [podsOut], current: [phoneMic], available: [phoneMic], hfpAllowed: true) == .phone,
      "AirPods never seen with a mic since launch: the phone's mic (nothing to wait for)")
_ = hr2.choose(outputs: [podsHFPOut], current: [podsMic], available: [phoneMic, podsMic], hfpAllowed: true)
check(hr2.choose(outputs: [podsOut], current: [phoneMic], available: [phoneMic], hfpAllowed: true) == .wait,
      "once seen with a mic, an A2DP-only moment waits for it")
check(hr2.choose(outputs: [podsOut], current: [phoneMic], available: [phoneMic, podsMic], hfpAllowed: false) == .phone,
      "a session that does not let the hands-free mic in (old music modes): left as it is")
check(hr2.choose(outputs: [podsOut], current: [], available: [phoneMic, podsMic], hfpAllowed: true) == .select(uid: podsMic.uid),
      "no input yet with the AirPods playing: select their mic")
check(HeadsetRoute.sameDevice(podsOut, HP(type: "BluetoothHFP", uid: "AC:3C:0B:11:22:33-tsco", name: "")), "same device by Bluetooth address (A2DP -tacl, hands-free -tsco)")
check(HeadsetRoute.sameDevice(HP(type: "BluetoothA2DPOutput", uid: "x", name: "Pods"), HP(type: "BluetoothHFP", uid: "y", name: "Pods")), "same device by port name")
check(!HeadsetRoute.sameDevice(podsOut, speakerA2DP), "another device is not the same")
check(HeadsetRoute.Choice.wait.headsetPresent && HeadsetRoute.Choice.select(uid: "u").headsetPresent && HeadsetRoute.Choice.headset.headsetPresent && !HeadsetRoute.Choice.phone.headsetPresent,
      "wait, select and headset are a headset on the route (the ladder never offers the phone's mic); phone is not")

// 11d. A recording asked for while the headset mic is not known to work: held until it
// sounds, or failed with the existing start failure, before StartLimit answers.
check(HeadsetWait.hold(outage: true, choice: .headset), "outage open, headset mic the input: hold the start until it sounds")
check(!HeadsetWait.hold(outage: false, choice: .headset), "a working headset: answered at once (no delay added)")
check(HeadsetWait.hold(outage: false, choice: .wait) && HeadsetWait.hold(outage: false, choice: .select(uid: "u")), "headset in use, input on the phone's mic: hold")
check(!HeadsetWait.hold(outage: true, choice: .phone), "no headset: the phone's mic records at once")
check(HeadsetWait.seconds < StartLimit.seconds, "the headset wait fails the start before StartLimit's \(StartLimit.seconds) s")
check(HeadsetWait.failure.code == "ENOINPUT" && HeadsetWait.failure.message.contains("no microphone input"), "and in the page's existing words (no microphone input available)")

// 11e. The engine gone with the mic still wanted: tried again on a backoff (the 163 s case).
check((0..<7).map { MicRetry.delay($0) } == [2, 5, 10, 20, 30, 30, 30], "mic retry backoff: 2, 5, 10, 20, then every 30 s")
check((0..<MicRetry.maxTries).map { MicRetry.delay($0) }.reduce(0, +) <= 600, "mic retries stop within 10 minutes (no endless background builds)")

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

// System session lapse (2026-11-23 10:18 AM): Push to Talk's session gone with no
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
