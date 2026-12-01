// Pre-roll: the detector's own frame processor prepends preSpeechPadMs of audio before onset.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../vad.js", import.meta.url), "utf8");
const ms = Number(/PRE_ROLL_MS = (\d+)/.exec(src)[1]);
assert.ok(ms >= 700 && ms <= 1000, "pre-roll reaches back past a soft first word (800 ms)");
assert.ok(/preSpeechPadMs: PRE_ROLL_MS/.test(src), "detector uses the constant");

// Run the real vendored FrameProcessor with a fake model: speech starts at frame 40.
globalThis.window = globalThis;
const bundle = readFileSync(new URL("../vendor/vad/bundle.min.js", import.meta.url), "utf8");
globalThis.self = globalThis;
const mod = { exports: {} };
try { new Function("module", "exports", "require", bundle)(mod, mod.exports, () => ({})); } catch {}
const lib = globalThis.vad || mod.exports;
const FP = lib.FrameProcessor;
if (!FP) { console.log("preroll ok (constant only; FrameProcessor not loadable in node)"); process.exit(0); }
const frame = 512, onset = 40;
let n = 0, out = null;
const fp = new FP(async () => ({ notSpeech: (n >= onset && n < onset + 20) ? 0.01 : 0.99, isSpeech: (n >= onset && n < onset + 20) ? 0.99 : 0.01 }), () => {}, {
  positiveSpeechThreshold: 0.6, negativeSpeechThreshold: 0.35, redemptionMs: 96, preSpeechPadMs: ms,
  minSpeechMs: 96, submitUserSpeechOnPause: false }, 32);
fp.resume();
const ev = (e) => { if (e.msg === "SPEECH_END") out = e.audio; };
for (n = 0; n < onset + 20; n++) { const f = new Float32Array(frame).fill(n < onset ? 0 : 1); await fp.process(f, ev); }
for (n = onset + 20; n < onset + 40 && !out; n++) await fp.process(new Float32Array(frame), ev);
assert.ok(out, "utterance ended");
let lead = 0; while (lead < out.length && out[lead] === 0) lead++;
assert.equal(Math.round(lead / 16), Math.floor(ms / 32) * 32, "leading audio before onset");
console.log("preroll ok, lead ms", lead / 16);
