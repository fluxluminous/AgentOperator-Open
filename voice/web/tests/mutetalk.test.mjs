// Run: node web/tests/mutetalk.test.mjs
// Muted, the mute button is the one surface (mutehold.js: press and hold to
// unmute; holding on past the unmute starts listening). bindMuteHold on a fake button, short times (the real ones are
// MUTE_HOLD_MS and MUTE_TALK_GRACE_MS): a hold shorter than the threshold does nothing; a hold to
// the threshold let go within the grace only unmutes; held on past the grace it talks (talk.begin),
// its moves are the talk's and its release ends the talk; a hold that mutes never talks.
import assert from "node:assert/strict";
import { MUTE_HOLD_MS, MUTE_TALK_GRACE_MS, bindMuteHold } from "../mutehold.js";

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

globalThis.window ??= { addEventListener() {} };
globalThis.document ??= {
  visibilityState: "visible",
  addEventListener() {},
  createElement: () => ({ setAttribute() {}, className: "" }),
};

function fakeButton() {
  const on = new Map();
  return {
    dataset: {},
    style: { setProperty() {} },
    offsetWidth: 100,
    addEventListener: (t, f) => (on.get(t) || on.set(t, []).get(t)).push(f),
    querySelector: () => null,
    prepend() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 100 }),
    setPointerCapture() {},
    matches: () => false,
    getAttribute: () => null,
    fire(type, props = {}) {
      const e = { type, pointerId: 1, isPrimary: true, pointerType: "touch", button: 0, clientX: 50, clientY: 50, preventDefault() {}, ...props };
      for (const f of on.get(type) || []) f(e);
    },
  };
}

const HOLD = 80;
const GRACE = 60;
function rig({ muted = true, begins = true } = {}) {
  const btn = fakeButton();
  const s = { muted, sets: [], begins: [], moves: [], ends: [] };
  bindMuteHold(btn, {
    holdMs: HOLD,
    talkGraceMs: GRACE,
    isMuted: () => s.muted,
    setMuted: (on) => (s.sets.push(on), (s.muted = on)),
    talk: {
      begin: (p) => (s.begins.push(p), begins),
      move: (p) => s.moves.push(p),
      end: (p) => s.ends.push(p.why),
    },
  });
  return { btn, s };
}

await test("the grace is short beside the hold (a reaction to the change, not a second hold)", () => {
  assert.equal(MUTE_HOLD_MS, 1000);
  assert.equal(MUTE_TALK_GRACE_MS, 300);
});

await test("muted: a hold shorter than the threshold does nothing", async () => {
  const { btn, s } = rig();
  btn.fire("pointerdown");
  await sleep(HOLD / 2);
  btn.fire("pointerup");
  await sleep(HOLD + GRACE + 40);
  assert.deepEqual(s.sets, []);
  assert.equal(s.muted, true);
  assert.equal(s.begins.length, 0);
  assert.equal(btn.dataset.hint, "true", "the hint says hold");
});

await test("muted: a hold to the threshold, let go within the grace, only unmutes", async () => {
  const { btn, s } = rig();
  btn.fire("pointerdown");
  await sleep(HOLD + GRACE / 3);
  assert.deepEqual(s.sets, [false], "unmuted while still down");
  btn.fire("pointerup");
  await sleep(GRACE * 2);
  assert.equal(s.begins.length, 0, "no talk");
  assert.equal(s.ends.length, 0);
});

await test("muted: held on past the grace it talks; its moves are the talk's; the release ends it", async () => {
  const { btn, s } = rig();
  btn.fire("pointerdown", { clientX: 30, clientY: 40 });
  await sleep(HOLD + GRACE + 40);
  assert.deepEqual(s.sets, [false]);
  assert.equal(s.begins.length, 1);
  assert.equal(s.begins[0].via, "pointer");
  assert.equal(s.begins[0].x, 30);
  assert.equal(s.begins[0].y, 40);
  assert.ok(typeof s.begins[0].downAt === "number");
  btn.fire("pointermove", { clientX: 30, clientY: -200 }); // far off the button: a slide, not a cancel
  assert.deepEqual(s.moves, [{ id: 1, x: 30, y: -200 }]);
  btn.fire("pointerleave");
  assert.equal(s.ends.length, 0, "a leave while talking ends nothing");
  btn.fire("pointerup", { clientX: 30, clientY: -200 });
  assert.deepEqual(s.ends, ["up"]);
  btn.fire("lostpointercapture");
  assert.deepEqual(s.ends, ["up"], "ended once");
  assert.deepEqual(s.sets, [false], "the release never mutes again");
});

await test("muted: a cancel while talking ends the talk (as the mic's own finger)", async () => {
  const { btn, s } = rig();
  btn.fire("pointerdown");
  await sleep(HOLD + GRACE + 40);
  btn.fire("pointercancel");
  assert.deepEqual(s.ends, ["pointercancel"]);
});

await test("muted: slid off within the grace: unmuted only, no talk", async () => {
  const { btn, s } = rig();
  btn.fire("pointerdown");
  await sleep(HOLD + GRACE / 3);
  btn.fire("pointermove", { clientX: 300, clientY: 50 });
  await sleep(GRACE * 2);
  assert.deepEqual(s.sets, [false]);
  assert.equal(s.begins.length, 0);
});

await test("a talk that could not start: the release ends nothing", async () => {
  const { btn, s } = rig({ begins: false });
  btn.fire("pointerdown");
  await sleep(HOLD + GRACE + 40);
  assert.equal(s.begins.length, 1);
  btn.fire("pointerup");
  assert.equal(s.ends.length, 0);
});

await test("unmuted: a hold that mutes, held on, mutes only (never talks)", async () => {
  const { btn, s } = rig({ muted: false });
  btn.fire("pointerdown");
  await sleep(HOLD + GRACE + 60);
  assert.deepEqual(s.sets, [true]);
  assert.equal(s.begins.length, 0);
  btn.fire("pointerup");
  assert.equal(s.ends.length, 0);
});

await test("Enter held on past the grace talks too (not a finger: no position)", async () => {
  const { btn, s } = rig();
  btn.fire("keydown", { key: "Enter", code: "Enter", repeat: false });
  await sleep(HOLD + GRACE + 40);
  assert.equal(s.begins.length, 1);
  assert.equal(s.begins[0].via, "key");
  assert.equal(s.begins[0].x, null);
  btn.fire("keyup", { key: "Enter", code: "Enter" });
  assert.deepEqual(s.ends, ["up"]);
});

console.log(`${passed} passed`);
