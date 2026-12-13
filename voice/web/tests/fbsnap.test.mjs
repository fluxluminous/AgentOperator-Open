// fbsnap.js and the feedback payload's screenshot and makers' parts (Dec 12, step 2). The real page
// (clone, thumbnail drawn, the x, the post) is in the headless feedback.check.mjs section 8.
import test from "node:test";
import assert from "node:assert/strict";
import { snapshot, thumbCss, thumbSrc, payloadOf, MAX_HTML } from "../fbsnap.js";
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
