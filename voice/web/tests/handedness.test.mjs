// Handedness (Dec 6, 2026): the playback row's order for the hand holding the phone.
import test from "node:test";
import assert from "node:assert/strict";
import { handOf, pillLayout, PILL_MIN, HANDS, DEFAULT_HAND, PILL_STATES, SETTING } from "../handedness.js";
import { SYNCED } from "../settings.js";

test("left by default; right only when set", () => {
  assert.equal(DEFAULT_HAND, "left");
  assert.deepEqual(HANDS, ["left", "right"]);
  assert.equal(handOf(undefined), "left");
  assert.equal(handOf(null), "left");
  assert.equal(handOf("left"), "left");
  assert.equal(handOf("right"), "right");
  assert.equal(handOf("Right"), "left", "only the stored value itself");
});

test("synced per device, so each phone keeps its own", () => {
  assert.equal(SYNCED[SETTING], "device");
});

test("one line: loose when the widest state fits, tight next, its own line only under the minimum", () => {
  // Measured Dec 6 (headless, 393 px): loose row 369, controls 234 (278 with the next-agent button);
  // tight row 381, controls about 220 (262); "Holding: unsent text" with the pill's chrome about 166 px.
  const L = (row, bar) => ({ row, bar });
  assert.equal(pillLayout({ loose: L(700, 278), tight: L(712, 262), pillWidth: 166 }), "loose", "a wide screen");
  assert.equal(pillLayout({ loose: L(369, 234), tight: L(381, 220), pillWidth: 166 }), "tight", "393 px: tighten, the pill shortens");
  assert.equal(pillLayout({ loose: L(369, 278), tight: L(381, 262), pillWidth: 166 }), "tight", "393 px with the next-agent button");
  assert.equal(pillLayout({ loose: L(336, 278), tight: L(348, 262), pillWidth: 166 }), "stack", "360 px with the next-agent button: under 96 px");
  assert.equal(pillLayout({ loose: L(336, 278), tight: L(348, 262), pillWidth: 166, short: true }), "tight", "a short window never stacks");
  assert.equal(pillLayout({ loose: L(450, 278), tight: L(462, 262), pillWidth: 166 }), "loose", "just fits");
  assert.equal(pillLayout({ loose: L(449, 278), tight: L(461, 262), pillWidth: 166 }), "tight", "one pixel short");
  assert.equal(pillLayout({ loose: L(364, 262), tight: L(364, 262), pillWidth: 166 }), "tight", "exactly the minimum");
  assert.equal(pillLayout({ loose: L(363, 262), tight: L(363, 262), pillWidth: 166 }), "stack", "one pixel under the minimum");
  assert.equal(pillLayout({ loose: L(366, 0), pillWidth: 166 }), "loose", "no controls shown");
  assert.equal(pillLayout({}), "loose");
  assert.equal(PILL_MIN, 96);
});

test("the common states the loose spacing is sized for", () => {
  assert.deepEqual(PILL_STATES, ["Waiting for Hey", "Reconnecting", "Tap to start", "Holding: unsent text"]);
});
