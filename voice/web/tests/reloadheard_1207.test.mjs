// A reply heard to its end is never said again after an update reload ("a finished reply never
// repeats", e8bbf5fb; Casey, Dec 6: a reply playing or heard to its end never starts again on its own).
// His phone, Dec 6, 2026: the round said OperatorLab's ext-3b4a90fb90 in full (11:48:01 PM,
// arrival-plan "2 in full"), heard to its end at 11:48:57 PM (arrival-plan-heard, stop-settled
// heard); the update reload at 11:49:33 PM saved it as {done: 9 sentences, n: 0}, because a reply the
// arrival plan takes from the bridge's unheard set has no sentence events on the page, so
// reloadReplay judged it "cut" and said it again from its first sentence at 11:49:58 PM
// (reload-replay {heard: 9, n: 0}, autoplay-start why reload).
// updategap.js replayCount; app.js applyArrival (of), notePlayingForReload, lastPlayForReload.
//   node --test web/tests/reloadheard_1207.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { reloadReplay, replayCount } from "../updategap.js";

const NOW = 1796626173000;
const nine = [0, 1, 2, 3, 4, 5, 6, 7, 8];

test("the Dec 6 11:49 PM case: heard 9 of 9 from the plan, no sentence events, is heard, not cut", () => {
  const n = replayCount([], 9);
  assert.equal(n, 9);
  const last = { sid: "b8e45ed6", turn: "ext-3b4a90fb90", startedAt: NOW - 92000, at: NOW - 36000, n, done: nine, stopped: false };
  assert.deepEqual(reloadReplay(last, { activeId: "b8e45ed6", now: NOW }), { play: false, why: "heard" });
});

test("cut before its end stays silent until his press (Dec 10 ruling; until then said again from the start)", () => {
  const last = { sid: "A", turn: "ext-1", startedAt: NOW - 20000, at: NOW - 3000, n: replayCount(undefined, 9), done: [0, 1, 2, 3], stopped: false };
  assert.deepEqual(reloadReplay(last, { activeId: "A", now: NOW }), { play: false, why: "cut-silent" });
});

test("replayCount: the page's own sentences, else the plan's count; blanks are not sentences", () => {
  assert.equal(replayCount(["One.", "Two.", "Three."]), 3);
  assert.equal(replayCount(["One.", "", null, "Four."], 0), 2);
  assert.equal(replayCount(undefined, 0), 0);
  assert.equal(replayCount(["One."], 5), 5, "the larger count wins: the page may hold only some sentences");
  assert.equal(replayCount(["a", "b", "c", "d", "e", "f"], 2), 6);
});

test("app.js: the plan's count rides on each clip and reaches the reload record", () => {
  const src = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const apply = src.slice(src.indexOf("function applyArrival("), src.indexOf("function arrivalPlanHeard("));
  assert.match(apply, /const of = replayCount\(item\.texts\)/, "applyArrival counts the reply's sentences");
  assert.match(apply, /planned: route, of \}/, "and passes the count with every clip it queues");
  const note = src.slice(src.indexOf("function notePlayingForReload("), src.indexOf("let typedAt"));
  assert.match(note, /of: m\.of \|\| 0/, "a new lastPlay keeps the clip's count");
  assert.match(note, /if \(m\.of\) lp\.of = Math\.max\(lp\.of \|\| 0, m\.of\)/, "a later clip keeps it too");
  const rec = src.slice(src.indexOf("function lastPlayForReload("), src.indexOf("function replayAfterReload("));
  assert.match(rec, /const n = replayCount\(state\.turnSentences\[lp\.turn\], lp\.of\)/, "the reload record counts with replayCount");
});
