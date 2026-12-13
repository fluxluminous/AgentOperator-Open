// Lightning round: his skip forces the agent to the very bottom (Casey, Dec 7, 2026: [the owner's words, omitted]
//
// ). Before: a skip held only the exact items the agent had at that moment, so anything new
// from it (a reply, a fleet verdict) put it straight back at its rank, and a skip with no items left
// (a verdict retired on arrival) held nothing at all. His phone, Dec 7: 09da4c22 skipped at 3:48:32 PM
// was back at 3:49:31 PM for a new verdict, one stop later; its 3:50:07 PM skip logged no rapid-bottom.
//   node --test web/tests/roundskip_1207.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { rotate, skipOf, skippedRestored, backFrom, trailAdd } from "../rapidfire.js";
import { withLoops } from "../loopround.js";

// A queue entry as questions() and loops().merge() give them (rank: 0 prompt, 1 ask, 2 reply, 3 news).
const E = (sid, key, rank = 2, extra = {}) => ({ sid, key, keys: [key], rank, at: 0, ...extra });
const sids = (q) => q.map((c) => c.sid);

test("a forced skip: the agent goes behind everyone, whatever their rank", () => {
  const skipped = skipOf([], "A", ["reply:A:1"], 4, true);
  const q = [E("A", "reply:A:1", 0), E("B", "news:B", 3), E("C", "reply:C", 2)];
  assert.deepEqual(sids(rotate(q, skipped, 4)), ["B", "C"], "not offered right back before he is moved on");
  assert.deepEqual(sids(rotate(q, skipped, 5)), ["B", "C", "A"], "after a move: at the very bottom, behind news too");
});

test("a forced skip holds when the agent brings something new (a reply, a verdict, a prompt)", () => {
  const skipped = skipOf([], "A", ["reply:A:1"], 0, true);
  const fresh = [E("A", "verdict:A:pay", 1, { keys: ["reply:A:1", "verdict:A:pay"] }), E("B", "reply:B", 2)];
  assert.deepEqual(sids(rotate(fresh, skipped, 1)), ["B", "A"], "a new verdict: still at the bottom");
  const prompt = [E("A", "prompt:A", 0), E("B", "news:B", 3)];
  assert.deepEqual(sids(rotate(prompt, skipped, 1)), ["B", "A"], "a new prompt: still at the bottom (forced)");
  // The old rule is kept for a leave that is not his skip (his own switch away, a dismissed loop).
  const moved = skipOf([], "A", ["reply:A:1"], 0);
  assert.deepEqual(sids(rotate(prompt, moved, 1)), ["A", "B"], "not forced: anything new ends it, as before");
});

test("a forced skip with no items recorded still holds (the retired-verdict case of Dec 7, 3:50 PM)", () => {
  const skipped = skipOf([], "A", [], 2, true);
  assert.deepEqual(sids(rotate([E("A", "reply:A:2", 1), E("B", "news:B", 3)], skipped, 3)), ["B", "A"]);
  const old = skipOf([], "A", [], 2);
  assert.deepEqual(sids(rotate([E("A", "reply:A:2", 1), E("B", "news:B", 3)], old, 3)), ["A", "B"], "before: a skip with no keys held nothing");
});

test("the round re-sorted or refreshed (new items, the loop feed, needs-you first): the skipped one stays last", () => {
  const skipped = skipOf([], "A", ["reply:A:1"], 0, true);
  const base = [E("A", "reply:A:1", 2), E("B", "reply:B", 2)];
  // New arrivals of every rank, and the loop feed merged in (a follow-on, a dated loop, an undated one).
  const loops = [
    { sid: "L1", kind: "loop", key: "loop:L1", keys: ["loop:L1"], rank: 2.5, needs: false, dueNear: true },
    { sid: "L2", kind: "loop", key: "loop:L2", keys: ["loop:L2"], rank: 2.5, needs: false, dueNear: false },
    { sid: "A", kind: "loop", key: "loop:A", keys: ["loop:A"], rank: 2.5, needs: false, dueNear: true },
  ];
  const q = withLoops([E("P", "prompt:P", 0), ...base, E("N", "news:N", 3, { needs: false })], loops);
  const got = sids(rotate(q, skipped, 1));
  assert.deepEqual(got.slice(-2), ["A", "A"], "every entry of the skipped agent is after everything else");
  assert.equal(got[0], "P", "the rest keep their own order");
});

test("two skips: they wait in the order he skipped them, behind the ordinary bottom ones", () => {
  let skipped = skipOf([], "A", ["k:A"], 0, true);
  skipped = skipOf(skipped, "B", ["k:B"], 1, true);
  // The queue as the round orders it (questions() and withLoops sort; rotate keeps that order).
  const q = [E("B", "k:B", 0), E("A", "k:A", 1), E("D", "k:D", 2), E("C", "k:C", 3)];
  assert.deepEqual(sids(rotate(q, skipped, 2)), ["D", "C", "A", "B"]);
  // A left without answering by the round's own move (not forced) sits above both forced skips.
  skipped = [skipOf([], "D", ["k:D"], 0)[0], ...skipped];
  assert.deepEqual(sids(rotate(q, skipped, 2)), ["C", "D", "A", "B"]);
  // Skipping A again puts it after B.
  skipped = skipOf(skipped, "A", ["k:A"], 2, true);
  assert.deepEqual(sids(rotate(q, skipped, 3)), ["C", "D", "B", "A"]);
});

test("a new round: no skip memory, the round's own order again", () => {
  const q = [E("A", "k:A", 0), E("B", "k:B", 2)];
  assert.deepEqual(sids(rotate(q, skipOf([], "A", ["k:A"], 0, true), 1)), ["B", "A"]);
  assert.deepEqual(sids(rotate(q, [], 0)), ["A", "B"], "rapidSet clears skipped when the bolt is turned on again");
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const set = app.slice(app.indexOf("function rapidSet("), app.indexOf("\n}\n", app.indexOf("function rapidSet("))); // the whole function (the switch sound now comes first in it, Dec 10)
  assert.match(set, /r\.skipped = \[\];/, "rapidSet still resets the skip memory");
});

test("previous still reaches a skipped agent (the trail, not the queue)", () => {
  let trail = [];
  for (const s of ["A", "B"]) trail = trailAdd(trail, s); // he skipped A, the round took him to B
  assert.equal(backFrom(trail, "B").to, "A");
});

test("an update reload keeps the skipped agents at the bottom (the move count restarts at 0)", () => {
  const saved = skipOf([], "A", ["k:A"], 9, true);
  const q = [E("A", "k:A", 0), E("B", "k:B", 3)];
  assert.deepEqual(sids(rotate(q, saved, 0)), ["B"], "before: left out until nine more moves");
  assert.deepEqual(sids(rotate(q, skippedRestored(saved), 0)), ["B", "A"]);
  assert.equal(skippedRestored(saved)[0].forced, true);
});

test("app.js: his skip records a forced skip; a dismissed loop does not; news stays closed", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const i = app.indexOf("function rapidSkip(");
  const body = app.slice(i, app.indexOf("\n}\n", i));
  assert.match(body, /const forced = how !== "dismiss";/);
  assert.match(body, /rapidToBottom\(sid, "skip", r\.moveSeq, forced\)/);
  assert.match(body, /rapidMarkDone\(sid\);[\s\S]*rapidSkipOf\(r\.skipped, sid, \[\], r\.moveSeq, true\)/, "news: closed, and the agent at the bottom");
  const tb = app.slice(app.indexOf("function rapidToBottom("), app.indexOf("function rapidToBottom(") + 900);
  assert.match(tb, /!keys\.length && !forced/, "a forced skip with no items still records");
  assert.match(app, /r\.skipped = rapidSkippedRestored\(b\.skipped\)/);
});
