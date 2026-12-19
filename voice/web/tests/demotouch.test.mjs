// Run: node web/tests/demotouch.test.mjs
// Demo mode (demotouch.js; the owner, 2026-12-15): what a finished touch was, and the swipe's
// arrowhead. The drawing itself is CSS over a touch-through layer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mountDemoTouches, goneIds, STALE_MS, touchKind, arrowPoints, cometFade, cometWidth, smoothPieces, COMET_MS, COMET_W, DOUBLE_MS, HOLD_MS, SWIPE_PX, DEMO_PREF } from "../demotouch.js";
import { SYNCED } from "../settings.js";

test("tap, double tap, hold and swipe are told apart", () => {
  assert.equal(touchKind({ dur: 80, dist: 2, x: 10, y: 10, t: 1000 }), "tap");
  assert.equal(touchKind({ dur: 80, dist: 2, x: 12, y: 10, t: 1000 + DOUBLE_MS - 10, lastTap: { x: 10, y: 10, t: 1000 } }), "double");
  assert.equal(touchKind({ dur: 80, dist: 2, x: 12, y: 10, t: 1000 + DOUBLE_MS + 50, lastTap: { x: 10, y: 10, t: 1000 } }), "tap", "too late");
  assert.equal(touchKind({ dur: 80, dist: 2, x: 200, y: 10, t: 1100, lastTap: { x: 10, y: 10, t: 1000 } }), "tap", "too far");
  assert.equal(touchKind({ dur: HOLD_MS + 1, dist: 3, x: 0, y: 0, t: 0 }), "hold");
  assert.equal(touchKind({ dur: 900, dist: SWIPE_PX, x: 0, y: 0, t: 0 }), "swipe", "a slow swipe is still a swipe");
});

test("no ring fills around a held finger; the tap ring and the double tap ring stay (Dec 16)", () => {
  const src = readFileSync(new URL("../demotouch.js", import.meta.url), "utf8");
  const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
  for (const gone of ["demo-hold", "holdTimer", "demo-fill"]) {
    assert.ok(!src.includes(gone), `${gone} gone from demotouch.js`);
    assert.ok(!css.includes(gone), `${gone} gone from styles.css`);
  }
  assert.match(src, /ring\(x, y\);/, "every touch still gets its tap ring");
  assert.match(src, /ring\(end\.x, end\.y, "demo-ring-2"\)/, "a double tap still gets its second ring");
  assert.match(css, /\.demo-ring-2 \{/);
});

test("nothing in the layer takes a touch, and no listener stops or delays the app's own handling", () => {
  const src = readFileSync(new URL("../demotouch.js", import.meta.url), "utf8");
  const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
  assert.doesNotMatch(src, /preventDefault|stopPropagation|stopImmediatePropagation/);
  assert.match(css, /\.demo-dot, \.demo-ring \{[^}]*pointer-events: none/);
  assert.equal(src.match(/addEventListener\(/g).length, 10);
  assert.equal(src.match(/, opts\);/g).length, 8, "every pointer and touch listener on the page is passive and in the capture phase");
  assert.equal(src.match(/\{ passive: true \}\);/g).length, 3, "the finger's own target, page hidden and blur: passive too");
});

test("the arrowhead points along the swipe and ends at the release", () => {
  const pts = arrowPoints(0, 0, 100, 0).split(" ");
  assert.equal(pts[1], "100,0");
  for (const p of [pts[0], pts[2]]) assert.ok(Number(p.split(",")[0]) < 100, "behind the tip");
});

test("off by default, per device, settable by an agent, and the layer never takes a touch", () => {
  assert.equal(SYNCED[DEMO_PREF], "device", "a per-device synced setting: an agent can switch it (set_app_setting)");
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  assert.match(app, /prefs\.get\(DEMO_PREF, false\) === true/);
  assert.match(app, /keys\.includes\(DEMO_PREF\) && demoTouch\) \{[\s\S]{0,120}demoTouch\.setOn\(on\)/, "a synced change applies at once");
  const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
  assert.match(css, /\.demo-touches \{[^}]*pointer-events: none/);
});

test("a finger is followed by touch events to its lift, even over scrolling areas (Dec 16)", () => {
  const src = readFileSync(new URL("../demotouch.js", import.meta.url), "utf8");
  for (const t of ["touchstart", "touchmove", "touchend", "touchcancel"]) assert.match(src, new RegExp(`addEventListener\\("${t}"[^\\n]*opts\\)`), t);
  assert.match(src, /const opts = \{ capture: true, passive: true \}/);
  assert.doesNotMatch(src, /preventDefault/);
  assert.match(src, /const notTouch = \(e\) => e\.pointerType !== "touch"/, "a finger's pointercancel no longer ends its trail");
});

test("the comet: strongest and widest at the finger, gone at COMET_MS, smooth through its samples (Dec 16)", () => {
  assert.equal(COMET_MS, 600);
  assert.equal(cometFade(0), 1);
  assert.equal(cometFade(COMET_MS / 2), 0.5);
  assert.equal(cometFade(COMET_MS), 0);
  assert.equal(cometFade(COMET_MS * 3), 0, "never below zero");
  assert.equal(cometWidth(1), COMET_W);
  assert.ok(cometWidth(0) > 0 && cometWidth(0) < cometWidth(0.5) && cometWidth(0.5) < COMET_W, "tapers toward the tail");
  assert.deepEqual(smoothPieces([{ x: 0, y: 0, t: 0 }]), []);
  const pts = [{ x: 0, y: 0, t: 0 }, { x: 10, y: 0, t: 1 }, { x: 10, y: 10, t: 2 }, { x: 20, y: 10, t: 3 }];
  const q = smoothPieces(pts);
  assert.equal(q.length, 2, "one piece per inner sample");
  assert.deepEqual([q[0].x0, q[0].y0], [0, 0], "starts at the first point");
  assert.deepEqual([q[1].x1, q[1].y1], [20, 10], "ends at the last point, under the finger");
  for (let i = 1; i < q.length; i++) assert.deepEqual([q[i].x0, q[i].y0], [q[i - 1].x1, q[i - 1].y1], "joined");
  // No corner: at each join the curve's direction in (join minus control before) is parallel to its direction out (control after minus join).
  for (let i = 1; i < q.length; i++) {
    const ix = q[i].x0 - q[i - 1].cx, iy = q[i].y0 - q[i - 1].cy, ox = q[i].cx - q[i].x0, oy = q[i].cy - q[i].y0;
    assert.ok(Math.abs(ix * oy - iy * ox) < 1e-9 && ix * ox + iy * oy > 0, `smooth at join ${i}`);
  }
  const src = readFileSync(new URL("../demotouch.js", import.meta.url), "utf8");
  assert.match(src, /if \(comets\.size\) frame = win\.requestAnimationFrame\(drawComets\)/, "the frame loop stops once every comet is gone");
});

// A tiny page: enough DOM for the layer, and a target that can be taken off the page.
function fakePage() {
  const listeners = (o) => {
    o.ls = {};
    o.addEventListener = (k, f) => (o.ls[k] ||= []).push(f);
    o.removeEventListener = (k, f) => (o.ls[k] = (o.ls[k] || []).filter((g) => g !== f));
    o.fire = (k, e) => (o.ls[k] || []).slice().forEach((f) => f({ type: k, ...e }));
    return o;
  };
  const el = () => {
    const e = listeners({ style: {}, children: [], isConnected: true, setAttribute() {}, getContext: () => null });
    e.classList = { s: new Set(), add: (c) => e.classList.s.add(c), contains: (c) => e.classList.s.has(c) };
    e.append = (...cs) => cs.forEach((c) => { c.parent = e; e.children.push(c); });
    e.remove = () => e.parent && (e.parent.children = e.parent.children.filter((c) => c !== e));
    e.replaceChildren = () => (e.children = []);
    return e;
  };
  const win = listeners({ requestAnimationFrame: () => 0, cancelAnimationFrame() {}, innerWidth: 400, innerHeight: 800 });
  const doc = listeners({ createElement: el, createElementNS: el, body: el(), defaultView: win, visibilityState: "visible" });
  const dots = () => doc.body.children[0].children.filter((c) => c.className === "demo-dot" && !c.classList.contains("demo-out"));
  return { doc, win, el, dots };
}
const touch = (identifier, target, x = 10, y = 10) => ({ identifier, target, clientX: x, clientY: y });

test("a finger whose element left the page mid hold still lifts its dot, and the next touch is one finger (Dec 16, 11:19 PM)", () => {
  const { doc, el, dots } = fakePage();
  mountDemoTouches(doc, { on: true });
  const icon = el(); // the mute button's icon, redrawn by renderMute while the finger is down
  doc.fire("touchstart", { changedTouches: [touch(1, icon)], touches: [touch(1, icon)] });
  assert.equal(dots().length, 1);
  icon.isConnected = false; // detached: its lift no longer reaches the document
  icon.fire("touchend", { changedTouches: [touch(1, icon)], touches: [] });
  assert.equal(dots().length, 0, "the lift on the detached target ended the dot");
  // And with no listener reaching it at all, the next touch's list ends the ghost.
  const b = el();
  doc.fire("touchstart", { changedTouches: [touch(2, b)], touches: [touch(2, b)] });
  b.isConnected = false;
  doc.fire("touchstart", { changedTouches: [touch(3, el())], touches: [touch(3, el())] });
  assert.equal(dots().length, 1, "the ghost of finger 2 is gone: one finger, no joining line");
});

test("the page hidden or the window blurred clears every dot; a silent finger is gone after STALE_MS", () => {
  const { doc, win, el, dots } = fakePage();
  mountDemoTouches(doc, { on: true });
  doc.fire("touchstart", { changedTouches: [touch(1, el())], touches: [touch(1, el())] });
  win.fire("blur", {});
  assert.equal(dots().length, 0);
  doc.fire("touchstart", { changedTouches: [touch(2, el())], touches: [touch(2, el())] });
  doc.visibilityState = "hidden";
  doc.fire("visibilitychange", {});
  assert.equal(dots().length, 0);
  const live = new Map([["t1", { seen: 0 }], ["p1", { seen: 0 }], ["t2", { seen: 5000 }]]);
  assert.deepEqual(goneIds(live, [2], STALE_MS - 1), ["t1"], "a touch not among those down");
  assert.deepEqual(goneIds(live, null, STALE_MS), ["t1", "p1"], "silent for STALE_MS");
});

test("a mouse released outside the window ends its dot at the next move", () => {
  const { doc, dots } = fakePage();
  mountDemoTouches(doc, { on: true });
  doc.fire("pointerdown", { pointerType: "mouse", button: 0, pointerId: 1, clientX: 5, clientY: 5 });
  assert.equal(dots().length, 1);
  doc.fire("pointermove", { pointerType: "mouse", buttons: 0, pointerId: 1, clientX: 6, clientY: 6 });
  assert.equal(dots().length, 0);
});
