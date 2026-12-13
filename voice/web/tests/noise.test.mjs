// Run: node web/tests/noise.test.mjs
import assert from "node:assert/strict";
import { judgeUtterance } from "../noise.js";
import { segmentStats } from "../vad.js";

let passed = 0;
const test = (n, f) => { f(); passed++; console.log(`ok - ${n}`); };
test("a passing car: short, weak -> noise", () => {
  assert.equal(judgeUtterance("Not a huge", { meanProb: 0.62, speechMs: 416 }).noise, true);
});
test("hallucinations are noise", () => {
  for (const t of ["Thank you.", "you", "[Music]", "Thanks for watching!"]) assert.equal(judgeUtterance(t, { meanProb: 0.95, speechMs: 2000 }).noise, true, t);
});
test("short but clearly spoken is kept", () => {
  assert.equal(judgeUtterance("Yes, do it.", { meanProb: 0.93, speechMs: 900 }).noise, false);
  // measured: Kokoro "Not now." through Silero v5 gave 576 ms voiced, mean 0.98
  assert.equal(judgeUtterance("Not now.", { meanProb: 0.98, speechMs: 576 }).noise, false);
});
test("longer sentences are kept even if weak", () => {
  assert.equal(judgeUtterance("Can you check the board status for me", { meanProb: 0.6, speechMs: 500 }).noise, false);
});
test("segment stats from detector frames", () => {
  const s = segmentStats([0.1, 0.2, 0.9, 0.95, 0.4, 0.92, 0.1, 0.05], 0.6);
  assert.equal(s.speechMs, 3 * 32);
  assert.equal(s.meanProb, Math.round(((0.9 + 0.95 + 0.4 + 0.92) / 4) * 100) / 100);
});
test("noise transcribed as a fluent sentence while a reply played (22:20 sample)", () => {
  const s = { speechMs: 832, meanProb: 0.77, frames: 108 };
  assert.equal(judgeUtterance("I'm looking for the screen open.", { ...s, nearPlayback: true }).noise, true);
  // the same numbers away from playback stay (a quiet real remark is not dropped there)
  assert.equal(judgeUtterance("I'm looking for the screen open.", s).noise, false);
  // real speech over a reply, at a human rate, still barges in
  assert.equal(judgeUtterance("Stop, that is enough for now.", { speechMs: 1600, meanProb: 0.78, nearPlayback: true }).noise, false);
  assert.equal(judgeUtterance("Stop, that is enough for now.", { speechMs: 900, meanProb: 0.92, nearPlayback: true }).noise, false);
});
test("near playback: weak and brief is noise, the real ones from the same night are kept", () => {
  const np = { nearPlayback: true };
  assert.equal(judgeUtterance("Music something", { speechMs: 896, meanProb: 0.65, ...np }).noise, true);
  assert.equal(judgeUtterance("Music is something we could add later", { speechMs: 896, meanProb: 0.65, ...np }).noise, true);
  // real, near playback, 22:22: 672 ms at 0.98; 22:24: 10 s at 0.8
  assert.equal(judgeUtterance("Okay. I thought it would be not sneaker.", { speechMs: 1504, meanProb: 0.5, ...np }).noise, true);
  assert.equal(judgeUtterance("Yes, go ahead.", { speechMs: 672, meanProb: 0.98, ...np }).noise, false);
  assert.equal(judgeUtterance("Okay so the next thing I want is to look at the deploy log", { speechMs: 10368, meanProb: 0.8, ...np }).noise, false);
});
console.log(`${passed} passed`);

// Adaptive noise floor and margin gate.
import { NoiseFloor, NOISE_CONFIG, speechLevelDb } from "../noise.js";
{
  const f = new NoiseFloor();
  assert.equal(f.floorDb(), null, "no floor before enough background");
  for (let i = 0; i < 100; i++) f.addFrame(1e-4, i * 32); // -40 dBFS power
  assert.equal(f.floorDb(), -40);
  assert.equal(speechLevelDb({ sum: 1e-2 * 10, n: 10 }), -20);
  const quiet = judgeUtterance("Please turn the volume down a little", { meanProb: 0.95, speechMs: 2500, marginDb: 6, speechDb: -34, floorDb: -40 });
  assert.equal(quiet.noise, true, "under 10 dB above the floor is dropped");
  assert.match(quiet.why, /noise floor/);
  const loud = judgeUtterance("Please turn the volume down a little", { meanProb: 0.95, speechMs: 2500, marginDb: 20, speechDb: -20, floorDb: -40 });
  assert.equal(loud.noise, false);
  const unknown = judgeUtterance("Please turn the volume down a little", { meanProb: 0.95, speechMs: 2500 });
  assert.equal(unknown.noise, false, "no floor yet: the gate stays open");
  assert.ok(NOISE_CONFIG.bandpass.highpassHz < NOISE_CONFIG.bandpass.lowpassHz);
  const yeah = judgeUtterance("Yeah.", { meanProb: 0.95, speechMs: 480, marginDb: 14, speechDb: -30, floorDb: -44 });
  assert.equal(yeah.noise, true, "one brief word at 14 dB is dropped (18 dB needed)");
  assert.equal(judgeUtterance("Yeah.", { meanProb: 0.95, speechMs: 480, marginDb: 25, speechDb: -20, floorDb: -45 }).noise, false);
  console.log("noise floor ok");
}
