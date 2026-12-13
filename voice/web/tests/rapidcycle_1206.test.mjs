// rapidcycle_1206.test.mjs: the cycle guard and the leave reasons of Lightning round (Dec 6 about
// 5:40 PM, "Lightning mode just keeps cycling between agents"). Fails before the fix: rapidfire.js had
// no cycleRefuses, cycleAdd or leaveWhy.
import test from "node:test";
import assert from "node:assert/strict";
import { cycleRefuses, cycleAdd, leaveWhy, CYCLE_MS } from "../rapidfire.js";

test("a third visit to the same stop within two minutes, with no action of his, is refused", () => {
  let v = [];
  v = cycleAdd(v, "A", 1000);
  v = cycleAdd(v, "B", 2000);
  assert.equal(cycleRefuses(v, "A", { now: 3000 }), false, "the second visit is fine");
  v = cycleAdd(v, "A", 3000);
  assert.equal(cycleRefuses(v, "A", { now: 4000 }), true, "a third in two minutes: held");
  assert.equal(cycleRefuses(v, "A", { now: 4000, actedAt: 3500 }), false, "he acted since: allowed");
  assert.equal(cycleRefuses(v, "A", { now: 1000 + CYCLE_MS + 1 }), false, "the first visit is older than two minutes");
  assert.equal(cycleRefuses(v, "B", { now: 4000 }), false);
});

test("cycleAdd keeps only the last two minutes", () => {
  const v = cycleAdd(cycleAdd([], "A", 0), "B", CYCLE_MS + 5);
  assert.deepEqual(v.map((x) => x.sid), ["B"]);
});

test("every leave says why", () => {
  assert.equal(leaveWhy({ committed: true, visit: { by: "rapid" } }), "sent");
  assert.equal(leaveWhy({ visit: { by: "rapid", answeredAt: 5 } }), "answered");
  assert.equal(leaveWhy({ gone: true, visit: { by: "rapid" } }), "prompt-answered");
  assert.equal(leaveWhy({ visit: { by: "rapid", empty: true } }), "nothing-to-present");
  assert.equal(leaveWhy({ visit: { by: "free" } }), "mode-on");
});
