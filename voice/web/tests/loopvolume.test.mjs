// Run: node web/tests/loopvolume.test.mjs
// The thinking and listening sounds' own volume and their rise in noisy places (loopvolume.js,
// cues.js; Casey 2026-12-08).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Cues, normalize } from "../cues.js";
import { louderFactor, LOUD_PEAK_MAX_DB } from "../cueplan.js";
import { LOOP_VOLUME, AMBIENT, AmbientBoost, clipAmbientDb, boostFor, clampLoopDb, loopVolumeFactor, loopDbText } from "../loopvolume.js";
import { SYNCED, placeOf } from "../settings.js";

// Nothing in this feature may open the mic or touch the audio session: every such door is a trap.
const opened = [];
const trap = (name) => (...a) => {
  opened.push(name);
  throw new Error(`${name} called`);
};
Object.defineProperty(globalThis, "navigator", { value: { mediaDevices: { getUserMedia: trap("getUserMedia") } }, configurable: true });
globalThis.Capacitor = { Plugins: new Proxy({}, { get: (_, p) => new Proxy({}, { get: (_, m) => trap(`Capacitor.${String(p)}.${String(m)}`) }) }) };
globalThis.AudioContext = function () {
  trap("AudioContext")();
};

let passed = 0;
const tests = [];
const test = (n, f) => tests.push([n, f]);

const fakeAudio = () => ({ src: "", loop: false, volume: 1, paused: true, ended: false, plays: 0, setAttribute() {}, play() { this.plays++; this.paused = false; return Promise.resolve(); }, pause() { this.paused = true; } });
const pad = (n = 24000) => ({ samples: new Float32Array(n).map((_, i) => Math.sin(i / 9) * 0.8), rate: 24000 });
/** A Cues with both loops loaded (the pad shapes and levels as cues.js makes them). */
function loaded(opts = {}) {
  const c = new Cues({ createAudio: fakeAudio, ...opts });
  c.raw.tone = normalize(pad(), -21);
  c.raw.listening = normalize(pad(), -20);
  c._load = () => Promise.resolve();
  return c;
}
/** Today's loop gain, as cues.js computed it before this change (gain, then louderFactor). */
function todays(c, name) {
  const think = name !== "listening";
  const g = think ? c.gain("ambient") : c.gain("chime", name);
  const r = c.raw[name];
  const peak = r.samples.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
  return g * louderFactor(c.louder[think ? "thinking" : "listening"], peak * g);
}
const close = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps * Math.max(1, Math.abs(b));

test("the default is today's loudness exactly, for both loops, with and without the route's rise", () => {
  for (const levelDb of [-36, -24, -6]) {
    const c = loaded({ levelDb });
    assert.equal(c.loopDb, 0);
    assert.equal(c.ambientDb, 0);
    for (const name of ["tone", "listening"]) assert.equal(c.loopGain(name), todays(c, name), `${name} at ${levelDb}`);
    c.louder = { thinking: 6, listening: 6 };
    for (const name of ["tone", "listening"]) assert.equal(c.loopGain(name), todays(c, name), `${name} louder at ${levelDb}`);
  }
  assert.equal(LOOP_VOLUME.defaultDb, 0);
  assert.equal(loopVolumeFactor(LOOP_VOLUME.defaultDb), 1);
  assert.equal(clampLoopDb(null), 0);
  assert.equal(clampLoopDb("x"), 0);
});

test("the shell's thinking pad (page away) is unchanged at the default", () => {
  const a = loaded();
  const b = loaded({ loopDb: 0 });
  assert.equal(a.thinkingWavB64(0), b.thinkingWavB64(0));
  const lowered = loaded({ loopDb: -12 });
  assert.notEqual(lowered.thinkingWavB64(0), a.thinkingWavB64(0));
  assert.ok(lowered.lastThinkWav.peakDb < a.lastThinkWav.peakDb - 11.9, JSON.stringify(lowered.lastThinkWav));
});

test("the slider moves both loops by the same dB; the lowest step is silent", () => {
  for (const db of [-20, -6, 3, 12]) {
    const c = loaded();
    const base = { tone: c.loopGain("tone"), listening: c.loopGain("listening") };
    c.setLoopVolume(db);
    for (const name of ["tone", "listening"]) assert.ok(close(c.loopGain(name), base[name] * Math.pow(10, db / 20)), `${name} ${db}`);
  }
  const c = loaded();
  c.setLoopVolume(LOOP_VOLUME.minDb);
  assert.equal(c.loopGain("tone"), 0);
  assert.equal(c.loopGain("listening"), 0);
  assert.equal(loopDbText(LOOP_VOLUME.minDb), "Off");
  assert.equal(loopDbText(0), "0 dB");
  assert.equal(loopDbText(4), "+4 dB");
  assert.equal(clampLoopDb(99), LOOP_VOLUME.maxDb);
  assert.equal(clampLoopDb(-99), LOOP_VOLUME.minDb);
});

test("louder never clips: the peak stays under the cap at the loudest settings", () => {
  const c = loaded({ levelDb: -6, loopDb: 12 });
  c.louder = { thinking: 30, listening: 30 };
  c.setAmbientDb(AMBIENT.maxBoostDb);
  for (const name of ["tone", "listening"]) {
    const peak = c.raw[name].samples.reduce((m, x) => Math.max(m, Math.abs(x)), 0) * c.loopGain(name);
    assert.ok(20 * Math.log10(peak) <= LOUD_PEAK_MAX_DB + 1e-6, `${name} ${20 * Math.log10(peak)}`);
    assert.ok(peak < 1);
  }
});

test("the noisy-place rise is never below the slider's level and is bounded", () => {
  for (const loopDb of [-12, 0, 6]) {
    const c = loaded({ loopDb });
    const at = { tone: c.loopGain("tone"), listening: c.loopGain("listening") };
    for (const rise of [0, 3, 9, 15, 40]) {
      c.setAmbientDb(rise);
      for (const name of ["tone", "listening"]) {
        assert.ok(c.loopGain(name) >= at[name] - 1e-12, `${name} ${loopDb} ${rise}`);
        assert.ok(c.loopGain(name) <= at[name] * Math.pow(10, rise / 20) * (1 + 1e-9));
      }
    }
  }
  for (const lv of [-120, -90, -70, -60, -40, -10, 0]) {
    const b = boostFor(lv);
    assert.ok(b >= 0 && b <= AMBIENT.maxBoostDb, `${lv} -> ${b}`);
  }
  assert.equal(boostFor(-120), 0);
  assert.equal(boostFor(AMBIENT.quietDb), 0);
  assert.equal(boostFor(-10), AMBIENT.maxBoostDb);
});

test("the rise is smooth: slow attack, slower release, no pumping, fades without readings", () => {
  let t = 0;
  const a = new AmbientBoost({ now: () => t });
  assert.equal(a.boostDb(), 0); // nothing measured: the slider's level
  const first = a.measure(-40, "hold-clip");
  assert.ok(first.boostDb <= AMBIENT.maxBoostDb / 2 + 1e-9, JSON.stringify(first)); // never full at once
  const steps = [first.boostDb];
  for (let i = 0; i < 8; i++) {
    t += 20_000;
    steps.push(a.measure(-40, "hold-clip").boostDb);
  }
  for (let i = 1; i < steps.length; i++) assert.ok(steps[i] >= steps[i - 1] - 0.2, `rises steadily ${steps}`);
  assert.ok(steps.at(-1) >= AMBIENT.maxBoostDb - 1, `settles near the top ${steps}`);
  assert.ok(steps.at(-1) <= AMBIENT.maxBoostDb);
  // One quiet talk in a loud place moves it down only partly (no pumping).
  t += 20_000;
  const oneQuiet = a.measure(-120, "hold-clip").boostDb;
  assert.ok(oneQuiet > 0 && oneQuiet < steps.at(-1), `${oneQuiet}`);
  // Alternating readings: the rise stays in a narrow band, never jumping between the extremes.
  const b = new AmbientBoost({ now: () => t });
  const seen = [];
  for (let i = 0; i < 30; i++) {
    t += 15_000;
    seen.push(b.measure(i % 2 ? -45 : -60, "hold-clip").boostDb);
  }
  const tail = seen.slice(10);
  assert.ok(Math.max(...tail) - Math.min(...tail) < 5, `band ${Math.min(...tail)}..${Math.max(...tail)}`);
  // No reading for a while: back towards the slider's level, half every releaseHalfMs.
  const before = b.boostDb();
  t += AMBIENT.releaseHalfMs;
  assert.ok(b.boostDb() < before && b.boostDb() >= 0);
  t += AMBIENT.releaseHalfMs * 20;
  assert.ok(b.boostDb() < 0.01);
  assert.equal(b.measure(null), null);
  assert.equal(b.measure(NaN), null);
});

test("a loop that is sounding keeps its level; the next start takes the rise", async () => {
  const c = loaded();
  await c.startAmbient();
  const src = c.pad.src;
  const plays = c.pad.plays;
  assert.equal(c.setAmbientDb(6), true);
  assert.equal(c.pad.src, src); // no restart, no jump mid-loop
  assert.equal(c.pad.plays, plays);
  c.stopAmbient(0);
  await c.startAmbient();
  assert.notEqual(c.pad.src, src);
  assert.equal(c.setAmbientDb(6), false);
  assert.equal(c.setAmbientDb(-4), true);
  assert.equal(c.ambientDb, 0); // never negative
  c.stopAmbient(0);
});

test("the background of a recorded clip: the quiet frames between words", () => {
  const rate = 16000;
  const noise = (db, n) => {
    const a = Math.pow(10, db / 20) * Math.sqrt(3); // uniform noise of that mean power
    let s = 12345;
    return new Float32Array(n).map(() => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648 * 2 - 1) * a);
  };
  const clip = noise(-50, rate * 3);
  for (let i = 0; i < clip.length; i++) if (Math.floor(i / 8000) % 2 === 0) clip[i] += Math.sin(i / 5) * 0.3; // words on and off
  const lv = clipAmbientDb(clip, rate);
  assert.ok(Math.abs(lv - -50) < 2, `${lv}`);
  assert.equal(clipAmbientDb(new Float32Array(rate * 2), rate), -120); // the phone's zeros: quiet
  assert.equal(clipAmbientDb(new Float32Array(rate * 0.5), rate), null); // too short to say
  assert.equal(clipAmbientDb(null), null);
});

test("never opens the mic or touches the audio session", async () => {
  let t = 0;
  const a = new AmbientBoost({ now: () => t });
  a.measure(clipAmbientDb(new Float32Array(32000).fill(0.01)), "hold-clip");
  const c = loaded();
  c.setLoopVolume(5);
  c.setAmbientDb(a.appliedDb());
  await c.startAmbient();
  await c.startListen();
  c.thinkingWavB64(3);
  c.stopAmbient(0);
  c.stopListen(0);
  assert.deepEqual(opened, []);
  const src = readFileSync(new URL("../loopvolume.js", import.meta.url), "utf8").replace(/\/\/.*$/gm, "");
  for (const bad of ["getUserMedia", "mediaDevices", "AudioContext", "Capacitor", "setCategory", "audioSession", "ptt.start", "vad.start"]) assert.ok(!src.includes(bad), bad);
  // The app's two hooks read clips and set a number; they open nothing.
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  for (const fn of ["noteAmbient", "noiseRise"]) {
    const m = app.match(new RegExp(`function ${fn}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`));
    assert.ok(m, fn);
    for (const bad of ["getUserMedia", "mediaDevices", "Capacitor", "ptt.", "vad.", "micOn", "startMic", "audioLock", "shareAlwaysOn"]) assert.ok(!m[0].includes(bad), `${fn}: ${bad}`);
  }
});

test("both settings are per device and synced with the bridge", () => {
  assert.equal(SYNCED.thinkListenDb, "device");
  assert.equal(SYNCED.thinkListenNoise, "device");
  assert.deepEqual(placeOf("fleetvoice.thinkListenDb", "dev-1"), { scope: "device:dev-1", key: "thinkListenDb" });
  assert.deepEqual(placeOf("fleetvoice.thinkListenNoise", "dev-1"), { scope: "device:dev-1", key: "thinkListenNoise" });
  const py = readFileSync(new URL("../../bridge/app/settings.py", import.meta.url), "utf8");
  assert.match(py, /"thinkListenDb": \{"scope": "device", "type": "number", "min": -30, "max": 12, "step": 1, "default": 0,/);
  assert.match(py, /"thinkListenNoise": \{"scope": "device", "type": "bool", "default": False,/);
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /id="thinkListenRange" type="range" min="-30" max="12" step="1" value="0"/);
  assert.match(html, /<input id="thinkListenNoiseToggle" type="checkbox"> Louder in noisy places<\/label>/);
  assert.match(html, />Thinking and listening sounds <output id="thinkListenOut">0 dB<\/output>/);
});

for (const [name, f] of tests) {
  try {
    await f();
    passed++;
  } catch (err) {
    console.error(`FAIL ${name}\n`, err);
    process.exitCode = 1;
  }
}
console.log(`${passed}/${tests.length} passed`);
