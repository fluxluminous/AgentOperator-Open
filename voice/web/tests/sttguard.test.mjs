// Run: node web/tests/sttguard.test.mjs
// Transcription guards (sttguard.js): head trim, plausibility, when the Mac checks a clip.
import assert from "node:assert/strict";
import { headTrim, plausible, macCheck, wordCount, HEAD_MARGIN_MS, SHORT_CLIP_SEC } from "../sttguard.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

const F = 512; // a detector frame: 32 ms at 16 kHz
const lens = (n) => Array(n).fill(F);

test("the go-ahead hold: 1.5 s before he spoke, 800 ms of it kept", () => {
  // Press, a reply still sounding for a moment, silence, his first voiced frame at 1.5 s.
  const first = Math.round(1500 / 32);
  const t = headTrim(lens(85), first);
  assert.ok(t.frames > 0);
  const keptBefore = (first - t.frames) * 32;
  assert.ok(keptBefore >= HEAD_MARGIN_MS && keptBefore < HEAD_MARGIN_MS + 32, `kept ${keptBefore} ms`);
  assert.equal(t.ms, t.frames * 32);
});

test("nothing trimmed when he spoke at once, nothing voiced, or the trim is tiny", () => {
  assert.deepEqual(headTrim(lens(50), 0), { frames: 0, ms: 0 });
  assert.deepEqual(headTrim(lens(50), null), { frames: 0, ms: 0 });
  assert.deepEqual(headTrim(lens(50), 20), { frames: 0, ms: 0 }); // 640 ms before: inside the margin
  assert.deepEqual(headTrim(lens(50), 33), { frames: 0, ms: 0 }); // 1056 ms: 256 ms to drop, under 300
  assert.ok(headTrim(lens(50), 35).frames > 0); // 1120 ms: 320 ms dropped
  assert.deepEqual(headTrim([], 5), { frames: 0, ms: 0 });
});

test("uneven native frames: whole frames only, never into the margin", () => {
  const l = [1600, 1600, 1600, 1600, 1600, 1600, 1600, 1600, 1600, 1600]; // 100 ms each
  const t = headTrim(l, 9, { marginMs: 800 }); // 900 ms before: 100 ms to drop, under 300
  assert.equal(t.frames, 0);
  const t2 = headTrim([...l, ...l], 14, { marginMs: 800 }); // 1400 ms before: 600 ms
  assert.deepEqual(t2, { frames: 6, ms: 600 });
});

test("words per voiced second: real speech passes, a head decoded as words does not", () => {
  assert.equal(wordCount("We don't want to go ahead."), 6);
  assert.equal(plausible("We don't want to go ahead.", { voicedSec: 0.35 }).ok, false);
  assert.equal(plausible("We don't want to go ahead.", { voicedSec: 0.6 }).ok, false);
  assert.equal(plausible("Go ahead.", { voicedSec: 0.35 }).ok, true); // under 4 words: never judged
  // His fastest real clips (Nov 11-12): about 7 words in 1.25 s, 9 in 2.1 s.
  assert.equal(plausible("one two three four five six seven", { voicedSec: 1.25 }).ok, true);
  assert.equal(plausible("one two three four five six seven eight nine", { voicedSec: 2.1 }).ok, true);
  // Unknown voiced time: 5 words a second of clip, plus 2.
  assert.equal(plausible("one two three four five six seven eight nine ten eleven twelve thirteen", { clipSec: 2 }).ok, false);
  assert.equal(plausible("one two three four five six seven eight nine ten eleven twelve", { clipSec: 2 }).ok, true);
  assert.equal(plausible("one two three four five", {}).ok, true);
  // No voiced frame at all: the detector missed him, judged by the clip's length instead.
  assert.equal(plausible("one two three four five six", { voicedSec: 0, clipSec: 3 }).ok, true);
});

test("the Mac checks short clips and implausible ones, never empty ones", () => {
  assert.deepEqual(macCheck({ text: "We don't want to go ahead.", clipSec: 2.7, voicedSec: 0.4 }), { why: "implausible", words: 6 });
  assert.equal(macCheck({ text: "Okay.", clipSec: SHORT_CLIP_SEC - 0.6 }).why, "short");
  assert.equal(macCheck({ text: "Okay, send it now please.", clipSec: 6.1, voicedSec: 2.2 }), null);
  assert.equal(macCheck({ text: "", clipSec: 1 }), null);
  assert.equal(macCheck({ text: "  ", clipSec: 1 }), null);
});

console.log(`${passed} passed`);
