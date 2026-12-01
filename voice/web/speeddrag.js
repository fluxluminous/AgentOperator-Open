// The transport's Speed button, pure. Press and drag up speeds up temporarily, press and drag
// down slows down temporarily, and a single tap opens the session's speed settings.

import { SPEED_MIN, SPEED_MAX } from "./voicespeed.js"; // 0.5 to 4
export { SPEED_MIN, SPEED_MAX };
export const STEP = 0.1; // one step of a drag or an arrow key
export const STEP_PX = 24; // a step per this many px of drag
export const TAP_PX = 6; // moved less than this: not a drag
export const TAP_MS = 500; // held longer than this without a drag: not a tap either

const round = (v) => Math.round(v * 100) / 100;
export const clampSpeedRange = (v) => round(Math.min(SPEED_MAX, Math.max(SPEED_MIN, v)));

/** The speed for a drag of dy px (positive = up) from base: one step per STEP_PX, clamped. */
export function dragSpeed(base, dy) {
  const steps = Math.trunc(dy / STEP_PX);
  return clampSpeedRange(Number(base) + steps * STEP);
}

/** Pointer moved beyond TAP_PX: the press is a drag (and never a tap). */
export const isDrag = (dx, dy) => Math.hypot(dx, dy) >= TAP_PX;

/** A press that did not drag and was short opens the dialog. */
export const isTap = (dx, dy, ms) => !isDrag(dx, dy) && ms <= TAP_MS;

/** Arrow up (+1) / down (-1) on the focused button: one step from cur, clamped. */
export const keySpeed = (cur, dir) => clampSpeedRange(Number(cur) + Math.sign(dir) * STEP);
