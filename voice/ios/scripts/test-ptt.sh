#!/bin/bash
# Unit test of the pure parts of PushToTalkLink.swift (lock screen talk button): the delivery
# policy (page first, else the app sends it), the on-disk store and the WAV writer (including
# repair after a crash mid-recording). The app has no XCTest target, so the part after the
# "BEGIN PTTPure" marker is compiled on its own with a small test main for macOS.
#   ios/scripts/test-ptt.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
{
    sed -n '/^\/\/ BEGIN PTTPure/,$p' "$IOS/native/App/App/PushToTalkLink.swift"
    cat <<'SWIFT'
var fails = 0
func check(_ ok: Bool, _ what: String) { print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }
func next(_ state: String, offered: Double? = nil, sentAt: Double? = nil, nextTry: Double? = nil, inflight: Bool = false,
          page: Bool = false, now: Double = 100_000, created: Double = 90_000, claimedAt: Double? = nil) -> PTTAction {
    PTTPolicy.next(state: state, created: created, offeredAt: offered, sentAt: sentAt, nextTry: nextTry, inflight: inflight,
                   pageAlive: page, now: now, graceMs: 2500, claimedAt: claimedAt)
}

// Lock screen talk without a switch (2026-11-12)
check(LockTalkWant.wanted(pathOn: true, userLeft: false, legacySwitch: false, buttons: 1), "a button saved: wanted, no switch")
check(!LockTalkWant.wanted(pathOn: true, userLeft: false, legacySwitch: false, buttons: 0), "no button, old switch off: not wanted")
check(LockTalkWant.wanted(pathOn: true, userLeft: false, legacySwitch: true, buttons: 0), "the old switch was on: still wanted")
check(!LockTalkWant.wanted(pathOn: false, userLeft: false, legacySwitch: true, buttons: 2), "kill flag off: never")
check(!LockTalkWant.wanted(pathOn: true, userLeft: true, legacySwitch: false, buttons: 1), "he left from the system UI: his no stands")
check(LockTalkWant.shouldJoin(wanted: true, joined: false, joining: false, appActive: true), "wanted, in front: join now")
check(!LockTalkWant.shouldJoin(wanted: true, joined: false, joining: false, appActive: false), "locked: no join (iOS joins only in front)")
check(!LockTalkWant.shouldJoin(wanted: true, joined: true, joining: false, appActive: true), "joined: nothing")
check(!LockTalkWant.shouldJoin(wanted: true, joined: false, joining: true, appActive: true), "joining (or refused): no second join")

// One stable route (2026-11-12): the agent kept as the speaker so the session never goes idle
check(PTTHold.keep(seconds: 600, joined: true, lastUseMs: 0, nowMs: 599_000), "hold: a transmission 599 s ago, still kept")
check(!PTTHold.keep(seconds: 600, joined: true, lastUseMs: 0, nowMs: 600_000), "hold: nothing for 600 s, let go")
check(!PTTHold.keep(seconds: 0, joined: true, lastUseMs: 0, nowMs: 1), "hold off (0): never kept, the old behaviour")
check(!PTTHold.keep(seconds: 600, joined: false, lastUseMs: 0, nowMs: 1), "channel left: nothing to keep")
check(PTTHold.remainingMs(seconds: 600, lastUseMs: 1000, nowMs: 101_000) == 500_000, "hold: the timer runs to the last use plus 600 s")
check(PTTHold.remainingMs(seconds: 600, lastUseMs: 0, nowMs: 700_000) == 0 && PTTHold.remainingMs(seconds: 0, lastUseMs: 0, nowMs: 1) == 0,
      "hold: over, or off: no timer")
check(PTTHold.fullDuplex(seconds: 600) && !PTTHold.fullDuplex(seconds: 0), "hold on: full duplex (a press while the agent is the speaker); off: half duplex as before")
check(PTTHold.ready(seconds: 600, fullDuplex: true, blocked: false), "hold ready: on and iOS confirmed full duplex")
check(!PTTHold.ready(seconds: 600, fullDuplex: false, blocked: false), "full duplex not confirmed: no hold (a press would be refused while the agent is the speaker)")
check(!PTTHold.ready(seconds: 600, fullDuplex: true, blocked: true) && !PTTHold.ready(seconds: 0, fullDuplex: true, blocked: false),
      "a press was refused under the hold, or it is off: no hold")
check(PTTHold.clamp(-5) == 0 && PTTHold.clamp(99_999) == 3600 && PTTHold.clamp(.nan) == 600 && PTTHold.clamp(120) == 120, "hold seconds: 0 to 3600")
// A press under the kept speaker (2026-11-12 17:30 to 17:33: 5 of 5 silent, input muted by iOS)
check(PTTPress.yieldFirst(holding: true, replySpeaker: false), "agent kept as the speaker: the press clears it before asking to transmit")
check(PTTPress.yieldFirst(holding: false, replySpeaker: true), "a reply is the speaker: cleared first too")
check(!PTTPress.yieldFirst(holding: false, replySpeaker: false), "nobody is the speaker: begin at once, as the first press of the run")
check(!PTTPress.captureWithoutActivation(sinceBeginMs: 1600, sessionLive: true, activated: false, deactivated: false),
      "1.6 s after the begin, no activation yet (the 17:28:58 press took 1.58 s): keep waiting, never record before the hand-over")
check(PTTPress.captureWithoutActivation(sinceBeginMs: 2500, sessionLive: true, activated: false, deactivated: false),
      "2.5 s, session active all along, nothing from iOS: Apple's full duplex case, record")
check(!PTTPress.captureWithoutActivation(sinceBeginMs: 4000, sessionLive: true, activated: false, deactivated: true),
      "the last one's late deactivation came: wait for this one's activation")
check(!PTTPress.captureWithoutActivation(sinceBeginMs: 4000, sessionLive: false, activated: false, deactivated: true), "session inactive: wait")
check(!PTTPress.captureWithoutActivation(sinceBeginMs: 4000, sessionLive: true, activated: true, deactivated: false), "activated: didActivate already started it")
check(PTTPress.restart(sinceCaptureMs: 1500, sound: false, inputMuted: true, hfp: true, restarted: false),
      "17:32:36: AirPods, input muted by iOS, 1.5 s of digital silence: restart the transmission in the same press")
check(!PTTPress.restart(sinceCaptureMs: 1000, sound: false, inputMuted: true, hfp: true, restarted: false), "1 s of silence: not yet")
check(!PTTPress.restart(sinceCaptureMs: 2000, sound: false, inputMuted: false, hfp: true, restarted: false),
      "AirPods not muted, 2 s of exact zeros: a pause in a quiet room, not yet")
check(PTTPress.restart(sinceCaptureMs: 3000, sound: false, inputMuted: false, hfp: true, restarted: false), "AirPods, 3 s of zeros: dead, restart")
check(PTTPress.restart(sinceCaptureMs: 1500, sound: false, inputMuted: false, hfp: false, restarted: false), "the phone's mic, 1.5 s of zeros: dead")
check(!PTTPress.restart(sinceCaptureMs: 5000, sound: true, inputMuted: true, hfp: true, restarted: false), "any sound: alive, never restarted")
check(!PTTPress.restart(sinceCaptureMs: 5000, sound: false, inputMuted: true, hfp: true, restarted: true), "restarted once already: no loop")
check(PTTPress.lastCheckMs == 3000, "the dead check stops 3 s into a capture")
check(PTTHold.staleDeactivation(capturing: false), "12:40:31: the last transmission's late deactivation does not end a press that has not recorded yet")
check(!PTTHold.staleDeactivation(capturing: true), "a deactivation while recording is real: the transmission ends")
// 10:17:24 AM 2026-11-23: the capture began without an activation at 2.54 s and iOS's hand-over
// (deactivate, then activate 3 ms later) came 29 ms after: it waits for the activation.
check(PTTHold.handOverDeactivation(capturing: true, activated: false, sinceCaptureMs: 29), "10:17:24: a hand-over 29 ms after a start without activation: wait for the activation")
check(!PTTHold.handOverDeactivation(capturing: true, activated: false, sinceCaptureMs: 4000), "seconds into a recording: real, the transmission ends")
check(!PTTHold.handOverDeactivation(capturing: true, activated: true, sinceCaptureMs: 29), "after iOS's own activation: real, the transmission ends")
check(!PTTHold.handOverDeactivation(capturing: false, activated: false, sinceCaptureMs: -1), "not recording yet: the stale rule's case, not this one")
check(PTTPress.handOverWaitMs > 1000 && PTTPress.handOverWaitMs <= 3000, "an activation that does not follow ends the press within 3 s (the fail cue)")
check(PTTHold.inUse(transmitting: false, replySpeaker: false, coreRunning: true), "the app's own mic runs on the kept session: the hold goes on")
check(PTTHold.inUse(transmitting: true, replySpeaker: false, coreRunning: false) && PTTHold.inUse(transmitting: false, replySpeaker: true, coreRunning: false)
      && !PTTHold.inUse(transmitting: false, replySpeaker: false, coreRunning: false), "in use: he transmits, or a reply plays; else the clock runs")
check(PTTHold.routeReason(2) == "device gone" && PTTHold.routeReason(3) == "category change" && PTTHold.routeReason(4) == "override"
      && PTTHold.routeReason(42) == "42", "route change reasons by name")

// Policy
check(next("recorded", page: true) == .offerPage, "page alive: it gets the recording first")
check(next("recorded", offered: 99_000, page: true) == .wait(1500), "offered: wait out the grace")
check(next("recorded", offered: 97_000, page: true) == .sendNative, "grace over: the app sends it")
check(next("recorded", page: false) == .sendNative, "page frozen or gone: the app sends it at once")
check(next("recorded", offered: 1, page: true) == .sendNative, "page declined (another session open): app sends now")
check(next("recorded", nextTry: 105_000) == .wait(5000), "after a failed try: wait for the backoff")
check(next("recorded", inflight: true) == PTTAction.none, "in flight: nothing")
check(next("transcribed") == .sendNative, "words known, not sent: send (no new transcription)")
check(next("uploading") == .sendNative && next("sending") == .sendNative, "stale in-flight states after a relaunch are retried")
check(next("claimed", page: true) == PTTAction.none, "claimed, the page in front: the page owns it")
check(next("claimed", page: true, now: 8 * 24 * 3600 * 1000, created: 0) == PTTAction.none, "claimed by a live page: never expired from under it")
check(next("claimed", now: 100_000, claimedAt: 40_000) == .wait(60_000), "claimed, page frozen: wait out the rescue time (120 s)")
check(next("claimed", now: 200_000, claimedAt: 40_000) == .sendNative, "claimed 160 s ago, page frozen or killed: sent from here (same id)")
check(next("claimed", now: 8 * 24 * 3600 * 1000, created: 0) == .sendNative, "an old claim is sent, never expired with his words")
check(next("claimed", inflight: true, now: 200_000, claimedAt: 0) == PTTAction.none, "claimed, already being sent: nothing")
check(next("sent", sentAt: 99_000) == PTTAction.none, "sent: kept for the page to show")
check(next("sent", sentAt: 0, now: 49 * 3600 * 1000) == .expire, "sent and never shown: forgotten after 48 h")
check(next("failed") == PTTAction.none, "failed: kept (audio too) for the page")
check(next("recording") == PTTAction.none, "recording: nothing yet")
check(PTTPolicy.backoffMs(1) == 2000 && PTTPolicy.backoffMs(3) == 15000 && PTTPolicy.backoffMs(99) == 60000, "backoff 2 s to 60 s")

// WAV writer
let dir = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("ptt-test-\(getpid())")
try? FileManager.default.removeItem(at: dir)
let store = PTTStore(dir: dir)
let url = store.wavURL("u1")
let w = try! WavWriter(url: url, sampleRate: 16000)
var pcm = [Int16](repeating: 0, count: 16000)
for i in 0..<pcm.count { pcm[i] = Int16((i % 200) * 100) }
w.append(pcm.withUnsafeBufferPointer { Data(buffer: $0) })
w.close()
let wav = try! Data(contentsOf: url)
func u32(_ d: Data, _ o: Int) -> Int { Int(d[o]) | Int(d[o + 1]) << 8 | Int(d[o + 2]) << 16 | Int(d[o + 3]) << 24 }
check(wav.count == 44 + 32000 && String(data: wav[0..<4], encoding: .ascii) == "RIFF" && u32(wav, 40) == 32000 && u32(wav, 4) == 36 + 32000 && u32(wav, 24) == 16000,
      "header: RIFF, 16 kHz, data size")
check(wav.subdata(in: 44..<46) == Data([0, 0]) && wav.subdata(in: 46..<48) == Data([100, 0]), "samples little endian, in order")

// A recording cut off by a crash (header still says 0 bytes): repaired at the next launch.
let u2 = store.wavURL("u2")
let w2 = try! WavWriter(url: u2, sampleRate: 16000)
w2.append(Data(count: 16000)) // 0.5 s, never closed
var it = PTTItem(uid: "u2", sid: "s1", name: "Operator", created: 1, ms: 0, source: "system", state: "recording")
store.save(it)
var short = PTTItem(uid: "u3", sid: "s1", name: "Operator", created: 2, ms: 0, source: "system", state: "recording")
store.save(short)
FileManager.default.createFile(atPath: store.wavURL("u3").path, contents: WavWriter.header(dataBytes: 0, rate: 16000) + Data(count: 100))
var up = PTTItem(uid: "u4", sid: "s1", name: "Operator", created: 3, ms: 900, source: "app", state: "uploading")
store.save(up)
var snd = PTTItem(uid: "u5", sid: "s1", name: "Operator", created: 4, ms: 900, source: "app", state: "sending")
snd.text = "hello"
store.save(snd)
store.recoverInterrupted()
it = store.load("u2")!
check(it.state == "stale" && it.ms == 500 && it.staleWhy == "the app stopped while it recorded",
      "killed mid-recording (1:57 AM 2026-11-19: 13 min left open, sent at the relaunch as one message): repaired to 500 ms, kept as stale, never sent (\(it.state) \(it.ms))")
check(PTTPolicy.next(state: "stale", created: 90_000, offeredAt: nil, sentAt: nil, nextTry: nil, inflight: false, pageAlive: true, now: 100_000, graceMs: 2500) == .none
      && PTTPolicy.next(state: "stale", created: 90_000, offeredAt: nil, sentAt: nil, nextTry: nil, inflight: false, pageAlive: false, now: 100_000, graceMs: 2500) == .none,
      "stale: never offered to the page as a recording, never sent from here")
check(PTTPolicy.next(state: "stale", created: 0, offeredAt: nil, sentAt: nil, nextTry: nil, inflight: false, pageAlive: false,
                     now: PTTPolicy.claimedKeepMs + 1, graceMs: 2500) == .expire, "stale: forgotten after 7 days")
// No microphone stays open (1:44 to 1:57 AM 2026-11-19)
check(PTTPress.openCheck(ageMs: 10_000, unheldMs: nil) == nil, "open check: held (or not known), 10 s: goes on")
check(PTTPress.openCheck(ageMs: 10_000, unheldMs: 1900) == nil, "open check: no button held for 1.9 s: grace (a release on its way)")
check(PTTPress.openCheck(ageMs: 10_000, unheldMs: 2000) == "unheld", "open check: no button held for 2 s: ended, kept unsent")
check(PTTPress.openCheck(ageMs: 300_000, unheldMs: nil) == nil, "open check: held 5 minutes: goes on (2026-12-10: hold as long as he likes)")
check(PTTPress.openCheck(ageMs: 1_799_000, unheldMs: nil) == nil, "open check: held 29 min 59 s: goes on")
check(PTTPress.openCheck(ageMs: 1_800_000, unheldMs: nil) == "cap", "open check: 30 minutes in all: ended (the stuck button's cap)")
check(PTTPress.sttTimeout(0) == 25 && PTTPress.sttTimeout(57_600_000) == 25 + 450, "upload timeout: 25 s, plus 1 s per 4 s of audio (30 min: 475 s)")
check(PTTPress.openCheck(ageMs: 777_890, unheldMs: 770_000) == "unheld", "1:44:04 to 1:57:05 AM: the never-ended transmission would have ended 2 s after it began")
let rw = try! Data(contentsOf: u2)
check(u32(rw, 40) == 16000, "repaired header size")
check(store.load("u3") == nil && !FileManager.default.fileExists(atPath: store.wavURL("u3").path), "a cut recording under 0.25 s is dropped")
check(store.load("u4")?.state == "recorded" && store.load("u5")?.state == "transcribed" && store.load("u5")?.text == "hello",
      "in-flight states go back to recorded / transcribed")
check(store.all().map { $0.uid } == ["u2", "u4", "u5"], "all(): oldest first")
store.deleteWav("u2")
check(store.load("u2") != nil && !FileManager.default.fileExists(atPath: u2.path), "deleteWav keeps the record")
store.delete("u2")
check(store.load("u2") == nil, "delete")
// The Action button's spoken name: the muted start is zeros, the rest untouched (first phone test 2026-11-11).
func pcm(_ v: Int16, _ n: Int) -> Data { var d = Data(); for _ in 0..<n { var x = v.littleEndian; d.append(Data(bytes: &x, count: 2)) }; return d }
func vals(_ d: Data) -> [Int16] { d.withUnsafeBytes { Array($0.bindMemory(to: Int16.self)) } }
var (mc, mn) = PTTMute.apply(pcm(900, 480), written: 0, until: 13600)
check(mn == 480 && vals(mc).allSatisfy { $0 == 0 }, "muted start: a whole chunk inside the window is silence")
(mc, mn) = PTTMute.apply(pcm(900, 480), written: 13440, until: 13600)
check(mn == 160 && vals(mc).prefix(160).allSatisfy { $0 == 0 } && vals(mc).dropFirst(160).allSatisfy { $0 == 900 }, "the chunk across the edge: 160 zeros, then his voice untouched")
(mc, mn) = PTTMute.apply(pcm(900, 480), written: 13600, until: 13600)
check(mn == 0 && vals(mc).allSatisfy { $0 == 900 }, "after the window: untouched")
(mc, mn) = PTTMute.apply(pcm(900, 480), written: 0, until: 0)
check(mn == 0 && mc == pcm(900, 480), "no mute (headphones): untouched from the first sample")
try? FileManager.default.removeItem(at: dir)
// The listening cue waits for the hand-over, the microphone and a settled route (build 10, 12)
check(PTTCueGate.expectedOutput(atPress: "BluetoothA2DPOutput") == "BluetoothHFP" && PTTCueGate.expectedOutput(atPress: "BluetoothHFP") == nil
      && PTTCueGate.expectedOutput(atPress: "Speaker") == nil && PTTCueGate.expectedOutput(atPress: "CarAudio") == nil,
      "cue: a headset on music is expected to move to the call profile; anything else stays")
var g = PTTCueGate(pressAt: 0, output: "BluetoothHFP")
check(g.step(now: 0) == .wait(4000) && g.step(now: 1000) == .wait(3000), "cue: no session yet: wait (never at the down, where the yield swallowed it)")
g.mic(at: 500)
check(g.micAt == nil, "cue: a sample before the activation does not count")
// 10:51:56 PM driving (build 10), AirPods Pro, A2DP at the press: activation +347, capture +762,
// iOS held the mic until +1380; build 10 played at +850, inside that window, and was not heard
g = PTTCueGate(pressAt: 0, output: "BluetoothA2DPOutput")
g.route(at: 344, output: "BluetoothHFP"); g.active(at: 347); g.route(at: 358, output: "BluetoothHFP")
check(g.step(now: 850) == .wait(50), "cue: route settled but iOS still holds the microphone: wait (build 10 played here)")
check(g.step(now: 1300) == .wait(50), "cue: still digital silence at +950 after the activation: keep looking every 50 ms")
g.mic(at: 1380)
check(g.micAt == 1380 && g.step(now: 1380) == .wait(50) && g.step(now: 1480) == .play("live"),
      "cue: iOS lets go of the input, steady 100 ms, route quiet: play (+1133 after the activation)")
// 10:55:00 PM (build 11): route changes at +1802 under a VoiceCore restart, mic back at +2118
g = PTTCueGate(pressAt: 0, output: "BluetoothHFP"); g.active(at: 1264); g.route(at: 1802, output: "BluetoothHFP")
g.mic(at: 1950)
check(g.step(now: 1950) == .wait(50) && g.step(now: 2050) == .wait(2) && g.step(now: 2052) == .play("live"),
      "cue: the mic is live but the route just changed: 250 ms quiet first")
// A2DP at the press, mic live, HFP not yet in place
g = PTTCueGate(pressAt: 0, output: "BluetoothA2DPOutput"); g.active(at: 900); g.mic(at: 1000)
check(g.step(now: 1000) == .wait(50), "cue: mic live, the switch to HFP still to come: wait")
g.route(at: 1100, output: "BluetoothHFP")
check(g.step(now: 1300) == .wait(50) && g.step(now: 1350) == .play("live"), "cue: HFP in place and quiet 250 ms: play")
// The microphone never comes back (iOS's stuck silent state): the cap
g = PTTCueGate(pressAt: 0, output: "BluetoothHFP"); g.active(at: 1000)
check(g.step(now: 2480) == .wait(20) && g.step(now: 2500) == .play("cap"), "cue: no real sample in 1.5 s: played at the cap, never silent")
g = PTTCueGate(pressAt: 0, output: "BluetoothHFP"); g.active(at: 1000); g.mic(at: 1100)
for t in stride(from: 1100.0, through: 2400, by: 100) { g.route(at: t, output: "BluetoothHFP") }
check(g.step(now: 2500) == .play("cap"), "cue: a route that keeps changing: the cap still plays it")
g = PTTCueGate(pressAt: 0, output: "Speaker"); g.active(at: 900); g.mic(at: 1000)
check(g.step(now: 1150) == .play("live"), "cue: the phone's speaker, mic live, no switch: 250 ms after the activation")
g = PTTCueGate(pressAt: 0, output: "Speaker")
check(g.step(now: 3999) == .wait(1) && g.step(now: 4000) == .wait(50) && g.step(now: 60_000) == .wait(50),
      "cue: nothing records this press (1:44 to 1:48 AM 2026-11-19, build 15 bloomed 'no session' at 4.2 s with no transmission): no mic-open sound, ever")
// Sixteenth build: the press's capture going live counts as the activation (no didActivate in
// the full duplex case; 1:44:07 AM ptt-capture-noactivation, capture "frames", AirPods HFP)
g = PTTCueGate(pressAt: 0, output: "BluetoothHFP")
g.live(at: 2632)
check(g.activeAt == 2632 && g.activeHow == "capture", "cue: no activation callback, but the recording is live (VoiceCore's frames): active from there")
g.input(muted: false, at: 2632)
check(g.step(now: 2700) == .wait(32) && g.step(now: 2832) == .wait(50) && g.step(now: 2882) == .play("live"),
      "cue: frames flowing, input unmuted 100 ms, HFP route quiet 250 ms: the bloop at +250 ms, not at the 4.2 s fallback")
g = PTTCueGate(pressAt: 0, output: "BluetoothHFP"); g.active(at: 1400, how: "activation"); g.live(at: 1500)
check(g.activeAt == 1400 && g.activeHow == "activation", "cue: whichever comes first counts (here didActivate)")
g = PTTCueGate(pressAt: 0, output: "BluetoothHFP"); g.live(at: 2600); g.input(muted: false, at: 2600); g.end()
check(g.step(now: 3000) == .drop, "cue: a quick release before it: dropped, no stray sound")
// The listening tone (sixteenth build): starts only for a live, held press; never after the release
check(PTTTone.step(capturing: true, stopAsked: false, playing: false, unmutedForMs: 100) == .start, "tone: recording, input unmuted 100 ms: start")
check(PTTTone.step(capturing: true, stopAsked: false, playing: false, unmutedForMs: 40) == .wait, "tone: unmuted only 40 ms: wait")
check(PTTTone.step(capturing: true, stopAsked: false, playing: false, unmutedForMs: nil) == .wait, "tone: iOS still holds the input: wait")
check(PTTTone.step(capturing: false, stopAsked: false, playing: false, unmutedForMs: 500) == .wait, "tone: not recording yet: wait")
check(PTTTone.step(capturing: true, stopAsked: true, playing: false, unmutedForMs: 500) == .never,
      "tone: released (or cancelled, or restarted) before the mic was live: never starts, no stray sound")
check(PTTTone.step(capturing: false, stopAsked: true, playing: false, unmutedForMs: nil) == .never, "tone: a quick release before any capture: never")
check(PTTTone.step(capturing: true, stopAsked: false, playing: true, unmutedForMs: 500) == .never, "tone: already playing: no second one")
check(PTTTone.levelDb(peak: 0.0063, gain: 1) == -44 && PTTTone.levelDb(peak: 0.0063, gain: 0.5) == -50 && PTTTone.levelDb(peak: 0, gain: 1) == -120,
      "tone: level as the page's pad (-44 dBFS peak times the sound volume)")
check(PTTTone.fadeS == 1 && PTTTone.fadeSteps >= 10, "tone: the page's 1 s fade-in")
// lockListenGainDb (sixteenth build): a plain gain on the tone's samples, 0 to 30 dB, peak at most -12 dBFS
check(PTTTone.gainFactor(db: 0, peak: 0.0063) == 1, "tone gain: 0 dB is the in-app level (factor 1)")
check(abs(PTTTone.gainFactor(db: 24, peak: 0.0063) - 15.85) < 0.05, "tone gain: +24 dB on the -44 dBFS pad is 15.85x")
check(abs(20 * log10(Double(PTTTone.gainFactor(db: 30, peak: 0.0063)) * 0.0063) - (-14)) < 0.1 && abs(20 * log10(Double(PTTTone.gainFactor(db: 30, peak: 0.01)) * 0.01) - (-12)) < 0.1,
      "tone gain: +30 dB takes the -44 dBFS pad to -14; a -40 dBFS source is capped at -12 dBFS peak")
check(PTTTone.gainFactor(db: 99, peak: 0.0063) == PTTTone.gainFactor(db: 30, peak: 0.0063) && PTTTone.clampGainDb(99) == 30, "tone gain: over 30 dB is 30")
check(PTTTone.gainFactor(db: -10, peak: 0.0063) == 1 && PTTTone.clampGainDb(-10) == 0 && PTTTone.clampGainDb(.nan) == 0, "tone gain: never quieter, nonsense is 0")
check(PTTTone.gainFactor(db: 20, peak: 0.5) == 1 && PTTTone.gainFactor(db: 20, peak: 0) == 1, "tone gain: a loud source is never raised; silence is left alone")
// Never a transmission that does not end (1:44:02 AM 2026-11-19, build 15)
check(!PTTPress.restart(sinceCaptureMs: 1506, sound: false, inputMuted: true, hfp: false, restarted: false, released: true),
      "1:44:02 AM: dead check 182 ms after the release: never restart (it began a transmission no press ended; 10 presses sent nothing)")
check(PTTPress.restart(sinceCaptureMs: 1506, sound: false, inputMuted: true, hfp: false, restarted: false, released: false),
      "the same dead mic while still held: restart as before")
check(PTTPress.orphan(source: "ble", stopAsked: false) && PTTPress.orphan(source: "app", stopAsked: false),
      "a new press finds a button's transmission nobody stopped: an orphan, stopped unsent, the press begins after it")
check(!PTTPress.orphan(source: "ble", stopAsked: true), "the last press's transmission is ending (stop asked): the multi-press wait, as before")
check(!PTTPress.orphan(source: "system", stopAsked: false), "begun from the system UI: iOS's to end")
check(PTTPress.endRetryMs == 4000 && PTTPress.endForceMs == 8000 && PTTPress.endForceMs > PTTPress.endRetryMs,
      "a stop iOS does not end: asked again at 4 s, ended by the app at 8 s (iOS took 0.1 to 2.6 s)")
check(PTTPress.staleEnd(sinceForcedMs: 3000, stopAsked: false), "iOS's late end of the one the app ended itself: not the held press's end")
check(!PTTPress.staleEnd(sinceForcedMs: 3000, stopAsked: true) && !PTTPress.staleEnd(sinceForcedMs: 12_000, stopAsked: false),
      "released, or long after: a real end")
g = PTTCueGate(pressAt: 0, output: "BluetoothHFP"); g.active(at: 900); g.mic(at: 1000); g.end()
check(g.step(now: 1500) == .drop, "cue: released before it: dropped")
g = PTTCueGate(pressAt: 0, output: "BluetoothHFP"); g.active(at: 900); g.active(at: 1400); g.mic(at: 1500); g.mic(at: 1600)
check(g.activeAt == 900 && g.micAt == 1500, "cue: the first activation and the first unmuted reading count")
// Thirteenth build: the input as iOS reports it (AVAudioApplication.isInputMuted), steady 100 ms.
// 11:50:19 PM 2026-11-16 (build 12), AirPods Pro in HFP: activation +1543, unmuted for 4 ms at
// +1709, muted again, released at +2331. Build 12 played at +1846 on a first non-zero sample with
// iOS still reporting the input muted, and he heard nothing.
g = PTTCueGate(pressAt: 0, output: "BluetoothHFP"); g.active(at: 1543)
g.input(muted: false, at: 1709); g.input(muted: true, at: 1713)
check(g.micAt == nil && g.step(now: 1760) == .wait(50) && g.step(now: 1846) == .wait(50),
      "cue: unmuted for 4 ms, then muted again: start over (build 12 played here)")
g.input(muted: false, at: 2331)
check(g.step(now: 2381) == .wait(50) && g.step(now: 2431) == .play("live"), "cue: released for good: 100 ms steady, then play (+888 after the activation)")
// 11:50:27 PM: A2DP to HFP at the press, activation +439, input muted at the capture, released +1476
g = PTTCueGate(pressAt: 0, output: "BluetoothA2DPOutput")
g.route(at: 206, output: "BluetoothA2DPOutput"); g.route(at: 322, output: "BluetoothHFP"); g.active(at: 439)
g.input(muted: true, at: 854)
check(g.step(now: 900) == .wait(50) && g.step(now: 1450) == .wait(50), "cue: HFP in place but the input muted: wait (build 12 played at +450)")
g.input(muted: false, at: 1476)
check(g.step(now: 1526) == .wait(50) && g.step(now: 1576) == .play("live"), "cue: unmuted at +1037, played at +1137 after the activation")
g = PTTCueGate(pressAt: 0, output: "BluetoothHFP"); g.input(muted: false, at: 100)
check(g.micAt == nil, "cue: an unmuted input before the activation does not count")
g = PTTCueGate(pressAt: 0, output: "BluetoothHFP"); g.active(at: 1000); g.input(muted: true, at: 1000)
check(g.step(now: 2499) == .wait(1) && g.step(now: 2500) == .play("cap"), "cue: muted all along: played at the cap, never silent")
// What the player answered (listen-cue-out verdict)
check(PTTCueReport.verdict(how: "player", ok: false, positionMs: nil) == "refused", "report: play() returned false: refused (the system sound follows)")
check(PTTCueReport.verdict(how: "player", ok: true, positionMs: 0) == "stalled", "report: no progress 80 ms later: stalled (the system sound follows)")
check(PTTCueReport.verdict(how: "player", ok: true, positionMs: 61) == "played", "report: it ran: played")
check(PTTCueReport.verdict(how: "engine", ok: true, positionMs: nil) == "engine", "report: VoiceCore's engine took it")
check(PTTCueReport.verdict(how: "capture", ok: true, positionMs: 61) == "played", "report: the capture engine's node rendered it: played")
check(PTTCueReport.verdict(how: "capture", ok: true, positionMs: -1) == "stalled" && PTTCueReport.verdict(how: "capture", ok: false, positionMs: nil) == "refused",
      "report: the capture engine's node rendered nothing, or did not start: the system sound follows")
check(PTTCueLevel.boostDb(systemVolume: 0.75) == 0 && PTTCueLevel.boostDb(systemVolume: 1) == 0, "level: 0.75 and up: as loud as the Action button's start cue")
check(abs(PTTCueLevel.playerVolume(systemVolume: 0.9) - 0.331) < 0.002, "level: the -3 dBFS file turned down 9.6 dB at full volume")
check(PTTCueLevel.boostDb(systemVolume: 0.3) == 9.6 && PTTCueLevel.playerVolume(systemVolume: 0.1) == 1, "level: 0.3 and below: the whole headroom (player at 1)")
check(abs(PTTCueLevel.boostDb(systemVolume: 0.45) - 6.4) < 0.01 && abs(PTTCueLevel.boostDb(systemVolume: 0.5) - 5.33) < 0.01,
      "level: 0.45 (AirPods Max) +6.4 dB, 0.5 (AirPods Pro driving) +5.3 dB")
check(PTTCueLevel.boostDb(systemVolume: .nan) == 0, "level: no volume reading: as designed")
check(PTTCueLevel.muteMs(cueMs: 150) == 400, "cue: the recording is silent for the cue plus 250 ms of headset delay")
check(PTTCueLevel.muteMs(cueMs: 420) == 670 && PTTCueLevel.muteMs(cueMs: 450) - 450 >= 250,
      "cue: the thirteenth build's 420 ms cue (130 ms lead) is covered with 250 ms to spare: 670 ms silent")
// The cue's engine modes and the probe (2026-11-18, fourteenth build)
check(PTTCueMode(rawValue: "vp") == .vp && PTTCueMode(rawValue: "standard") == .standard && PTTCueMode(rawValue: "begin") == .begin
      && PTTCueMode(rawValue: "x") == nil, "mode: the three names the bridge sends; anything else is not a mode")
check(!PTTCueMode.standard.voiceProcessing && PTTCueMode.vp.voiceProcessing && PTTCueMode.begin.voiceProcessing,
      "mode: standard is the thirteenth build's engine (no voice processing); vp and begin turn it on")
check(PTTCueMode.begin.startAtBegin && !PTTCueMode.vp.startAtBegin && !PTTCueMode.standard.startAtBegin, "mode: only begin starts at didBeginTransmitting")
let room: [(Double, Double)] = [(-250, -62), (-200, -58), (-150, -60), (-50, -61)]
let heard = PTTCueProbe.summary(out: [(10, -90, 1024), (150, -4, 1024), (300, -3, 1024)],
                                mic: room + [(60, -60), (180, -30), (400, -24)], speaker: true, vp: false)
check(heard["rendered"] as? Bool == true && heard["outPeakDb"] as? Int == -3 && heard["outFirstMs"] as? Int == 150
      && heard["outFrames"] as? Int == 3072, "probe: the mixer handed the cue to the output (peak, first ms above -60, frames)")
check(heard["mic"] as? String == "heard" && heard["micBaseDb"] as? Int == -58 && heard["micRiseDb"] as? Int == 34,
      "probe: on the speaker the microphone rose 34 dB over the room: sound came out of the phone")
let silent = PTTCueProbe.summary(out: [(150, -3, 1024)], mic: room + [(200, -57), (500, -59)], speaker: true, vp: false)
check(silent["rendered"] as? Bool == true && silent["mic"] as? String == "silent",
      "probe: rendered, but the microphone heard only the room: the sound never left the phone")
check(PTTCueProbe.summary(out: [], mic: [], speaker: true, vp: false)["rendered"] as? Bool == false
      && PTTCueProbe.summary(out: [], mic: [], speaker: true, vp: false)["mic"] as? String == "no input",
      "probe: nothing pulled from the mixer and no input: neither side ran")
check(PTTCueProbe.summary(out: [(150, -3, 1024)], mic: room, speaker: false, vp: false)["mic"] as? String == "n/a (headset)"
      && PTTCueProbe.summary(out: [(150, -3, 1024)], mic: room, speaker: true, vp: true)["mic"] as? String == "n/a (voice processing)",
      "probe: on a headset, or with the echo canceller on, the microphone proves nothing")
check(PTTCueProbe.db(0) == -90 && abs(PTTCueProbe.db(0.5) - -6.02) < 0.01, "probe: dBFS, floored at -90")
// In order per session (2026-11-13, driving out of service): a newer one waits for an older unsent one.
let oe: [PTTOrder.Entry] = [
    .init(uid: "a1", sid: "S", created: 100, state: "recorded"),
    .init(uid: "a2", sid: "S", created: 200, state: "transcribed"),
    .init(uid: "b1", sid: "T", created: 150, state: "recorded"),
    .init(uid: "a0", sid: "S", created: 50, state: "sent"),
]
check(PTTOrder.waitsFor(uid: "a2", all: oe) == "a1", "order: the newer one of a session waits for the older unsent one")
check(PTTOrder.waitsFor(uid: "a1", all: oe) == nil, "order: the oldest goes (a sent one does not hold it)")
check(PTTOrder.waitsFor(uid: "b1", all: oe) == nil, "order: another session goes on its own")
check(PTTOrder.waitsFor(uid: "a2", all: oe.map { $0.uid == "a1" ? .init(uid: "a1", sid: "S", created: 100, state: "failed") : $0 }) == nil,
      "order: a failed older one (kept with its audio) does not block")
check(PTTOrder.waitsFor(uid: "x", all: [.init(uid: "x", sid: nil, created: 1, state: "recorded")]) == nil, "order: no session yet: nothing to wait for")
// F-149 (2026-12-12): the native send carries the paired device token; without one it is the old request.
let sendURL = URL(string: "api/sessions/abc/send", relativeTo: URL(string: "https://bridge.example:8444/")!)!
let sendBody = try! JSONSerialization.data(withJSONObject: ["text": "hi", "utterance_id": "u1", "message_id": "u1"])
var before = URLRequest(url: sendURL, timeoutInterval: 20) // the request exactly as PTTHTTP.send built it before F-149
before.httpMethod = "POST"
before.httpBody = sendBody
before.setValue("application/json", forHTTPHeaderField: "Content-Type")
before.setValue("UA/1", forHTTPHeaderField: "User-Agent")
func same(_ a: URLRequest, _ b: URLRequest) -> Bool {
    a == b && a.url == b.url && a.httpMethod == b.httpMethod && a.httpBody == b.httpBody && a.timeoutInterval == b.timeoutInterval
        && a.cachePolicy == b.cachePolicy && (a.allHTTPHeaderFields ?? [:]) == (b.allHTTPHeaderFields ?? [:])
}
for (tok, what) in [(nil, "no token"), ("", "an empty token"), ("   \n", "a blank token"), ("ab\ncd", "a token with a line break"),
                    ("ab cd", "a token with a space"), ("tökén", "a token outside plain ASCII"), (String(repeating: "x", count: 513), "a token over 512")] as [(String?, String)] {
    let r = PTTSendRequest.make(url: sendURL, body: sendBody, userAgent: "UA/1", deviceToken: tok)
    check(same(r, before) && r.value(forHTTPHeaderField: "Authorization") == nil, "send: \(what): the request sent before F-149, no Authorization header")
}
let paired = PTTSendRequest.make(url: sendURL, body: sendBody, userAgent: "UA/1", deviceToken: "  tok_AB-12.z9  ")
check(paired.value(forHTTPHeaderField: "Authorization") == "Device tok_AB-12.z9", "send: a paired token: Authorization: Device <token> (trimmed), as the page sends")
var pairedLess = paired
pairedLess.setValue(nil, forHTTPHeaderField: "Authorization")
check(same(pairedLess, before), "send: with the token, everything else (url, method, body, timeout, other headers) is unchanged")
check(PTTSendRequest.deviceAuth("x") == "Device x" && PTTSendRequest.deviceAuth(nil) == nil, "send: deviceAuth basics")
print(fails == 0 ? "PASS" : "FAIL \(fails)")
exit(fails == 0 ? 0 : 1)
SWIFT
} > "$TMP/main.swift"
swiftc -O -o "$TMP/test" "$TMP/main.swift" 2>&1 | grep -v "^$" || true
"$TMP/test"
