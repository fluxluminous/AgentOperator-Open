// scrubend.js: how a scrub ends and what its label says (2026-12-10 11:22 AM: the thread jumped
// up at each sentence end and a "back 1" label stayed over the text; a scrub whose finger lift
// iOS dropped never ended).
//   node web/tests/scrubend.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { scrubRelease, scrubLabel, scrubSkippedTurns } from "../scrubend.js";
import { LOST_MS } from "../trace.js";

let n = 0;
const test = (name, fn) => (fn(), n++, console.log(`ok - ${name}`));

test("a real release reads on from the scrubbed-to sentence; one where it began carries on", () => {
  assert.equal(scrubRelease("up", -1), "jump");
  assert.equal(scrubRelease("up", 3), "jump");
  assert.equal(scrubRelease("cancel", 2), "jump");
  assert.equal(scrubRelease("up", 0), "resume");
});

test("a lost or stale end never moves playback (no sentence said again he did not ask for)", () => {
  assert.equal(scrubRelease("lost", -1), "resume");
  assert.equal(scrubRelease("lost", 4), "resume");
  assert.equal(scrubRelease("stale", -2), "resume");
  assert.equal(scrubRelease("stale", 0), "resume");
});

test("the label says what it means in plain words", () => {
  assert.equal(scrubLabel(-1), "Back 1 sentence");
  assert.equal(scrubLabel(-3), "Back 3 sentences");
  assert.equal(scrubLabel(1), "Ahead 1 sentence");
  assert.equal(scrubLabel(2), "Ahead 2 sentences");
  assert.equal(scrubLabel(0), "This sentence");
});

test("the lost wait is short: the label goes within a third of a second of the lift", () => {
  assert.ok(LOST_MS > 0 && LOST_MS <= 350);
});

// The wiring in app.js (not importable headless): the scrub also ends on a lost lift and on a
// new press, and its sentence is forgotten when it ends.
const app = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "app.js"), "utf8");
const bind = app.slice(app.indexOf("function bindScrub()"), app.indexOf("// A tap, a long-press caret and read-from-here"));
test("bindScrub ends a scrub on touchend and touchcancel with no finger left (iOS drops pointer events)", () => {
  assert.match(bind, /addEventListener\("touchend", gone/);
  assert.match(bind, /addEventListener\("touchcancel", gone/);
  assert.match(bind, /hold\.gone\(\)/);
  assert.match(bind, /lostMs: LOST_MS/);
});
test("a new press closes an old scrub that is still open (scrubhold.js down: stale)", () => {
  assert.match(bind, /hold\.down\(e\.pointerId/);
});
test("an ended scrub forgets its sentence and hides its label", () => {
  const body = bind.slice(bind.indexOf("onEnd(done, how)"));
  assert.ok(body.indexOf("scrubShown = null") > 0 && body.indexOf("scrubShown = null") < body.indexOf("scrubRelease("));
  assert.ok(body.indexOf("scrubBadge(null)") > 0 && body.indexOf("scrubBadge(null)") < body.indexOf("scrubRelease("));
  assert.match(bind, /scrubBadge\(scrubLabel\(g\.steps\)/);
});
test("the system's text selection under a still finger is a resume end", () => {
  assert.equal(scrubRelease("select", 0), "resume");
});

test("a slide ahead settles the earlier reply it skipped, so it never plays again after the latest (Dec 17)", () => {
  // The Examiner, 12:30 PM: the round queued an owed earlier reply and the latest; he slid ahead 4
  // sentences into the latest, it played to its end, then the skipped end of the earlier one played.
  const before = [
    { sid: "a", meta: { turn_id: "84b90eda1a10", index: 3 } },
    { sid: "a", meta: { turn_id: "84b90eda1a10", index: 4 } },
    { sid: "a", meta: { turn_id: "ext-c6a0b6e4d9", index: 0 } },
    { sid: "a", meta: { system: true, turn_id: null } },
  ];
  const after = [{ sid: "a", meta: { turn_id: "ext-c6a0b6e4d9", replay: { start: 173 } } }];
  assert.deepEqual(scrubSkippedTurns(before, after, 4, "a"), ["84b90eda1a10"]);
});

test("a slide back or no slide skips nothing; the turn read on from and other sessions stay", () => {
  const before = [{ sid: "a", meta: { turn_id: "t1" } }, { sid: "b", meta: { turn_id: "t9" } }];
  assert.deepEqual(scrubSkippedTurns(before, [], -2, "a"), []);
  assert.deepEqual(scrubSkippedTurns(before, [], 0, "a"), []);
  assert.deepEqual(scrubSkippedTurns(before, [{ meta: { turn_id: "t1" } }], 3, "a"), []);
  assert.deepEqual(scrubSkippedTurns(before, [], 3, "a"), ["t1"]);
});

test("app.js closes the skipped turns as skipped on a slide ahead", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "app.js"), "utf8");
  assert.match(src, /scrubSkippedTurns\(before, \[queue\.playing[^\n]*done\.steps, sid\)/);
  assert.match(src, /kept\.close\(sid, turn, "skipped"\)/);
});

console.log(`${n} passed`);
