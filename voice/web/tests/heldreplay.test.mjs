// Run: node voice/web/tests/heldreplay.test.mjs
// A reply that arrives while the user is talking (it was once never replayed): held, then said
// after the user's message, led by "From earlier:", never skipped by the caught-up marker
// (readstate.js markerAt, unheard.js heldPlan). The bug: the send moved the marker past it and
// the release dropped it.
import assert from "node:assert/strict";
import { heldPlan, PREFACE_TEXT } from "../unheard.js";
import { markerAt, splitByMarker } from "../readstate.js";

const held = (at, turn = "T", index = 0) => ({ text: `${turn}${index}`, sid: "S", meta: { turn_id: turn, index, at, whileTalking: true } });
const SENT = 1000; // the user's message, sent after the replies came in

// The reported case: one reply (two sentences) came during the hold, then the message was sent.
{
  const p = heldPlan([held(500, "A", 0), held(600, "A", 1)], SENT);
  assert.deepEqual(p.items.map((x) => x.meta.lead ?? null), [PREFACE_TEXT.earlier, null], "one lead, on the first sentence");
  assert.equal(PREFACE_TEXT.earlier, "From earlier:");
  assert.ok(p.items.every((x) => x.meta.whileTalking && x.meta.earlier), "marked as held while talking");
  assert.deepEqual(p.items.map((x) => x.text), ["A0", "A1"], "in order, each once");
  assert.equal(p.earlier, true);
  assert.equal(p.latest, false, "the reply to his message is not here yet: liveLead says \"To your latest:\"");
  // The marker (the send) is newer, yet nothing is skipped.
  const { speak, skip } = splitByMarker(p.items, SENT, markerAt);
  assert.equal(speak.length, 2);
  assert.equal(skip.length, 0);
}

// Several replies held: each in arrival order, one "From earlier:" for the run; one that came
// after the user's message (while it was still being sent) is "To your latest:".
{
  const p = heldPlan([held(100, "A"), held(200, "B"), held(1100, "C")], SENT);
  assert.deepEqual(p.items.map((x) => x.text), ["A0", "B0", "C0"]);
  assert.deepEqual(p.items.map((x) => x.meta.lead ?? null), ["From earlier:", null, "To your latest:"]);
  assert.equal(p.latest, true);
}

// Nothing of the user's sent (cancelled, dropped into the text field): no preface at all.
{
  const p = heldPlan([held(1500, "A"), held(1600, "B")], SENT);
  assert.deepEqual(p.items.map((x) => x.meta.lead ?? null), [null, null]);
  assert.equal(p.earlier, false);
  assert.deepEqual(heldPlan([held(500)], 0).items.map((x) => x.meta.lead ?? null), [null]);
}

// The marker still skips an old unheard reply that was NOT held while the user talked.
{
  const old = { text: "x", meta: { turn_id: "O", index: 0, at: 500 } };
  assert.equal(markerAt(old), 500);
  assert.equal(markerAt({ at: 700 }), 700);
  assert.equal(markerAt(held(500)), null);
  const { speak, skip } = splitByMarker([old, held(500)], SENT, markerAt);
  assert.deepEqual(speak.map((x) => x.meta.turn_id), ["T"]);
  assert.deepEqual(skip.map((x) => x.meta.turn_id), ["O"]);
}

assert.deepEqual(heldPlan([], SENT), { items: [], earlier: false, latest: false });
console.log("heldreplay ok");
