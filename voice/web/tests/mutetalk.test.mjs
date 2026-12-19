// Run: node web/tests/mutetalk.test.mjs
// Muted, two buttons (mutehold.js; the owner 2026-12-16, replacing the one surface of 2026-11-23):
// the mute button is the only thing that unmutes (a 1 s hold) and mutes in half that (0.5 s); a
// hold on it never talks. The talk button while muted has the same buildup (mutedTalkHold): let go
// early nothing happens and a hint shows; full, the press is handed to the talk (begin); a slide
// off before it is full cancels it quietly. Short times on a fake button.
import assert from "node:assert/strict";
import { MUTE_HOLD_MS, UNMUTE_HOLD_MS, MUTED_TALK_HOLD_MS, MUTED_TALK_WARM_MS, bindMuteHold, mutedTalkHold } from "../mutehold.js";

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
function rig({ muted = true } = {}) {
  const btn = fakeButton();
  const s = { muted, sets: [] };
  const ctl = bindMuteHold(btn, { holdMs: HOLD, isMuted: () => s.muted, setMuted: (on) => (s.sets.push(on), (s.muted = on)) });
  return { btn, s, ctl };
}
function talkRig({ begins = true } = {}) {
  const btn = fakeButton();
  const s = { begins: [], early: [], feel: [] };
  const ctl = mutedTalkHold(btn, {
    holdMs: HOLD,
    begin: (p) => (s.begins.push(p), begins),
    early: (why) => s.early.push(why),
    feel: { start: () => s.feel.push("start"), stop: () => s.feel.push("stop"), done: () => s.feel.push("done") },
  });
  return { btn, s, ctl };
}
const RECT = { left: 0, top: 0, right: 100, bottom: 100 };

await test("the hold that mutes is half the hold that unmutes; the buildup in mute is the unmute's", () => {
  assert.equal(UNMUTE_HOLD_MS, 1000);
  assert.equal(MUTE_HOLD_MS, UNMUTE_HOLD_MS / 2);
  assert.equal(MUTED_TALK_HOLD_MS, UNMUTE_HOLD_MS);
});

await test("the mute button: each way its own time", async () => {
  const btn = fakeButton();
  const s = { muted: false, sets: [], ms: [] };
  btn.style.setProperty = (k, v) => k === "--hold-ms" && s.ms.push(v);
  bindMuteHold(btn, { muteMs: 40, unmuteMs: 120, isMuted: () => s.muted, setMuted: (on) => (s.sets.push(on), (s.muted = on)) });
  btn.fire("pointerdown");
  await sleep(60);
  assert.deepEqual(s.sets, [true], "muted after the short hold");
  btn.fire("pointerup");
  await sleep(1100); // past the click guard
  btn.fire("pointerdown");
  await sleep(60);
  assert.deepEqual(s.sets, [true], "not yet unmuted at the short time");
  await sleep(90);
  assert.deepEqual(s.sets, [true, false], "unmuted at its own, longer time");
  btn.fire("pointerup");
  assert.deepEqual(s.ms.slice(-2), ["40ms", "120ms"], "the bar fills in each way's time");
});

await test("muted: the mute button's hold unmutes and never talks, held on as long as he likes", async () => {
  const { btn, s } = rig();
  btn.fire("pointerdown");
  await sleep(HOLD * 3);
  assert.deepEqual(s.sets, [false]);
  btn.fire("pointerup");
  assert.deepEqual(s.sets, [false]);
});

await test("muted: a short hold on the mute button does nothing, the hint says hold", async () => {
  const { btn, s } = rig();
  btn.fire("pointerdown");
  await sleep(HOLD / 2);
  btn.fire("pointerup");
  await sleep(HOLD);
  assert.deepEqual(s.sets, []);
  assert.equal(btn.dataset.hint, "true");
});

await test("muted, the talk button: let go before the buildup is full, no talk, the hint", async () => {
  const { btn, s, ctl } = talkRig();
  assert.equal(ctl.down({ id: 1, x: 50, y: 50, rect: RECT }), true);
  assert.equal(btn.dataset.holding, "on", "the bar grows");
  await sleep(HOLD / 2);
  assert.equal(ctl.up({ id: 1 }), true);
  await sleep(HOLD);
  assert.equal(s.begins.length, 0);
  assert.deepEqual(s.early, ["up"]);
  assert.deepEqual(s.feel, ["start", "stop"]);
  assert.equal(btn.dataset.holding, undefined, "drains");
});

await test("muted, the talk button: full buildup hands the press to the talk; later moves and the release are not the buildup's", async () => {
  const { s, ctl } = talkRig();
  ctl.down({ id: 7, x: 30, y: 40, rect: RECT });
  assert.equal(ctl.move({ id: 7, x: 31, y: 41 }), true, "still the buildup's");
  await sleep(HOLD + 30);
  assert.equal(s.begins.length, 1);
  assert.equal(s.begins[0].id, 7);
  assert.equal(s.begins[0].x, 31);
  assert.ok(typeof s.begins[0].downAt === "number");
  assert.deepEqual(s.feel, ["start", "done"]);
  assert.equal(ctl.owns(7), false, "handed over");
  assert.equal(ctl.move({ id: 7, x: 30, y: -200 }), false, "a slide is the talk's");
  assert.equal(ctl.up({ id: 7 }), false, "the release is the talk's");
  assert.deepEqual(s.early, []);
});

await test("muted, the talk button: slid off before full cancels quietly (no hint, no talk)", async () => {
  const { s, ctl } = talkRig();
  ctl.down({ id: 1, x: 50, y: 50, rect: RECT });
  ctl.move({ id: 1, x: 300, y: 50 });
  await sleep(HOLD + 30);
  assert.equal(s.begins.length, 0);
  assert.deepEqual(s.early, []);
});

await test("muted, the talk button: a cancel (pointercancel) is no tap: no hint", async () => {
  const { s, ctl } = talkRig();
  ctl.down({ id: 1, rect: RECT });
  ctl.up({ id: 1, cancel: true, why: "pointercancel" });
  await sleep(HOLD + 30);
  assert.equal(s.begins.length, 0);
  assert.deepEqual(s.early, []);
});

await test("muted, the talk button: another finger's up never ends the buildup; one buildup at a time", async () => {
  const { s, ctl } = talkRig();
  ctl.down({ id: 1, rect: RECT });
  assert.equal(ctl.down({ id: 2, rect: RECT }), false);
  assert.equal(ctl.up({ id: 2 }), false);
  await sleep(HOLD + 30);
  assert.equal(s.begins.length, 1);
});

// Dec 16, about 8:25 AM (his word): the mic gets ready during the buildup, not after it.
function warmRig({ begins = true, holdMs = 120, warmMs = 30 } = {}) {
  const btn = fakeButton();
  const s = { begins: 0, warm: 0, cool: [] };
  const ctl = mutedTalkHold(btn, { holdMs, warmMs, begin: () => (s.begins++, begins), warm: () => s.warm++, cool: (why) => s.cool.push(why) });
  return { s, ctl };
}
await test("muted: the mic warms during the buildup, never for a tap, and is let go when no talk follows", async () => {
  assert.ok(MUTED_TALK_WARM_MS > 0 && MUTED_TALK_WARM_MS < MUTED_TALK_HOLD_MS, "inside the buildup");
  let r = warmRig();
  r.ctl.down({ id: 1, rect: RECT });
  await sleep(10);
  r.ctl.up({ id: 1 });
  await sleep(60);
  assert.deepEqual([r.s.warm, r.s.cool], [0, []], "a tap: no warm-up at all");
  r = warmRig();
  r.ctl.down({ id: 1, rect: RECT });
  await sleep(60);
  assert.equal(r.s.warm, 1, "warming before the buildup is full");
  assert.equal(r.s.begins, 0);
  r.ctl.up({ id: 1 });
  assert.deepEqual(r.s.cool, ["early"], "let go early: the mic is let go");
  r = warmRig();
  r.ctl.down({ id: 1, rect: RECT });
  await sleep(60);
  r.ctl.move({ id: 1, x: 500, y: 500 });
  assert.deepEqual(r.s.cool, ["left"], "slid off: let go");
  r = warmRig();
  r.ctl.down({ id: 1, rect: RECT });
  await sleep(160);
  assert.deepEqual([r.s.warm, r.s.begins, r.s.cool], [1, 1, []], "full: the talk takes the warm mic");
  r = warmRig({ begins: false });
  r.ctl.down({ id: 1, rect: RECT });
  await sleep(160);
  assert.deepEqual(r.s.cool, ["not begun"], "full but refused: let go");
});

console.log(`${passed} passed`);
