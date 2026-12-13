// Run: node web/tests/waitlog.test.mjs
import assert from "node:assert/strict";
import { createWaitLog, MIN_MS } from "../waitlog.js";
let passed = 0;
const test = (n, f) => { f(); passed++; console.log(`ok - ${n}`); };

function rig() {
  let t = 1000;
  let hid = false;
  const logged = [];
  const w = createWaitLog({ now: () => t, hidden: () => hid });
  const log = (ev, data) => logged.push({ ev, ...data });
  return { w, log, logged, step: (ms) => (t += ms), hide: (v) => (hid = v) };
}

test("Getting audio: one wait from the pill entering it to leaving it, slow kept", () => {
  const r = rig();
  r.w.change("pill", "thinking", r.log);
  r.w.change("pill", "audio-wait", r.log);
  r.step(1200);
  r.w.change("pill", "audio-slow", r.log); // "Speech is slow": the same wait
  r.step(800);
  r.w.change("pill", "speaking", r.log);
  assert.deepEqual(r.logged, [{ ev: "wait", what: "audio-wait", ms: 2000, to: "speaking", hidden: false, hiddenAtStart: false, slow: true }]);
});

test("Reconnecting on the pill", () => {
  const r = rig();
  r.w.change("pill", "reconnecting", r.log);
  r.step(7000);
  r.w.change("pill", "idle", r.log);
  assert.equal(r.logged[0].what, "reconnecting");
  assert.equal(r.logged[0].ms, 7000);
});

test("mic labels map to names, never the label text", () => {
  const r = rig();
  r.w.change("mic", "Starting microphone...", r.log);
  r.step(900);
  r.w.change("mic", "Resuming audio...", r.log);
  r.step(3000);
  r.w.change("mic", "Listening", r.log);
  assert.deepEqual(r.logged.map((x) => [x.what, x.ms, x.to]), [["mic-starting", 900, "mic-resuming"], ["mic-resuming", 3000, "other"]]);
  assert.ok(!JSON.stringify(r.logged).includes("Listening"));
});

test("a wait shorter than nobody could see is not logged", () => {
  const r = rig();
  r.w.change("mic", "Starting...", r.log);
  r.step(MIN_MS - 1);
  r.w.change("mic", "Mic failed, tap to retry", r.log);
  assert.equal(r.logged.length, 0);
});

test("hidden at either end is recorded", () => {
  const r = rig();
  r.hide(true);
  r.w.change("mic", "Reconnecting the microphone", r.log);
  r.hide(false);
  r.step(5000);
  r.w.change("mic", "Mic failed, tap to retry", r.log);
  assert.equal(r.logged[0].hiddenAtStart, true);
  assert.equal(r.logged[0].hidden, false);
  assert.equal(r.logged[0].to, "failed");
});

console.log(`${passed} passed`);
