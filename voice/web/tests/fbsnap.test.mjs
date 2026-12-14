// fbsnap.js and the feedback payload's screenshot and makers' parts (Dec 12, step 2). The real page
// (clone, thumbnail drawn, the x, the post) is in the headless feedback.check.mjs section 8.
import test from "node:test";
import assert from "node:assert/strict";
import { snapshot, thumbCss, thumbSrc, payloadOf, MAX_HTML, xmlSafe, scrolledShift } from "../fbsnap.js";
import { payload, TEXT } from "../feedback.js";

test("thumbnail styles: :root and html rules move to the copy's own root, nothing else changes", () => {
  const css = ":root{--bg:#000} html, body{margin:0} html.dark .x{color:red} .html-thing{a:b} a > html{c:d}";
  const out = thumbCss(css);
  assert.ok(out.includes(".fbsnap-root{--bg:#000}"));
  assert.ok(out.includes(".fbsnap-root, body{margin:0}"));
  assert.ok(out.includes(".fbsnap-root.dark .x"));
  assert.ok(out.includes(".html-thing{a:b}"));
  assert.ok(out.includes("a > .fbsnap-root{c:d}"));
});

test("a page it cannot read gives no screenshot, never an error", () => {
  assert.equal(snapshot(null, null), null);
  assert.equal(snapshot({ body: null, documentElement: {} }, {}), null);
  assert.equal(thumbSrc(null), "");
  assert.equal(thumbSrc({ body: {}, css: "", w: 1, h: 1 }, { serializer: class { serializeToString() { throw new Error("x"); } } }), "");
  assert.ok(MAX_HTML >= 1_000_000);
});

test("payloadOf keeps only what the bridge stores", () => {
  assert.deepEqual(payloadOf({ html: "<p>", w: 390, h: 844, at: 5, body: {}, css: "x" }), { html: "<p>", w: 390, h: 844, at: 5 });
  assert.equal(payloadOf(null), null);
  assert.equal(payloadOf({ html: 3 }), null);
});

test("the note's body: a screenshot only when one is kept, makers only when he chose it", () => {
  const plain = payload({ words: "hi" });
  assert.ok(!("screen" in plain) && !("makers" in plain));
  const withShot = payload({ words: "hi", screen: { html: "<p>", w: 390, h: 844, at: 1 } });
  assert.deepEqual(withShot.screen, { html: "<p>", w: 390, h: 844, at: 1 });
  assert.ok(!("screen" in payload({ words: "hi", screen: { html: 5 } })));
  assert.equal(payload({ words: "hi", makers: true }).makers, true);
  assert.ok(!("makers" in payload({ words: "hi", makers: "yes" })));
  assert.ok(!("makers" in payload({ words: "hi", makers: false })));
});

test("the makers' switch says plainly what goes", () => {
  assert.match(TEXT.makersNote, /never the screenshot or the conversation/);
  assert.equal(TEXT.shotRemove, "Remove the screenshot");
});

test("a scrolled list's copy shows the part he saw (Dec 13: a tall card scrolled to its buttons)", () => {
  // One card taller than the strip, scrolled 300 down: first row and kept row are the same, top at 100 - 300.
  assert.equal(scrolledShift(-200, -200, 300), -300);
  // Rows above the view are dropped: the first kept row (now first in the copy) moves to where he saw it.
  assert.equal(scrolledShift(-900, 40, 1000), -60);
  assert.equal(scrolledShift(0, 0, 0), 0);
  assert.equal(scrolledShift(NaN, 0, 1), 0);
});

test("characters XML forbids never reach the picture (iPhone, Dec 13: the mic card's data-words)", () => {
  assert.equal(xmlSafe('<div data-words="|\x01\x01">a\x00b\u{1F600}\uD800c</div>'), '<div data-words="|">ab\u{1F600}c</div>');
  const body = '<body xmlns="http://www.w3.org/1999/xhtml"><div class="mic-card-text" data-words="|\x01\x01"><span>Listening...</span></div></body>';
  const src = thumbSrc({ body: {}, css: "a{content:'\x02'}", w: 440, h: 956 }, { serializer: class { serializeToString() { return body; } }, rootStyle: "x:\x03" });
  assert.ok(src.startsWith("data:image/svg+xml"));
  const svg = decodeURIComponent(src.slice(src.indexOf(",") + 1));
  assert.doesNotMatch(svg, /[\x00-\x08\x0B\x0C\x0E-\x1F]/);
  assert.ok(svg.includes('data-words="|"') && svg.includes("Listening..."));
});
