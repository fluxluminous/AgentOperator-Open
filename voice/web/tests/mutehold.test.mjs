// Run: node web/tests/mutehold.test.mjs
// The talk-back button's hold is felt (mutehold.js holdFeel; Casey 2026-11-19: [the owner's words, omitted]
// ): a steady pulse from the touch until
// the release or the full hold, then one stronger tap as the state changes. iPhone app: the
// Haptics plugin; a plain browser: navigator.vibrate; neither: nothing, and nothing throws.
import assert from "node:assert/strict";
import { FEEL_PULSE_MS, MUTE_HOLD_MS, holdFeel } from "../mutehold.js";

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

/** Fake timers: run(ms) fires every interval due within ms. */
function clock() {
  let now = 0;
  let next = 1;
  const iv = new Map();
  return {
    setInterval: (f, ms) => (iv.set(next, { f, ms, at: now + ms }), next++),
    clearInterval: (id) => iv.delete(id),
    run(ms) {
      const end = now + ms;
      for (;;) {
        let due = null;
        for (const [id, t] of iv) if (t.at <= end && (!due || t.at < due[1].at)) due = [id, t];
        if (!due) break;
        now = due[1].at;
        due[1].at += due[1].ms;
        due[1].f();
      }
      now = end;
    },
    get live() {
      return iv.size;
    },
  };
}
function fakeHaptics() {
  const calls = [];
  return { calls, impact: (o) => (calls.push(o.style), Promise.resolve()), notification: () => Promise.resolve() };
}

await test("app: felt at the touch, then a steady pulse for the whole hold", () => {
  const c = clock();
  const h = fakeHaptics();
  const f = holdFeel({ haptics: h, timers: c });
  f.start(MUTE_HOLD_MS);
  assert.deepEqual(h.calls, ["LIGHT"], "one tap at the very touch, not one pulse later");
  c.run(MUTE_HOLD_MS - 1);
  const n = h.calls.length;
  assert.ok(n >= Math.floor(MUTE_HOLD_MS / FEEL_PULSE_MS), `pulses all the way through (${n})`);
  assert.ok(h.calls.every((s) => s === "LIGHT"), "the hold's pulse is light");
  assert.ok(f.on);
});

await test("app: the completed hold ends the pulse with one strong tap", () => {
  const c = clock();
  const h = fakeHaptics();
  const f = holdFeel({ haptics: h, timers: c });
  f.start();
  c.run(MUTE_HOLD_MS);
  f.done();
  assert.equal(h.calls.at(-1), "HEAVY", "a distinct stronger tap at the change");
  assert.equal(h.calls.filter((s) => s === "HEAVY").length, 1);
  const n = h.calls.length;
  c.run(2000);
  assert.equal(h.calls.length, n, "nothing after it");
  assert.equal(c.live, 0);
  assert.ok(!f.on);
});

await test("app: let go early, the pulse stops at once and nothing more is felt", () => {
  const c = clock();
  const h = fakeHaptics();
  const f = holdFeel({ haptics: h, timers: c });
  f.start();
  c.run(300);
  f.stop();
  const n = h.calls.length;
  c.run(3000);
  assert.equal(h.calls.length, n);
  assert.ok(!h.calls.includes("HEAVY"), "no change, no strong tap");
  assert.equal(c.live, 0);
});

await test("app: a second touch starts afresh (never two pulses at once)", () => {
  const c = clock();
  const h = fakeHaptics();
  const f = holdFeel({ haptics: h, timers: c });
  f.start();
  f.start();
  assert.equal(c.live, 1);
  f.stop();
  assert.equal(c.live, 0);
});

await test("browser: one buzz for the hold, cancelled on an early release", () => {
  const v = [];
  const f = holdFeel({ vibrate: (p) => (v.push(p), true), timers: clock() });
  f.start(1000);
  assert.deepEqual(v, [1000]);
  f.stop();
  assert.deepEqual(v, [1000, 0], "vibrate(0) ends it at once");
  f.stop();
  assert.deepEqual(v, [1000, 0], "never cancels a vibration it did not start");
});

await test("browser: the completed hold buzzes once more, after a short gap", () => {
  const v = [];
  const f = holdFeel({ vibrate: (p) => (v.push(p), true), timers: clock() });
  f.start(1000);
  f.done();
  assert.deepEqual(v, [1000, 0, [0, 70, 120]]);
});

await test("the app's haptics win over the browser's vibrate", () => {
  const v = [];
  const h = fakeHaptics();
  const c = clock();
  const f = holdFeel({ haptics: h, vibrate: (p) => v.push(p), timers: c });
  f.start();
  f.done();
  assert.deepEqual(v, []);
  assert.ok(h.calls.length >= 2);
});

await test("neither (Safari, the Mac): nothing, and nothing throws", () => {
  const f = holdFeel({ timers: clock() });
  f.start();
  f.stop();
  f.start();
  f.done();
  assert.ok(!f.on);
  const bad = holdFeel({ haptics: { impact: () => { throw new Error("x"); } }, timers: clock() });
  bad.start();
  bad.done();
  const rej = holdFeel({ haptics: { impact: () => Promise.reject(new Error("y")) }, timers: clock() });
  rej.start();
  rej.done();
});

console.log(`${passed} passed`);
