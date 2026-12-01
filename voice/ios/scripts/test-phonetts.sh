#!/bin/bash
# Unit test of on-phone speech's decisions (NativeSpeakerPure.swift), compiled alone for macOS:
# which voices the phone speaks, the fallbacks to the Mac, the speed rule, the WAV clip.
#   ios/scripts/test-phonetts.sh
set -euo pipefail
IOS="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp "$IOS/native/App/App/NativeSpeakerPure.swift" "$TMP/"
cat > "$TMP/main.swift" <<'SWIFT'
import Foundation

var fails = 0
var n = 0
func check(_ ok: Bool, _ what: String) { n += 1; print((ok ? "ok   " : "FAIL ") + what); if !ok { fails += 1 } }
typealias P = NativeSpeakerPure

// Voice kinds: the voices in the owner's table today, blends, other languages.
for v in ["af_heart", "am_liam", "af_bella", "af_aoede", "af_sky", "am_michael"] { check(P.voiceKind(v) == .american, "\(v) is American") }
for v in ["bm_daniel", "bm_lewis", "bf_emma", "bm_fable"] { check(P.voiceKind(v) == .british, "\(v) is British") }
for v in ["my:warm-mix", "mix:af_heart=0.6,am_michael=0.4"] { check(P.voiceKind(v) == .blend, "\(v) is a blend") }
for v in ["jf_alpha", "zf_xiaobei", "ef_dora", "ff_siwis", "", "heart", "af-heart", "af_", "AF_HEART", "/tmp/x.safetensors"] {
    check(P.voiceKind(v) == .other, "'\(v)' is not a phone voice")
}

// Route.
check(P.route(mode: "mac", state: "ready", voice: "af_heart") == .mac(why: "mac"), "setting On the Mac: the Mac, always")
check(P.route(mode: "phone", state: "ready", voice: "af_heart") == .phone(voice: "af_heart"), "phone + ready + plain voice: the phone")
check(P.route(mode: "phone", state: "ready", voice: nil) == .phone(voice: "af_heart"), "no voice: the bridge's default voice")
check(P.route(mode: "phone", state: "ready", voice: "") == .phone(voice: "af_heart"), "empty voice: the default")
check(P.route(mode: "phone", state: "ready", voice: "bm_daniel") == .phone(voice: "bm_daniel"), "British voice: the phone by default")
check(P.route(mode: "phone", state: "ready", voice: "bm_daniel", britishMac: true) == .mac(why: "british"), "British switch: the Mac")
check(P.route(mode: "phone", state: "ready", voice: "af_heart", britishMac: true) == .phone(voice: "af_heart"), "the British switch leaves American voices")
check(P.route(mode: "phone", state: "ready", voice: "my:warm-mix") == .mac(why: "blend"), "a saved blend: the Mac")
check(P.route(mode: "phone", state: "ready", voice: "mix:af_heart=0.6,am_michael=0.4") == .mac(why: "blend"), "an inline blend: the Mac")
check(P.route(mode: "phone", state: "ready", voice: "jf_alpha") == .mac(why: "language"), "a Japanese voice: the Mac")
for st in ["absent", "downloading", "downloaded", "loading", "failed", "unsupported"] {
    check(P.route(mode: "phone", state: st, voice: "af_heart") == .mac(why: st), "engine \(st): the Mac, why says so")
}
check(P.route(mode: "phone", state: "downloading", voice: "my:x") == .mac(why: "blend"), "a blend is a blend whatever the engine does")
check(P.route(mode: "nonsense", state: "ready", voice: "af_heart") == .mac(why: "mac"), "an unknown setting is the Mac")

// Speed: the bridge's clamp (0.5 to 2, three decimals).
check(P.clampSpeed(1) == 1 && P.clampSpeed(nil) == 1 && P.clampSpeed(.nan) == 1, "speed default 1")
check(P.clampSpeed(0.1) == 0.5 && P.clampSpeed(9) == 2, "speed clamped to 0.5 ... 2")
check(P.clampSpeed(1.23456) == 1.235 && P.clampSpeed(1.25) == 1.25, "speed rounded to three decimals")

// Up to 4x (2026-11-12), split as web/voicespeed.js splitSpeed: made at most at 1.25 when the
// player can take the rest; AVAudioPlayer (rateMax 2, the default) cannot past 2.5x.
func split(_ s: Double?, _ rm: Double = 2) -> [Double] { let x = P.speedSplit(s, rateMax: rm); return [x.synth, (Double(x.rate) * 1000).rounded() / 1000] } // rate is a Float
check(split(nil) == [1, 1] && split(1) == [1, 1] && split(0.75) == [0.75, 1] && split(0.1) == [0.5, 1], "speed split: 1x and slower are synthesis only")
check(split(1.25) == [1.25, 1] && split(1.5) == [1.25, 1.2] && split(2) == [1.25, 1.6], "speed split: past 1.25 by rate")
check(split(2.5) == [1.25, 2] && split(3) == [1.5, 2] && split(4) == [2, 2] && split(9) == [2, 2], "speed split for AVAudioPlayer: rate at most 2, 4x = 2 x 2")
check(split(4, 3.2) == [1.25, 3.2] && split(3, 3.2) == [1.25, 2.4], "speed split for the page's player (rateMax 3.2): 4x = 1.25 x 3.2")
var products = true
for i in 0...70 { let s = 0.5 + Double(i) * 0.05; let x = P.speedSplit(s); if abs(x.synth * Double(x.rate) - s) > 0.01 || x.rate > 2.0001 || x.synth > 2 { products = false } }
check(products, "speed split: synth x rate is the speed, synth at most 2, rate at most 2")

// WAV.
let w = P.wav(samples: [0, 1, -1, 0.5, 2, -2, .nan], sampleRate: 24000)
check(w.count == 44 + 14, "wav: 44 byte header + 2 bytes per sample")
check(String(decoding: w[0..<4], as: UTF8.self) == "RIFF" && String(decoding: w[8..<12], as: UTF8.self) == "WAVE", "wav: RIFF WAVE")
func u32(_ at: Int) -> UInt32 { w.subdata(in: at..<at + 4).withUnsafeBytes { $0.loadUnaligned(as: UInt32.self) }.littleEndian }
func i16(_ i: Int) -> Int16 { w.subdata(in: 44 + 2 * i..<46 + 2 * i).withUnsafeBytes { $0.loadUnaligned(as: Int16.self) }.littleEndian }
check(u32(24) == 24000 && u32(28) == 48000 && u32(40) == 14 && u32(4) == 36 + 14, "wav: 24 kHz mono 16-bit sizes")
check(i16(0) == 0 && i16(1) == 32767 && i16(2) == -32768 && i16(3) == 16384, "wav: sample scaling")
check(i16(4) == 32767 && i16(5) == -32768 && i16(6) == 0, "wav: clipped, NaN is silence")
check(P.wav(samples: [], sampleRate: 24000).count == 44, "wav: empty clip is a bare header")

// Plain errors and the OS caution.
check(P.plainError("x", network: true, noSpace: false, download: true).contains("Retry"), "network error: plain, Retry")
check(P.plainError("x", network: false, noSpace: true, download: true).contains("space"), "no space: says so")
check(P.plainError("x", network: false, noSpace: false, download: false).contains("load"), "load failure: says so")
check(P.crashProneOS(major: 27, minor: 2) && P.crashProneOS(major: 26, minor: 4) && !P.crashProneOS(major: 26, minor: 3) && !P.crashProneOS(major: 18, minor: 7),
      "caution on iOS 26.4 and later only")

// The crash guard (2026-11-19): only a fault while a sentence was being made counts; an end by
// iOS (SIGKILL: no mark) with the breadcrumb set is not a crash; no breadcrumb: a clean end.
check(P.lastRun(inflight: false, faultSignal: 0) == .clean && P.lastRun(inflight: false, faultSignal: 11) == .clean, "no sentence in flight: clean, whatever ended it")
check(P.lastRun(inflight: true, faultSignal: 0) == .ended, "a sentence in flight and no fault mark: iOS ended it (not counted)")
for sig: Int32 in [4, 5, 6, 8, 10, 11] { check(P.lastRun(inflight: true, faultSignal: sig) == .crashed, "a sentence in flight and fault signal \(sig): the model's crash") }
check(P.lastRun(inflight: true, faultSignal: 9) == .ended && P.lastRun(inflight: true, faultSignal: 15) == .ended, "SIGKILL or SIGTERM (cannot be or is not a fault): not a crash")
check(SIGSEGV == 11 && SIGBUS == 10 && SIGABRT == 6 && SIGTRAP == 5 && SIGILL == 4 && SIGFPE == 8, "the fault signal numbers are Darwin's")

// The Mac's phonemes (2026-11-18): what is usable, a preface, the lookup by text.
check(P.validPhonemes(["həlˈO."]) == ["həlˈO."], "phonemes: one pass")
check(P.validPhonemes(nil) == nil && P.validPhonemes([String]()) == nil && P.validPhonemes([""]) == nil, "phonemes: none or empty: not usable")
check(P.validPhonemes([String(repeating: "a", count: 511)]) == nil && P.validPhonemes([String(repeating: "a", count: 510)]) != nil, "phonemes: 510 a pass at most")
check(P.validPhonemes([1, 2]) == nil && P.validPhonemes("abc") == nil, "phonemes: only a list of strings")
check(P.vocab.count == 114, "phonemes: Kokoro's 114 symbols")
check(P.validPhonemes(["\u{2603}\u{2603} ### qqq"]) == nil && P.validPhonemes(["h\u{259}l\u{2c8}O [x]"]) == nil, "phonemes: a symbol outside the vocab: not usable")
check(P.validPhonemes(["\u{f0}\u{259} b\u{2c8}\u{26a}ld f\u{2c8}\u{26a}n\u{259}\u{283}t \u{2c8}\u{254}l tw\u{2c8}\u{25b}lv \u{2a7}\u{2c8}\u{25b}ks p\u{2c8}\u{e6}st \u{2cc}\u{254}n \u{f0}\u{259} f\u{2c8}\u{25c}\u{279}st \u{279}\u{2c8}\u{28c}n.", "\u{201c}s\u{2cc}O p\u{2c8}W\u{259}\u{279}f\u{1d4a}l\u{201d}\u{2026}"]) != nil, "phonemes: misaki output with quotes and ellipsis: usable")
check(P.withLead("fɹʌm ˈɜɹli:", ["həlˈO."]) == ["fɹʌm ˈɜɹli: həlˈO."], "a preface goes in front of the first pass")
check(P.withLead("", ["a", "b"]) == ["a", "b"] && P.withLead(nil, ["a"]) == ["a"], "no preface: the passes as they are")
check(P.withLead("x", [String(repeating: "a", count: 510)]).count == 2, "a preface that does not fit is a pass of its own")
let known = ["Hello there.": ["həlˈO ðˈɛɹ."]]
check(P.lookup("Hello there.", in: known)?.ph == ["həlˈO ðˈɛɹ."] && P.lookup("Hello there.", in: known)?.lead == "", "lookup: the text itself")
check(P.lookup("From earlier: Hello there.", in: known)?.lead == "From earlier:", "lookup: a preface before a known sentence")
check(P.lookup("Fable speaking. Hello there.", in: known)?.lead == "Fable speaking.", "lookup: a speaker's name before it")
check(P.lookup("Hello", in: known) == nil && P.lookup("Say Hello there", in: known) == nil, "lookup: anything else is not known")

print(fails == 0 ? "PASS \(n) checks" : "FAIL \(fails) of \(n)")
exit(fails == 0 ? 0 : 1)
SWIFT
cd "$TMP"
swiftc -O -o phonetts NativeSpeakerPure.swift main.swift 2>&1 | grep -v "^$" || true
./phonetts

# The fault mark for real (2026-11-19): child processes arm it, then crash (a bad pointer,
# abort, a Swift trap), are killed (SIGKILL: iOS's own end) or exit. A crash leaves its signal
# in the file and still dies by that signal (the default action runs after the mark); a kill
# or a clean exit leaves nothing.
mkdir crash && cp NativeSpeakerPure.swift crash/
cat > crash/main.swift <<'SWIFT'
import Foundation
let a = CommandLine.arguments
TtsFaultMark.url = URL(fileURLWithPath: a[1])
if a[2] == "read" { print(TtsFaultMark.readAndClear()); exit(0) }
TtsFaultMark.arm()
switch a[2] {
case "segv": UnsafeMutablePointer<Int>(bitPattern: 8)!.pointee = 1
case "abort": abort()
case "trap": fatalError("selftest trap")
case "kill": kill(getpid(), SIGKILL)
default: exit(0)
}
sleep(2)
SWIFT
swiftc -Onone -o crashy crash/NativeSpeakerPure.swift crash/main.swift 2>&1 | grep -v "^$" || true
cfail=0
for c in "segv 11 139" "abort 6 134" "trap 5 133" "kill 0 137" "clean 0 0"; do
    set -- $c
    rm -f mark
    rc=0; perl -e "alarm 30; exec @ARGV" ./crashy "$PWD/mark" "$1" >/dev/null 2>&1 || rc=$? # a hang would end at 30 s (SIGALRM, 142)
    got="$(./crashy "$PWD/mark" read)"
    again="$(./crashy "$PWD/mark" read)"
    if [ "$got" = "$2" ] && [ "$rc" = "$3" ] && [ "$again" = 0 ]; then echo "ok   $1: mark $got, exit $rc, emptied after reading"
    else echo "FAIL $1: mark $got (want $2), exit $rc (want $3), after reading $again"; cfail=1; fi
done
[ "$cfail" = 0 ] && echo "PASS fault mark" || { echo "FAIL fault mark"; exit 1; }
