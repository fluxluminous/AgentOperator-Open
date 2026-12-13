import assert from "node:assert/strict";
import { dragSpeed, isDrag, isTap, keySpeed, clampSpeedRange, SPEED_MIN, SPEED_MAX } from "../speeddrag.js";

// One 0.1x step per 24 px, up is faster, down is slower.
assert.equal(dragSpeed(1, 0), 1);
assert.equal(dragSpeed(1, 23), 1);
assert.equal(dragSpeed(1, 24), 1.1);
assert.equal(dragSpeed(1, 50), 1.2);
assert.equal(dragSpeed(1, -24), 0.9);
assert.equal(dragSpeed(1, -23), 1);
assert.equal(dragSpeed(1.25, 72), 1.55);
// Clamped to the speed range, 0.5x to 4x (2026-11-12).
assert.equal(SPEED_MIN, 0.5);
assert.equal(SPEED_MAX, 4);
assert.equal(dragSpeed(1, 10000), SPEED_MAX);
assert.equal(dragSpeed(1, -10000), SPEED_MIN);
assert.equal(dragSpeed(1.9, 48), 2.1);
assert.equal(dragSpeed(3.9, 48), 4);
// No float noise.
assert.equal(dragSpeed(0.7, 24 * 3), 1);
assert.equal(clampSpeedRange(1.0000001), 1);

// Tap vs drag.
assert.equal(isDrag(0, 3), false);
assert.equal(isDrag(0, 6), true);
assert.equal(isDrag(5, 5), true);
assert.equal(isTap(1, 2, 120), true);
assert.equal(isTap(0, 10, 120), false);
assert.equal(isTap(0, 0, 900), false);

// Keys.
assert.equal(keySpeed(1, 1), 1.1);
assert.equal(keySpeed(1, -1), 0.9);
assert.equal(keySpeed(2, 1), 2.1);
assert.equal(keySpeed(4, 1), 4);
assert.equal(keySpeed(0.5, -1), 0.5);

console.log("speeddrag ok");
