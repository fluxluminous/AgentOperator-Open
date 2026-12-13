// Run: node web/tests/images.test.mjs
import assert from "node:assert/strict";
import { SHOW, clampScale, pinchTo, clampPan, gestureEnd, moreLabel, failText, sameImages, sentParts, sentAt } from "../images.js";
import { speakableText } from "../replay.js";

let passed = 0;
const test = (n, f) => { f(); passed++; console.log(`ok - ${n}`); };

test("zoom stays between 1x and 6x", () => {
  assert.equal(clampScale(0.3), 1);
  assert.equal(clampScale(3), 3);
  assert.equal(clampScale(40), 6);
  assert.equal(clampScale(NaN), 1);
});

test("a pinch keeps the point under the fingers in place", () => {
  const start = { scale: 1, tx: 0, ty: 0, dist: 100, mx: 50, my: -20 };
  const p = pinchTo(start, { dist: 200, mx: 50, my: -20 });
  assert.equal(p.scale, 2);
  // image point (50, -20) at 2x: 50 * 2 + tx must still be 50
  assert.equal(p.tx + 50 * 2, 50);
  assert.equal(p.ty + -20 * 2, -20);
  const moved = pinchTo(start, { dist: 100, mx: 80, my: -20 });
  assert.equal(moved.scale, 1);
  assert.equal(moved.tx, 30); // two fingers moving together pan
});

test("pan is limited to the zoomed overflow", () => {
  assert.deepEqual(clampPan(500, -500, 2, 400, 800), { tx: 200, ty: -400 });
  assert.deepEqual(clampPan(30, 30, 1, 400, 800), { tx: 0, ty: 0 });
});

test("one finger: tap, swipe sideways, swipe down", () => {
  assert.equal(gestureEnd({ dx: 2, dy: 3, dt: 120 }), "tap");
  assert.equal(gestureEnd({ dx: -120, dy: 10, dt: 200 }), "next");
  assert.equal(gestureEnd({ dx: 120, dy: -5, dt: 200 }), "prev");
  assert.equal(gestureEnd({ dx: 10, dy: 160, dt: 200 }), "close");
  assert.equal(gestureEnd({ dx: 10, dy: -160, dt: 200 }), null); // up does nothing
  assert.equal(gestureEnd({ dx: -120, dy: 0, dt: 200, scale: 2 }), null); // zoomed: a pan
  assert.equal(gestureEnd({ dx: 1, dy: 1, dt: 900 }), null); // a long press is not a tap
});

test("and N more after the first twelve", () => {
  assert.equal(SHOW, 12);
  assert.equal(moreLabel(12), "");
  assert.equal(moreLabel(15), "and 3 more");
});

test("placeholder words", () => {
  assert.equal(failText({ machine: "graymac" }, 502), "Image on graymac could not be loaded");
  assert.equal(failText({ machine: "graymac" }, 0), "Image on graymac could not be loaded");
  assert.equal(failText({}, 404), "Image could not be loaded");
  assert.equal(failText({}, 413), "Image is too large to show");
});

test("the same images twice change nothing", () => {
  assert.ok(sameImages([{ token: "a" }, { token: "b" }], [{ token: "a" }, { token: "b" }]));
  assert.ok(!sameImages([{ token: "a" }], [{ token: "a" }, { token: "b" }]));
});

// Markdown images are not read; an image file's name is said "an image" (2026-11-18 audit: names
// vanished, leaving "Edit and please").
test("image names are said 'an image' and markdown images are not read aloud", () => {
  assert.equal(speakableText("Saved the chart to plot.png, take a look."), "Saved the chart to an image, take a look.");
  assert.equal(speakableText("Here it is: ![chart](out/c.png) done."), "Here it is: done.");
  assert.equal(speakableText("See /tmp/a/shot.JPG and `My Shot.png` now."), "See an image and an image now.");
  assert.equal(speakableText("Version 1.2 of file.py is fine."), "Version one point two of file.py is fine.");
});

// Files an agent sent (SendUserFile, publish_file; bridge images.py sent_group), 2026-12-07.
test("a send's parts: images need a thumb, files a url, the caption trimmed", () => {
  const g = { call: "t1", caption: "  Layout A.  ", images: [{ token: "a", thumb: "x?v=thumb" }, { token: "b" }, null],
    files: [{ token: "c", url: "y?v=file", name: "spec.pdf" }, { token: "d" }], someday: 1 };
  const p = sentParts(g);
  assert.deepEqual(p.images.map((x) => x.token), ["a"]);
  assert.deepEqual(p.files.map((x) => x.token), ["c"]);
  assert.equal(p.caption, "Layout A.");
  assert.deepEqual(sentParts({}), { images: [], files: [], caption: "" });
  assert.equal(sentParts({ caption: 5 }).caption, ""); // never a non-string as text
});

test("a send goes at the top of its bubble unless the bridge says end", () => {
  assert.equal(sentAt({}), "top");
  assert.equal(sentAt({ at: "top" }), "top");
  assert.equal(sentAt({ at: "end" }), "end");
  assert.equal(sentAt({ at: "middle" }), "top");
});

console.log(`${passed} passed`);
