// scrubhold.js: the sentence scrub as hold, buzz, slide (Casey, 2026-12-10 about 3:40 PM: [the owner's words, omitted]
//
// ).
//   node web/tests/scrubhold.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createScrubHold, scrubHaptic, scrubBuzzLevel, SCRUB_BUZZ_DEFAULT, DOUBLE_MS, stepsFor, clampHoldMs, swipeNeedPx, ARM_MS, ARM_SLOP_PX, STEP_PX, STEP_HYST_PX, SWIPE_PX } from "../scrubhold.js";
import { scrubRelease } from "../scrubend.js";

let n = 0;
const test = (name, fn) => (fn(), n++, console.log(`ok - ${name}`));

/** Fake timers: run(ms) advances the clock. */
function clock() {
  let now = 0;
  let seq = 0;
  const due = new Map();
  return {
    get now() {
      return now;
    },
    setTimeout(fn, ms) {
      due.set(++seq, { at: now + ms, fn });
      return seq;
    },
    clearTimeout(id) {
      due.delete(id);
    },
    run(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...due.entries()].filter(([, d]) => d.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        due.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = end;
    },
  };
}

/** A reply of two bubbles: sentences 0..2 in A, 3..5 in B; playback at sentence index. */
function rig({ index = 2, ctx, holdMs = ARM_MS } = {}) {
  const timers = clock();
  const A = { id: "A" };
  const B = { id: "B" };
  const list = [A, A, A, B, B, B].map((el, i) => ({ el, start: i }));
  const log = [];
  const ticks = [];
  let context = ctx === undefined ? { list, index } : ctx;
  const h = createScrubHold({
    timers,
    now: () => timers.now,
    holdMs,
    lostMs: 300,
    context: () => context,
    haptic: (k) => ticks.push(k),
    onArm: () => log.push("arm"),
    onBegin: () => (log.push("begin"), null),
    onStep: (g, target) => log.push(`step ${target}`),
    onEnd: (g, how) => log.push(`end ${how} ${g.steps} ${g.begun ? "begun" : "still"}`),
  });
  return { h, timers, log, ticks, list, setContext: (c) => (context = c) };
}

test("the numbers: a quarter second, a small slop, one sentence per 40 px", () => {
  assert.equal(ARM_MS, 250);
  assert.equal(ARM_SLOP_PX, 10);
  assert.equal(STEP_PX, 40);
  assert.ok(STEP_HYST_PX > 0 && STEP_HYST_PX < STEP_PX / 4);
});

test("a press held still for ARM_MS arms with one tick and nothing else", () => {
  const r = rig();
  r.h.down(1, 100, 300);
  r.timers.run(ARM_MS - 1);
  assert.equal(r.h.armed, false);
  assert.deepEqual(r.ticks, []);
  r.timers.run(1);
  assert.equal(r.h.armed, true);
  assert.deepEqual(r.ticks, ["arm"]);
  assert.deepEqual(r.log, ["arm"]); // no pause: playback untouched until he slides
});

test("a drift inside the slop before the hold still arms", () => {
  const r = rig();
  r.h.down(1, 100, 300);
  r.h.move(1, 106, 306); // 8.5 px
  r.timers.run(ARM_MS);
  assert.equal(r.h.armed, true);
});

test("a swipe or a drift past the slop without the hold does nothing at all (the 11:16 AM accident)", () => {
  for (const [dx, dy] of [[-26, 22], [80, 0], [12, 0], [0, 40]]) {
    const r = rig();
    r.h.down(1, 200, 300);
    assert.equal(r.h.move(1, 200 + dx, 300 + dy), "scroll");
    r.timers.run(1000);
    r.h.move(1, 200 + dx * 3, 300);
    r.h.up(1);
    assert.equal(r.h.gesture, null);
    assert.deepEqual(r.log, [], `${dx},${dy}`);
    assert.deepEqual(r.ticks, [], `${dx},${dy}`);
  }
});

test("a quick tap never arms", () => {
  const r = rig();
  r.h.down(1, 100, 300);
  r.timers.run(120);
  assert.equal(r.h.up(1), null);
  r.timers.run(1000);
  assert.deepEqual(r.log, []);
  assert.deepEqual(r.ticks, []);
});

test("nothing to scrub (nothing playing): no arm, no tick", () => {
  const r = rig({ ctx: null });
  r.h.down(1, 100, 300);
  r.timers.run(ARM_MS);
  assert.equal(r.h.armed, false);
  assert.deepEqual(r.ticks, []);
});

test("armed, each 40 px is one sentence with one tick; the first step pauses", () => {
  const r = rig();
  r.h.down(1, 100, 300);
  r.timers.run(ARM_MS);
  r.h.move(1, 130, 300); // 30 px: not yet
  assert.equal(r.h.gesture.steps, 0);
  r.h.move(1, 146, 300); // 46 px: one ahead (40 + hysteresis)
  assert.equal(r.h.gesture.steps, 1);
  r.h.move(1, 190, 300); // 90 px: two ahead
  assert.equal(r.h.gesture.steps, 2);
  assert.deepEqual(r.log, ["arm", "begin", "step 3", "step 4"]);
  assert.deepEqual(r.ticks, ["arm", "edge", "step"]); // sentence 2 to 3 crosses into bubble B
});

test("left goes back, a tick per sentence, stopping at the first sentence without extra ticks", () => {
  const r = rig({ index: 2 });
  r.h.down(1, 300, 300);
  r.timers.run(ARM_MS);
  for (let x = 300; x >= 60; x -= 5) r.h.move(1, x, 300);
  assert.equal(r.h.gesture.steps, -2);
  assert.deepEqual(r.ticks, ["arm", "step", "step"]);
  assert.deepEqual(r.log, ["arm", "begin", "step 1", "step 0"]);
});

test("a finger resting on a step's edge does not tick back and forth", () => {
  const r = rig();
  r.h.down(1, 100, 300);
  r.timers.run(ARM_MS);
  r.h.move(1, 147, 300); // one ahead
  for (let i = 0; i < 10; i++) r.h.move(1, i % 2 ? 138 : 143, 300); // jitter around 40 px
  assert.equal(r.h.gesture.steps, 1);
  assert.deepEqual(r.ticks, ["arm", "edge"]);
  r.h.move(1, 133, 300); // back past the edge by more than the give: back to this sentence
  assert.equal(r.h.gesture.steps, 0);
});

test("stepsFor: first step at a full step, give both ways", () => {
  assert.equal(stepsFor(39, 0), 0);
  assert.equal(stepsFor(45, 0), 0); // the edge is passed, but not by the give yet
  assert.equal(stepsFor(46, 0), 1);
  assert.equal(stepsFor(-46, 0), -1);
  assert.equal(stepsFor(36, 1), 1);
  assert.equal(stepsFor(33, 1), 0);
  assert.equal(stepsFor(130, 0), 3);
});

test("a lift after sliding ends it with the steps (playback goes there)", () => {
  const r = rig();
  r.h.down(1, 100, 300);
  r.timers.run(ARM_MS);
  r.h.move(1, 50, 300);
  r.h.up(1, "up");
  assert.deepEqual(r.log.at(-1), "end up -1 begun");
  assert.equal(scrubRelease("up", -1), "jump");
  assert.equal(r.ticks.at(-1), "end");
});

test("a lift without moving leaves playback as it was (never began, never paused)", () => {
  const r = rig();
  r.h.down(1, 100, 300);
  r.timers.run(ARM_MS + 400);
  r.h.up(1, "up");
  assert.deepEqual(r.log, ["arm", "end up 0 still"]);
});

test("a lost lift: a press still waiting ends at once and can never arm afterwards", () => {
  const r = rig();
  r.h.down(1, 100, 300);
  r.timers.run(100);
  r.h.gone(); // touchend with no finger left; the pointerup never came
  r.timers.run(1000);
  assert.equal(r.h.gesture, null);
  assert.deepEqual(r.log, []);
  assert.deepEqual(r.ticks, []);
});

test("a lost lift of an armed scrub ends as lost after lostMs (playback carries on where it was)", () => {
  const r = rig();
  r.h.down(1, 100, 300);
  r.timers.run(ARM_MS);
  r.h.move(1, 150, 300);
  r.h.gone();
  r.timers.run(299);
  assert.ok(r.h.armed);
  r.timers.run(1);
  assert.equal(r.h.gesture, null);
  assert.equal(r.log.at(-1), "end lost 1 begun");
  assert.equal(scrubRelease("lost", 1), "resume");
});

test("the pointerup arriving inside lostMs wins over the lost end", () => {
  const r = rig();
  r.h.down(1, 100, 300);
  r.timers.run(ARM_MS);
  r.h.move(1, 150, 300);
  r.h.gone();
  r.timers.run(50);
  r.h.up(1, "up");
  r.timers.run(1000);
  assert.deepEqual(r.log.filter((l) => l.startsWith("end")), ["end up 1 begun"]);
});

test("a new press closes an open scrub as stale; a second finger starts nothing", () => {
  const r = rig();
  r.h.down(1, 100, 300);
  r.timers.run(ARM_MS);
  r.h.move(1, 150, 300);
  r.h.down(2, 100, 300, false);
  assert.equal(r.log.at(-1), "end stale 1 begun");
  assert.equal(r.h.gesture, null);
  r.timers.run(1000);
  assert.equal(r.h.armed, false);
});

test("text selection: a still armed press gives way; once he slid, it is refused", () => {
  const r = rig();
  r.h.down(1, 100, 300);
  r.timers.run(ARM_MS);
  assert.equal(r.h.selecting(), "yield");
  assert.equal(r.log.at(-1), "end select 0 still");
  const q = rig();
  q.h.down(1, 100, 300);
  q.timers.run(ARM_MS);
  q.h.move(1, 115, 300); // past the slop, not yet a step
  assert.equal(q.h.selecting(), "refuse");
  assert.ok(q.h.armed);
  const p = rig();
  p.h.down(1, 100, 300);
  p.timers.run(100);
  assert.equal(p.h.selecting(), "yield"); // before the hold: the system's, the scrub never arms
  p.timers.run(1000);
  assert.equal(p.h.armed, false);
});

test("playback moved on during the hold: the scrub counts from the sentence playing at the first step", () => {
  const r = rig({ index: 1 });
  const fresh = { list: r.list, index: 3 };
  const h = createScrubHold({
    timers: r.timers,
    context: () => ({ list: r.list, index: 1 }),
    onBegin: () => fresh,
    onStep: (g, target) => r.log.push(`step ${target}`),
  });
  h.down(1, 100, 300);
  r.timers.run(ARM_MS);
  h.move(1, 50, 300);
  assert.equal(r.log.at(-1), "step 2");
  assert.equal(h.gesture.ctx, fresh);
});

test("scrubHaptic strong (default): a HEAVY tap per sentence, a double HEAVY at a bubble edge, the ERROR pattern at the arm", () => {
  // Casey, after trying it: "it should vibrate once each time it jumps forward or back", then
  // [the owner's words, omitted]
  const calls = [];
  const later = [];
  const H = {
    selectionStart: () => calls.push("selectionStart"),
    selectionChanged: () => calls.push("selectionChanged"),
    impact: (o) => (calls.push(`impact ${o.style}`), Promise.resolve()),
    notification: (o) => (calls.push(`notification ${o.type}`), Promise.resolve()),
  };
  const run = (k, level) => scrubHaptic(k, H, null, level, (fn, ms) => later.push([fn, ms]));
  const got = ["arm", "step", "step", "edge", "end"].map((k) => run(k).via);
  assert.deepEqual(got, ["plugin", "plugin", "plugin", "plugin", "none"]);
  assert.deepEqual(calls, ["notification ERROR", "impact HEAVY", "impact HEAVY", "impact HEAVY"]);
  assert.equal(later.length, 1); // the edge's second tap
  assert.equal(later[0][1], DOUBLE_MS);
  later[0][0]();
  assert.equal(calls.at(-1), "impact HEAVY");
  assert.ok(!calls.some((c) => c.startsWith("selection")), "never the faint selection tick");
  calls.length = 0;
  for (const k of ["arm", "step", "edge"]) run(k, "medium");
  assert.deepEqual(calls, ["notification SUCCESS", "impact MEDIUM", "impact HEAVY"]);
  calls.length = 0;
  for (const k of ["arm", "step", "edge"]) run(k, "light");
  assert.deepEqual(calls, ["impact MEDIUM", "impact LIGHT", "impact MEDIUM"]);
  calls.length = 0;
  run("step", "loud"); // junk: the default
  assert.deepEqual(calls, ["impact HEAVY"]);
});

test("scrubHaptic without the plugin: a browser's vibrate, else silence", () => {
  const v = [];
  for (const k of ["arm", "step", "edge", "end"]) scrubHaptic(k, null, (ms) => v.push(ms));
  assert.deepEqual(v, [40, 25, [25, 60, 25]]);
  assert.equal(scrubHaptic("arm", null, null).via, "none"); // the Mac app, a desktop browser
  assert.equal(scrubHaptic("step", {}, null).via, "none"); // a plugin without the method
  assert.equal(scrubBuzzLevel(undefined), SCRUB_BUZZ_DEFAULT);
  assert.equal(SCRUB_BUZZ_DEFAULT, "strong");
  assert.equal(scrubBuzzLevel("light"), "light");
});

test("one haptic per sentence step in each direction, a heavier one into another bubble, none when clamped", () => {
  const r = rig({ index: 2 }); // sentences 0..2 in A, 3..5 in B
  r.h.down(1, 300, 300);
  r.timers.run(ARM_MS);
  for (let x = 300; x <= 470; x += 2) r.h.move(1, x, 300); // ahead 4 sentences, clamped at 3 (the last)
  assert.equal(r.h.gesture.steps, 3);
  assert.deepEqual(r.ticks, ["arm", "edge", "step", "step"]);
  for (let x = 470; x >= 130; x -= 2) r.h.move(1, x, 300); // back to 2 before the start, clamped at -2
  assert.equal(r.h.gesture.steps, -2);
  // back: 5 to 4, 4 to 3, 3 to 2 (into A again), 2 to 1, 1 to 0
  assert.deepEqual(r.ticks.slice(4), ["step", "step", "edge", "step", "step"]);
  assert.equal(r.ticks.filter((k) => k === "step" || k === "edge").length, 3 + 5, "one per sentence moved, no extra at the ends");
});

test("a haptic that throws never breaks the gesture", () => {
  const timers = clock();
  const h = createScrubHold({ timers, context: () => ({ list: [{ el: 1 }, { el: 1 }], index: 0 }), haptic: () => { throw new Error("x"); } });
  h.down(1, 0, 0);
  timers.run(ARM_MS);
  h.move(1, 50, 0);
  assert.equal(h.gesture.steps, 1);
});

// The hold as a setting (Casey, 2026-12-10 about 4:00 PM: [the owner's words, omitted]
//
// ).
test("clampHoldMs: 0 to 600 in steps of 50; junk is the default", () => {
  assert.equal(clampHoldMs(0), 0);
  assert.equal(clampHoldMs(600), 600);
  assert.equal(clampHoldMs(900), 600);
  assert.equal(clampHoldMs(-10), 0);
  assert.equal(clampHoldMs(130), 150);
  assert.equal(clampHoldMs("100"), 100);
  assert.equal(clampHoldMs(null), ARM_MS);
  assert.equal(clampHoldMs(undefined), ARM_MS);
  assert.equal(clampHoldMs(true), ARM_MS);
  assert.equal(clampHoldMs("fast"), ARM_MS);
});

test("swipeNeedPx: the shorter the rest, the clearer the swipe; none at the default hold or longer", () => {
  assert.equal(swipeNeedPx(0), SWIPE_PX);
  assert.equal(swipeNeedPx(0, 500), SWIPE_PX);
  assert.equal(swipeNeedPx(200, 0), SWIPE_PX);
  assert.equal(swipeNeedPx(200, 100), 34);
  assert.equal(swipeNeedPx(200, 200), 2 * ARM_SLOP_PX);
  assert.equal(swipeNeedPx(ARM_MS, 0), Infinity);
  assert.equal(swipeNeedPx(600, 0), Infinity);
  assert.ok(SWIPE_PX >= 40 && SWIPE_PX <= 50);
});

test("hold 0: a press never arms by itself; a clear quick swipe scrubs at once, a tick to arm and one per sentence", () => {
  const r = rig({ holdMs: 0 });
  r.h.down(1, 100, 300);
  r.timers.run(2000);
  assert.equal(r.h.armed, false);
  assert.deepEqual(r.ticks, []);
  r.h.move(1, 130, 302); // 30 px: sideways, not yet clear
  assert.equal(r.h.armed, false);
  r.h.move(1, 149, 303); // 49 px: clear
  assert.equal(r.h.armed, true);
  assert.equal(r.h.gesture.how, "swipe");
  assert.equal(r.h.gesture.steps, 1); // the swipe is the first sentence
  assert.deepEqual(r.ticks, ["arm", "edge"]);
  r.h.move(1, 190, 303); // 40 px more: the next sentence
  assert.equal(r.h.gesture.steps, 2);
  r.h.up(1, "up");
  assert.equal(r.log.at(-1), "end up 2 begun");
});

test("hold 0: the 11:16 AM drift (26 px left, 22 px down) and a diagonal never scrub", () => {
  for (const [dx, dy] of [[-26, 22], [-60, 35], [10, 60]]) {
    const r = rig({ holdMs: 0 });
    r.h.down(1, 200, 300);
    for (let s = 1; s <= 6; s++) r.h.move(1, 200 + (dx * s) / 6, 300 + (dy * s) / 6);
    r.h.up(1);
    assert.deepEqual(r.ticks, [], `${dx},${dy}`);
    assert.deepEqual(r.log, [], `${dx},${dy}`);
  }
});

test("hold 0: a short sideways flick that stops short of 48 px does nothing", () => {
  const r = rig({ holdMs: 0 });
  r.h.down(1, 200, 300);
  r.h.move(1, 160, 300);
  r.h.up(1);
  assert.deepEqual(r.log, []);
});

test("a short hold (100 ms): a still press arms at 100 ms; a swipe after a rest needs less than one without", () => {
  const r = rig({ holdMs: 100 });
  r.h.down(1, 100, 300);
  r.timers.run(100);
  assert.equal(r.h.armed, true);
  assert.equal(r.h.gesture.how, "hold");
  const q = rig({ holdMs: 100 });
  q.h.down(1, 100, 300);
  q.timers.run(50); // rested 50 ms: needs 34 px
  q.h.move(1, 136, 300);
  assert.equal(q.h.armed, true);
  const p = rig({ holdMs: 100 });
  p.h.down(1, 100, 300);
  p.h.move(1, 136, 300); // no rest: needs 48 px
  assert.equal(p.h.armed, false);
});

test("the default hold: a quick clear swipe still does nothing (his first ruling)", () => {
  const r = rig();
  r.h.down(1, 100, 300);
  assert.equal(r.h.move(1, 200, 300), "scroll");
  r.timers.run(1000);
  assert.deepEqual(r.log, []);
});

test("the hold is read at each press (the setting can change between presses)", () => {
  const timers = clock();
  let ms = 250;
  const h = createScrubHold({ timers, now: () => timers.now, holdMs: () => ms, context: () => ({ list: [{ el: 1 }, { el: 1 }], index: 0 }) });
  h.down(1, 0, 0);
  timers.run(200);
  assert.equal(h.armed, false);
  h.up(1);
  ms = 150;
  h.down(2, 0, 0);
  timers.run(150);
  assert.equal(h.armed, true);
});

test("armed, then mostly up or down: his scroll after all, nothing touched; the page is let go", () => {
  const r = rig();
  r.h.down(1, 100, 300);
  r.timers.run(ARM_MS);
  r.h.move(1, 102, 305);
  assert.equal(r.h.holdsPage(), false); // still, going down: the page may move
  assert.equal(r.h.move(1, 103, 330), "scroll");
  assert.equal(r.h.gesture, null);
  assert.deepEqual(r.log, ["arm", "end scroll 0 still"]);
});

test("holdsPage: an armed sideways slide keeps the page still; a pending press only in swipe mode going sideways", () => {
  const r = rig();
  r.h.down(1, 100, 300);
  assert.equal(r.h.holdsPage(), false);
  r.h.move(1, 105, 300);
  assert.equal(r.h.holdsPage(), false); // default hold: a pending press never holds the page
  r.timers.run(ARM_MS);
  r.h.move(1, 150, 302);
  assert.equal(r.h.holdsPage(), true);
  const q = rig({ holdMs: 0 });
  q.h.down(1, 100, 300);
  q.h.move(1, 108, 301);
  assert.equal(q.h.holdsPage(), true);
  q.h.move(1, 101, 309);
  assert.equal(q.h.holdsPage(), false);
});

// The wiring in app.js (not importable headless).
const app = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "app.js"), "utf8");
const bind = app.slice(app.indexOf("function bindScrub()"), app.indexOf("// A tap, a long-press caret and read-from-here"));
test("bindScrub uses the hold machine and its haptics, and touches only the transcript", () => {
  assert.match(bind, /createScrubHold\(/);
  assert.match(bind, /scrubHaptic\(kind, haptics\(\)/);
  assert.match(bind, /const t = \$\("transcript"\)/);
  assert.doesNotMatch(bind, /micBtn/);
});
test("the pause comes at the first step, not at the arm", () => {
  const arm = bind.slice(bind.indexOf("onArm(g)"), bind.indexOf("onBegin(g)"));
  const begin = bind.slice(bind.indexOf("onBegin(g)"), bind.indexOf("onStep(g"));
  assert.doesNotMatch(arm, /queue\.pause/);
  assert.match(begin, /queue\.pause\(\)/);
  // A resting finger keeps his view hold (viewReturnSec): only a slide ends it.
  assert.doesNotMatch(arm, /manualAt|state\.scrubbing = true/);
  assert.match(begin, /view\.manualAt = 0/);
});

console.log(`${n} passed`);
