#!/bin/bash
# Unit test of ActionTalkPure.swift (the Action button: press meanings by spacing, end of
# speech for auto send, settings, reply chunks), compiled on its own with a test main (macOS).
# Also checks the generated Shortcut file's structure (voice/ios/shortcuts/make_shortcut.py), and
# runs the press cycle's own test (test-actionslots.sh: slots, cycle, Swift and page agree).
#   ios/scripts/test-actionbutton.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
{
    cat "$IOS/native/App/App/ActionTalkPure.swift"
    cat <<'SWIFT'
var fails = 0
func check(_ ok: Bool, _ what: String) { print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }

// Press meanings
var m = ActionPressMachine(windowMs: 1500)
var r = m.press(at: 0)
check(r.outcome == .recording && r.n == 1 && r.gapMs == nil, "first press: start recording")
r = m.press(at: 5000)
check(r.outcome == .sent && r.n == 1 && r.gapMs == 5000, "second press after the window: stop and send")
r = m.press(at: 20000)
check(r.outcome == .recording, "later press: a new recording")
r = m.press(at: 20800)
check(r.outcome == .cancelled && r.n == 2, "double press: cancel")
r = m.press(at: 21500)
check(r.outcome == .flashlight && r.n == 3, "triple press: flashlight")
r = m.press(at: 22300)
check(r.outcome == .ignored && r.n == 4, "fourth quick press: ignored")
r = m.press(at: 30000)
check(r.outcome == .recording && r.n == 1, "after the burst: recording again")
r = m.press(at: 31500)
check(r.outcome == .cancelled, "exactly the window counts as within")
r = m.press(at: 40000)
check(r.outcome == .recording, "cancelled then a slow press: a new recording, not flashlight")
r = m.press(at: 41501)
check(r.outcome == .sent, "1 ms over the window: send")
r = m.press(at: 42000)
check(r.outcome == .ignored, "quick press right after a send: ignored (never a new recording)")
r = m.press(at: 43000)
check(r.outcome == .ignored, "still bouncing: ignored")
r = m.press(at: 50000)
check(r.outcome == .recording, "then a slow press records")

// Auto send
var a = ActionPressMachine(windowMs: 1500)
_ = a.press(at: 0)
a.endedBySelf(at: 4000)
check(!a.recording && a.last == .sent, "auto end: sent")
r = a.press(at: 4600)
check(r.outcome == .ignored, "press racing the auto send: ignored")
r = a.press(at: 9000)
check(r.outcome == .recording, "a later press records")
a.endedBySelf(at: 9500)
a.endedBySelf(at: 9600)
check(a.lastAt == 9500, "a second auto end changes nothing")

// Failure and forced states
var f = ActionPressMachine(windowMs: 1500)
_ = f.press(at: 0)
f.startFailed()
r = f.press(at: 500)
check(r.outcome == .recording, "after a failed start a quick press tries again")
f.force(recording: false, outcome: .sent, at: 1000)
r = f.press(at: 1200)
check(r.outcome == .ignored, "Stop and send intent then a quick press: ignored")
f.windowMs = 3000
f.force(recording: true, outcome: .recording, at: 10000)
r = f.press(at: 12500)
check(r.outcome == .cancelled, "window setting 3 s: 2.5 s is a double press")
r = m.press(at: -100)
check(r.n == 1, "clock went back: not a quick press")

// End of speech
func run(_ levels: [(Float, Int)], _ e: inout EndOfSpeech) -> (EndOfSpeech.Verdict, Double) {
    for (db, chunks) in levels {
        for _ in 0..<chunks {
            let v = e.feed(levelDb: db, ms: 50)
            if v != .going { return (v, e.elapsedMs) }
        }
    }
    return (.going, e.elapsedMs)
}
var e = EndOfSpeech()
var v = run([(-60, 10), (-20, 30), (-58, 30)], &e)
check(v.0 == .ended && v.1 == 3000, "speech to 2 s then 1 s quiet: ended at 3 s (\(v.1))")
e = EndOfSpeech()
v = run([(-60, 200)], &e)
check(v.0 == .noSpeech && v.1 == 8000, "nothing said: no speech at 8 s")
e = EndOfSpeech()
v = run([(-60, 10), (-20, 2), (-60, 200)], &e)
check(v.0 == .noSpeech, "a 100 ms click is not speech")
e = EndOfSpeech()
v = run([(-40, 10), (-15, 20), (-38, 10), (-15, 20), (-39, 40)], &e)
check(v.0 == .ended && v.1 == 4000, "pocket noise floor at -40: pause under 1 s keeps going, then ends (\(v.1))")
e = EndOfSpeech(silenceMs: 2000)
v = run([(-60, 4), (-20, 10), (-60, 39), (-20, 4), (-60, 100)], &e)
check(v.0 == .ended && v.1 > 4000, "silence setting 2 s: a 1.95 s pause keeps going")
e = EndOfSpeech()
v = run([(-55, 4), (-45, 300)], &e)
check(v.0 == .noSpeech, "floor creeping up under steady noise: no speech")

// Settings
var s = ActionSettings()
s.apply(["windowMs": 100, "endTalk": "pause", "target": "operator", "sid": "abc", "name": "Op", "silenceMs": 99999])
check(s.windowMs == 500 && s.autoSend && s.target == "operator" && s.sid == "abc" && s.silenceMs == 4000, "settings apply and clamp")
s.apply(["target": "nonsense", "sid": ""])
check(s.target == "operator" && s.sid == nil, "bad target ignored, empty sid clears")
check((s.plain["windowMs"] as? Double) == 500, "plain round trip")

// Reply chunks
let (c1, cut1) = ReplyChunks.split("Hello **there**. Here is code:\n```\nlet x = 1\n```\nDone! Ok?")
check(c1 == ["Hello there. Here is code: Done! Ok?"] && !cut1, "markup and code out, one chunk (\(c1))")
let long = (0..<40).map { "Sentence number \($0) is here." }.joined(separator: " ")
let (c2, cut2) = ReplyChunks.split(long, maxChunk: 100, maxTotal: 500)
check(cut2 && c2.allSatisfy { $0.count <= 100 } && c2.joined().count <= 520, "long reply: chunks capped, total cut")
let (c3, _) = ReplyChunks.split(String(repeating: "word ", count: 100), maxChunk: 50)
check(c3.allSatisfy { $0.count <= 50 } && c3.count >= 9, "one huge sentence: split at spaces")
check(ReplyChunks.split("   ").chunks.isEmpty, "empty reply: nothing")
check(ReplyChunks.clean("See [the doc](http://x) now") == "See the doc now", "links keep their words")

// Every recording has an end (first phone test 2026-11-11: "Start talking" ran to the 5 min cap)
check(ActionEndPolicy.autoEnd(via: "start-intent", setting: false), "Start talking ends by itself even with auto send off")
check(ActionEndPolicy.autoEnd(via: "siri", setting: false), "Siri ends by itself")
check(!ActionEndPolicy.autoEnd(via: "intent", setting: false) && ActionEndPolicy.autoEnd(via: "control", setting: true), "toggles follow the setting")
let d0 = ActionSettings()
check(d0.silenceMs == 1600 && d0.pressSilenceMs == 2500 && d0.autoCapSeconds == 60 && d0.maxSeconds == 120 && !d0.autoSend,
      "defaults: a press-started talk stays open until the next press (2026-11-12), 1.6 s / 2.5 s quiet, 60 s / 120 s caps")
check(!ActionEndPolicy.autoEnd(via: "control", setting: d0.autoSend) && !ActionEndPolicy.autoEnd(via: "intent", setting: d0.autoSend),
      "default: the Lock Screen control and the Action button do not send by themselves after a silence")
check(ActionEndPolicy.capSeconds(via: "siri", d0) == 60 && ActionEndPolicy.capSeconds(via: "intent", d0) == 120, "cap by kind")
check(ActionEndPolicy.silenceMs(via: "start-intent", d0) == 1600 && ActionEndPolicy.silenceMs(via: "control", d0) == 2500, "quiet by kind")
var d1 = ActionSettings(); d1.apply(["autoCapSeconds": 5, "maxSeconds": 30])
check(d1.autoCapSeconds == 10 && ActionEndPolicy.capSeconds(via: "start-intent", d1) == 10, "auto cap clamps to 10 s")
var d2 = ActionSettings(); d2.apply(["endTalk": "pause"])
check(d2.autoSend && (d2.plain["endTalk"] as? String) == "pause", "endTalk pause: sends by itself after a pause")
d2.apply(["endTalk": "press", "autoSendPress": true])
check(!d2.autoSend, "endTalk wins over autoSendPress (one setting key)")
d2.apply(["endTalk": "soon"])
check(!d2.autoSend, "a bad endTalk is ignored")
var d3 = ActionSettings(); d3.apply(["autoSendPress": true])
check(d3.autoSend, "a page that sends only autoSendPress still sets it")
// State sounds: one loop, listening > sending > thinking; nothing in front, muted, over a reply
var ss = ActionSoundState(away: true, recording: true, sending: true, thinking: true)
check(ss.loop == .listening, "recording: listening wins")
ss.recording = false
check(ss.loop == .sending, "after the stop: the sending chime")
ss.sending = false
check(ss.loop == .thinking, "sent: thinking")
ss.replySpeaking = true
check(ss.loop == .none, "nothing over the spoken reply")
ss.replySpeaking = false; ss.muted = true
check(ss.loop == .none, "talk-back muted: nothing")
ss.muted = false; ss.away = false
check(ss.loop == .none, "app in front: the page plays its own")
var sl = ActionSoundState(away: true, recording: true, sending: true); sl.listenOn = false
check(sl.loop == .none, "listening sound off: silent while recording (not the chime under his voice)")
var sw = ActionSoundState(away: true, sending: true, thinking: true); sw.waitOn = false
check(sw.loop == .none, "wait sounds off: no chime, no thinking")
check(ActionSoundState.chimeAt(0) == 0.4 && ActionSoundState.chimeAt(1) == 4.9 && ActionSoundState.chimeAt(2) == 12.9, "chime schedule as the page")
// The name at the start: muted in the recording, never longer than 2.5 s
check(ActionAnnounce.muteMs(clipMs: 700) == 850 && ActionAnnounce.muteMs(clipMs: 0) == 0 && ActionAnnounce.muteMs(clipMs: 9000) == 2500, "announce mute window")
check(ActionAnnounce.muteMs(clipMs: 700, privateOutput: true) == 0 && ActionAnnounce.listenAfterMs(clipMs: 700) == 850, "AirPods: nothing muted (his first word is kept), the listening sound still waits for the name")
check(ActionAnnounce.privateOutput(["BluetoothHFP"]) && ActionAnnounce.privateOutput(["BluetoothA2DPOutput"]) && ActionAnnounce.privateOutput(["Headphones"]), "AirPods and headphones: private output")
check(!ActionAnnounce.privateOutput(["Speaker"]) && !ActionAnnounce.privateOutput(["Receiver"]) && !ActionAnnounce.privateOutput([]) && !ActionAnnounce.privateOutput(["BluetoothHFP", "Speaker"]) && !ActionAnnounce.privateOutput(["CarAudio"]), "speaker, receiver, car, unknown: the name is muted in the recording")
check(ActionPageSend.keepChime(phase: "claimed", pageSilent: true) && !ActionPageSend.keepChime(phase: "claimed", pageSilent: false) && !ActionPageSend.keepChime(phase: "sent", pageSilent: true), "page sends it: the chime goes on only while the page is silent (BgVoice armed), until it is sent")
var lv = ActionSettings(); lv.apply(["cueLevelDb": -30])
check(abs(lv.soundVolume - 0.501) < 0.01 && ActionSettings().soundVolume == 1, "state sounds at the page's level")
// Driving mode and the louder tunables from the page (CueLoud): kept through the store, null resets.
var dv = ActionSettings(); dv.apply(["driving": true, "cueLouderThinkingDb": 9, "cueLouderListeningDb": 3])
var dv2 = ActionSettings(); dv2.apply(dv.plain)
check(dv2.driving && dv2.cueLouderThinkingDb == 9 && dv2.cueLouderListeningDb == 3, "driving and the louder tunables survive the store")
dv2.apply(["cueLouderThinkingDb": NSNull(), "driving": false])
check(!dv2.driving && dv2.cueLouderThinkingDb == nil && dv2.cueLouderListeningDb == 3, "null takes a tunable back to the default")
check(!ActionSettings().driving && ActionSettings().cueLouderThinkingDb == nil, "defaults: not driving, no tunables")
// Start-only intent pressed again: the press machine (later press sends, quick cancels, third ignored)
var st = ActionPressMachine(windowMs: 1500)
check(ActionEndPolicy.startMeaning(st.press(at: 0).outcome) == .recording, "start: recording")
check(ActionEndPolicy.startMeaning(st.press(at: 21000).outcome) == .sent, "start again later: stop and send (was: ignored, n stayed 1)")
_ = st.press(at: 40000)
check(ActionEndPolicy.startMeaning(st.press(at: 40800).outcome) == .cancelled, "start again quickly: cancel")
check(ActionEndPolicy.startMeaning(st.press(at: 41500).outcome) == .ignored, "third quick start: ignored, no flashlight")
// Watchdog
check(ActionEndPolicy.watch(ageS: 61, capS: 60, sinceAudioS: 0.1) == .cap, "watchdog: over the cap ends it")
check(ActionEndPolicy.watch(ageS: 20, capS: 60, sinceAudioS: 10) == .stalled, "watchdog: no audio for 10 s ends it")
check(ActionEndPolicy.watch(ageS: 20, capS: 60, sinceAudioS: 2) == .ok, "watchdog: fine")
check(ActionEndPolicy.watch(ageS: 8.6, capS: 60, sinceAudioS: 0.1, waitingS: 8) == .noSpeech && ActionEndPolicy.watch(ageS: 8.2, capS: 60, sinceAudioS: 0.1, waitingS: 8) == .ok
      && ActionEndPolicy.watch(ageS: 30, capS: 60, sinceAudioS: 0.1, waitingS: nil) == .ok, "watchdog: nothing said in 8 s by the clock ends it too (late frames); once he spoke, no")
// Ends: cue and outcome
check(ActionEndPolicy.ending(discard: false, kept: true, why: "speech-end") == (.sent, .sent), "kept: sent")
check(ActionEndPolicy.ending(discard: true, kept: false, why: "no-speech") == (.cancelled, .cancelled), "no speech: cancel cue")
check(ActionEndPolicy.ending(discard: false, kept: false, why: "error") == (.cancelled, .failed), "error with nothing kept: failure cue")
// Handoff: end of speech keeps its state when switched on late (spoke, then quiet: ends at once)
var h = EndOfSpeech(silenceMs: 1600)
_ = run([(-60, 10), (-20, 40), (-60, 40)], &h)
check(h.heardSpeech && h.quietMs >= 1600 && h.feed(levelDb: -60, ms: 50) == .ended, "foreground handoff after speech and quiet: ends at the next chunk")

// Lock Screen control: only a failed start is an error iOS shows
check(TalkControlPure.message(for: .failed) != nil, "control: failed start shows an error")
check([ActionOutcome.recording, .sent, .cancelled, .flashlight, .ignored, .selected].allSatisfy { TalkControlPure.message(for: $0) == nil },
      "control: every other outcome is silent text (its cue says it)")

// Accidental presses (2026-11-11: shop noise was transcribed into nonsense and sent): is there a voice?
// Real speech from the macOS voice (say), noise made here. argv[1]: the folder with the clips.
let clips = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : ""
func wav(_ name: String) -> [Float] {
    guard let d = try? Data(contentsOf: URL(fileURLWithPath: clips + "/" + name)) else { return [] }
    var i = 12
    while i + 8 < d.count {
        let size = Int(d[i + 4]) | Int(d[i + 5]) << 8 | Int(d[i + 6]) << 16 | Int(d[i + 7]) << 24
        if d[i] == 0x64, d[i + 1] == 0x61, d[i + 2] == 0x74, d[i + 3] == 0x61 {
            return d.subdata(in: (i + 8)..<min(d.count, i + 8 + size)).withUnsafeBytes { $0.bindMemory(to: Int16.self).map { Float($0) / 32768 } }
        }
        i += 8 + size
    }
    return []
}
var seed: UInt64 = 42
func rnd() -> Float { seed = seed &* 6364136223846793005 &+ 1442695040888963407; return Float((seed >> 33) & 0xFFFFFF) / Float(0xFFFFFF) * 2 - 1 }
func pink(_ n: Int) -> [Float] {
    var b0: Float = 0, b1: Float = 0, b2: Float = 0
    return (0..<n).map { _ in
        let w = rnd()
        b0 = 0.99765 * b0 + w * 0.0990460
        b1 = 0.96300 * b1 + w * 0.2965164
        b2 = 0.57000 * b2 + w * 1.0526913
        return b0 + b1 + b2 + w * 0.1848
    }
}
func rms(_ x: [Float], _ db: Float) -> [Float] {
    let r = (x.reduce(0) { $0 + $1 * $1 } / Float(max(x.count, 1))).squareRoot()
    let g = pow(10, db / 20) / max(r, 1e-9)
    return x.map { max(-1, min(1, $0 * g)) }
}
func peak(_ x: [Float], _ db: Float) -> [Float] {
    let g = pow(10, db / 20) / max(x.map { abs($0) }.max() ?? 1, 1e-9)
    return x.map { $0 * g }
}
func mix(_ a: [Float], _ b: [Float]) -> [Float] { (0..<max(a.count, b.count)).map { (i: Int) -> Float in (i < a.count ? a[i] : 0) + (i < b.count ? b[i] : 0) } }
func speech(_ x: [Float]) -> Double {
    var g = SpeechGate()
    let d = x.map { Int16(max(-1, min(1, $0)) * 32767) }.withUnsafeBufferPointer { Data(buffer: $0) }
    var i = 0
    while i < d.count { let n = min(960, d.count - i); g.feed(d.subdata(in: i..<(i + n))); i += n } // 30 ms chunks, as the capture gives
    return g.finish()
}
let gs = ActionSettings()
func verdict(_ x: [Float]) -> ActionGuard.Verdict { ActionGuard.verdict(speechMs: speech(x), clipMs: Double(x.count) / 16, gs) }
let sentence = wav("sentence.wav"), yes = wav("yes.wav")
check(sentence.count > 16000 && yes.count > 4000, "speech clips made by say (\(sentence.count) and \(yes.count) samples)")
let pink8 = rms(pink(128000), -20)
check(verdict(pink8) == .discard(why: "low-speech"), "8 s of pink noise at -20 dBFS: discarded (voice \(Int(speech(pink8))) ms)")
let white8 = rms((0..<128000).map { _ in rnd() }, -20)
check(verdict(white8) == .discard(why: "low-speech"), "8 s of white noise: discarded (voice \(Int(speech(white8))) ms)")
var shop = rms(pink(128000), -26) // a workshop: rumble, a motor hum with harmonics, a whine, bangs
for i in 0..<shop.count {
    let t = Float(i) / 16000
    shop[i] += 0.05 * sin(2 * Float.pi * 120 * t) + 0.03 * sin(2 * Float.pi * 240 * t) + 0.02 * sin(2 * Float.pi * 360 * t) + 0.02 * sin(2 * Float.pi * 3100 * t)
}
for b in [20000, 61000, 99000] { for i in 0..<1600 { shop[b + i] += 0.5 * rnd() * exp(-Float(i) / 300) } }
shop = rms(shop, -20)
check(verdict(shop) == .discard(why: "low-speech"), "8 s of workshop noise (hum, whine, bangs) at -20 dBFS: discarded (voice \(Int(speech(shop))) ms)")
var saw = [Float](repeating: 0, count: 128000)
var ph: Float = 0
for i in 0..<saw.count {
    ph += (180 + 6 * sin(2 * Float.pi * 0.3 * Float(i) / 16000)) / 16000
    ph -= ph.rounded(.down)
    saw[i] = (2 * ph - 1) * 0.2 + 0.1 * rnd()
}
check(verdict(rms(saw, -20)) == .discard(why: "low-speech"), "a saw's wobbling tone with noise: discarded")
var blip = [Float](repeating: 0, count: 30400)
for i in 0..<6400 { blip[8000 + i] = 0.25 * rnd() }
check(verdict(blip) == .discard(why: "low-speech"), "a 0.4 s noise blip: discarded")
for hz in [200, 1000] as [Float] {
    var beep = [Float](repeating: 0, count: 30400)
    for i in 0..<6400 { beep[8000 + i] = 0.3 * sin(2 * Float.pi * hz * Float(i) / 16000) }
    check(verdict(beep) == .discard(why: "low-speech"), "a 0.4 s beep at \(Int(hz)) Hz: discarded (voice \(Int(speech(beep))) ms)")
}
check(verdict([Float](repeating: 0, count: 80000)) == .discard(why: "low-speech"), "5 s of silence: discarded")
check(verdict(sentence) == .send && speech(sentence) > 800, "a real sentence: sent at once, no hold (voice \(Int(speech(sentence))) ms of \(sentence.count / 16))")
let quiet = peak(sentence, -46)
check(verdict(quiet) == .send, "the same sentence spoken quietly (-46 dBFS peak): kept (voice \(Int(speech(quiet))) ms)")
let inShop = mix(sentence, rms(shop, -30))
check(verdict(inShop) != .discard(why: "low-speech") && speech(inShop) > 600, "the sentence over workshop noise: kept (voice \(Int(speech(inShop))) ms)")
check(verdict(yes) == .hold(ms: 3000), "\"Yes.\": kept, but doubtful: its send waits 3 s for an undo press (voice \(Int(speech(yes))) ms)")
var off = ActionSettings(); off.apply(["ignoreAccidental": false])
check(ActionGuard.verdict(speechMs: 0, clipMs: 8000, off) == .send, "Ignore accidental presses off: everything is sent as before")
var noUndo = ActionSettings(); noUndo.apply(["undoMs": 0])
check(ActionGuard.verdict(speechMs: 150, clipMs: 500, noUndo) == .send && ActionGuard.verdict(speechMs: 60, clipMs: 500, noUndo) == .discard(why: "low-speech"), "undo time 0: no hold; no voice is still discarded")
check(gs.gateMinSpeechMs == 75 && ActionGuard.verdict(speechMs: 90, clipMs: 1800, gs) == .hold(ms: 3000) && ActionGuard.verdict(speechMs: 150, clipMs: 8000, gs) == .discard(why: "low-speech"),
      "one short word (90 ms of voice in 1.8 s): kept; scraps of voice in a long clip (150 ms in 8 s): discarded")
// One short word, three macOS voices: all kept (words/*.wav, made by the runner)
for w in (try? FileManager.default.contentsOfDirectory(atPath: clips + "/words"))?.sorted() ?? [] {
    let x = [Float](repeating: 0, count: 14400) + wav("words/" + w) + [Float](repeating: 0, count: 8000) // as recorded: the name first, a moment after
    check(verdict(x) != .discard(why: "low-speech"), "one short word is kept: \(w) (voice \(Int(speech(x))) ms)")
}
check(ActionGuard.verdict(speechMs: 2000, clipMs: 1200, gs) == .hold(ms: 3000) && ActionGuard.verdict(speechMs: 700, clipMs: 1600, gs) == .send, "doubtful: under 0.6 s of voice or a clip under 1.5 s")
check(ActionGuard.noiseText("Thank you.") && ActionGuard.noiseText(" you ") && ActionGuard.noiseText("") && ActionGuard.noiseText("[Music]"), "what speech-to-text makes of noise: not a message")
check(!ActionGuard.noiseText("Yes.") && !ActionGuard.noiseText("Thank you, that worked."), "real short words are messages")
let t60 = Date()
_ = speech(rms(pink(960000), -20))
let cost = Date().timeIntervalSince(t60)
check(cost < 6, "the detector costs little: 60 s of audio in \(String(format: "%.2f", cost)) s")

print(fails == 0 ? "PASS" : "FAILED \(fails)")
exit(fails == 0 ? 0 : 1)
SWIFT
} > "$TMP/main.swift"
xcrun swiftc -O -o "$TMP/t" "$TMP/main.swift"
# Real speech for the accidental press checks: the macOS voice, 16 kHz mono.
say -o "$TMP/sentence.wav" --data-format=LEI16@16000 "Can you check the build log and tell me what failed"
say -o "$TMP/yes.wav" --data-format=LEI16@16000 "Yes."
mkdir -p "$TMP/words"
for v in Samantha Daniel; do
    for w in Yes No Stop Okay Thanks; do say -v "$v" -o "$TMP/words/$v-$w.wav" --data-format=LEI16@16000 "$w." 2>/dev/null || true; done
done
"$TMP/t" "$TMP"
if [ -f "$IOS/shortcuts/make_shortcut.py" ]; then
    python3 "$IOS/shortcuts/make_shortcut.py" --check
fi
"$IOS/scripts/test-actionslots.sh"
