// Run: node web/tests/bargegate.test.mjs
import assert from "node:assert/strict";
import { BARGE_DEFAULTS as D, loadBargeConfig, selectThreshold, selectMinSpeechMs, frameFeatures, newAcc, addFrame, accFeatures, bargeDecision } from "../bargegate.js";

let passed = 0;
const test = (n, f) => { f(); passed++; console.log(`ok - ${n}`); };

// Synthetic 512-sample frames at 16 kHz.
const tone = (hz, amp, harmonics = [1]) => {
  const f = new Float32Array(512);
  for (let i = 0; i < 512; i++) for (const h of harmonics) f[i] += (amp / h) * Math.sin((2 * Math.PI * hz * h * i) / 16000);
  return f;
};
let seed = 1;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
const noise = (amp) => Float32Array.from({ length: 512 }, () => rnd() * amp);
const run = (mk, frames, floorDb = null, cfg = D) => {
  const acc = newAcc();
  for (let i = 0; i < frames; i++) addFrame(acc, frameFeatures(mk(i)));
  return bargeDecision(acc, floorDb, cfg);
};

test("voice-like: loud harmonic speech passes after the minimum time", () => {
  const d = run(() => tone(140, 0.08, [1, 2, 3]), 20); // about -26 dBFS
  assert.equal(d.ok, true, JSON.stringify(d));
  assert.ok(d.f.levelDb > -40 && d.f.pitch > 0.4);
});
test("not enough voiced time yet: wait, never a pause", () => {
  const d = run(() => tone(140, 0.08, [1, 2, 3]), 10); // 320 ms
  assert.deepEqual([d.ok, d.reason], [false, "wait"]);
});
test("room hum: periodic hum at -60 dBFS (the measured false triggers) is rejected", () => {
  const d = run(() => tone(120, 0.0014, [1, 2]), 40);
  assert.equal(d.ok, false);
  assert.equal(d.reason, "quiet");
  assert.ok(d.f.pitch > 0.4, "hum is periodic, so pitch alone cannot tell it from a voice");
});
test("broadband noise at -60 dBFS is rejected", () => {
  assert.equal(run(() => noise(0.002), 40).ok, false);
});
test("loud broadband hiss is rejected by the voice band", () => {
  const d = run(() => noise(0.5), 20);
  assert.equal(d.ok, false);
  assert.equal(d.reason, "not-voice-band");
});
test("a loud but constant-peak-poor signal: low peak rejected", () => {
  const cfg = { ...D, minLevelDb: -90 };
  assert.equal(run(() => tone(150, 0.004, [1, 2]), 20, null, cfg).reason, "low-peak");
});
test("noise-floor margin applies only when the floor is trustworthy", () => {
  const mk = () => tone(140, 0.08, [1, 2, 3]);
  assert.equal(run(mk, 20, -120).ok, true); // echo-cancelled mic reports -120: ignored
  assert.equal(run(mk, 20, null).ok, true);
  assert.deepEqual([run(mk, 20, -30).ok, run(mk, 20, -30).reason], [false, "no-margin"]);
  assert.equal(run(mk, 20, -45).ok, true);
});
test("measured values: the 9 room-hum false triggers all fail, the real barge-ins pass", () => {
  // speech-frame level (dBFS) and peak from client.log samples of a humming room
  const falses = [[-57.7, -45.6], [-62.8, -47.8], [-58.1, -44.2], [-60, -45.8], [-57.8, -43.7], [-58.7, -44.8], [-63.7, -44.9], [-57.5, -43.5], [-64.5, -46]];
  const reals = [[-26.1, -7.5], [-28, -12], [-30, -13], [-31, -14], [-33, -10], [-35, -13]];
  const mk = ([lv, pk]) => ({ n: 30, sum: 30 * 10 ** (lv / 10), peak: 10 ** (pk / 20), zc: 30 * 0.06, pitch: 30 * 0.5, voiced: 20, ms: 960 });
  for (const x of falses) assert.equal(bargeDecision(mk(x), -120).ok, false, String(x));
  for (const x of reals) assert.equal(bargeDecision(mk(x), -120).ok, true, String(x));
});
test("gate off lets everything through", () => {
  assert.equal(run(() => noise(0.002), 40, null, { ...D, gate: false }).ok, true);
});
test("playback-time thresholds are stricter, normal sensitivity untouched", () => {
  assert.equal(selectThreshold(0.6, true), 0.85);
  assert.equal(selectThreshold(0.6, false), 0.6);
  assert.equal(selectThreshold(0.9, true), 0.9); // a stricter user setting is kept
  assert.equal(selectMinSpeechMs(400, true), 450);
  assert.equal(selectMinSpeechMs(400, false), 400);
  assert.equal(selectMinSpeechMs(800, true), 800);
});
test("localStorage overrides", () => {
  const store = { "vad.playbackThreshold": 0.9, "vad.minLevelDb": -40, "vad.gate": false, "vad.marginDb": "bad", "vad.zcrMax": NaN };
  const cfg = loadBargeConfig((k, d) => (k in store ? store[k] : d));
  assert.equal(cfg.playbackThreshold, 0.9);
  assert.equal(cfg.minLevelDb, -40);
  assert.equal(cfg.gate, false);
  assert.equal(cfg.marginDb, D.marginDb); // wrong type ignored
  assert.equal(cfg.zcrMax, D.zcrMax);
  assert.equal(loadBargeConfig(() => { throw new Error("x"); }).minPeakDb, D.minPeakDb);
});
test("accFeatures of an empty accumulator", () => {
  assert.equal(accFeatures(newAcc()).levelDb, null);
});
console.log(`${passed} passed`);
