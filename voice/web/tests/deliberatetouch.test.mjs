import assert from "node:assert/strict";
import { slideCounts, tapCounts, ignoredRecord, MIN_MS, SLIDE_MIN_PX, TAP_MOVE_PX } from "../deliberatetouch.js";

// The fixture: Dec 12, 2026, 5:20:54 PM, his phone's client.log. He held the physical talk button,
// and a finger on the mic button slid dx 33, dy -69 in 57 ms (about 60 ms) and cancelled 5.2 s of
// his talk ("hold-finger-acts" gesture cancel, "hold-release" end gesture). It is ignored now.
{
  const v = slideCounts({ ms: 57, dx: 33, dy: -69 });
  assert.deepEqual(v, { ok: false, why: "small" });
}

// His real swipes that day (a sample of the 27): quick but long. Each still acts.
for (const [ms, dx, dy] of [[55, -49, -97], [162, -51, -107], [53, -61, -159], [60, 82, -155], [195, 11, 134], [262, 24, 121], [55, -27, -193]]) {
  assert.deepEqual(slideCounts({ ms, dx, dy }), { ok: true, why: "" }, `${ms} ms ${dx},${dy}`);
}

// A deliberate press and slide: works.
assert.equal(slideCounts({ ms: 150, dx: 0, dy: -150 }).ok, true);
// Too brief, however far: ignored (the one 34 ms stroke of the day is the edge it gives up).
assert.deepEqual(slideCounts({ ms: 34, dx: -26, dy: -124 }), { ok: false, why: "short" });
assert.deepEqual(slideCounts({ ms: MIN_MS - 1, dx: 0, dy: -200 }), { ok: false, why: "short" });
// The limits themselves count.
assert.equal(slideCounts({ ms: MIN_MS, dx: 0, dy: -SLIDE_MIN_PX }).ok, true);
assert.equal(slideCounts({ ms: MIN_MS, dx: 0, dy: -(SLIDE_MIN_PX - 1) }).ok, false);
// Nonsense in: ignored, never thrown.
assert.equal(slideCounts({}).ok, false);
assert.equal(slideCounts({ ms: "x", dx: null, dy: undefined }).ok, false);

// Taps on the cancel bar during a button hold: held long enough and still.
assert.deepEqual(tapCounts({ ms: 20, dx: 0, dy: 0 }), { ok: false, why: "short" });
assert.deepEqual(tapCounts({ ms: 80, dx: 10, dy: 30 }), { ok: false, why: "slid" });
assert.deepEqual(tapCounts({ ms: 80, dx: 3, dy: -2 }), { ok: true, why: "" });
assert.equal(tapCounts({ ms: MIN_MS, dx: TAP_MOVE_PX, dy: 0 }).ok, true);

// The log record names the control, the numbers and the limits.
const r = ignoredRecord({ control: "mic", gesture: "cancel", ms: 56.6, dx: 33.2, dy: -69, why: "small" });
assert.deepEqual(r, { control: "mic", gesture: "cancel", ms: 57, dx: 33, dy: -69, why: "small", minMs: MIN_MS, minPx: SLIDE_MIN_PX, maxPx: undefined });
assert.equal(ignoredRecord({ control: "cancel", ms: 10, why: "short" }).maxPx, TAP_MOVE_PX);
console.log("deliberatetouch ok");
