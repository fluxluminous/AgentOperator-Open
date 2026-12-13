// Run: node voice/web/tests/heldreplay.test.mjs
// A reply that arrives while Casey is talking is held until he is done (unheard.js heldPlan).
// Casey, 2026-11-12 12:42: [the owner's words, omitted]
// : a reply that came while he was recording and of which he heard nothing is said
// after his message, led by "From earlier:". 2026-12-03 ([the owner's words, omitted]
// ) keeps that as the one named exception of
// readstate.js mayPlayGeneral (meta.heldNeverHeard, set by app.js heldNeverHeardNow); any other
// held reply from before his message is old and skipped. app.js releaseHeld filters, then plans
// the prefaces. Nothing of his sent (cancelled, words to the text field): all is said.
import assert from "node:assert/strict";
import { heldPlan, PREFACE_TEXT } from "../unheard.js";
import { markerAt, splitByMarker, heldNeverHeardOf } from "../readstate.js";

// A held sentence that came while he was recording, nothing of its reply heard (the exception).
const held = (at, turn = "T", index = 0) => ({ text: `${turn}${index}`, sid: "S", meta: { turn_id: turn, index, at, whileTalking: true, heldNeverHeard: true } });
// Held while he talked, but without the exception: on screen before his talk began, or a reply
// that had started playing before it.
const heldOld = (at, turn = "O", index = 0) => ({ text: `${turn}${index}`, sid: "S", meta: { turn_id: turn, index, at, whileTalking: true } });
const SENT = 1000; // his message, sent after the replies came in

// The reported case: one reply (two sentences) came during his hold, then he sent: said after
// it, "From earlier:" once, in order, each once. The marker (his send) is newer, yet nothing is skipped.
{
  const { speak, skip } = splitByMarker([held(500, "A", 0), held(600, "A", 1)], SENT, markerAt);
  assert.equal(speak.length, 2);
  assert.equal(skip.length, 0);
  const p = heldPlan(speak, SENT);
  assert.deepEqual(p.items.map((x) => x.meta.lead ?? null), [PREFACE_TEXT.earlier, null], "one lead, on the first sentence");
  assert.equal(PREFACE_TEXT.earlier, "From earlier:");
  assert.ok(p.items.every((x) => x.meta.whileTalking && x.meta.earlier && x.meta.heldNeverHeard), "marked, the exception kept");
  assert.deepEqual(p.items.map((x) => x.text), ["A0", "A1"]);
  assert.equal(p.earlier, true);
  assert.equal(p.latest, false, "the reply to his message is not here yet: liveLead says \"To your latest:\"");
}

// Several held: each in arrival order, one "From earlier:" for the run; one that came after his
// message (while it was still being sent) is "To your latest:".
{
  const { speak } = splitByMarker([held(100, "A"), held(200, "B"), held(1100, "C")], SENT, markerAt);
  const p = heldPlan(speak, SENT);
  assert.deepEqual(p.items.map((x) => x.text), ["A0", "B0", "C0"]);
  assert.deepEqual(p.items.map((x) => x.meta.lead ?? null), ["From earlier:", null, "To your latest:"]);
  assert.equal(p.latest, true);
}

// The boundary: held while he talked but without the exception (already on screen before his
// talk, or it had started playing): old, skipped; "From earlier:" goes on the first one kept.
{
  const { speak, skip } = splitByMarker([heldOld(100, "O"), held(200, "B"), held(1100, "C")], SENT, markerAt);
  assert.deepEqual(skip.map((x) => x.meta.turn_id), ["O"]);
  const p = heldPlan(speak, SENT);
  assert.deepEqual(p.items.map((x) => x.text), ["B0", "C0"]);
  assert.deepEqual(p.items.map((x) => x.meta.lead ?? null), ["From earlier:", "To your latest:"]);
  // Alone: nothing said, no preface.
  const lone = splitByMarker([heldOld(500, "P", 0), heldOld(600, "P", 1)], SENT, markerAt);
  assert.equal(lone.speak.length, 0);
  assert.deepEqual(heldPlan(lone.speak, SENT), { items: [], earlier: false, latest: false });
}

// Nothing of his sent (cancelled, dropped into the text field): all said, no preface.
{
  const { speak } = splitByMarker([heldOld(1500, "A"), held(1600, "B")], SENT, markerAt);
  assert.equal(speak.length, 2);
  const p = heldPlan(speak, SENT);
  assert.deepEqual(p.items.map((x) => x.meta.lead ?? null), [null, null]);
  assert.equal(p.earlier, false);
  assert.deepEqual(heldPlan([held(500)], 0).items.map((x) => x.meta.lead ?? null), [null]);
  assert.equal(splitByMarker([heldOld(500)], 0, markerAt).speak.length, 1, "no message of his at all: said");
}

// markerAt is the arrival time, held or not (an outage catch-up: catchUpPlan decides); the
// exception is a flag of its own, never inferred from whileTalking.
{
  const old = { text: "x", meta: { turn_id: "O", index: 0, at: 500 } };
  assert.equal(markerAt(old), 500);
  assert.equal(markerAt({ at: 700 }), 700);
  assert.equal(markerAt(held(500)), 500);
  assert.equal(markerAt({ meta: { at: 400, outage: true } }), null);
  assert.equal(markerAt({ meta: {} }), null);
  assert.equal(heldNeverHeardOf(held(500)), true);
  assert.equal(heldNeverHeardOf(heldOld(500)), false);
  assert.equal(heldNeverHeardOf(old), false);
  const { speak, skip } = splitByMarker([old, heldOld(500, "Q"), held(500), held(1200, "N")], SENT, markerAt);
  assert.deepEqual(speak.map((x) => x.meta.turn_id), ["T", "N"]);
  assert.deepEqual(skip.map((x) => x.meta.turn_id), ["O", "Q"]);
}

assert.deepEqual(heldPlan([], SENT), { items: [], earlier: false, latest: false });
console.log("heldreplay ok");
