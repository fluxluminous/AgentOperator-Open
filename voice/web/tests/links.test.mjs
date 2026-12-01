// Run: node web/tests/links.test.mjs  (no DOM library: a tiny fake document)
import assert from "node:assert/strict";
import { trimUrl, safeHref, linkify, hasLink, speakLinks, openExternal } from "../links.js";
import { renderMarkdown, hasMarkdown } from "../markdown.js";
import { planFrom, splitSentences } from "../replay.js";

class N {
  constructor(t) { this.tag = t; this.children = []; this.className = ""; this.attrs = {}; }
  append(...c) { this.children.push(...c); }
  set textContent(v) { this.children = [{ text: String(v) }]; }
  set href(v) { this.attrs.href = v; }
  set target(v) { this.attrs.target = v; }
  set rel(v) { this.attrs.rel = v; }
}
const doc = { createElement: (t) => new N(t), createTextNode: (t) => ({ text: t }) };
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
const html = (n) => {
  if (n.text !== undefined) return esc(n.text);
  const a = n.tag === "a" ? ` href="${esc(n.attrs.href)}"` : "";
  return `<${n.tag}${a}>${n.children.map(html).join("")}</${n.tag}>`;
};
const md = (t) => html(renderMarkdown(t, doc)).replace(/^<div>|<\/div>$/g, "");
const plain = (t) => html(linkify(new N("span"), t, doc)).replace(/^<span>|<\/span>$/g, "");

let passed = 0;
function test(name, fn) { fn(); passed++; console.log(`ok - ${name}`); }

test("bare URL in a reply", () => {
  assert.equal(md("See https://www.example.org/maps/B00EXAMPLE for it"),
    '<p>See <a href="https://www.example.org/maps/B00EXAMPLE">https://www.example.org/maps/B00EXAMPLE</a> for it</p>');
});

test("trailing punctuation stays outside the link", () => {
  for (const p of [".", ",", "!", "?", ":", ";", "'", '"', "...", ").", "**"]) {
    assert.equal(trimUrl(`https://x.com/a${p}`), "https://x.com/a", p);
  }
  assert.equal(md("Go to https://example.com."), '<p>Go to <a href="https://example.com/">https://example.com</a>.</p>');
  assert.equal(plain("ok? https://example.com/a?b=1, then"), 'ok? <a href="https://example.com/a?b=1">https://example.com/a?b=1</a>, then');
});

test("parentheses: balanced ones belong to the URL, a wrapping one does not", () => {
  assert.equal(trimUrl("https://en.wikipedia.org/wiki/Foo_(bar)"), "https://en.wikipedia.org/wiki/Foo_(bar)");
  assert.equal(plain("(see https://example.com/x)"), '(see <a href="https://example.com/x">https://example.com/x</a>)');
  assert.equal(plain("(https://en.wikipedia.org/wiki/Foo_(bar))."),
    '(<a href="https://en.wikipedia.org/wiki/Foo_(bar)">https://en.wikipedia.org/wiki/Foo_(bar)</a>).');
});

test("long query strings stay whole", () => {
  const u = "https://www.google.com/maps/search/?api=1&query=47.6%2C-122.3&hl=en&utm_source=x_y&foo=a*b";
  assert.equal(md(`Map: ${u}`), `<p>Map: <a href="${esc(new URL(u).href)}">${esc(u)}</a></p>`);
});

test("markdown link [text](url)", () => {
  assert.equal(md("Read [the trail map](https://www.example.org/maps/B00EXAMPLE) today"),
    '<p>Read <a href="https://www.example.org/maps/B00EXAMPLE">the trail map</a> today</p>');
  assert.equal(md('[Wiki](https://en.wikipedia.org/wiki/Foo_(bar) "title")'),
    '<p><a href="https://en.wikipedia.org/wiki/Foo_(bar)">Wiki</a></p>');
  // the label keeps its formatting but is never a second link
  assert.equal(md("[**https://a.com**](https://b.com)"), '<p><a href="https://b.com/"><strong>https://a.com</strong></a></p>');
});

test("links inside list items, bold and tables", () => {
  assert.equal(md("- one https://a.com/x\n- [two](https://b.com)"),
    '<ul><li>one <a href="https://a.com/x">https://a.com/x</a></li><li><a href="https://b.com/">two</a></li></ul>');
  assert.equal(md("**see https://a.com**"), '<p><strong>see <a href="https://a.com/">https://a.com</a></strong></p>');
  assert.match(md("| a | b |\n|---|---|\n| x | https://a.com |"), /<td><a href="https:\/\/a.com\/">https:\/\/a.com<\/a><\/td>/);
});

test("underscores and stars in a URL are not emphasis", () => {
  assert.equal(md("at https://x.com/a_b_c/*d*/e now"), '<p>at <a href="https://x.com/a_b_c/*d*/e">https://x.com/a_b_c/*d*/e</a> now</p>');
  assert.equal(md("*see https://x.com/a*"), '<p><em>see <a href="https://x.com/a">https://x.com/a</a></em></p>');
});

test("code is never linkified", () => {
  assert.equal(md("run `curl https://a.com/x` now"), "<p>run <code>curl https://a.com/x</code> now</p>");
  assert.equal(md("```\nopen https://a.com\n[x](https://b.com)\n```"), "<pre><code>open https://a.com\n[x](https://b.com)</code></pre>");
});

test("bad schemes are never links", () => {
  assert.equal(md("[click](javascript:alert(1))"), "<p>[click](javascript:alert(1))</p>");
  assert.equal(md("[x](data:text/html,hi) [y](file:///etc/passwd) [z](./a.md)"), "<p>[x](data:text/html,hi) [y](file:///etc/passwd) [z](./a.md)</p>");
  assert.equal(plain("javascript:alert(1) file:///etc/passwd data:text/html,x"), "javascript:alert(1) file:///etc/passwd data:text/html,x");
  for (const bad of ["javascript:alert(1)", "JavaScript:alert(1)", "data:text/html,x", "file:///etc/passwd", "https://", "http:// x", "mailto:", "//evil.com", "vbscript:x"]) {
    assert.equal(safeHref(bad), null, bad);
  }
  assert.equal(safeHref("mailto:owner@example.com"), "mailto:owner@example.com");
  assert.equal(plain("write mailto:a@b.co."), 'write <a href="mailto:a@b.co">mailto:a@b.co</a>.');
});

test("escaping: nothing in the text becomes markup", () => {
  assert.equal(md('[<img src=x onerror=alert(1)>](https://a.com)'), '<p><a href="https://a.com/">&lt;img src=x onerror=alert(1)></a></p>');
  assert.equal(plain('https://a.com/"><script>alert(1)</script>'), '<a href="https://a.com/">https://a.com/</a>&quot;>&lt;script>alert(1)&lt;/script>');
  // a quote inside the href is percent-encoded by URL, never an attribute break
  assert.equal(safeHref("https://a.com/x\"y"), "https://a.com/x%22y");
});

test("The owner's own bubbles: plain text, links only", () => {
  assert.equal(plain("look **at** https://a.com/x and *this*"), 'look **at** <a href="https://a.com/x">https://a.com/x</a> and *this*');
  assert.equal(plain("no links here"), "no links here");
});

test("bareOnly (replay sentence spans): same characters; the URL of a markdown link is what is tappable", () => {
  const t = "see [doc](https://a.com/d) and https://b.com/x.";
  const out = linkify(new N("span"), t, doc, { bareOnly: true });
  assert.equal(html(out), '<span>see [doc](<a href="https://a.com/d">https://a.com/d</a>) and <a href="https://b.com/x">https://b.com/x</a>.</span>');
  const flat = (n) => (n.text !== undefined ? n.text : n.children.map(flat).join(""));
  assert.equal(flat(out), t);
});

test("hasLink / hasMarkdown route a plain reply with a URL to the renderer", () => {
  assert.equal(hasLink("see https://a.com"), true);
  assert.equal(hasLink("http is a protocol"), false);
  assert.equal(hasMarkdown("Here: https://www.example.org/maps/B00EXAMPLE"), true);
  assert.equal(hasMarkdown("Just a sentence."), false);
});

test("speech: label for markdown links, 'link to host' for bare URLs", () => {
  assert.equal(speakLinks("Read [the trail map](https://www.example.org/maps/B00EXAMPLE) today."), "Read the trail map today.");
  assert.equal(speakLinks("It is at https://www.example.org/maps/B00EXAMPLE."), "It is at link to example.org.");
  assert.equal(speakLinks("Mail mailto:a@b.co now"), "Mail email link to a@b.co now");
  assert.equal(speakLinks("run `x` now"), "run `x` now");
});

test("replay reads a URL as one phrase, not dot by dot", () => {
  const t = "Here it is: https://www.example.org/maps/B00EXAMPLE. Want more?";
  assert.deepEqual(splitSentences(t).map((s) => s.text), ["Here it is: https://www.example.org/maps/B00EXAMPLE.", "Want more?"]);
  assert.deepEqual(planFrom([t]).map((p) => p.text), ["Here it is: link to example.org.", "Want more?"]);
  assert.deepEqual(splitSentences("Version 3.5 shipped. Next.").map((s) => s.text), ["Version 3.5 shipped.", "Next."]);
});

test("openExternal picks the platform's way out", () => {
  const calls = [];
  const ios = { fvNative: { platform: "ios" }, Capacitor: { isPluginAvailable: (n) => n === "AppControl", Plugins: { AppControl: { openURL: (o) => (calls.push(o.url), Promise.resolve()) } } } };
  assert.equal(openExternal("https://a.com/x", ios), "ios");
  assert.deepEqual(calls, ["https://a.com/x"]);
  assert.equal(openExternal("https://a.com", { fvNative: { platform: "ios" } }), "default"); // old shell: target=_blank goes to Safari
  assert.equal(openExternal("https://a.com", { fvNative: { platform: "macos" } }), "copy");
  const nat = [];
  assert.equal(openExternal("https://a.com", { fvNative: { platform: "macos", openExternal: (u) => nat.push(u) } }), "native");
  assert.deepEqual(nat, ["https://a.com/"]);
  assert.equal(openExternal("https://a.com", {}), "default");
  assert.equal(openExternal("javascript:alert(1)", ios), false);
  assert.equal(calls.length, 1);
});

test("openExternal: the Mac shell's opener answering false (or failing) falls back to onFail", async () => {
  const failed = [];
  const onFail = (u) => failed.push(u);
  const mac = (answer) => ({ fvNative: { platform: "macos", openExternal: () => answer } });
  assert.equal(openExternal("https://a.com/ok", mac(Promise.resolve(true)), onFail), "native");
  assert.equal(openExternal("https://a.com/no", mac(Promise.resolve(false)), onFail), "native");
  assert.equal(openExternal("mailto:x@y.com", mac(Promise.reject(new Error("denied"))), onFail), "native");
  assert.equal(openExternal("https://a.com/old", mac(undefined), onFail), "native"); // no answer: assume opened
  assert.equal(openExternal("file:///etc/passwd", mac(Promise.resolve(true)), onFail), false);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(failed, ["https://a.com/no", "mailto:x@y.com"]);
});

console.log(`${passed} passed`);
