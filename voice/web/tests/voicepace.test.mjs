import assert from "node:assert/strict";
import { paceFactor, evenRate, EVEN_MIN, EVEN_MAX } from "../voicepace.js";
import { PACE } from "../voicepace-data.js";

// The table: every offered voice, around 1 (the median is 1).
assert.ok(Object.keys(PACE).length >= 54);
const vals = Object.values(PACE).sort((a, b) => a - b);
assert.ok(Math.abs(vals[Math.floor(vals.length / 2)] - 1) < 0.02);

const T = { af_a: 0.8, af_b: 1.2, af_c: 1, af_slow: 0.5, af_fast: 2 };
// A plain voice: its own factor; unknown: 1.
assert.equal(paceFactor("af_a", undefined, T), 0.8);
assert.equal(paceFactor("nobody", undefined, T), 1);
assert.equal(paceFactor(null, undefined, T), 1);
// A blend: the weighted mean of its parts (weights need not sum to 1; both part shapes).
const recipe = (v) => ({ "my:x": [["af_a", 0.5], ["af_b", 0.5]], "my:y": [{ voice: "af_a", weight: 3 }, { voice: "af_c", weight: 1 }] })[v] || null;
assert.equal(paceFactor("my:x", recipe, T), 1);
assert.equal(paceFactor("my:y", recipe, T), 0.85);
assert.equal(paceFactor("my:none", recipe, T), 1);

// The rate: median pace / this voice's pace = 1 / factor, clamped.
assert.equal(evenRate("af_a", { table: T }), 1.25);
assert.equal(evenRate("af_b", { table: T }), 0.833);
assert.equal(evenRate("af_c", { table: T }), 1);
assert.equal(evenRate("af_slow", { table: T }), EVEN_MAX);
assert.equal(evenRate("af_fast", { table: T }), EVEN_MIN);
// His speed x even rate: 2x in a slow voice and 2x in a fast one come out at the same words a second.
const wps = (voice, speed) => T[voice] * speed * evenRate(voice, { table: T });
assert.ok(Math.abs(wps("af_a", 2) - wps("af_b", 2)) < 0.01);

// The setting off: the old behaviour (every voice at 1, his speed as is).
for (const v of ["af_a", "af_b", "af_slow", "my:x", "nobody"]) assert.equal(evenRate(v, { on: false, recipe, table: T }), 1);

// The real table: bf_alice, af_river, the operator's bm_fable stay within the clamp.
for (const v of ["bf_alice", "af_river", "bm_fable", "af_nicole", "zf_xiaoyi"]) {
  const r = evenRate(v);
  assert.ok(r >= EVEN_MIN && r <= EVEN_MAX, v);
  assert.equal(evenRate(v, { on: false }), 1);
}
console.log("voicepace OK");
