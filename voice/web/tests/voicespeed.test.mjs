import assert from "node:assert/strict";
import { clampSpeed, splitSpeed, synthSpeed, SPEED_MIN, SPEED_MAX, SYNTH_MAX, SYNTH_PREF, RATE_MAX } from "../voicespeed.js";

// The saved speed: 0.5x to 4x (Casey, 2026-11-12: [the owner's words, omitted]).
assert.equal(SPEED_MIN, 0.5);
assert.equal(SPEED_MAX, 4);
assert.equal(clampSpeed(4), 4);
assert.equal(clampSpeed(9), 4);
assert.equal(clampSpeed(0.1), 0.5);
assert.equal(clampSpeed("x"), 1);
assert.equal(clampSpeed(undefined), 1);
assert.equal(clampSpeed(2.34567), 2.346);

// The page: made at the speed up to 1.25, faster only by playbackRate (pitch kept), at most 3.2.
assert.equal(RATE_MAX, 3.2);
const page = (s) => [splitSpeed(s).synth, splitSpeed(s).rate];
assert.deepEqual(page(0.5), [0.5, 1]);
assert.deepEqual(page(0.75), [0.75, 1]);
assert.deepEqual(page(1), [1, 1]);
assert.deepEqual(page(1.25), [1.25, 1]);
assert.deepEqual(page(1.5), [1.25, 1.2]);
assert.deepEqual(page(2), [1.25, 1.6]);
assert.deepEqual(page(3), [1.25, 2.4]);
assert.deepEqual(page(4), [1.25, 3.2]);
assert.deepEqual(page(9), [1.25, 3.2]); // clamped to 4x
assert.equal(synthSpeed(4), 1.25);
assert.equal(synthSpeed(undefined), 1);

// A player that stops at 2 (AVAudioPlayer): the synth speed rises with the speed past 2.5x.
const avp = (s) => [splitSpeed(s, 2).synth, splitSpeed(s, 2).rate];
assert.deepEqual(avp(1), [1, 1]);
assert.deepEqual(avp(2), [1.25, 1.6]);
assert.deepEqual(avp(2.5), [1.25, 2]);
assert.deepEqual(avp(3), [1.5, 2]);
assert.deepEqual(avp(4), [2, 2]);

// Always: synth * rate is the speed, synth within the bridge's cap, rate within the player's.
for (let s = 0.5; s <= 4; s += 0.05) {
  for (const rm of [RATE_MAX, 2]) {
    const { synth, rate } = splitSpeed(s, rm);
    assert.ok(Math.abs(synth * rate - clampSpeed(s)) < 0.01, `${s} ${rm}`);
    assert.ok(synth >= 0.5 && synth <= SYNTH_MAX && synth <= Math.max(SYNTH_PREF, clampSpeed(s) / rm) + 1e-9);
    assert.ok(rate >= 1 && rate <= rm + 1e-9, `${s} ${rm} ${rate}`);
  }
}
console.log("voicespeed ok");
