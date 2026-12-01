// Run: node web/tests/palette.test.mjs
// The cue palette (palette.js): every event has a cue, every cue is short, silent at its ends,
// at one loudness, within its level bounds, the same every time, told apart from every other,
// and the app's bundled copies are the same renders. No audio is played.
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { PALETTE, EVENTS, ORDER, ALIASES, RATE, MAX_MS, MAX_FINAL_MS, LOUDNESS_DB, PEAK_CAP_DB, renderCue, loudnessDb, peakDb } from "../palette.js";
import { parseWav, EXTRA_BOOST_DB, CHIME_BOOST_DB, CUE_PEAK_MAX_DB } from "../cues.js";
import { similarity, features } from "../dev/cuestats.mjs";
import { soundRows } from "../soundlist.js";

let passed = 0;
const test = (n, f) => { f(); passed++; console.log(`ok - ${n}`); };
const names = Object.keys(PALETTE);
const R = {};
for (const n of names) R[n] = renderCue(n).samples;

test("every named event maps to a cue that exists, and every cue is some event's", () => {
  for (const [ev, cue] of Object.entries(EVENTS)) assert.ok(PALETTE[cue], `${ev} -> ${cue}`);
  for (const n of names) assert.ok(Object.values(EVENTS).includes(n), `${n} has no event`);
  for (const [old, now] of Object.entries(ALIASES)) assert.ok(PALETTE[now] && !PALETTE[old], old);
});

test("every cue the page plays by name is in the palette (or an old alias)", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const played = new Set([...app.matchAll(/cues\.chime\(\s*"([a-z_]+)"/g)].map((m) => m[1]));
  for (const m of app.matchAll(/cues\.chime\(([^"()]*\?[^()]*)\)/g)) for (const q of m[1].matchAll(/"([a-z_]+)"/g)) played.add(q[1]); // chime(on ? "a" : "b")
  assert.ok(played.size >= 10, [...played].join());
  for (const n of played) assert.ok(PALETTE[n] || ALIASES[n], `app.js plays "${n}"`);
});

test("short: under 350 ms (the final failure under 400), as long as said, under the 400 ms speech minimum", () => {
  for (const n of names) {
    const ms = (R[n].length / RATE) * 1000;
    assert.ok(Math.abs(ms - PALETTE[n].ms) < 1, n);
    assert.ok(ms <= (n === "send_failed" ? MAX_FINAL_MS : MAX_MS), `${n} ${ms} ms`);
    assert.ok(ms < 400, n);
  }
  assert.ok(PALETTE.send_failed.ms > PALETTE.send_retry.ms); // final is longer than "will retry"
});

test("silent ends (no click) and a fast start (heard at once)", () => {
  for (const n of names) {
    const x = R[n];
    const pk = Math.max(...x.map(Math.abs));
    assert.ok(Math.abs(x[0]) < pk * 0.05 && Math.abs(x[x.length - 1]) < pk * 0.02, n);
    const firstLoud = x.findIndex((v) => Math.abs(v) > pk * 0.1);
    assert.ok(firstLoud / RATE < 0.06, `${n} starts late`); // within 60 ms (a swell may build after)
  }
});

test("one loudness for all, peaks under the cap; the trims are small and say why", () => {
  for (const n of names) {
    const L = loudnessDb(R[n]);
    const P = peakDb(R[n]);
    assert.ok(P <= PEAK_CAP_DB + 0.01, `${n} peak ${P}`);
    // at the common loudness, unless its peak held it under (a click)
    assert.ok(Math.abs(L - LOUDNESS_DB) < 0.3 || Math.abs(P - PEAK_CAP_DB) < 0.05, `${n} loudness ${L}`);
    assert.ok(Math.abs(PALETTE[n].trimDb) <= 8, n);
  }
  // the repeating sounds sit under the rest; the wake and the button clicks over
  assert.ok(PALETTE.sending.trimDb < 0 && PALETTE.link_down.trimDb < 0);
  assert.ok(PALETTE.wake.trimDb > 0 && PALETTE.btn_press.trimDb > 0);
});

test("at the default cue volume every cue lands in one band (no surprises), never clipped", () => {
  const levels = names.map((n) => {
    const g = Math.min(LOUDNESS_DB + (-24 + CHIME_BOOST_DB + EXTRA_BOOST_DB[n]), Infinity);
    const pk = peakDb(R[n]) + (-24 + CHIME_BOOST_DB + EXTRA_BOOST_DB[n]);
    return { n, loud: g, pk };
  });
  for (const { n, loud, pk } of levels) {
    assert.ok(loud >= -50 && loud <= -30, `${n} ${loud}`);
    assert.ok(Math.min(pk, CUE_PEAK_MAX_DB) <= CUE_PEAK_MAX_DB, n);
  }
});

test("the same render every time (noise is seeded)", () => {
  for (const n of ["shh", "sending", "cancel", "btn_press"]) assert.deepEqual(Array.from(renderCue(n).samples), Array.from(R[n]));
  const a = renderCue("listen_start").samples;
  a[100] = 9;
  assert.notEqual(renderCue("listen_start").samples[100], 9); // callers get their own copy
});

test("they evoke what they do: contours and kinds", () => {
  const f = Object.fromEntries(names.map((n) => [n, features(R[n], RATE)]));
  assert.equal(f.listen_start.direction, "rising"); // opening: up
  assert.equal(f.listen_stop.direction, "falling"); // closing: down
  assert.equal(f.sending.direction, "rising"); // leaving: a sweep up
  assert.ok(f.shh.noisiness > 0.2 && f.shh.centroid > 3000 && f.shh.attackMs >= 40, JSON.stringify(f.shh)); // a soft hiss
  assert.equal(f.cancel.direction, "falling");
  assert.equal(f.send_retry.direction, "rising"); // the second thunk lifts: not the end
  assert.equal(f.send_failed.direction, "falling"); // final: sags
  assert.ok(f.send_failed.pitch < f.send_retry.pitch); // and lower
  assert.equal(f.link_up.direction, "rising");
  assert.equal(f.link_down.direction, "falling");
  assert.equal(f.link_failed.direction, "level"); // a buzz
  assert.ok(f.btn_press.ms <= 40 && f.btn_release.ms <= 40 && f.btn_press.pitch > f.btn_release.pitch); // tiny clicks, down higher
  assert.ok(f.btn_nothing.pitch < 300); // dull
  assert.equal(f.handsfree_on.direction, "rising");
  assert.equal(f.handsfree_off.direction, "falling");
  assert.equal(f.pause.direction, "falling");
  assert.equal(f.resume.direction, "rising");
});

test("no two cues are near-identical; a cue shifted only in pitch would be", () => {
  // calibration: each cue against itself up a minor third (resampled): what "only pitch" scores
  const shift = (x, k) => {
    const out = new Float32Array(Math.floor(x.length / k));
    for (let i = 0; i < out.length; i++) {
      const p = i * k, j = Math.floor(p);
      out[i] = x[j] + (x[Math.min(j + 1, x.length - 1)] - x[j]) * (p - j);
    }
    return out;
  };
  const self = names.map((n) => similarity(R[n], shift(R[n], 1.189), RATE)).sort((a, b) => a - b);
  const selfMedian = self[Math.floor(self.length / 2)];
  let worst = [0, ""];
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      const s = similarity(R[names[i]], R[names[j]], RATE);
      if (s > worst[0]) worst = [s, `${names[i]} / ${names[j]}`];
      assert.ok(s < 0.8, `${names[i]} / ${names[j]}: ${s.toFixed(3)}`);
    }
  }
  assert.ok(worst[0] < selfMedian, `${worst[1]} ${worst[0].toFixed(2)} vs pitch-only ${selfMedian.toFixed(2)}`);
});

test("the app's bundled cues are these renders (one source); every Settings row is a cue", () => {
  const dir = new URL("../../ios/www/cues/", import.meta.url);
  for (const n of names) {
    const p = new URL(`${n}.wav`, dir);
    assert.ok(existsSync(p), `ios/www/cues/${n}.wav (run node voice/ios/scripts/make-action-sounds.mjs)`);
    const b = readFileSync(p);
    const { samples, rate } = parseWav(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    assert.equal(rate, RATE);
    assert.equal(samples.length, R[n].length, n);
    // the same shape: a fixed gain of the render (within 16 bit rounding)
    const k = samples.reduce((a, v, i) => a + v * R[n][i], 0) / R[n].reduce((a, v) => a + v * v, 0);
    const err = samples.reduce((m, v, i) => Math.max(m, Math.abs(v - k * R[n][i])), 0);
    assert.ok(err < 1e-3, `${n} differs from its render (${err})`);
  }
  assert.deepEqual(soundRows().map((r) => r.name), ORDER);
  assert.deepEqual([...ORDER].sort(), [...names].sort());
  for (const r of soundRows()) assert.ok(r.label && r.metaphor && r.when, r.name);
});

console.log(`${passed} passed`);
