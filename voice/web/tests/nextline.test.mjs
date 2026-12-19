// nextline.test.mjs: one order for next and the pills (Dec 17, 12:58 PM, L-299): in every mode the top
// pill is the agent next takes him to, a blocked agent is first in both, and the next-agent button is
// red exactly when its target is blocked.
//   node web/tests/nextline.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { blocked, blockedFirst, lineOf, nextOf, pillsInLine, nextRed } from "../nextline.js";
import { order as flowOrder, wall as flowWall } from "../flow.js";
import { recentOrder } from "../noticeorder.js";
import { byPriority } from "../rapidfire.js";

const T0 = 1_800_000_000_000;
const S = 1000;
// The open list as the round's queue and the pills both start from it.
const open = () => [
  { sid: "ASK", kind: "ask", kinds: ["ask"], needs: true, rank: 1, at: T0 - 200 * S },
  { sid: "NEWS", kind: "unseen", kinds: ["unseen"], needs: false, rank: 3, at: T0 - 5 * S },
  { sid: "REPLY", kind: "reply", kinds: ["reply"], needs: true, rank: 2, at: T0 - 400 * S },
  { sid: "HERE", kind: "reply", kinds: ["reply"], needs: true, rank: 2, at: T0 - 50 * S },
];
const withBlocked = () => [...open(), { sid: "BLOCK", kind: "block", kinds: ["block"], needs: true, rank: 0, at: T0 - 1 * S }];
// The mode's queue as app.js rapidQueue builds it: the mode's own sort, then blocked first.
const queueOf = (mode, items) => {
  const sorted = mode === "round" ? [...items].sort(byPriority) : flowOrder([...items].sort(byPriority));
  return blockedFirst(sorted);
};
const pillsOf = (items, line, activeId) => pillsInLine(recentOrder([...items].sort(byPriority), () => 0, activeId), line).map((c) => c.sid);

for (const mode of ["round", "flow", "one"]) {
  for (const [name, items] of [["no one blocked", open()], ["one blocked", withBlocked()]]) {
    test(`${mode}, ${name}: the top pill is next's target, the rest in its line`, () => {
      const q = queueOf(mode, items);
      const next = mode === "one" ? lineOf(q, { activeId: "HERE" }) : lineOf(flowWall(q, { face: "flow", activeId: "HERE" }), { activeId: "HERE" });
      const target = nextOf(q, { activeId: "HERE" });
      const pills = pillsOf(items, next, "HERE");
      assert.equal(pills[0], target.sid);
      assert.deepEqual(pills, [...new Set(next.map((c) => c.sid))]);
      assert.ok(!pills.includes("HERE"), "the agent on screen has no pill");
      if (name === "one blocked") assert.equal(target.sid, "BLOCK", "a blocked agent is first in next and the pills");
    });
  }
}

test("One shares Flow's line (Dec 17, 4:00 PM): the same queue gives the same next in One and Flow", () => {
  const q = queueOf("flow", [...open(), { sid: "VERDICT", kind: "verdict", kinds: ["verdict"], needs: true, rank: 1, at: T0 - 9 * S }]);
  assert.equal(nextOf(q, { activeId: "HERE" }).sid, nextOf(flowWall(q, { face: "flow", activeId: "HERE" }), { activeId: "HERE" }).sid);
});

test("a blocked agent beats an older stop in Flow (next follows the red pill)", () => {
  const q = queueOf("flow", withBlocked());
  assert.equal(flowOrder(withBlocked())[0].sid, "REPLY"); // Flow alone would take the longest waiting
  assert.equal(nextOf(q, { activeId: "HERE" }).sid, "BLOCK");
});

test("a pill outside the line (outside the Flow wall) comes after the line's, red first", () => {
  const line = [{ sid: "ASK", kinds: ["ask"] }];
  const pills = [{ sid: "NEWS", kinds: ["unseen"] }, { sid: "OUT", kinds: ["prompt"] }, { sid: "ASK", kinds: ["ask"] }];
  assert.deepEqual(pillsInLine(pills, line).map((c) => c.sid), ["ASK", "OUT", "NEWS"]);
});

test("blocked: a prompt, a hard block or a hard-block attention request", () => {
  assert.ok(blocked({ kinds: ["reply", "prompt"] }));
  assert.ok(blocked({ kind: "block" }));
  assert.ok(blocked({ kind: "ask", attn: [{ hard_block: true }] }));
  assert.ok(!blocked({ kinds: ["ask", "verdict"] }));
});

test("the next button is red exactly when its target is blocked", () => {
  for (const mode of ["round", "flow", "one"]) {
    assert.equal(nextRed(nextOf(queueOf(mode, withBlocked()), { activeId: "HERE", one: mode === "one" })), true, mode);
    assert.equal(nextRed(nextOf(queueOf(mode, open()), { activeId: "HERE", one: mode === "one" })), false, mode);
  }
  assert.equal(nextRed(null), false);
  // A blocked agent on screen is not next: the button stays yellow.
  assert.equal(nextRed(nextOf(queueOf("round", withBlocked()), { activeId: "BLOCK" })), false);
});
