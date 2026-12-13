// Run: node web/tests/quotecopy.test.mjs  (no DOM library: a tiny fake document)
// A quote's copy button puts its plain text on the clipboard: no ">" markers, links as their
// text, line breaks kept, paragraphs one blank line apart (copycode.js quoteText).
import assert from "node:assert/strict";
import { renderMarkdown } from "../markdown.js";
import { quoteText } from "../copycode.js";

class N {
  constructor(t) { this.tagName = t.toUpperCase(); this.children = []; this.className = ""; this.attrs = {}; }
  append(...c) { this.children.push(...c); }
  setAttribute(k, v) { this.attrs[k] = v; }
  set textContent(v) { this.children = [{ text: String(v) }]; }
  get textContent() { return this.children.map((c) => (c.text !== undefined ? c.text : c.textContent)).join(""); }
}
const doc = { createElement: (t) => new N(t), createTextNode: (t) => ({ text: t }) };
// What copycode.js shownWords hands quoteText: the text without a link's shown address (.msg-link-dest).
const sansDest = (n) => (n.text !== undefined ? n : Object.assign(new N(n.tagName), { className: n.className, children: n.children.filter((c) => c.className !== "msg-link-dest").map(sansDest) }));
const quoteOf = (md) => quoteText(sansDest(renderMarkdown(md, doc).children.find((c) => c.tagName === "BLOCKQUOTE")).textContent);

let passed = 0;
function test(name, fn) { fn(); passed++; console.log(`ok - ${name}`); }

test("multi-paragraph quote with a link: plain text, blank line between paragraphs", () => {
  const md = "Send this:\n\n> Hi Theo, tracking is at [the UPS page](https://www.ups.com/track?num=1Z999) tonight.\n>\n> Thanks, Casey\n\nDone.";
  assert.equal(quoteOf(md), "Hi Theo, tracking is at the UPS page tonight.\n\nThanks, Casey");
});
test("line breaks inside a paragraph are kept, no > markers", () => {
  assert.equal(quoteOf("> line one\n> line two"), "line one\nline two");
  assert.equal(quoteOf(">no space\n>   indented"), "no space\n  indented");
});
test("bold and code keep their words, not their markers", () => {
  assert.equal(quoteOf("> a **bold** word and `code`"), "a bold word and code");
});
test("quoteText: trailing spaces, extra blank lines and blank edges go", () => {
  assert.equal(quoteText("\n  a  \n\n\n\nb\t\n"), "a\n\nb");
  assert.equal(quoteText("a\r\nb"), "a\nb");
  assert.equal(quoteText(null), "");
});
console.log(`${passed} passed`);
