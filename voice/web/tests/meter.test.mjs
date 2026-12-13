// Run: node web/tests/meter.test.mjs
// 2026-11-16 3:12 PM: after 92 minutes in the background (rAF paused, mic frames still fed)
// the meter's queue held ~170k levels and Math.max(...queue) threw "Maximum call stack size
// exceeded" on every tick. The meter now keeps a running peak, so a long gap costs nothing.
import assert from "node:assert/strict";

let rafCb = null;
let clock = 0;
globalThis.performance = { now: () => clock };
globalThis.requestAnimationFrame = (f) => { rafCb = f; return 1; };
globalThis.cancelAnimationFrame = () => { rafCb = null; };
globalThis.window = { devicePixelRatio: 1 };
globalThis.document = { documentElement: {} };
globalThis.getComputedStyle = () => ({ getPropertyValue: () => "" });
const { LevelMeter } = await import("../meter.js");

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}
const canvas = () => ({
  dataset: {}, clientWidth: 48, clientHeight: 20, width: 0, height: 0,
  getContext: () => ({ clearRect() {}, fillRect() {} }),
});
const frame = (amp) => new Float32Array(128).fill(amp);

test("a long background gap of frames does not overflow the stack", () => {
  const m = new LevelMeter(canvas());
  m.setMode("live");
  for (let i = 0; i < 300000; i++) m.feed(frame(0.01));
  clock = 1000;
  m.feed(frame(0.5));
  assert.doesNotThrow(() => rafCb(1000));
  assert.ok(m.levels[m.levels.length - 1] > 0.8, "newest bar is the loudest frame");
});

test("the newest bar is the peak since the last draw, then resets", () => {
  const m = new LevelMeter(canvas());
  m.setMode("live");
  clock = 2000;
  m.feed(frame(0.001));
  m.feed(frame(0.3));
  m.feed(frame(0.001));
  rafCb(2000);
  const first = m.levels[m.levels.length - 1];
  assert.ok(first > 0.8);
  clock = 2040;
  rafCb(2040); // no frames since: peak was reset, bars do not shift
  assert.equal(m.levels[m.levels.length - 1], first);
});

test("a stall flattens the bars", () => {
  const m = new LevelMeter(canvas());
  m.setMode("live");
  m.feed(frame(0.3));
  clock += 1000; // over STALL_MS with no frame
  rafCb(clock + 5000);
  assert.ok(m.levels.every((v) => v === 0));
});

console.log(`\n${passed} passed`);
