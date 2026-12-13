// Run: node web/tests/cueplan.test.mjs
// cueplan.js (2026-11-30): no listening loop on a loudspeaker, louder thinking there and in
// driving mode, louder listening on a headset in driving mode. The phone's twin (CueLoud,
// SpeakerGatePure.swift) is checked against the same table by ios/scripts/test-speakergate.sh.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cueRoute, cuePlan, clampLouderDb, louderFactor, LOUDER, LOUD_PEAK_MAX_DB, PERSONAL_PORTS, OPEN_PORTS } from "../cueplan.js";
import { HEADSET_PORTS, BUILTIN_PORTS, routeClass } from "../routewatch.js";
import { Cues, parseWav, pulsedPad, normalize } from "../cues.js";
import { pickLoop } from "../statesound.js";

let passed = 0;
const tests = [];
const test = (n, f) => tests.push([n, f]);

test("routes: personal headsets, loudspeakers the mic hears, unknown", () => {
  for (const p of ["Headphones", "BluetoothA2DPOutput", "BluetoothHFP", "BluetoothLE", "USBAudio"]) assert.equal(cueRoute({ outputs: [p] }), "headset", p);
  for (const p of ["Speaker", "Receiver", "CarAudio", "AirPlay", "LineOut"]) assert.equal(cueRoute({ outputs: [p] }), "open", p);
  assert.equal(cueRoute({ outputs: ["BluetoothHFP:Zest's AirPods"] }), "headset", "a port with its name");
  assert.equal(cueRoute({ outputs: ["Speaker", "BluetoothA2DPOutput"] }), "headset", "a headset among the outputs wins");
  assert.equal(cueRoute(null), "unknown", "no shell, no route");
  assert.equal(cueRoute({ outputs: [] }), "unknown");
  assert.equal(cueRoute({ outputs: ["HDMI"] }), "unknown");
  // Every port the speaker gate knows is placed, and it agrees on the phone's own speaker.
  for (const p of [...HEADSET_PORTS, ...BUILTIN_PORTS]) assert.ok(PERSONAL_PORTS.has(p) || OPEN_PORTS.has(p), p);
  for (const p of BUILTIN_PORTS) assert.equal(routeClass({ outputs: [p] }), "builtin");
});

test("the decision table: loop x route x driving -> play, gain", () => {
  const T = LOUDER.thinkingSpeakerDb, D = LOUDER.thinkingDrivingDb, L = LOUDER.listeningDrivingDb;
  const table = [
    // loop, route, driving, play, gainDb
    ["listening", "headset", false, true, 0],
    ["listening", "headset", true, true, L],
    ["listening", "open", false, false, 0],
    ["listening", "open", true, false, 0],
    ["listening", "unknown", false, true, 0],
    ["listening", "unknown", true, true, 0],
    ["thinking", "headset", false, true, 0],
    ["thinking", "headset", true, true, D],
    ["thinking", "open", false, true, T],
    ["thinking", "open", true, true, T],
    ["thinking", "unknown", false, true, 0],
    ["thinking", "unknown", true, true, D],
  ];
  for (const [loop, route, driving, play, gainDb] of table) {
    assert.deepEqual(cuePlan(loop, { route, driving }), { play, gainDb }, `${loop} ${route} driving=${driving}`);
  }
  assert.deepEqual([T, D, L], [6, 6, 6], "about +6 dB to start");
  assert.deepEqual(cuePlan("sending", { route: "open", driving: true }), { play: true, gainDb: 0 }, "other loops untouched");
});

test("the tunables: clamped 0 to 30, unset or bad is the default", () => {
  assert.deepEqual(cuePlan("thinking", { route: "open", thinkingDb: 9 }), { play: true, gainDb: 9 });
  assert.deepEqual(cuePlan("thinking", { route: "headset", driving: true, thinkingDb: 0 }), { play: true, gainDb: 0 });
  assert.deepEqual(cuePlan("listening", { route: "headset", driving: true, listeningDb: 40 }), { play: true, gainDb: 30 });
  assert.deepEqual(cuePlan("thinking", { route: "headset", driving: true, thinkingDb: 24 }), { play: true, gainDb: 24 }, "above the old 12 dB limit");
  assert.deepEqual(cuePlan("listening", { route: "headset", driving: true, listeningDb: -3 }), { play: true, gainDb: 0 });
  assert.equal(clampLouderDb(null, 6), 6);
  assert.equal(clampLouderDb("", 6), 6);
  assert.equal(clampLouderDb("x", 6), 6);
  assert.equal(clampLouderDb("4", 6), 4);
});

test("louderFactor: the gain, never past the -12 dBFS ceiling, never quieter", () => {
  const pk = Math.pow(10, -45 / 20);
  assert.ok(Math.abs(20 * Math.log10(louderFactor(6, pk)) - 6) < 1e-9);
  assert.equal(louderFactor(0, pk), 1);
  const near = Math.pow(10, -15 / 20);
  assert.ok(Math.abs(20 * Math.log10(louderFactor(6, near) * near) - LOUD_PEAK_MAX_DB) < 1e-9, "capped at the ceiling");
  assert.equal(louderFactor(6, Math.pow(10, -6 / 20)), 1, "already over the ceiling: unchanged, never cut");
  assert.equal(louderFactor(6, 0), 1);
  // The real pads at the default cue level (-44 / -45 dBFS peak): +30 dB is still under the ceiling.
  for (const padPeakDb of [-44, -45]) {
    const p = Math.pow(10, padPeakDb / 20);
    assert.ok(20 * Math.log10(louderFactor(30, p) * p) <= LOUD_PEAK_MAX_DB + 1e-9, "never past -12 dBFS at the limit");
  }
});

test("Cues: the loops are baked louder by the plan's dB, same samples, other cues untouched", () => {
  const pad = parseWav(readFileSync(new URL("../sounds/ambient.wav", import.meta.url)).buffer);
  const c = new Cues({ createAudio: () => ({ setAttribute() {} }) });
  c.raw.tone = pulsedPad(pad);
  c.raw.listening = normalize(pad, -20);
  const t0 = c.loopGain("tone"), l0 = c.loopGain("listening");
  assert.ok(Math.abs(20 * Math.log10(t0) - -24) < 1e-9, "default: the cue level as before");
  assert.equal(c.setLouder("thinking", 6), true);
  assert.equal(c.setLouder("thinking", 6), false, "no change, no restart");
  assert.ok(Math.abs(20 * Math.log10(c.loopGain("tone") / t0) - 6) < 1e-9, "thinking +6 dB");
  assert.equal(c.loopGain("listening"), l0, "listening unchanged");
  c.setLouder("listening", 6);
  assert.ok(Math.abs(20 * Math.log10(c.loopGain("listening") / l0) - 6) < 1e-9, "listening +6 dB");
  // the peak of the baked thinking loop: -45 + 6 = -39 dBFS
  const peak = c.raw.tone.samples.reduce((m, x) => Math.max(m, Math.abs(x)), 0) * c.loopGain("tone");
  assert.ok(Math.abs(20 * Math.log10(peak) - -39) < 0.2, `peak ${20 * Math.log10(peak)}`);
  // a loud cue level: the ceiling holds
  c.setLevel(0);
  const loud = c.raw.tone.samples.reduce((m, x) => Math.max(m, Math.abs(x)), 0) * c.loopGain("tone");
  assert.ok(20 * Math.log10(loud) <= LOUD_PEAK_MAX_DB + 1e-9 || Math.abs(c.loopGain("tone") - c.gain("ambient")) < 1e-12);
  // a short cue's gain does not move
  c.setLevel(-24);
  assert.equal(c.cueGain("listen_start", new Float32Array([0.5])), new Cues().cueGain("listen_start", new Float32Array([0.5])));
});

test("Cues: a playing thinking loop restarts at the new level; a stopped one waits for its start", async () => {
  const c = new Cues({ createAudio: () => ({ setAttribute() {}, play: () => Promise.resolve(), pause() {}, volume: 1 }) });
  const calls = [];
  c.stopAmbient = () => calls.push("stop");
  c.startAmbient = () => calls.push("start");
  c.setLouder("thinking", 6);
  assert.deepEqual(calls, [], "not playing: nothing restarts");
  c.playing = true;
  c.setLouder("thinking", 0);
  assert.deepEqual(calls, ["stop", "start"]);
});

test("with the state sounds: on a loudspeaker the listening loop is silent and nothing plays under it", () => {
  const listenSound = cuePlan("listening", { route: cueRoute({ outputs: ["Speaker"] }) }).play;
  assert.equal(pickLoop({ listening: true, thinking: true, listenSound }), null);
  assert.equal(pickLoop({ thinking: true, listenSound }), "thinking", "the thinking loop still plays");
  assert.equal(pickLoop({ listening: true, listenSound: cuePlan("listening", { route: "headset" }).play }), "listening");
});

for (const [n, f] of tests) {
  await f();
  passed++;
  console.log(`ok - ${n}`);
}
console.log(`${passed} passed`);
