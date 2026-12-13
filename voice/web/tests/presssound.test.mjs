// Run: node web/tests/presssound.test.mjs
// A remote button's press and release, heard (web/presssound.js), and the three sounds
// themselves (web/cues.js buttonPress, buttonRelease, buttonNothing).
import assert from "node:assert/strict";
import { PressSounds, resultKind, anyTaken, ROUND_END, SOUNDS, RESULT_WAIT_MS, AFTER_PRESS_MS, DeadHoldRepeat, DEAD_REPEAT_EVERY_MS, DEAD_REPEAT_CAP_MS } from "../presssound.js";
import { buttonPress, buttonRelease, buttonNothing, shush, EXTRA_BOOST_DB, Cues, sendingChime, retryPulse, linkBack } from "../cues.js";

let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log("ok  ", name);
  } catch (e) {
    failed++;
    console.log("FAIL", name, "\n   ", e?.message || e);
  }
}

function rig({ on = true } = {}) {
  const c = { t: 0, pending: [], played: [] };
  c.timer = (fn, ms) => c.pending.push([c.t + ms, fn]);
  c.until = (t) => {
    c.pending.sort((a, b) => a[0] - b[0]);
    while (c.pending.length && c.pending[0][0] <= t) {
      const [at, fn] = c.pending.shift();
      c.t = at;
      fn();
    }
    c.t = t;
  };
  const len = { btn_press: 45, btn_release: 45, btn_nothing: 100 };
  c.s = new PressSounds({ play: (n) => (c.played.push([c.t, n]), len[n]), enabled: () => on, now: () => c.t, timer: c.timer });
  return c;
}

await test("resultKind: nothing for false, empty and the remote button's empty answers; else taken", () => {
  for (const r of [false, "", null, "none", "nothing", "unknown", "unsupported", "error", "cannot"]) assert.equal(resultKind(r), "nothing", String(r));
  for (const r of [undefined, true, "done", "hold", "message", "picked", "started", "app"]) assert.equal(resultKind(r), "release", String(r));
  assert.equal(anyTaken(["nothing", "release"]), "release");
  assert.equal(anyTaken(["nothing"]), "nothing");
});
// H-046 (Dec 8): Lightning round's next with nobody to go to answers with the round's end sound
// itself (roundend.js); the release then adds no sound of its own (never the thud or the tap too).
await test("round-end: its own kind, never a thud or a release tap at the up", async () => {
  assert.equal(ROUND_END, "round-end");
  assert.equal(resultKind(ROUND_END), "end");
  assert.equal(anyTaken(["nothing", "end"]), "end");
  assert.equal(anyTaken(["end", "release"]), "release");
  const c = rig();
  c.s.down("k");
  c.t = 300;
  assert.equal(await c.s.up("k", "end"), "end");
  const p = c.s.up("j", Promise.resolve("end"));
  await null; // the answer comes before the wait runs out
  c.until(400);
  assert.equal(await p, "end");
  c.until(1000);
  assert.deepEqual(c.played, [[0, "btn_press"]]);
});
await test("a held press: the press at the down, the release at the up, each at once", async () => {
  const c = rig();
  c.s.down("k");
  c.t = 1500;
  await c.s.up("k", "release");
  assert.deepEqual(c.played, [[0, "btn_press"], [1500, "btn_release"]]);
});
await test("a 0 ms tap: the release (or the thud) waits for its press to end, never over it", async () => {
  const c = rig();
  c.s.down("k");
  const p = c.s.up("k", "nothing");
  assert.deepEqual(c.played, [[0, "btn_press"]]);
  c.until(100);
  assert.equal(await p, "nothing");
  assert.deepEqual(c.played, [[0, "btn_press"], [45 + AFTER_PRESS_MS, "btn_nothing"]]);
});
await test("an action's answer decides it: nothing to act on is the thud; a slow answer counts as taken", async () => {
  const c = rig();
  c.s.down("a");
  c.t = 200;
  const p1 = c.s.up("a", Promise.resolve("nothing"));
  assert.equal(await p1, "nothing");
  c.s.down("b");
  c.t = 400;
  const p2 = c.s.up("b", new Promise(() => {})); // never answers
  c.until(400 + RESULT_WAIT_MS);
  assert.equal(await p2, "release");
  c.s.down("c");
  c.t = 600;
  assert.equal(await c.s.up("c", Promise.reject(new Error("x"))), "nothing");
});
await test("switched off: nothing plays; nothing() is the later thud", async () => {
  const off = rig({ on: false });
  off.s.down("k");
  await off.s.up("k", "release");
  off.s.nothing("silent");
  assert.deepEqual(off.played, []);
  const c = rig();
  c.s.nothing("silent");
  assert.deepEqual(c.played, [[0, "btn_nothing"]]);
});

// --- the sounds ---
const ms = (s) => Math.round((s.samples.length / s.rate) * 1000);
const peakDb = (s) => 20 * Math.log10(s.samples.reduce((m, x) => Math.max(m, Math.abs(x)), 0));
/** Zero crossings per second over the first 20 ms: a rough pitch. */
function pitch(s) {
  const n = Math.round(s.rate * 0.02);
  let z = 0;
  for (let i = 1; i < n; i++) if ((s.samples[i - 1] < 0) !== (s.samples[i] < 0)) z++;
  return z / 2 / 0.02;
}
await test("the three sounds: short (45, 45, 100 ms), at their levels, starting at once", () => {
  const [p, r, n] = [buttonPress(), buttonRelease(), buttonNothing()];
  // Their exact lengths and levels are the cue palette's (palette.js, palette.test.mjs).
  for (const s of [p, r, n]) assert.ok(ms(s) >= 20 && ms(s) <= 120);
  for (const s of [p, r, n]) assert.ok(peakDb(s) > -12, "loud enough for a pocket press");
  // Loud within its first 3 ms (no slow fade in): heard the moment it starts.
  const early = (s) => s.samples.slice(0, Math.round(s.rate * 0.003)).reduce((m, x) => Math.max(m, Math.abs(x)), 0);
  assert.ok(20 * Math.log10(early(p)) > -12);
});
await test("distinct by ear: press high, release a fifth lower, the thud low and soft; none like the existing tones", () => {
  const [p, r, n] = [pitch(buttonPress()), pitch(buttonRelease()), pitch(buttonNothing())];
  assert.ok(p > 1800 && r > 1200 && r < p && n < 300, `${p} ${r} ${n}`);
  // The existing cues: sent glints at 2637 Hz (two of them, 0.25 s), the retry pulse 440 Hz, the
  // link back 440 then 659 Hz, the files 600 to 1040 Hz and 90 ms or longer.
  assert.ok([sendingChime(), retryPulse(), linkBack()].every((c) => ms(c) >= 250), "the other cues are long next to a tap");
  assert.ok(Math.abs(p - 2637) > 300);
});
await test("the silent send's \"shh\": 300 ms of soft hiss, a gentle swell and a falling tail, quiet, the same every time", () => {
  const a = shush();
  const b = shush();
  assert.equal(ms(a), 300);
  assert.ok(peakDb(a) < -10, "quiet");
  assert.deepEqual(Array.from(a.samples.slice(0, 50)), Array.from(b.samples.slice(0, 50)), "a fixed seed");
  const rms = (s0, s1) => {
    let e = 0;
    for (let i = Math.round(s0 * a.rate); i < Math.round(s1 * a.rate); i++) e += a.samples[i] ** 2;
    return Math.sqrt(e / ((s1 - s0) * a.rate));
  };
  assert.ok(rms(0, 0.01) < rms(0.08, 0.12) / 3, "soft attack");
  assert.ok(rms(0.25, 0.3) < rms(0.08, 0.12) / 4, "falling tail");
  assert.ok(pitch(a) > 1500, "a hiss (high, noisy), not a tone");
});
await test("Cues.tap: plays at once on its own two players, alternating, whatever the wait sounds switch", () => {
  const made = [];
  const cues = new Cues({ enabled: false, createAudio: () => {
    const a = { setAttribute() {}, play() { this.played = (this.played || 0) + 1; return Promise.resolve(); } };
    made.push(a);
    return a;
  } });
  globalThis.URL.createObjectURL ||= () => "blob:x";
  const len = cues.tap(SOUNDS.press);
  assert.equal(len, Math.round((buttonPress().samples.length / buttonPress().rate) * 1000));
  cues.tap(SOUNDS.release);
  assert.equal(made.length, 2, "two players");
  assert.ok(made.every((a) => a.played === 1));
  assert.equal(cues.tap("nope"), 0);
  assert.ok(cues.lastFxAt > 0, "the noise floor skips its frames");
});

await test("DeadHoldRepeat: the lock screen's cadence and cap (ButtonLinkPure.swift DeadPressRepeat)", () => {
  assert.equal(DEAD_REPEAT_EVERY_MS, 1200);
  assert.equal(DEAD_REPEAT_CAP_MS, 60_000);
});
await test("DeadHoldRepeat: plays again while held, stops at the release", () => {
  const r = new DeadHoldRepeat();
  assert.deepEqual(r.tick(0, { held: true }), { stop: "off" }, "never on its own");
  assert.equal(r.start(1000), true);
  assert.equal(r.start(1100), false, "already repeating");
  assert.ok(r.on);
  assert.deepEqual(r.tick(2200, { held: true }), { play: true });
  assert.deepEqual(r.tick(3400, { held: true }), { play: true });
  assert.deepEqual(r.tick(4600, { held: false }), { stop: "released" });
  assert.deepEqual(r.stop(4600), { count: 2, ms: 3600 });
  assert.equal(r.on, false);
  assert.equal(r.stop(5000), null, "stopped once");
});
await test("DeadHoldRepeat: stops when the press recovers, and at the cap", () => {
  const r = new DeadHoldRepeat();
  r.start(0);
  assert.deepEqual(r.tick(1200, { held: true, recording: true }), { stop: "recording" });
  r.stop(1200);
  r.start(10_000);
  assert.deepEqual(r.tick(10_000 + DEAD_REPEAT_CAP_MS - 1, { held: true }), { play: true });
  assert.deepEqual(r.tick(10_000 + DEAD_REPEAT_CAP_MS, { held: true }), { stop: "cap" });
  assert.equal(r.start(80_000), false, "still on until stopped");
  r.stop(80_000);
  assert.equal(r.start(90_000), true, "a new failure starts again");
});

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("all passed");
