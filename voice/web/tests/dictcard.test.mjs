import assert from "node:assert/strict";
import { PREF_KEY, dictInButtonOn, cardMode, cardMaxHeight, frameOffset } from "../dictcard.js";
import { swipeGesture, SWIPE_Y_PX } from "../micstart.js";

// The setting: on by default, only an explicit false turns it off.
assert.equal(PREF_KEY, "dictInButton");
assert.equal(dictInButtonOn(undefined), true);
assert.equal(dictInButtonOn(null), true);
assert.equal(dictInButtonOn(true), true);
assert.equal(dictInButtonOn(false), false);

// The card shows only for a confirmed, unreleased hold of the mic (not a row's), setting on.
const held = { confirmed: true, released: false, target: null };
assert.equal(cardMode({ hold: held, fingers: 1 }), "finger");
assert.equal(cardMode({ hold: held, fingers: 2 }), "finger");
assert.equal(cardMode({ hold: held, fingers: 0 }), "button"); // a Bluetooth button or Space alone
assert.equal(cardMode({ on: false, hold: held, fingers: 1 }), null); // setting off: the old line
assert.equal(cardMode({ hold: null }), null);
assert.equal(cardMode({ hold: { ...held, confirmed: false }, fingers: 1 }), null); // maybe still a tap
assert.equal(cardMode({ hold: { ...held, released: true }, fingers: 0 }), null); // released: gone at once
assert.equal(cardMode({ hold: { ...held, cancelled: true }, fingers: 1 }), null);
assert.equal(cardMode({ hold: { ...held, target: "sid" }, fingers: 1 }), null); // a row's hold: no live words

// Height cap: about five lines, or 40 percent of the screen when that is less.
assert.equal(cardMaxHeight(24, 956), 120); // iPhone 16 Pro Max: five lines
assert.equal(cardMaxHeight(24, 250), 100); // a short window: 40 percent
assert.equal(cardMaxHeight(24, 10), 24); // never less than one line

// The frame follows the finger 1:1 up to 90 px, then half as far, at most 90 more.
assert.deepEqual(frameOffset(0, 0), { x: 0, y: 0 });
assert.deepEqual(frameOffset(0, -40), { x: 0, y: -40 });
assert.deepEqual(frameOffset(0, -90), { x: 0, y: -90 });
assert.deepEqual(frameOffset(0, -130), { x: 0, y: -110 });
assert.deepEqual(frameOffset(0, -1000), { x: 0, y: -180 });
assert.deepEqual(frameOffset(-95, 0), { x: -92, y: 0 }); // sideways: 90 + 5 / 2, rounded
// Down stops at the text field's bottom.
assert.deepEqual(frameOffset(0, 50, { maxDown: 70 }), { x: 0, y: 50 });
assert.deepEqual(frameOffset(0, 95, { maxDown: 70 }), { x: 0, y: 70 });
assert.deepEqual(frameOffset(0, 95, { maxDown: -5 }), { x: 0, y: 0 });

// The frame moves past the swipe threshold before the gesture arms, so arming is visible as
// movement, and the gestures themselves are micstart.js's, unchanged.
assert.equal(SWIPE_Y_PX, 60);
for (const dy of [-59, 59]) assert.equal(swipeGesture(0, dy), null);
assert.equal(swipeGesture(0, -60), "up");
assert.equal(swipeGesture(0, 60), "down");
assert.equal(Math.abs(frameOffset(0, -60).y), 60);
assert.equal(frameOffset(0, 60, { maxDown: 70 }).y, 60);
