import assert from "node:assert/strict";
import { isQuickTap, isSecondTap, textTapAction, NOT_A_TEXT_TAP, TAP_MOVE_PX, TAP_MAX_MS, DOUBLE_TAP_MS, topVisibleReply, TOP_VISIBLE_MIN_PX } from "../taptoggle.js";

const p = (o = {}) => ({ interactive: false, selected: false, hold: false, readMode: false, scrubbing: false,
  cancelled: false, dx: 0, dy: 0, ms: 120, ...o });

// A quick, still tap.
assert.equal(isQuickTap(p()), true);
assert.equal(isQuickTap(p({ dx: 4, dy: 5 })), true);
// Drags and scrolls.
assert.equal(isQuickTap(p({ dx: TAP_MOVE_PX })), false);
assert.equal(isQuickTap(p({ dy: 30 })), false);
assert.equal(isQuickTap(p({ cancelled: true })), false);
// Long presses (text selection, read from here).
assert.equal(isQuickTap(p({ ms: TAP_MAX_MS })), false);
assert.equal(isQuickTap(p({ ms: 800 })), false);
assert.equal(isQuickTap(p({ ms: NaN })), false);
// Links, buttons, images, inline code; a tap that only clears a selection; the mic held; read mode; scrubbing.
for (const k of ["interactive", "selected", "hold", "readMode", "scrubbing"]) assert.equal(isQuickTap(p({ [k]: true })), false, k);
assert.equal(isQuickTap(null), false);

// Double tap: a second press soon and near; not once the window passed or far away.
const first = { x: 100, y: 200, at: 1000 };
assert.equal(isSecondTap(first, 104, 203, 1000 + DOUBLE_TAP_MS - 1), true);
assert.equal(isSecondTap(first, 104, 203, 1000 + DOUBLE_TAP_MS), false);
assert.equal(isSecondTap(first, 200, 203, 1100), false);
assert.equal(isSecondTap(null, 100, 200, 1000), false);

// What a tap does.
const f = (o = {}) => ({ active: false, paused: false, routeHeld: false, onBubble: false, onCurrent: false, ...o });
// Speaking: any tap pauses, on the spoken reply, another reply or the empty area.
assert.equal(textTapAction(f({ active: true, onBubble: true, onCurrent: true })), "pause");
assert.equal(textTapAction(f({ active: true, onBubble: true })), "pause");
assert.equal(textTapAction(f({ active: true })), "pause");
// Paused: the paused reply resumes; another reply plays; elsewhere resumes.
assert.equal(textTapAction(f({ active: true, paused: true, onBubble: true, onCurrent: true })), "resume");
assert.equal(textTapAction(f({ active: true, paused: true, onBubble: true })), "play-here");
assert.equal(textTapAction(f({ active: true, paused: true })), "resume");
// A lost headset: resuming is "play on this phone", as the bar's button.
assert.equal(textTapAction(f({ active: true, routeHeld: true, onBubble: true, onCurrent: true })), "play-on-phone");
assert.equal(textTapAction(f({ active: true, routeHeld: true, onBubble: true })), "play-here");
// Nothing loaded: a reply plays; elsewhere nothing.
assert.equal(textTapAction(f({ onBubble: true })), "play-here");
assert.equal(textTapAction(f()), null);

// Interactive things are excluded by selector.
for (const s of ["a", "button", "img", ".replay-btn", ".aimg", ".notice-x", ".jump-now", ".code-copy", ".msg-copy"]) {
  assert.ok(NOT_A_TEXT_TAP.split(", ").includes(s), s);
}

// The topmost visible reply (a single press with nothing speaking).
{
  const view = { top: 100, bottom: 700 };
  const r = (top, bottom, reply = true) => ({ top, bottom, reply });
  assert.equal(topVisibleReply([], view), -1, "an empty transcript: none (the thud)");
  assert.equal(topVisibleReply([r(-400, -100), r(-90, 60)], view), -1, "all above the view: none");
  assert.equal(topVisibleReply([r(0, 300, false), r(310, 500)], view), 1, "a message of his at the top is skipped");
  assert.equal(topVisibleReply([r(0, 110), r(120, 400)], view), 1, "a reply showing only 10 px at the top does not count");
  assert.equal(topVisibleReply([r(0, 100 + TOP_VISIBLE_MIN_PX), r(130, 400)], view), 0, "partly visible with a line in view: it counts");
  assert.equal(topVisibleReply([r(690, 1200)], view), -1, "10 px at the bottom: not yet");
  assert.equal(topVisibleReply([r(650, 900), r(1000, 1200)], view), 0, "partly visible at the bottom");
  assert.equal(topVisibleReply([r(300, 310)], view), 0, "a short bubble wholly in view counts");
  assert.equal(topVisibleReply([r(200, 300, false), r(320, 380, false)], view), -1, "only his messages: none");
}

console.log("taptoggle: ok");
