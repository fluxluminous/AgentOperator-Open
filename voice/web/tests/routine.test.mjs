import assert from "node:assert/strict";
import { isQuiet, quietReceipt, receiptRuns, silentQuiet, isNoop, NOOP_CHARS, routineUnheard, routineUnheardFrom, setRoutineUnheard, quietTag, quietLook, originTag, QuietGate, shortKey, quietRuns, runLabel, quietCount, quietCountLabel } from "../routine.js";

// Origins: only "agent" and "routine" are quiet; "him" and absent (an older bridge) are the owner's.
assert.equal(isQuiet("routine"), true);
assert.equal(isQuiet("agent"), true);
assert.equal(isQuiet("him"), false);
assert.equal(isQuiet(undefined), false);
assert.equal(quietReceipt({ origin: "routine" }), true); // no text: a no-op
assert.equal(quietReceipt({ origin: "routine", texts: ["silent"] }), true);
assert.equal(quietReceipt({ origin: "routine", voice: true }), false); // a voice follow-up
assert.equal(quietReceipt({}), false);
// A real quiet reply (not a no-op) is unheard like the owner's own; with the override off it is not.
const REMIND = "Reminder: call the flour supplier about the rye order today.";
assert.equal(routineUnheard(), true);
assert.equal(quietReceipt({ origin: "routine", texts: [REMIND] }), false);
assert.equal(quietReceipt({ origin: "agent", texts: ["Shelf labels checked,", "no changes needed for the next printing."] }), false);
assert.equal(quietReceipt({ turn_id: "x", origin: "routine", texts: [REMIND] }, new Set(["x"])), true); // in a run
// No-op: at most NOOP_CHARS letters, digits and spaces once punctuation is trimmed.
assert.equal(NOOP_CHARS, 20);
for (const t of [".", "...", "silent", "Quiet.", "ok", "No change.", "Nothing new on rye.", "  "]) assert.equal(isNoop(t), true, t);
for (const t of [REMIND, "The spring issue went out."]) assert.equal(isNoop(t), false, t);
assert.equal(silentQuiet("routine", REMIND), false);
assert.equal(silentQuiet("routine", "silent"), true);
assert.equal(silentQuiet("him", "silent"), false);
assert.equal(silentQuiet("routine", REMIND, true), true);
// Runs among receipt rows (by time): identical short quiet twins are no-ops, even past NOOP_CHARS.
const twin = "No new arrivals since this morning."; // 6 words, 35 chars: collapses, not a no-op alone
assert.equal(isNoop(twin), false);
const rr = [{ turn_id: "b", origin: "routine", texts: [twin], ts: 2 }, { turn_id: "a", origin: "routine", texts: [twin], ts: 1 },
  { turn_id: "c", origin: "routine", texts: [REMIND], ts: 3 }, { turn_id: "d", texts: [twin], ts: 4 }];
assert.deepEqual([...receiptRuns(rr)].sort(), ["a", "b"]);
// The override: fleetvoice.routineUnheard = "off" (raw or JSON) restores 61d7bd3.
for (const raw of ["off", '"off"', "OFF", "false"]) assert.equal(routineUnheardFrom(raw), false, raw);
for (const raw of [null, "", "on", '"on"', "true"]) assert.equal(routineUnheardFrom(raw), true, String(raw));
setRoutineUnheard(false);
assert.equal(quietReceipt({ origin: "routine", texts: [REMIND] }), true);
assert.equal(silentQuiet("agent", REMIND), true);
setRoutineUnheard(true);
assert.equal(quietTag("routine"), "routine");
assert.equal(quietTag("agent"), "routine · agent");

// Short replies compare by words, not punctuation or case; punctuation alone is itself.
assert.equal(shortKey("Silent."), "silent");
assert.equal(shortKey("  silent "), "silent");
assert.equal(shortKey("."), ".");
assert.equal(shortKey("Nothing new on rye."), "nothing new on rye");
assert.equal(shortKey(""), null);
assert.equal(shortKey("one two three four five six seven"), null); // too many words
assert.equal(shortKey("x".repeat(41)), null); // too long

// Runs: consecutive quiet items with one key; the owner's reply or a different text breaks a run;
// a single item is never a run; long quiet replies never collapse.
const q = (text) => ({ quiet: true, text });
const h = (text) => ({ quiet: false, text });
assert.deepEqual(quietRuns([q("silent"), q("Silent."), q("silent"), q("silent"), q("silent"), q("silent"), q("silent")]), [[0, 6]]);
assert.deepEqual(quietRuns([q("."), q("."), h("hi"), q("."), q("quiet"), q("quiet")]), [[0, 1], [4, 5]]);
assert.deepEqual(quietRuns([q("silent"), h("silent"), q("silent")]), []);
const long = "The build passed its checks and the spring issue went out this morning, proofs attached.";
assert.deepEqual(quietRuns([q(long), q(long), q(long)]), []);
assert.deepEqual(quietRuns([]), []);
assert.deepEqual(quietRuns([q("a"), q("a"), q("b"), q("b"), q("b")]), [[0, 1], [2, 4]]);

assert.equal(runLabel("silent", 7, "10:35 AM"), "silent · 7 times · 10:35 AM");
assert.equal(runLabel(" . ", 3), ". · 3 times");

// The quiet count: unread longer quiet replies since the owner's last message.
const items = [
  { quiet: true, text: long, at: 100, read: false }, // before the owner's message
  { quiet: true, text: long, at: 300, read: false },
  { quiet: true, text: long, at: 400, read: true },
  { quiet: true, text: "silent", at: 500, read: false }, // a short no-op: collapsed, not counted
  { quiet: false, text: long, at: 600, read: false },
];
assert.equal(quietCount(items, 200), 1);
assert.equal(quietCount(items, 0), 2);
assert.equal(quietCountLabel(1), "1 routine reply");
assert.equal(quietCountLabel(3), "3 routine replies");

// The session on screen: a real quiet reply is drawn as a normal bubble with a small origin
// tag; a no-op or a collapsed twin is drawn quiet; the owner's own reply never. Override off: all quiet.
setRoutineUnheard(true);
assert.equal(quietLook("agent", long), false);
assert.equal(quietLook("agent", "silent"), true);
assert.equal(quietLook("routine", "No change since the last check", true), true); // in a run
assert.equal(quietLook("him", "ok"), false);
setRoutineUnheard(false);
assert.equal(quietLook("agent", long), true);
setRoutineUnheard(true);
assert.equal(originTag("agent"), "reply · agent");
assert.equal(originTag("routine"), "reply · routine");

// QuietGate: sentences wait while the reply could still be a no-op or a twin, then all go out.
{
  const g = new QuietGate();
  assert.deepEqual(g.push("t1", 0, "Done."), []); // could still be a no-op
  assert.deepEqual(g.push("t1", 1, "I pushed the fix and the tests pass on all three Macs."), [0, 1]);
  assert.deepEqual(g.push("t1", 2, "Next I will look at the map scans."), [2]);
  assert.deepEqual(g.end("t1", "whole"), []); // already said
  assert.deepEqual(g.push("t2", 0, "silent"), []);
  assert.deepEqual(g.end("t2", "silent"), []); // a no-op: never said
  assert.deepEqual(g.push("t3", 0, "Checked: no new overdue books."), []); // short, maybe a twin
  assert.deepEqual(g.end("t3", "Checked: no new overdue books."), [0]); // real, said at the end
  assert.deepEqual(g.push("t4", 0, "Checked: no new overdue books."), []);
  assert.deepEqual(g.end("t4", "Checked: no new overdue books.", true), []); // joined a run
}
console.log("routine.test.mjs: ok");
