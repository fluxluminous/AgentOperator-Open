import assert from "node:assert/strict";
import { edgeZone, swipeDecision, neighborSession } from "../edgeswipe.js";

let n = 0;
const test = (name, fn) => (fn(), n++, console.log(`ok - ${name}`));
const W = 390;

test("edge zones are the outer 24 px", () => {
  assert.equal(edgeZone(0, W), "left");
  assert.equal(edgeZone(24, W), "left");
  assert.equal(edgeZone(25, W), null);
  assert.equal(edgeZone(W - 24, W), "right");
  assert.equal(edgeZone(W - 25, W), null);
});
test("left edge rightward is prev, right edge leftward is next", () => {
  assert.equal(swipeDecision({ x0: 8, y0: 300, x1: 120, y1: 310, width: W }), "prev");
  assert.equal(swipeDecision({ x0: W - 8, y0: 300, x1: W - 120, y1: 290, width: W }), "next");
});
test("wrong direction, too short, too steep, or not from an edge do nothing", () => {
  assert.equal(swipeDecision({ x0: 8, y0: 300, x1: -50, y1: 300, width: W }), null);
  assert.equal(swipeDecision({ x0: 8, y0: 300, x1: 40, y1: 300, width: W }), null);
  assert.equal(swipeDecision({ x0: 8, y0: 300, x1: 100, y1: 450, width: W }), null);
  assert.equal(swipeDecision({ x0: 100, y0: 300, x1: 250, y1: 300, width: W }), null);
  assert.equal(swipeDecision({ x0: W - 8, y0: 300, x1: W + 40, y1: 300, width: W }), null);
});
const L = ["a", "b", "c", "d"].map((id) => ({ session_id: id }));
test("neighbor follows list order and stops at the ends", () => {
  assert.equal(neighborSession(L, "b", "next").session_id, "c");
  assert.equal(neighborSession(L, "b", "prev").session_id, "a");
  assert.equal(neighborSession(L, "a", "prev"), null);
  assert.equal(neighborSession(L, "d", "next"), null);
});
test("neighbor skips rows that cannot be attached", () => {
  const ok = (s) => s.session_id !== "c";
  assert.equal(neighborSession(L, "b", "next", ok).session_id, "d");
  assert.equal(neighborSession(L, "d", "next", ok), null);
});
test("active not in the list: first for next, last for prev", () => {
  assert.equal(neighborSession(L, "zz", "next").session_id, "a");
  assert.equal(neighborSession(L, "zz", "prev").session_id, "d");
  assert.equal(neighborSession([], "a", "next"), null);
});
console.log(`${n} passed`);

import { inwardPx, dragOffset, snapDecision } from "../edgeswipe.js";
test("inwardPx is zero when dragging outward", () => {
  assert.equal(inwardPx(80, "prev"), 80);
  assert.equal(inwardPx(-80, "prev"), 0);
  assert.equal(inwardPx(-80, "next"), 80);
});
test("dragOffset follows 1:1 with a neighbor, resists without one", () => {
  assert.equal(dragOffset(100, "prev", true, W), 100);
  assert.equal(dragOffset(-100, "next", true, W), -100);
  assert.equal(dragOffset(500, "prev", true, W), W);
  assert.equal(dragOffset(100, "prev", false, W), 30);
  assert.equal(dragOffset(-1000, "next", false, W), -60);
  assert.equal(dragOffset(-50, "prev", true, W), 0);
});
test("snap: past 35 percent completes, below goes back, flick completes", () => {
  assert.equal(snapDecision({ inward: 137, v: 0, width: W }), true);
  assert.equal(snapDecision({ inward: 136, v: 0, width: W }), false);
  assert.equal(snapDecision({ inward: 60, v: 0.6, width: W }), true);
  assert.equal(snapDecision({ inward: 60, v: 0.3, width: W }), false);
  assert.equal(snapDecision({ inward: 10, v: 2, width: W }), false);
  assert.equal(snapDecision({ inward: 100, v: -1, width: W }), false);
});
