// Run: node web/tests/sidekeys.test.mjs
// The side keys (web/sidekeys.js; Casey, 2026-11-19): speed steps and their limits, the sentence
// skip, the gesture grammar (presses, multi-presses, a hold that steps), and the page's runner.
import assert from "node:assert/strict";
import {
  SIDE_HOLD_MS, SIDE_DOWN_GAP_MS,
  stepSpeed, skipTarget, SideGesture, makeSideKeys, waitsForMore, countAction, speakingPress, eagerDouble,
  SPEED_STEP, SPEED_REPEAT_MS, STEP_SPEED_MIN, STEP_SPEED_MAX, SKIP_BY,
} from "../sidekeys.js";
import { pressFor } from "../buttonactions.js";
import { resultKind } from "../presssound.js";
import { singleLabel, sideRoleOf } from "../buttongrid.js";

let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log("ok  ", name);
  } catch (e) {
    failed++;
    console.log("FAIL", name, "\n   ", e?.message || e);
  }
}

test("constants: 0.5x a step, every 0.8 s, from 0.5x to 3x; skip by sentence; back within 1 s", () => {
  assert.equal(SPEED_STEP, 0.5);
  assert.equal(SPEED_REPEAT_MS, 800);
  assert.deepEqual([STEP_SPEED_MIN, STEP_SPEED_MAX], [0.5, 3]);
  assert.equal(SKIP_BY, "sentence");
});

test("speed steps and limits", () => {
  assert.deepEqual(stepSpeed(1, 1), { speed: 1.5, limit: false });
  assert.deepEqual(stepSpeed(1.3, 1), { speed: 1.8, limit: false });
  assert.deepEqual(stepSpeed(2.8, 1), { speed: 3, limit: false });
  assert.deepEqual(stepSpeed(3, 1), { speed: 3, limit: true });
  assert.deepEqual(stepSpeed(1, -1), { speed: 0.5, limit: false });
  assert.deepEqual(stepSpeed(0.5, -1), { speed: 0.5, limit: true });
  assert.deepEqual(stepSpeed(4, 1), { speed: 4, limit: true }, "a normal speed above 3x: no faster");
  assert.deepEqual(stepSpeed(4, -1), { speed: 3.5, limit: false }, "and a step down from it");
  assert.deepEqual(stepSpeed("x", 1), { speed: 1.5, limit: false }, "an unknown speed counts as 1x");
});

test("sentence skip: on, back, past the end, the first again", () => {
  assert.equal(skipTarget(1, 2, 5), 3);
  assert.equal(skipTarget(1, 4, 5), null, "past the last sentence: the reply ends");
  assert.equal(skipTarget(-1, 2, 5), 1, "back mid-sentence: the sentence before (Casey, 2026-11-21)");
  let i = 3;
  for (const want of [2, 1, 0]) assert.equal((i = skipTarget(-1, i, 5)), want, "repeated presses: one sentence back each");
  assert.equal(skipTarget(-1, 0, 5), 0, "at the first sentence: it again, never another reply");
});

test("gesture: a hold steps at 0.6 s and every 0.8 s (speed), once otherwise", () => {
  const g = new SideGesture({ holdMs: 600, gapMs: 450, repeatMs: 800 });
  assert.deepEqual(g.down(0, { repeat: true }), []);
  assert.equal(g.deadline, 600);
  assert.deepEqual(g.tick(599), []);
  assert.deepEqual(g.tick(600), [{ hold: 0 }]);
  assert.equal(g.deadline, 1400);
  assert.deepEqual(g.tick(1400), [{ hold: 1 }]);
  assert.deepEqual(g.tick(2200), [{ hold: 2 }]);
  assert.deepEqual(g.up(2300), [{ holdEnd: 3 }]);
  assert.ok(g.idle);
  g.down(3000, { repeat: false });
  assert.deepEqual(g.tick(3600), [{ hold: 0 }]);
  assert.equal(g.deadline, null, "a one-shot hold fires once");
  assert.deepEqual(g.up(5000), [{ holdEnd: 1 }]);
});

test("gesture: presses at the release unless a count from 2 up is set", () => {
  const g = new SideGesture({ holdMs: 600, gapMs: 450, downGapMs: 0 });
  g.down(0);
  assert.deepEqual(g.up(100), [{ presses: 1 }], "no counts: at once (as the side keys always were)");
  g.down(1000, { wait: true });
  assert.deepEqual(g.up(1100), []);
  assert.equal(g.deadline, 1550);
  g.down(1400, { wait: true });
  assert.deepEqual(g.up(1500), []);
  assert.deepEqual(g.tick(1949), []);
  assert.deepEqual(g.tick(1950), [{ presses: 2 }]);
  g.down(3000, { wait: true });
  g.up(3100);
  g.down(3300, { wait: true, repeat: true });
  assert.deepEqual(g.tick(3900), [{ presses: 1 }, { hold: 0 }], "a press then a hold: the press first");
  g.up(4000);
  g.down(5000, { wait: true });
  g.up(5100);
  assert.deepEqual(g.down(5700, { wait: true }), [{ presses: 1 }], "the gap tick came late: the run ends at the next down");
  g.up(5800);
  g.reset();
  g.down(6000, { holds: false });
  assert.equal(g.deadline, null, "no hold action: no hold line");
  assert.deepEqual(g.up(7000), [{ presses: 1 }], "a long press is a press, as before");
  g.down(8000);
  assert.deepEqual(g.up(8700), [{ hold: 0 }, { holdEnd: 1 }], "a late tick: the hold at the release");
});

test("counts: the single press is the press slot; 2 and up the side counts (default Nothing)", () => {
  const b = { press: "playPrev", hold: "speedDown", presses: { 3: "stop" } };
  assert.equal(countAction(b, 1, pressFor), "playPrev");
  assert.equal(countAction(b, 2, pressFor), null);
  assert.equal(countAction(b, 3, pressFor), "stop");
  assert.ok(waitsForMore(b, pressFor));
  assert.ok(!waitsForMore({ press: "playPrev", hold: "speedDown" }, pressFor));
});

// The page's runner over a fake clock.
function rig(slots, answers = {}, speaking = null) {
  let clock = 0;
  const timers = [];
  const acts = [];
  const thuds = [];
  const keys = makeSideKeys({
    now: () => clock,
    timer: (fn, ms) => timers.push({ at: clock + ms, fn }),
    slots: () => slots,
    pressFor,
    gapMs: () => 450,
    holdMs: 600,
    downGapMs: 0, // the release gap alone (the down to down window: the ring tests below)
    act: (dev, key, a, o) => (acts.push(o.hold ? `${a}@${o.step}` : a), answers[a] ?? "done"),
    kind: resultKind,
    sounds: { nothing: (why) => thuds.push(why) },
    ...(speaking ? { speaking } : {}),
  });
  const to = (ms) => {
    for (;;) {
      timers.sort((x, y) => x.at - y.at);
      const t = timers[0];
      if (!t || t.at > ms) break;
      timers.shift();
      clock = t.at;
      t.fn();
    }
    clock = ms;
  };
  return { keys, acts, thuds, to, at: (ms) => (to(ms), ms) };
}

test("runner: a press acts at its release; a held speed key steps and its release is taken", () => {
  const r = rig({ press: "playNext", hold: "speedUp" });
  r.keys.down("d", "k", r.at(0));
  assert.equal(r.keys.up("d", "k", r.at(100)), "release");
  assert.deepEqual(r.acts, ["playNext"]);
  r.keys.down("d", "k", r.at(1000));
  r.to(1599);
  assert.deepEqual(r.acts, ["playNext"]);
  r.to(1600);
  assert.deepEqual(r.acts, ["playNext", "speedUp@0"]);
  r.to(2400);
  assert.deepEqual(r.acts, ["playNext", "speedUp@0", "speedUp@1"]);
  assert.equal(r.keys.up("d", "k", r.at(2500)), "release");
  r.to(5000);
  assert.equal(r.acts.length, 3, "released: no more steps");
});

test("runner: nothing speaking, a hold does nothing: the thud at its release", () => {
  const r = rig({ press: "playNext", hold: "speedUp" }, { speedUp: "" });
  r.keys.down("d", "k", r.at(0));
  r.to(1500);
  assert.equal(r.keys.up("d", "k", r.at(1500)), "nothing");
});

test("runner: a double press waits, then acts; a single then ends at the gap, its thud if nothing", () => {
  const r = rig({ press: null, hold: null, presses: { 2: "stop" } });
  r.keys.down("d", "k", r.at(0));
  assert.equal(r.keys.up("d", "k", r.at(100)), "release", "counted: taken for now");
  r.keys.down("d", "k", r.at(400));
  r.keys.up("d", "k", r.at(500));
  r.to(1000);
  assert.deepEqual(r.acts, ["stop"]);
  r.keys.down("d", "k", r.at(2000));
  r.keys.up("d", "k", r.at(2100));
  r.to(2600);
  assert.deepEqual(r.acts, ["stop"], "single press set to Nothing: nothing ran");
  assert.equal(r.thuds.length, 1, "and its thud came at the run's end");
});

test("runner: the link drops: runs are forgotten", () => {
  const r = rig({ press: "playNext", hold: "speedUp", presses: { 2: "stop" } });
  r.keys.down("d", "k", r.at(0));
  r.keys.up("d", "k", r.at(100));
  r.keys.reset();
  r.to(2000);
  assert.deepEqual(r.acts, []);
});

test("runner: cancel (a chord took the press): nothing runs", () => {
  const r = rig({ press: "playNext", hold: "speedUp" });
  r.keys.down("d", "k", r.at(0));
  r.keys.cancel("d", "k");
  assert.equal(r.keys.up("d", "k", r.at(40)), "nothing");
  r.to(2000);
  assert.deepEqual(r.acts, []);
});

// Casey, 2026-11-21 1:58 AM: his saved Left / Right presses were Previous / Next pinned agent;
// pressed while a reply spoke, they switched agents. Speaking (or paused in place), a single
// press skips a sentence whatever is saved; the saved press runs only with nothing speaking.
test("speakingPress: Left back, Right on, while speaking or paused; nothing otherwise", () => {
  assert.equal(speakingPress("left", "playing"), "playPrev");
  assert.equal(speakingPress("right", "playing"), "playNext");
  assert.equal(speakingPress("left", "paused"), "playPrev");
  assert.equal(speakingPress("right", "paused"), "playNext");
  assert.equal(speakingPress("left", "none"), null);
  assert.equal(speakingPress(null, "playing"), null, "a side key that is neither Left nor Right: its own press");
});

test("runner: his map (prev / next), a reply speaking: a single press skips a sentence, not an agent", () => {
  let speech = "playing";
  const role = { ch_up: "left", ch_down: "right" };
  const slots = { ch_up: { press: "prev", hold: "speedDown" }, ch_down: { press: "next", hold: "speedUp" } };
  let clock = 0;
  const timers = [];
  const acts = [];
  const logs = [];
  const keys = makeSideKeys({
    now: () => clock,
    timer: (fn, ms) => timers.push({ at: clock + ms, fn }),
    slots: (dev, key) => slots[key],
    pressFor,
    gapMs: () => 450,
    holdMs: 600,
    downGapMs: 0, // the release gap alone (the down to down window: the ring tests below)
    act: (dev, key, a, o) => (acts.push(o.hold ? `${a}@${o.step}` : a), "done"),
    kind: resultKind,
    sounds: {},
    log: (ev, d) => logs.push(d),
    speaking: (dev, key) => speakingPress(role[key], speech),
  });
  const to = (ms) => {
    for (;;) {
      timers.sort((x, y) => x.at - y.at);
      const t = timers[0];
      if (!t || t.at > ms) break;
      timers.shift();
      clock = t.at;
      t.fn();
    }
    clock = ms;
  };
  keys.down("d", "ch_up", (to(0), 0));
  keys.up("d", "ch_up", (to(100), 100));
  keys.down("d", "ch_down", (to(300), 300));
  keys.up("d", "ch_down", (to(400), 400));
  assert.deepEqual(acts, ["playPrev", "playNext"]);
  assert.deepEqual(logs.at(-1), { key: "ch_down", presses: 1, action: "playNext", saved: "next", why: "speaking" });
  // Held while speaking: the speed still steps (the hold is not touched).
  keys.down("d", "ch_down", (to(1000), 1000));
  to(1700);
  keys.up("d", "ch_down", (to(1700), 1700));
  assert.deepEqual(acts.slice(2), ["speedUp@0"]);
  speech = "paused";
  keys.down("d", "ch_up", (to(3000), 3000));
  keys.up("d", "ch_up", (to(3100), 3100));
  assert.equal(acts.at(-1), "playPrev", "paused in place: still a sentence back");
  speech = "none";
  keys.down("d", "ch_up", (to(4000), 4000));
  keys.up("d", "ch_up", (to(4100), 4100));
  keys.down("d", "ch_down", (to(4300), 4300));
  keys.up("d", "ch_down", (to(4400), 4400));
  assert.deepEqual(acts.slice(-2), ["prev", "next"], "nothing speaking: the saved press (pinned agents)");
});

test("runner: speaking, a double press still runs its own count (only the single press is taken)", () => {
  const r = rig({ press: "prev", hold: "speedDown", presses: { 2: "stop" } }, {}, () => "playPrev");
  r.keys.down("d", "k", r.at(0));
  r.keys.up("d", "k", r.at(100));
  r.keys.down("d", "k", r.at(300));
  r.keys.up("d", "k", r.at(400));
  r.to(1000);
  assert.deepEqual(r.acts, ["stop"]);
  r.keys.down("d", "k", r.at(2000));
  r.keys.up("d", "k", r.at(2100));
  r.to(2600);
  assert.deepEqual(r.acts, ["stop", "playPrev"]);
});

test("eagerDouble: a message double acts at once after a playback single or while speaking", () => {
  assert.ok(eagerDouble({ press: "playPrev", presses: { 2: "msgPrev" } }, pressFor));
  assert.ok(eagerDouble({ press: null, presses: { 2: "msgNext" } }, pressFor));
  assert.ok(eagerDouble({ press: "prev", presses: { 2: "msgPrev" } }, pressFor, "playPrev"), "speaking: the single is a sentence skip");
  assert.ok(!eagerDouble({ press: "prev", presses: { 2: "msgPrev" } }, pressFor), "an agent switch, nothing speaking: waits");
  assert.ok(!eagerDouble({ press: "playPrev", presses: { 2: "stop" } }, pressFor), "not a message double");
  assert.ok(!eagerDouble({ press: "playPrev", presses: { 2: "msgPrev", 3: "stop" } }, pressFor), "a triple set: waits");
});

test("gesture eager: each release at once (1, then 2), the run's end says nothing", () => {
  const g = new SideGesture({ holdMs: 600, gapMs: 450, downGapMs: 0 });
  assert.deepEqual(g.down(0, { eager: true, wait: true }), []);
  assert.deepEqual(g.up(100), [{ presses: 1 }]);
  assert.deepEqual(g.down(300, { eager: true, wait: true }), []);
  assert.deepEqual(g.up(400), [{ presses: 2 }]);
  assert.deepEqual(g.tick(900), []);
  assert.ok(g.idle);
  assert.deepEqual(g.down(1000, { eager: true }), []);
  assert.deepEqual(g.up(1100), [{ presses: 1 }]);
  assert.deepEqual(g.down(2000, { eager: true }), [], "a press after the gap: a new run, nothing more of the old");
  assert.deepEqual(g.up(2100), [{ presses: 1 }]);
});

test("runner: his map + double press = message (Casey, 2026-11-21): no wait while speaking, the double skips a message", () => {
  let speech = "playing";
  const role = { ch_up: "left", ch_down: "right" };
  const slots = { ch_up: { press: "prev", hold: "speedDown", presses: { 2: "msgPrev" } }, ch_down: { press: "next", hold: "speedUp", presses: { 2: "msgNext" } } };
  let clock = 0;
  const timers = [];
  const acts = [];
  const keys = makeSideKeys({
    now: () => clock,
    timer: (fn, ms) => timers.push({ at: clock + ms, fn }),
    slots: (dev, key) => slots[key],
    pressFor,
    gapMs: () => 450,
    holdMs: 600,
    downGapMs: 0, // the release gap alone (the down to down window: the ring tests below)
    act: (dev, key, a, o) => (acts.push(o.hold ? `${a}@${o.step}` : a), "done"),
    kind: resultKind,
    sounds: {},
    speaking: (dev, key) => speakingPress(role[key], speech),
  });
  const to = (ms) => {
    for (;;) {
      timers.sort((x, y) => x.at - y.at);
      const t = timers[0];
      if (!t || t.at > ms) break;
      timers.shift();
      clock = t.at;
      t.fn();
    }
    clock = ms;
  };
  keys.down("d", "ch_up", (to(0), 0));
  assert.equal(keys.up("d", "ch_up", (to(100), 100)), "release");
  assert.deepEqual(acts, ["playPrev"], "the single acts at its release, no wait");
  keys.down("d", "ch_up", (to(350), 350));
  keys.up("d", "ch_up", (to(450), 450));
  assert.deepEqual(acts, ["playPrev", "msgPrev"], "the second press: a message back, at its release");
  to(2000);
  assert.deepEqual(acts, ["playPrev", "msgPrev"], "the run's end: nothing more");
  keys.down("d", "ch_down", (to(3000), 3000));
  keys.up("d", "ch_down", (to(3100), 3100));
  keys.down("d", "ch_down", (to(3300), 3300));
  keys.up("d", "ch_down", (to(3400), 3400));
  assert.deepEqual(acts.slice(2), ["playNext", "msgNext"]);
  // Held still steps the speed.
  keys.down("d", "ch_down", (to(5000), 5000));
  keys.up("d", "ch_down", (to(5700), 5700));
  assert.equal(acts.at(-1), "speedUp@0");
  // Nothing speaking: an agent switch single waits out the gap (a double never switches first).
  speech = "none";
  keys.down("d", "ch_up", (to(7000), 7000));
  keys.up("d", "ch_up", (to(7100), 7100));
  assert.equal(acts.at(-1), "speedUp@0", "waiting");
  to(7600);
  assert.equal(acts.at(-1), "prev");
  keys.down("d", "ch_up", (to(8000), 8000));
  keys.up("d", "ch_up", (to(8100), 8100));
  keys.down("d", "ch_up", (to(8300), 8300));
  keys.up("d", "ch_up", (to(8400), 8400));
  to(9000);
  assert.deepEqual(acts.slice(-2), ["prev", "msgPrev"], "nothing speaking: the double is the message back, no agent switch");
});

// Casey's Pryme PTT-MA28 ring, 2026-11-21 4:44 to 4:47 PM (client.log button-event, times as
// logged): releases arrive on a ~390 ms grid, so taps read 43, 430 or 821 ms held and holds 1212+.
test("ring timing: hold at 1 s, the double window 950 ms down to down", () => {
  assert.equal(SIDE_HOLD_MS, 1000);
  assert.equal(SIDE_DOWN_GAP_MS, 950);
  const g = new SideGesture();
  assert.equal(g.holdMs, 1000);
  assert.equal(g.downGapMs, 950);
});

test("ring: a tap read as 821 ms is a press, not a speed step; a 1212 ms hold steps", () => {
  const g = new SideGesture({ gapMs: 450 }); // the real defaults (rig() pins the old 600)
  g.down(0, { repeat: true });
  assert.deepEqual(g.tick(821), [], "no hold at 821");
  assert.deepEqual(g.up(821), [{ presses: 1 }]);
  g.down(3000, { repeat: true });
  assert.deepEqual(g.tick(3999), []);
  assert.deepEqual(g.tick(4000), [{ hold: 0 }]);
  assert.deepEqual(g.up(4212), [{ holdEnd: 1 }]);
});

test("ring: his doubles as logged count as two presses; separate taps stay single", () => {
  const run = (presses) => {
    const g = new SideGesture({ gapMs: 450 });
    const out = [];
    for (const [d, u] of presses) {
      out.push(...g.tick(d), ...g.down(d, { eager: true, wait: true, repeat: true }));
      out.push(...g.tick(u), ...g.up(u));
    }
    out.push(...g.tick(1e9));
    return out;
  };
  // 4:44:57 (ch_up): up, then a down 735 ms after the release, 777 ms after the first down (failed before).
  assert.deepEqual(run([[0, 42], [777, 818]]), [{ presses: 1 }, { presses: 2 }], "735 ms after the release, 777 down to down: a double");
  // 4:45:27 (ch_down): 43 held, next down 394 later.
  assert.deepEqual(run([[0, 43], [394, 822]]), [{ presses: 1 }, { presses: 2 }]);
  // 4:46:45 (ch_down): 430 held, next down 778 later.
  assert.deepEqual(run([[0, 430], [778, 1212]]), [{ presses: 1 }, { presses: 2 }]);
  // 4:45:09 to :10 (ch_up): two singles 1171 ms down to down, 742 after the release.
  assert.deepEqual(run([[0, 429], [1171, 1601]]), [{ presses: 1 }, { presses: 1 }], "1171 down to down: two singles");
  // An 821 tap then a quick second press (its down 350 after the late release): still a double.
  assert.deepEqual(run([[0, 821], [1171, 1214]]), [{ presses: 1 }, { presses: 2 }], "inside the release gap: counts");
});

test("ring: a waiting single ends at the later of the two windows", () => {
  const g = new SideGesture({ gapMs: 450 });
  g.down(0, { wait: true });
  g.up(43);
  assert.equal(g.deadline, 950, "a quick tap: the down window is the later");
  assert.deepEqual(g.tick(949), []);
  assert.deepEqual(g.tick(950), [{ presses: 1 }]);
  g.down(2000, { wait: true });
  g.up(2821);
  assert.equal(g.deadline, 3271, "a late release: its gap is the later");
});

test("grid: Left / Right single cells say the sentence skip while speaking, and the saved press", () => {
  assert.equal(sideRoleOf({ key: "ch_up", label: "Left" }), "left");
  assert.equal(sideRoleOf({ key: "ch_down", label: "Channel down" }), "right");
  assert.equal(sideRoleOf({ key: "ptt", label: "Talk" }), null);
  const [m, w, full] = singleLabel("left", "prev");
  assert.equal(m, "Previous pin");
  assert.equal(w, "speaking: a sentence back");
  assert.equal(full, "Back a sentence while speaking, otherwise Previous pinned agent");
  assert.deepEqual(singleLabel("right", "playNext"), ["Forward", "speaking: a sentence on", "Forward a sentence while speaking, otherwise the next message"]);
  assert.equal(singleLabel("right", null)[1], "speaking: a sentence on", "set to Nothing: still skips while speaking");
  assert.deepEqual(singleLabel(null, "prev"), ["Previous pin", "", ""]);
});

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
