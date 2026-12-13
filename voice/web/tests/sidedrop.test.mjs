// Run: node web/tests/sidedrop.test.mjs   (V-133: drop files onto a session's row in the sidebar)
import assert from "node:assert/strict";
import { rowOf, edgeStep, installRowDrop } from "../sidedrop.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

class Target {
  constructor() {
    this.ls = {};
  }
  addEventListener(t, f) {
    (this.ls[t] ||= []).push(f);
  }
  removeEventListener(t, f) {
    this.ls[t] = (this.ls[t] || []).filter((x) => x !== f);
  }
  fire(t, e) {
    for (const f of this.ls[t] || []) f(e);
  }
}
function row(sid) {
  const cls = new Set();
  const r = { dataset: { sid }, cls, classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c) } };
  r.closest = () => r;
  return r;
}
function setup({ canDrop = () => true } = {}) {
  const doc = new Target();
  const scroller = new Target();
  const rows = { a: row("a"), b: row("b"), off: row("off") };
  const blank = { closest: () => null };
  scroller.contains = (n) => Object.values(rows).includes(n) || n === blank || n === scroller;
  scroller.scrollTop = 0;
  scroller.getBoundingClientRect = () => ({ top: 0, bottom: 600 });
  let under = rows.a;
  doc.elementFromPoint = () => under;
  const got = [];
  let tickFn = null;
  const un = installRowDrop({ scroller, doc, onDrop: (sid, files) => got.push([sid, files.map((f) => f.name)]), canDrop,
    setTimer: () => 1, clearTimer: () => {}, setTick: (f) => ((tickFn = f), 2), clearTick: () => (tickFn = null) });
  return { doc, scroller, rows, blank, got, un, tick: () => tickFn && tickFn(), ticking: () => Boolean(tickFn), setUnder: (r) => (under = r) };
}
const files = (...names) => ({ types: ["Files"], files: names.map((n) => ({ name: n, size: 5 })), dropEffect: "" });
const text = () => ({ types: ["text/plain"], files: [], dropEffect: "" });
const ev = (target, dt, y = 300) => ({ target, dataTransfer: dt, clientX: 50, clientY: y, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } });

test("rowOf finds the row inside the list only", () => {
  const r = row("x");
  assert.equal(rowOf(r), r);
  assert.equal(rowOf(r, { contains: () => false }), null);
  assert.equal(rowOf(null), null);
});

test("edge scroll: up near the top, down near the bottom, none in the middle", () => {
  assert.ok(edgeStep(5, 0, 600) < 0);
  assert.ok(edgeStep(595, 0, 600) > 0);
  assert.equal(edgeStep(300, 0, 600), 0);
  assert.ok(Math.abs(edgeStep(1, 0, 600)) > Math.abs(edgeStep(50, 0, 600)), "faster nearer the edge");
  assert.equal(edgeStep(10, 0, 0), 0);
});

test("files over a row light it and claim the drag; text drags do nothing", () => {
  const t = setup();
  const e = ev(t.rows.b, files("p.png"));
  t.scroller.fire("dragover", e);
  assert.ok(e.defaultPrevented && e.fvClaimed && e.dataTransfer.dropEffect === "copy");
  assert.ok(t.rows.b.cls.has("drop-over"));
  t.scroller.fire("dragover", ev(t.rows.a, files("p.png")));
  assert.ok(t.rows.a.cls.has("drop-over") && !t.rows.b.cls.has("drop-over"), "only the row under the pointer");
  const te = ev(t.rows.a, text());
  t.scroller.fire("dragover", te);
  assert.ok(!te.defaultPrevented && !te.fvClaimed);
});

test("a row that cannot open is not a target", () => {
  const t = setup({ canDrop: (sid) => sid !== "off" });
  const e = ev(t.rows.off, files("p.png"));
  t.scroller.fire("dragover", e);
  assert.ok(!e.defaultPrevented && !e.fvClaimed && !t.rows.off.cls.has("drop-over"));
  const d = ev(t.rows.off, files("p.png"));
  t.scroller.fire("drop", d);
  assert.equal(t.got.length, 0);
});

test("the drop gives the row's session the files and clears the highlight", () => {
  const t = setup();
  t.scroller.fire("dragover", ev(t.rows.b, files("p.png", "q.pdf")));
  const d = ev(t.rows.b, files("p.png", "q.pdf"));
  t.scroller.fire("drop", d);
  assert.ok(d.defaultPrevented && d.fvClaimed);
  assert.deepEqual(t.got, [["b", ["p.png", "q.pdf"]]]);
  assert.ok(!t.rows.b.cls.has("drop-over"));
});

test("a drop on the list but not on a row is left to the page (swallowed there)", () => {
  const t = setup();
  const d = ev(t.blank, files("p.png"));
  t.scroller.fire("drop", d);
  assert.ok(!d.fvClaimed && t.got.length === 0);
});

test("near the bottom edge the list scrolls by itself and re-picks the row under the pointer", () => {
  const t = setup();
  t.scroller.fire("dragover", ev(t.rows.a, files("p.png"), 590));
  assert.ok(t.ticking());
  t.setUnder(t.rows.b);
  t.tick();
  assert.ok(t.scroller.scrollTop > 0);
  assert.ok(t.rows.b.cls.has("drop-over") && !t.rows.a.cls.has("drop-over"));
  t.scroller.fire("dragover", ev(t.rows.b, files("p.png"), 300));
  t.tick();
  assert.ok(!t.ticking(), "back in the middle: it stops");
});

test("a wheel scroll during the drag re-picks the row; leaving the list or the drag's end clears it", () => {
  const t = setup();
  t.scroller.fire("dragover", ev(t.rows.a, files("p.png")));
  t.setUnder(t.rows.b);
  t.scroller.fire("scroll", {});
  assert.ok(t.rows.b.cls.has("drop-over"));
  t.scroller.fire("dragleave", { relatedTarget: null });
  assert.ok(!t.rows.b.cls.has("drop-over"));
  t.scroller.fire("dragover", ev(t.rows.a, files("p.png")));
  t.doc.fire("dragend", {});
  assert.ok(!t.rows.a.cls.has("drop-over"));
});

test("uninstall removes every listener", () => {
  const t = setup();
  t.un();
  for (const l of Object.values(t.scroller.ls)) assert.equal(l.length, 0);
  for (const l of Object.values(t.doc.ls)) assert.equal(l.length, 0);
});

console.log(`${passed} passed`);
