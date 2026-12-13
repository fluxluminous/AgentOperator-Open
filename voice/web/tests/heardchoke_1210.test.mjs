// heardchoke_1210.test.mjs: one choke point in speak() refuses every automatic speak of a sentence he
// heard ("visit", "owed") or passed by his own press ("passed"), on every path.
// Casey, Dec 10, 12:37 PM, feedback: [the owner's words, omitted]
//
//
// .
// His phone (client.log and the spoken log), owed answer 2c2cd6db5434, 12 sentences:
//   12:36:57 the round moves him to the next agent after his answer to The Surveyor (no send to it);
//   12:36:59 to 12:37:09 the arrival (plan-round) says 0, 1, 2, 3 to their end, 4 starts;
//   12:37:12 to 12:37:13 his scrub forward (scrub-end, play offset 348): 4 cut at 2.5 s, 5 never said,
//            his replay says 6 to 11 to their end (replay-kept-turn: the owed record marks 6 to 11 heard);
//   12:37:33.5 the replay ends; 12:37:34 the 1 s net (keptToOffer, logged "by send") offers all 12:
//            0 to 3 refused (heard-here), 4, 5 and 6 to 11 went through; at 12:37:40 he heard 5.
//   node --test web/tests/heardchoke_1210.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { heardRefusal, automatic } from "../heardagain.js";
import { restartBlock } from "../restartguard.js";

const T = "2c2cd6db5434";
const N = 12;

/** The page as app.js keeps it: the visit's heard set (replays included when `replayKeys`), his
 *  presses' floor, the owed record, and speak() with or without the choke point. */
function page({ choke = true, replayKeys = true } = {}) {
  const spoken = new Set();
  const visit = new Set(); // arrivalHeard
  const floor = new Map(); // visitFloor
  const owed = new Set(); // kept entry heard indexes
  const queued = new Set();
  const queue = [];
  const refused = [];
  const speak = (meta) => {
    if (choke && automatic(meta)) {
      const why = heardRefusal({ visit: visit.has(meta.index), owed: owed.has(meta.index), passed: floor.has(meta.turn_id) && meta.index < floor.get(meta.turn_id), reopen: Boolean(meta.planned || meta.reopen || meta.agentRound) });
      if (why) return void refused.push({ index: meta.index, why });
    }
    const key = `${meta.turn_id}:${meta.index}`;
    if (!meta.replay && !queued.has(key)) {
      const why = restartBlock(meta, { spoken: (t, i) => spoken.has(i), heardHere: (t, i) => visit.has(i), inQueue: (t, i) => queue.some((x) => !x.replay && x.index > i) });
      if (why) return void refused.push({ index: meta.index, why: `restart-${why}` });
    }
    if (!meta.replay && (queued.has(key) || (!meta.fromStart && spoken.has(meta.index)))) return;
    if (!meta.replay) queued.add(key);
    queue.push({ index: meta.index, replay: Boolean(meta.replay) });
  };
  const play = (heard = true) => {
    const it = queue.shift();
    if (!it.replay) spoken.add(it.index), queued.delete(`${T}:${it.index}`);
    if (heard && (!it.replay || replayKeys)) visit.add(it.index); // onDone
    if (heard) owed.add(it.index); // keptSentenceHeard (replays too, via replay-kept-turn)
  };
  /** His press: flush the queue, play from `from` (readFrom), the floor set by its first sentence. */
  const press = (from) => {
    queue.splice(0).forEach((x) => queued.delete(`${T}:${x.index}`));
    if (choke) floor.set(T, from);
    for (let i = from; i < N; i++) speak({ turn_id: T, index: i, force: true, replay: {} });
  };
  const switchAway = () => (visit.clear(), floor.clear());
  const drop = () => queue.splice(0).forEach((x) => queued.delete(`${T}:${x.index}`)); // a flush: the rest ends unheard
  return { speak, play, press, switchAway, drop, queue, refused, owed };
}

function noon(p) {
  for (let i = 0; i < N; i++) p.speak({ turn_id: T, index: i, fromStart: true, planned: "round" }); // 12:36:58 plan-round
  for (let i = 0; i < 4; i++) p.play(true); // 0 to 3 heard
  p.press(6); // 12:37:13 his scrub: 4 cut (dropped unheard), replay 6..11
  for (let i = 6; i < N; i++) p.play(true); // 12:37:33 the replay ends
  // 12:37:34 the 1 s net offers the owed answer from its first sentence (keptToOffer).
  for (let i = 0; i < N; i++) p.speak({ turn_id: T, index: i, fromStart: true, heldNeverHeard: true, earlier: true, whileTalking: true });
  return p;
}

test("12:37 PM on the old code: 4 to 11 were queued again after his replay", () => {
  const p = noon(page({ choke: false, replayKeys: false }));
  assert.deepEqual(p.queue.map((x) => x.index), [4, 5, 6, 7, 8, 9, 10, 11]);
});

test("12:37 PM: nothing of the reply is said again by itself; each refusal names its grade", () => {
  const p = noon(page());
  assert.deepEqual(p.queue, [], "no sentence queued after his replay ended");
  const by = Object.fromEntries(p.refused.filter((r) => !r.why.startsWith("restart")).map((r) => [r.index, r.why]));
  assert.deepEqual(by, { 0: "visit", 1: "visit", 2: "visit", 3: "visit", 4: "passed", 5: "passed", 6: "visit", 7: "visit", 8: "visit", 9: "visit", 10: "visit", 11: "visit" });
});

test("the owed grade blocks on a non-arrival path even when the visit forgot it (a reload, an older page)", () => {
  const p = page();
  [0, 1, 2].forEach((i) => p.owed.add(i));
  for (let i = 0; i < 5; i++) p.speak({ turn_id: T, index: i, fromStart: true, heldNeverHeard: true });
  assert.deepEqual(p.queue.map((x) => x.index), [3, 4]);
  assert.deepEqual(p.refused.map((r) => r.why), ["owed", "owed", "owed"]);
});

test("reopen rule kept (Dec 5): arriving again plays a part-heard owed answer from its first sentence", () => {
  const p = page();
  for (let i = 0; i < N; i++) p.speak({ turn_id: T, index: i, fromStart: true, planned: "round" });
  for (let i = 0; i < 4; i++) p.play(true);
  p.drop(); // he left in the middle
  p.switchAway();
  for (let i = 0; i < N; i++) p.speak({ turn_id: T, index: i, fromStart: true, planned: "round" });
  assert.equal(p.queue[0].index, 0);
  assert.equal(p.queue.length, N);
  for (let i = 0; i < 3; i++) assert.equal(heardRefusal({ owed: true, reopen: true }), null);
});

test("his press is never refused, even on a sentence heard twice over", () => {
  assert.equal(automatic({ turn_id: T, index: 0, force: true, replay: {} }), false);
  const p = page();
  for (let i = 0; i < N; i++) p.speak({ turn_id: T, index: i, fromStart: true, planned: "round" });
  for (let i = 0; i < N; i++) p.play(true);
  p.press(0);
  assert.equal(p.queue.length, N);
});

test("Dec 10, 8:32 AM still holds: paused in sentence 1, then another bubble, then the net: 1, 2, 3", () => {
  const p = page();
  for (let i = 0; i < 4; i++) p.speak({ turn_id: T, index: i, fromStart: true, planned: "round" });
  p.play(true); // 0 heard
  p.drop(); // paused in 1, dropped by his play of another reply
  for (let i = 0; i < 4; i++) p.speak({ turn_id: T, index: i, fromStart: true, heldNeverHeard: true });
  assert.deepEqual(p.queue.map((x) => x.index), [1, 2, 3]);
});

test("app.js wires the choke point first in speakRun, replays into the visit, and his press floor", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "app.js"), "utf8");
  const run = src.slice(src.indexOf("function speakRun("), src.indexOf("function speakRun(") + 700);
  assert.match(run, /if \(speakAutomatic\(meta\)\) \{\s*const refused = heardRefused\(sessionId, meta\);\s*if \(refused\) return speakNot\(`heard-\$\{refused\}`\);/);
  assert.ok(run.indexOf("heardRefused") < run.indexOf("pileView.suppresses"), "before every other guard and hold");
  assert.match(src, /else if \(heard && item\?\.meta\?\.replay && item\.meta\.turn_id != null && item\.meta\.index != null\) arrivalHeard\.add/);
  assert.match(src, /visitFloor\.set\(String\(meta\.turn_id\), Number\(meta\.index\)\)/);
  assert.match(src, /visitFloor\.clear\(\)/);
  assert.match(src, /clog\("speak-heard-refused"/);
  assert.match(src, /setInterval\(\(\) => releaseHeld\("net"\), 1000\)/);
});
