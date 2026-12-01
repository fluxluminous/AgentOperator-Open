// Run: node web/tests/markdown.test.mjs  (needs no DOM library: a tiny fake document)
import assert from "node:assert/strict";
import { renderMarkdown, hasMarkdown } from "../markdown.js";

class N { constructor(t) { this.tag = t; this.children = []; this.className = ""; }
  append(...c) { this.children.push(...c); } set textContent(v) { this.children = [{ text: String(v) }]; } }
const doc = { createElement: (t) => new N(t), createTextNode: (t) => ({ text: t }) };
const html = (n) => n.text !== undefined ? n.text.replace(/</g, "&lt;") : `<${n.tag}>${n.children.map(html).join("")}</${n.tag}>`;
const md = (t) => html(renderMarkdown(t, doc));

let passed = 0;
function test(name, fn) { fn(); passed++; console.log(`ok - ${name}`); }

test("bold, italic, inline code", () => {
  assert.equal(md("a **b** *c* `d`"), "<div><p>a <strong>b</strong> <em>c</em> <code>d</code></p></div>");
});
test("bullets and numbered lists", () => {
  assert.equal(md("- one\n- two"), "<div><ul><li>one</li><li>two</li></ul></div>");
  assert.equal(md("1. a\n2. b"), "<div><ol><li>a</li><li>b</li></ol></div>");
});
test("code block keeps text, never markup", () => {
  assert.equal(md("```js\n<b>x</b>\n```"), "<div><pre><code>&lt;b>x&lt;/b></code></pre></div>");
});
test("table", () => {
  const out = md("| Level | Meaning |\n|---|---|\n| 0 | log **only** |\n| 1 | chip |");
  assert.match(out, /<table><thead><tr><th>Level<\/th><th>Meaning<\/th><\/tr><\/thead><tbody><tr><td>0<\/td><td>log <strong>only<\/strong><\/td><\/tr><tr><td>1<\/td><td>chip<\/td><\/tr><\/tbody><\/table>/);
});
test("html in text is text", () => {
  assert.equal(md("<img src=x onerror=alert(1)>"), "<div><p>&lt;img src=x onerror=alert(1)></p></div>");
});
test("plain text needs no rendering", () => {
  assert.equal(hasMarkdown("Just a sentence. Another one."), false);
  assert.equal(hasMarkdown("- a"), true);
  assert.equal(hasMarkdown("some **bold**"), true);
});
console.log(`${passed} passed`);
