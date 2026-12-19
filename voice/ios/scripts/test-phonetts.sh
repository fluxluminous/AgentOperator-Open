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

// Voice kinds: the voices in his table today, blends, other languages.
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
check(P.route(mode: "phone", state: "ready", voice: "my:warm-mix") == .mac(why: "blend"), "a saved blend whose recipe the phone does not know: the Mac")
check(P.route(mode: "phone", state: "ready", voice: "mix:af_heart=0.6,am_michael=0.4") == .phone(voice: "mix:af_heart=0.6,am_michael=0.4"), "an inline blend of English voices: the phone (2026-12-06)")

// Blends on the phone (2026-12-06): the bridge's recipe rule (blend.py clean_parts) and routing.
let vm = [BlendPart(voice: "am_michael", weight: 0.5), BlendPart(voice: "am_fenrir", weight: 0.3), BlendPart(voice: "bm_george", weight: 0.2)]
check(P.route(mode: "phone", state: "ready", voice: "my:sketch-maker", blend: vm) == .phone(voice: "my:sketch-maker"), "a saved blend with its recipe: the phone")
check(P.route(mode: "phone", state: "loading", voice: "my:sketch-maker", blend: vm) == .mac(why: "loading"), "a known blend waits for the engine like any voice")
check(P.route(mode: "mac", state: "ready", voice: "my:sketch-maker", blend: vm) == .mac(why: "mac"), "setting On the Mac: blends too")
check(P.route(mode: "phone", state: "ready", voice: "my:x", blend: [BlendPart(voice: "af_heart", weight: 0.5), BlendPart(voice: "jf_alpha", weight: 0.5)]) == .mac(why: "language"), "a blend with a Japanese part: the Mac")
check(P.route(mode: "phone", state: "ready", voice: "my:x", britishMac: true, blend: vm) == .phone(voice: "my:x"), "British switch: an American-led blend stays on the phone")
check(P.route(mode: "phone", state: "ready", voice: "my:x", britishMac: true, blend: [BlendPart(voice: "bm_george", weight: 0.6), BlendPart(voice: "am_puck", weight: 0.4)]) == .mac(why: "british"), "British switch: a British-led blend goes to the Mac")
func parts(_ p: [BlendPart]?) -> String { p.map { $0.map { "\($0.voice)=\($0.weight)" }.joined(separator: ",") } ?? "nil" }
check(parts(P.cleanParts([("af_heart", 3), ("bm_george", 1)])) == "af_heart=0.75,bm_george=0.25", "clean: weights normalised (the bridge's test)")
check(parts(P.cleanParts([("af_heart", 2), ("bm_george", 1)])) == "af_heart=0.6667,bm_george=0.3333", "clean: rounded to 4 decimals")
check(parts(P.cleanParts([("af_heart", 1), ("bm_george", 0), ("af_heart", 1), ("am_puck", 2)])) == "af_heart=0.5,am_puck=0.5", "clean: repeats added in first place, zero dropped")
check(P.cleanParts([("../evil", 1)]) == nil && P.cleanParts([("AF_HEART", 1)]) == nil && P.cleanParts([("af_heart", -1)]) == nil, "clean: bad names and negative weights refused")
check(P.cleanParts([("af_heart", 0)]) == nil && P.cleanParts([]) == nil, "clean: at least one weight above zero")
check(P.cleanParts((0..<4).map { ("af_v\($0)", 1.0) }) == nil, "clean: at most 3 voices")
check(parts(P.blendParts([["am_michael", 0.5], ["am_fenrir", 0.3], ["bm_george", 0.2]])) == parts(vm), "recipe from the page: [[voice, weight]]")
check(parts(P.blendParts([["voice": "af_heart", "weight": 1]])) == "af_heart=1.0", "recipe from the page: [{voice, weight}]")
check(P.blendParts(nil) == nil && P.blendParts("x") == nil && P.blendParts([["af_heart"]]) == nil, "recipe: junk is no recipe")
check(parts(P.parseMix("mix:af_heart=0.6,am_michael=0.4")) == "af_heart=0.6,am_michael=0.4" && parts(P.parseMix("mix:af_heart,bm_george")) == "af_heart=0.5,bm_george=0.5", "mix: spec parsed as the bridge does (no weight: 1)")
check(P.parseMix("mix:af_heart=x") == nil && P.parseMix("af_heart") == nil, "mix: a bad spec is no recipe")
check(P.blendLead(vm) == "am_michael" && P.blendLead([BlendPart(voice: "bf_emma", weight: 0.5), BlendPart(voice: "af_sky", weight: 0.5)]) == "bf_emma", "lead: the heaviest, the first of equals")
let fn = P.blendFileName(vm)
check(fn.hasPrefix("blend_") && fn.count == 22 && fn.unicodeScalars.allSatisfy { CharacterSet.alphanumerics.contains($0) || $0 == "_" }, "blend file name: letters, digits, _ (\(fn))")
check(fn == P.blendFileName(P.blendParts([["am_michael", 5], ["am_fenrir", 3], ["bm_george", 2]])!) && fn != P.blendFileName([BlendPart(voice: "am_michael", weight: 0.6), BlendPart(voice: "am_fenrir", weight: 0.4)]), "blend file name: by recipe, a changed recipe is a new file")
check(P.mix([[1, 2, 3, 4], [3, 2, 1, 0]], weights: [0.5, 0.5]) == [2, 2, 2, 2], "mix: the bridge's test vectors")
check(P.mix([[1, 2], [1]], weights: [0.5, 0.5]) == nil && P.mix([], weights: []) == nil, "mix: different lengths or nothing: no blend")
check(P.floats(P.data([1.5, -2, 0.25])) == [1.5, -2, 0.25] && P.floats(Data([1, 2, 3])) == nil, "floats: raw float32 round trip")

// The proof (2026-12-06): the phone's blend equals the bridge's for a sample recipe (voices.json
// my:sketch-maker), against rows the bridge's own code wrote (scripts/make-blend-fixture.py).
if CommandLine.arguments.count > 1, let fd = FileManager.default.contents(atPath: CommandLine.arguments[1]),
   let fx = (try? JSONSerialization.jsonObject(with: fd)) as? [String: Any] {
    let clean = P.blendParts(fx["raw"])
    let want = (fx["clean"] as? [[Any]])?.map { "\($0[0])=\(($0[1] as! NSNumber).doubleValue)" }.joined(separator: ",")
    check(clean.map(parts) == want, "fixture: the recipe cleans to the bridge's (\(want ?? "?"))")
    let rows = (fx["rows"] as? [Int]) ?? []
    let comps = fx["components"] as? [String: [[NSNumber]]] ?? [:]
    let blended = fx["blended"] as? [[NSNumber]] ?? []
    func fl(_ b: [NSNumber]) -> [Float] { b.map { Float(bitPattern: $0.uint32Value) } }
    var exact = 0, total = 0, maxd: Float = 0
    if let c = clean, rows.count == blended.count, !rows.isEmpty {
        for (ri, _) in rows.enumerated() {
            let packs = c.map { fl(comps[$0.voice]?[ri] ?? []) }
            guard let m = P.mix(packs, weights: c.map(\.weight)) else { total = -1; break }
            let b = fl(blended[ri])
            for (x, y) in zip(m, b) { total += 1; if x.bitPattern == y.bitPattern { exact += 1 }; maxd = max(maxd, abs(x - y)) }
        }
    }
    check(total == rows.count * 256 && total > 0, "fixture: \(rows.count) rows of 256 compared")
    check(maxd <= 1e-6, "fixture: the phone's blend equals the bridge's within 1e-6 (max difference \(maxd))")
    print("     fixture: \(exact) of \(total) floats equal to the bit")
} else {
    check(false, "fixture: blend-sketch-maker.json not found")
}
// The whole vectors, when the Mac has the Kokoro voices (scripts/make-blend-fixture.py --full).
if CommandLine.arguments.count > 2 {
    let dir = URL(fileURLWithPath: CommandLine.arguments[2])
    if let rj = FileManager.default.contents(atPath: dir.appendingPathComponent("recipe.json").path),
       let r = (try? JSONSerialization.jsonObject(with: rj)) as? [String: Any], let c = P.blendParts(r["raw"]),
       let bridge = (try? Data(contentsOf: dir.appendingPathComponent("bridge.bin"))).flatMap(P.floats) {
        let packs = c.compactMap { (try? Data(contentsOf: dir.appendingPathComponent("\($0.voice).bin"))).flatMap(P.floats) }
        let m = packs.count == c.count ? P.mix(packs, weights: c.map(\.weight)) : nil
        check(packs.allSatisfy { $0.count == P.packFloats }, "full: each part is 510 x 256 floats (the phone's voice pack size)")
        let same = m.map { zip($0, bridge).filter { $0.0.bitPattern == $0.1.bitPattern }.count } ?? -1
        let maxd = m.map { zip($0, bridge).map { abs($0.0 - $0.1) }.max() ?? 0 } ?? .infinity
        check(m?.count == bridge.count && maxd <= 1e-6, "full: all \(bridge.count) floats within 1e-6 of the bridge's (\(same) equal to the bit, max difference \(maxd))")
    } else {
        print("     full: skipped (no Kokoro voices on this Mac)")
    }
}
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
// The garbled starts (2026-11-30, FluidAudio 1135): the fp32 vocoder on SME CPUs, and when unknown.
check(P.vocoderFloat32(sme: 1), "SME CPU: fp32 vocoder (clean onsets)")
check(!P.vocoderFloat32(sme: 0), "no SME: the fp16 vocoder (faster, already clean)")
check(P.vocoderFloat32(sme: nil), "SME unknown: fp32, the safe side")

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

// Phone only (2026-12-17): the stand-in voice for one the phone cannot make, as phonetts.js.
check(P.standIn(voice: "am_michael") == ("am_michael", nil), "a plain American voice is itself")
check(P.standIn(voice: "bm_george") == ("bm_george", nil), "a British voice is itself")
check(P.standIn(voice: nil) == ("af_heart", nil), "no voice: the default, not a swap")
check(P.standIn(voice: "my:sketch-maker", blend: vm) == ("my:sketch-maker", nil), "a known English blend is itself")
check(P.standIn(voice: "my:unknown") == ("af_heart", "my:unknown"), "an unknown blend: the default, logged as a swap")
check(P.standIn(voice: "jf_alpha") == ("af_heart", "jf_alpha"), "another language: the default")
let mixed = [BlendPart(voice: "jf_alpha", weight: 0.6), BlendPart(voice: "bm_george", weight: 0.3), BlendPart(voice: "am_adam", weight: 0.1)]
check(P.standIn(voice: "my:mixed", blend: mixed) == ("bm_george", "my:mixed"), "a blend with a foreign part: its heaviest English part")
check(P.standIn(voice: "mix:af_heart=0.6,am_michael=0.4") == ("mix:af_heart=0.6,am_michael=0.4", nil), "an inline English blend is itself")

// The shell's recordings transcribed on the phone (2026-12-17).
typealias S = PhoneSttPure
var wv = Data("RIFF".utf8) + Data([0, 0, 0, 0]) + Data("WAVE".utf8)
wv += Data("fmt ".utf8) + Data([16, 0, 0, 0]) + Data(repeating: 1, count: 16)
wv += Data("LIST".utf8) + Data([3, 0, 0, 0]) + Data([9, 9, 9, 0]) // odd chunk, padded
wv += Data("data".utf8) + Data([4, 0, 0, 0]) + Data([1, 2, 3, 4])
check(S.pcm(fromWav: wv) == Data([1, 2, 3, 4]), "the data chunk is found past other chunks")
var w0 = wv; w0.replaceSubrange(w0.count - 8..<w0.count - 4, with: Data([0, 0, 0, 0])); w0 += Data([5, 6, 7])
check(S.pcm(fromWav: w0) == Data([1, 2, 3, 4, 5, 6]), "a data size never fixed: what is there, whole samples")
check(S.pcm(fromWav: Data("not a wav".utf8)) == nil, "not a WAV: nil")
check(S.engine(last: nil, parakeet: "ready", apple: "ready") == "parakeet", "Parakeet by default")
check(S.engine(last: "apple", parakeet: "ready", apple: "ready") == "apple", "the page's last engine when usable")
check(S.engine(last: "apple", parakeet: "downloaded", apple: "absent") == "parakeet", "Apple chosen but not installed: Parakeet")
check(S.engine(last: nil, parakeet: "absent", apple: "ready") == "apple", "no Parakeet: Apple")
check(S.engine(last: nil, parakeet: "downloading", apple: "unsupported") == nil, "neither: nil (kept, never the Mac)")

print(fails == 0 ? "PASS \(n) checks" : "FAIL \(fails) of \(n)")
exit(fails == 0 ? 0 : 1)
SWIFT
cd "$TMP"
swiftc -O -o phonetts NativeSpeakerPure.swift main.swift 2>&1 | grep -v "^$" || true
# The whole blend vectors from the bridge's own code, when this Mac has the Kokoro voices (local cache only).
FULL=""
python3 "$IOS/scripts/make-blend-fixture.py" --full "$TMP/full" >/dev/null 2>&1 && FULL="$TMP/full"
./phonetts "$IOS/scripts/fixtures/blend-sketch-maker.json" $FULL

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
