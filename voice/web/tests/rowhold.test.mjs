// Run: node web/tests/rowhold.test.mjs
// Press and hold a session's row (web/rowhold.js): which presses are taps, scrolls or holds,
// the cancel slide, and which rows cannot take a held message.
import assert from "node:assert/strict";
import { rowMove, rowPressEnd, rowTalkBlock, ROW_SLOP_PX, ROW_CANCEL_PX, ROW_TALK_TEXT } from "../rowhold.js";

let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log("ok  ", name);
  } catch (e) {
    failed++;
    console.log("FAIL", name, "\n   ", e?.message || e);
  }
}

test("a still press released early is a tap", () => {
  assert.equal(rowPressEnd({ confirmed: false }), "tap");
});
test("a press that moved before the hold is a scroll", () => {
  assert.equal(rowMove({ dx: 0, dy: ROW_SLOP_PX + 1 }), "scroll");
  assert.equal(rowMove({ dx: -ROW_SLOP_PX - 1, dy: 0 }), "scroll");
  assert.equal(rowPressEnd({ moved: true }), "scroll");
  assert.equal(rowPressEnd({ moved: true, confirmed: true }), "scroll");
});
test("finger jitter under the slop changes nothing", () => {
  assert.equal(rowMove({ dx: 3, dy: -4 }), null);
  assert.equal(rowMove({ dx: 0, dy: ROW_SLOP_PX }), null);
});
test("the system taking the touch before the hold is a scroll, not a tap", () => {
  assert.equal(rowPressEnd({ confirmed: false, lost: true }), "scroll");
});
test("a confirmed hold sends on release", () => {
  assert.equal(rowPressEnd({ confirmed: true }), "hold");
  assert.equal(rowPressEnd({ confirmed: true, lost: true }), "hold");
});
test("after the hold, a vertical move is not a scroll and does not cancel", () => {
  assert.equal(rowMove({ dx: 0, dy: 200, confirmed: true }), "send");
  assert.equal(rowMove({ dx: 30, dy: -60, confirmed: true }), "send");
});
test("a slide sideways far arms cancel, either way; back un-arms", () => {
  assert.equal(rowMove({ dx: ROW_CANCEL_PX, dy: 10, confirmed: true }), "cancel");
  assert.equal(rowMove({ dx: -ROW_CANCEL_PX - 20, dy: 0, confirmed: true }), "cancel");
  assert.equal(rowMove({ dx: ROW_CANCEL_PX - 1, dy: 0, confirmed: true }), "send");
  assert.equal(rowPressEnd({ confirmed: true, armed: "cancel" }), "cancel");
});
test("a mostly vertical slide past the cancel distance is not a cancel", () => {
  assert.equal(rowMove({ dx: ROW_CANCEL_PX + 5, dy: ROW_CANCEL_PX + 40, confirmed: true }), "send");
});
test("rows that cannot take a message say why", () => {
  assert.equal(rowTalkBlock({ session_id: "a" }, { attachable: true }), "");
  assert.match(rowTalkBlock(null), /gone/);
  assert.match(rowTalkBlock({ internal: true }, { attachable: true }), /fleet's own runs/);
  assert.match(rowTalkBlock({ state: "closed" }, { attachable: true }), /closed/);
  assert.equal(rowTalkBlock({}, { attachable: false, why: "It is open outside tmux." }), "It is open outside tmux.");
  assert.ok(rowTalkBlock({}, { attachable: false }).length > 0);
});
test("row words have no em dashes", () => {
  for (const t of Object.values(ROW_TALK_TEXT)) assert.ok(!t.includes("\u2014"), t);
});

if (failed) {
  console.log(`${failed} failed`);
  process.exit(1);
}
console.log("all ok");
