// Run: node web/tests/images.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SHOW, clampScale, pinchTo, clampPan, gestureEnd, moreLabel, failText, staleToken, STALE_EVENT, sameImages, sentParts, sentAt, shareName, shareImage, fetchForShare } from "../images.js";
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

test("a token the bridge lost after a restart asks for the history again", () => {
  assert.equal(staleToken(404, "unknown image"), true);
  assert.equal(staleToken(404, "missing"), false);
  assert.equal(staleToken(502, "unknown image"), false);
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  assert.match(app, /window\.addEventListener\(STALE_EVENT,/);
  assert.match(app, /const since = !full && cached/);
  const img = readFileSync(new URL("../images.js", import.meta.url), "utf8");
  assert.match(img, /stale \? ask\(true\) : retry\(\)/);
  assert.equal(STALE_EVENT, "agent-images-stale");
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

test("a shared picture keeps its name with an extension that fits", () => {
  assert.equal(shareName("title.png", "image/png"), "title.png");
  assert.equal(shareName("photo.jpeg", "image/jpeg"), "photo.jpeg");
  assert.equal(shareName("title.png", "image/jpeg"), "title.jpg"); // the full view is re-encoded
  assert.equal(shareName("a/b:c", "image/png"), "a_b_c.png");
  assert.equal(shareName("", ""), "image");
});

// Share: the original of a sent image to the share sheet; a download where none takes files.
const fakeWin = ({ canShare = true, abort = false } = {}) => {
  const w = { got: [], shared: [], clicked: [] };
  w.fetch = async (url) => (w.got.push(url), { ok: true, blob: async () => new Blob(["x"], { type: "image/png" }) });
  w.File = class { constructor(parts, name, o) { this.name = name; this.type = o.type; } };
  w.navigator = { canShare: () => canShare, share: async (d) => { if (abort) throw Object.assign(new Error("x"), { name: "AbortError" }); w.shared.push(d.files[0].name); } };
  w.URL = { createObjectURL: () => "blob:1", revokeObjectURL: () => {} };
  w.document = { body: { append: () => {} }, createElement: () => ({ click() { w.clicked.push(this.download); }, remove() {} }) };
  return w;
};
{
  let w = fakeWin();
  assert.equal(await shareImage({ name: "title.png", full: "u?v=full", orig: "u?v=orig" }, w), "shared");
  assert.deepEqual(w.got, ["u?v=orig"]);
  assert.deepEqual(w.shared, ["title.png"]);
  w = fakeWin();
  assert.equal(await shareImage({ name: "shot.png", full: "u?v=full" }, w), "shared");
  assert.deepEqual(w.got, ["u?v=full"], "an image not sent on purpose: its full view");
  w = fakeWin({ canShare: false });
  assert.equal(await shareImage({ name: "title.png", orig: "u?v=orig" }, w), "downloaded");
  assert.deepEqual(w.clicked, ["title.png"]);
  w = fakeWin({ abort: true });
  assert.equal(await shareImage({ name: "title.png", orig: "u?v=orig" }, w), "cancelled");
  assert.equal(await shareImage({ name: "x" }, w), "failed");
  w = fakeWin();
  const cache = new Map();
  await fetchForShare({ name: "t.png", orig: "u?v=orig" }, w, cache); // the viewer fetched it when it showed
  w.fetch = async () => { throw new Error("no second fetch"); };
  assert.equal(await shareImage({ name: "t.png", orig: "u?v=orig" }, w, cache), "shared");
  passed++;
  console.log("ok - share: the original to the share sheet, else a download");
}

console.log(`${passed} passed`);
