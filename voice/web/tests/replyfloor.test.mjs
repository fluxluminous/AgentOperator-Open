// Run: node --test web/tests/replyfloor.test.mjs
// Casey, Dec 6, 2026, about 5:27 PM (OperatorLab): [the owner's words, omitted]
// 
// The decision for a reply clip refused only because another device holds the floor (replyfloor.js).
// The page-level repro (send, quick line spoken, headline held, tools, the Mac takes the floor, the
// [needs you] answer arrives) is tests/replyfloor.check.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { floorVerdict, onceKeys } from "../replyfloor.js";

test("the answer owed to his message from this device is said here", () => {
  assert.deepEqual(floorVerdict({ turn: "7f22ead3ecde", owed: true }), { act: "here", why: "another-device" });
});

test("anything else stays with the device holding the floor", () => {
  assert.equal(floorVerdict({ turn: "t", owed: false }).act, "elsewhere"); // not his answer (another agent's turn, a reply he did not ask here)
  assert.equal(floorVerdict({ turn: "t", owed: true, old: true }).act, "elsewhere"); // an answer older than his newest message
  assert.equal(floorVerdict({ turn: null, owed: true }).act, "elsewhere"); // not a reply
  assert.equal(floorVerdict({ turn: "t", owed: true, system: true }).act, "elsewhere"); // an app line
  assert.equal(floorVerdict({ turn: "t", owed: true, mirror: true }).act, "elsewhere"); // a computer mirroring the phone never speaks
});

test("once per key", () => {
  const once = onceKeys(2);
  assert.equal(once("a"), true);
  assert.equal(once("a"), false);
  assert.equal(once("b"), true);
  assert.equal(once("c"), true);
  assert.equal(once("a"), true); // the oldest fell out of the bounded set
});
