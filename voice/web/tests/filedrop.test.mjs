// Run: node web/tests/filedrop.test.mjs
import assert from "node:assert/strict";
import { dragHasFiles, filesOf, installFileDrop, pasteTakesFiles } from "../filedrop.js";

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
function setup() {
  const doc = new Target();
  const inside = { tagName: "DIV" };
  const outside = { tagName: "ASIDE" };
  const classes = new Set();
  const zone = new Target();
  zone.classList = { add: (c) => classes.add(c), remove: (c) => classes.delete(c) };
  zone.contains = (n) => n === inside || n === zone;
  const got = [];
  let timer = null;
  const uninstall = installFileDrop({ zone, doc, onFiles: (f) => got.push(f), setTimer: (f) => (timer = f), clearTimer: () => (timer = null) });
  return { doc, zone, inside, outside, classes, got, fireTimer: () => timer && timer(), uninstall };
}
const file = (name, size = 10, type = "image/png") => ({ name, size, type });
const ev = (target, dt, extra = {}) => {
  const e = { target, dataTransfer: dt, prevented: false, preventDefault() { this.prevented = true; }, ...extra };
  return e;
};
const filesDT = (files) => ({ types: ["Files"], files, dropEffect: "" });

test("only file drags count", () => {
  assert.equal(dragHasFiles({ types: ["Files"] }), true);
  assert.equal(dragHasFiles({ types: ["text/plain", "text/uri-list"] }), false);
  assert.equal(dragHasFiles(null), false);
});
test("empty entries (a folder) are skipped", () => {
  assert.deepEqual(filesOf({ files: [file("a.png"), file("dir", 0)] }).map((f) => f.name), ["a.png"]);
});
test("a file dragged over the conversation highlights it and accepts a copy", () => {
  const s = setup();
  const e = ev(s.inside, filesDT([]));
  s.doc.fire("dragover", e);
  assert.equal(e.prevented, true);
  assert.equal(e.dataTransfer.dropEffect, "copy");
  assert.equal(s.classes.has("file-over"), true);
});
test("dropping images attaches them all, and clears the highlight", () => {
  const s = setup();
  s.doc.fire("dragover", ev(s.inside, filesDT([])));
  const e = ev(s.inside, filesDT([file("one.png"), file("two.jpg", 5, "image/jpeg")]));
  s.doc.fire("drop", e);
  assert.equal(e.prevented, true);
  assert.equal(s.got.length, 1);
  assert.deepEqual(s.got[0].map((f) => f.name), ["one.png", "two.jpg"]);
  assert.equal(s.classes.has("file-over"), false);
});
test("a drag or drop a sidebar row took (fvClaimed, sidedrop.js) is left to it", () => {
  const s = setup();
  s.doc.fire("dragover", ev(s.inside, filesDT([])));
  const o = ev(s.outside, filesDT([]), { fvClaimed: true });
  s.doc.fire("dragover", o);
  assert.equal(o.dataTransfer.dropEffect, "", "the row's copy is not overwritten with none");
  assert.equal(s.classes.has("file-over"), false);
  const d = ev(s.outside, filesDT([file("one.png")]), { fvClaimed: true });
  s.doc.fire("drop", d);
  assert.equal(d.prevented, false);
  assert.equal(s.got.length, 0);
});
test("text or a link dragged is left alone (no highlight, no attach, default kept)", () => {
  const s = setup();
  const dt = { types: ["text/plain"], files: [] };
  const o = ev(s.inside, dt);
  s.doc.fire("dragover", o);
  const d = ev(s.inside, dt);
  s.doc.fire("drop", d);
  assert.equal(o.prevented || d.prevented, false);
  assert.equal(s.classes.has("file-over"), false);
  assert.equal(s.got.length, 0);
});
test("a file dropped outside the conversation is swallowed, not opened, not attached", () => {
  const s = setup();
  const o = ev(s.outside, filesDT([]));
  s.doc.fire("dragover", o);
  assert.equal(o.prevented, true);
  assert.equal(o.dataTransfer.dropEffect, "none");
  const d = ev(s.outside, filesDT([file("x.png")]));
  s.doc.fire("drop", d);
  assert.equal(d.prevented, true);
  assert.equal(s.got.length, 0);
});
test("leaving the window, or dragover stopping, clears the highlight; moving onto a child does not", () => {
  const s = setup();
  s.doc.fire("dragover", ev(s.inside, filesDT([])));
  s.zone.fire("dragleave", ev(s.inside, null, { relatedTarget: s.inside }));
  assert.equal(s.classes.has("file-over"), true);
  s.zone.fire("dragleave", ev(s.inside, null, { relatedTarget: null }));
  assert.equal(s.classes.has("file-over"), false);
  s.doc.fire("dragover", ev(s.inside, filesDT([])));
  s.fireTimer();
  assert.equal(s.classes.has("file-over"), false);
});
test("uninstall removes every listener", () => {
  const s = setup();
  s.uninstall();
  s.doc.fire("drop", ev(s.inside, filesDT([file("a.png")])));
  assert.equal(s.got.length, 0);
});
test("Cmd-V of an image attaches from the text field or the page, not from another text box", () => {
  const field = { tagName: "TEXTAREA" };
  const cd = { files: [file("image.png")] };
  assert.equal(pasteTakesFiles({ target: field, clipboardData: cd }, field).length, 1);
  assert.equal(pasteTakesFiles({ target: { tagName: "BODY" }, clipboardData: cd }, field).length, 1);
  assert.equal(pasteTakesFiles({ target: { tagName: "INPUT" }, clipboardData: cd }, field), null);
  assert.equal(pasteTakesFiles({ target: { tagName: "DIV", isContentEditable: true }, clipboardData: cd }, field), null);
  assert.equal(pasteTakesFiles({ target: field, clipboardData: { files: [] } }, field), null);
});

console.log(`${passed} passed`);
