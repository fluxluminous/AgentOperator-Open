// Run: node web/tests/compaction.test.mjs
import assert from "node:assert/strict";
import { clockTime, compactionLabel, shortTokens } from "../compaction.js";

let passed = 0;
const test = (n, f) => { f(); passed++; console.log(`ok - ${n}`); };

test("token counts read short", () => {
  assert.equal(shortTokens(168671), "169k");
  assert.equal(shortTokens(20248), "20k");
  assert.equal(shortTokens(950), "950");
  assert.equal(shortTokens(1250000), "1.3M");
  assert.equal(shortTokens(null), "");
});

test("label from the boundary's numbers and time", () => {
  const item = { role: "compaction", pre_tokens: 168671, post_tokens: 20248, ts: "2026-11-10T19:28:30.706Z" };
  assert.equal(compactionLabel(item, "America/Boise"), "Context compacted · 169k to 20k tokens · 12:28 PM");
});

test("label without numbers or time", () => {
  assert.equal(compactionLabel({ role: "compaction" }), "Context compacted");
  assert.equal(compactionLabel({ role: "compaction", ts: "2026-11-10T19:28:30Z" }, "America/Boise"), "Context compacted · 12:28 PM");
  assert.equal(clockTime("nope"), "");
});

console.log(`${passed} passed`);
