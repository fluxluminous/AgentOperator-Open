// A stop he left is settled (Casey, Dec 6, 2026, 10:36 PM: [the owner's words, omitted]
//
// ; 10:40 PM: [the owner's words, omitted]
// ). His phone (be0b4b8822, OperatorLab 56e90419): the answer 4007cb16a2c6 skipped at 8
// of 15 (10:34:47 PM) came back at 10:35:12 and 10:36:08 PM from its first sentence; 417b2d61ddc8
// skipped at 6 of 8 (10:39:04 PM) came back at 10:40:16 and 10:40:42 PM; every stop listed
// "answer+answer+answer": three owed answers older than his latest message there (c5ddea4c34d6, four
// hours old, e79fb86f0c83, 618d81ed307b), held by the before-send rule and never closed.
// rapidfire.js openItems (settled; an owed answer still being written is no stop).
//   node --test web/tests/stopsettled_1206.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { openItems } from "../rapidfire.js";

const OPDEV = "56e90419-0000-ca48-2430-2e7c823bac77";
const NOW = 1796621700000;
const S15 = Array.from({ length: 15 }, (_, i) => `Sentence ${["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen"][i]} of the answer about the overhaul.`);
const rcpt = (turn, texts, t0, extra = {}) => ({ turn_id: turn, t0: t0 / 1000, ts: t0 / 1000, texts, sentences: texts.length, heard: 0, ended: true, declared: "news", ...extra });
const owed = (turn, texts, heard, extra = {}) => ({ turn, at: NOW - 60000, texts, declared: "needs", keys: [`t:${turn}`], why: "answer", owed: true, ended: true, heard, ...extra });

test("skipped at 8 of 15: the round's choices never include that turn again (failed on the old code)", () => {
  const kept = { [OPDEV]: [owed("4007cb16a2c6", S15, [0, 1, 2, 3, 4, 5, 6, 7])] };
  const receipts = { [OPDEV]: [rcpt("4007cb16a2c6", S15, NOW - 60000, { heard: 8, declared: "needs" })] };
  const settled = (sid, turn) => sid === OPDEV && turn === "4007cb16a2c6";
  const before = openItems({ now: NOW, kept, receipts, activeId: "other" });
  assert.equal(before.filter((c) => c.sid === OPDEV).length, 1, "a stop before he left it");
  const after = openItems({ now: NOW, kept, receipts, activeId: "other", settled });
  assert.deepEqual(after.filter((c) => c.sid === OPDEV), [], JSON.stringify(after));
});

test("a new reply from the same agent makes it a stop again", () => {
  const receipts = { [OPDEV]: [rcpt("4007cb16a2c6", S15, NOW - 60000, { heard: 8, declared: "needs" }), rcpt("new1", ["Which of the two layouts do you want?"], NOW - 5000, { declared: "needs" })] };
  const settled = (sid, turn) => sid === OPDEV && turn === "4007cb16a2c6";
  const items = openItems({ now: NOW, receipts, activeId: "other", settled }).filter((c) => c.sid === OPDEV);
  assert.equal(items.length, 1);
  assert.equal(items[0].turn, "new1");
});

test("one session is one stop, whatever number of reasons", () => {
  const kept = { [OPDEV]: ["a1", "a2", "a3"].map((t) => owed(t, ["The first part.", "The second part."], [])) };
  assert.equal(openItems({ now: NOW, kept, activeId: "other" }).filter((c) => c.sid === OPDEV).length, 1);
});

test("an owed answer still being written (its headline only) is not a stop yet", () => {
  const kept = { [OPDEV]: [owed("4007cb16a2c6", ["Yes.", "Two things."], [], { ended: false })] };
  assert.equal(openItems({ now: NOW, kept, activeId: "other" }).length, 0);
});
