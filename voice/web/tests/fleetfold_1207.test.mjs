// Run: node --test web/tests/fleetfold_1207.test.mjs
// A wall of fleet prompt lines (Dec 7, 2026, 8:55 PM, OPERATOR, feedback box): [the owner's words, omitted]
// The bottom of the
// operator's chat was seven lines in a row, "[fleet] You have N unread fleet inbox message(s); they
// arrive with this prompt. Please read and act on them.", because its quiet replies to them had no
// text and a background run needed a quiet reply with text. Casey, Nov 26: [the owner's words, omitted]
// 
//
// The rule (background.js bgRuns, bgCount): two or more fleet prompts in a row, with nothing between
// them but quiet replies with no text, fold into the existing "Background: N updates · time" line.
// N counts the quiet replies with text when the run holds any (as before), else the prompts. One
// prompt alone stays a small line. A real reply, his own message or a card ends a run, never folded.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { bgRuns, bgCount, bgLabel, isFleetPrompt } from "../background.js";

const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "..", "app.js"), "utf8");

const P = { prompt: true }; // a fleet prompt line
const E = { empty: true }; // a quiet reply with no text
const Q = { bg: true }; // a quiet reply with text
const R = {}; // a real reply, his own message, a loop card, a prompt card: anything else
const fold = (items) => bgRuns(items).map(([a, b]) => ({ at: [a, b], n: bgCount(items.slice(a, b + 1)) }));

test("the 8:55 PM operator case: seven prompts with empty quiet replies fold, counted as 7", () => {
  const items = [R, P, E, P, E, P, E, P, E, P, E, P, E, P, E];
  assert.deepEqual(fold(items), [{ at: [1, 13], n: 7 }]); // the empty reply after the last prompt stays out
  // As drawn after a reload (empty replies are never drawn): the same fold.
  assert.deepEqual(fold([R, P, P, P, P, P, P, P]), [{ at: [1, 7], n: 7 }]);
  assert.equal(bgLabel(7, "8:50 PM"), "Background: 7 updates · 8:50 PM"); // today's wording, unchanged
});

test("the prompt text he saw is a fleet prompt; his own surfaces are not", () => {
  assert.ok(isFleetPrompt("[fleet] You have 2 unread fleet inbox messages; they arrive with this prompt. Please read and act on them."));
  assert.ok(!isFleetPrompt("[fleet · from voice] what is waiting on me?"));
});

test("a single prompt keeps today's behaviour: a small line, not folded", () => {
  assert.deepEqual(fold([P]), []);
  assert.deepEqual(fold([R, P, E, R]), []);
  assert.deepEqual(fold([E, P, E]), []);
  assert.deepEqual(fold([P, R, P]), []); // the existing case: prompts split by anything else stay as they are
});

test("mixed runs keep today's count of quiet replies with text", () => {
  assert.deepEqual(fold([P, Q, P, Q, R, Q]), [{ at: [0, 3], n: 2 }, { at: [5, 5], n: 1 }]); // today's runs
  assert.deepEqual(fold([P, E, P, Q, P, E]), [{ at: [0, 4], n: 1 }]); // one reply with text: "1 update"
  assert.deepEqual(fold([Q, E, Q]), [{ at: [0, 2], n: 2 }]); // an empty reply never splits or counts
});

test("a real reply, his message or a card ends a run and is never folded", () => {
  const items = [P, E, P, R, P, P, P];
  assert.deepEqual(fold(items), [{ at: [0, 2], n: 2 }, { at: [4, 6], n: 3 }]);
  for (const [a, b] of bgRuns(items)) for (let i = a; i <= b; i++) assert.notEqual(items[i], R);
});

test("empty quiet replies alone never make a run, never sit at a run's ends", () => {
  assert.deepEqual(fold([E, E]), []);
  assert.deepEqual(fold([E, P, P, E]), [{ at: [1, 2], n: 2 }]);
});

test("live: a new prompt extends the folded run instead of standing loose", () => {
  const before = [R, P, E, P, E, P];
  assert.deepEqual(fold(before), [{ at: [1, 5], n: 3 }]);
  const after = [...before, E, P]; // the empty reply ended, then the next prompt came
  assert.deepEqual(fold(after), [{ at: [1, 7], n: 4 }]);
  // His own message after the run starts a new stretch: the next prompt alone stays loose.
  assert.deepEqual(fold([...before, R, P]), [{ at: [1, 5], n: 3 }]);
});

test("app.js: the fold is built from bgItemOf and counted with bgCount", () => {
  assert.match(app, /const bgItems = kids\.map\(bgItemOf\);/);
  assert.match(app, /foldBackground\(run, open, bgCount\(bgItems\.slice\(a, b \+ 1\)\)\)/);
  // A live one is never passed over (a lifted quiet turn would be hidden in a fold).
  assert.match(app, /function bgItemOf\(el\) \{\n[^\n]*!el\.classList\.contains\("live"\) && el\.dataset\.bg === "1"/);
  assert.match(app, /bgLabel\(n \?\? replies\.length, fmtTs\(atOf\(last\)/);
});

test("app.js: a live prompt and an empty reply going both fold loose prompts", () => {
  assert.match(app, /const um = addMessage\("user", ev\.text[^\n]*\n\s*if \(um\?\.dataset\.fleet === "1"\) foldLoosePrompts\("live-prompt"\)/);
  assert.match(app, /el\.remove\(\); \/\/ pictures alone stay\n\s*foldLoosePrompts\("empty-reply"\)/);
  // It folds only when a prompt touches another prompt or a background line: never on every event.
  const fn = app.slice(app.indexOf("function foldLoosePrompts("), app.indexOf("function foldBackground("));
  assert.match(fn, /if \(!loose\) return;/);
  assert.match(fn, /collapseQuiet\.busy/);
});

test("app.js: a bubble being said is never in a background run (pile bubbles end runs)", () => {
  const fn = app.slice(app.indexOf("function bgItemOf("), app.indexOf("function foldLoosePrompts("));
  assert.ok(!/pile-bubble/.test(fn), "the summary bubble is neither a quiet reply nor a prompt");
  assert.match(readFileSync(join(here, "..", "pileview.js"), "utf8"), /pile-held-while-said/); // the branch's hold stays in place
});
