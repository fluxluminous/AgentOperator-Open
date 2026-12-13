// Run: node web/tests/copyblock.test.mjs  (no DOM library: a tiny fake document)
// A fenced block tagged `copy` is text to hear and copy (Casey, 2026-12-09: [the owner's words, omitted]
// ): shown as a card with the
// text as written, read aloud in place and in order, once, also while it is still streaming; a
// plain code block stays a marker, never read.
import assert from "node:assert/strict";
import { renderMarkdown } from "../markdown.js";
import { codeText } from "../copycode.js";
import { planFrom } from "../replay.js";
import { isCopyFence, isCopyInfo, unfenceCopy } from "../copyblock.js";
import { spellForSpeech } from "../spoken.js";

class N {
  constructor(t) { this.tagName = t.toUpperCase(); this.children = []; this.className = ""; }
  append(...c) { this.children.push(...c); }
  set textContent(v) { this.children = [{ text: String(v) }]; }
  get textContent() { return this.children.map((c) => (c.text !== undefined ? c.text : c.textContent)).join(""); }
}
const doc = { createElement: (t) => new N(t), createTextNode: (t) => ({ text: t }) };

let passed = 0;
function test(name, fn) { fn(); passed++; console.log(`ok - ${name}`); }

const DRAFT = "Hi Sam, so glad to hear it.\nSee you **Friday**.";
const REPLY = "Send this:\n\n```copy\n" + DRAFT + "\n```\n\nThen run:\n\n```bash\nls -la\n```\n\nDone.";
const spoken = (texts, from = 0, offset = 0) => planFrom(texts, from, offset).map((p) => p.text);

test("info string: copy, text copy, copy text, any case; nothing else", () => {
  for (const i of ["copy", "COPY", " text copy ", "Copy Text"]) assert.equal(isCopyInfo(i), true, i);
  for (const i of ["", "bash", "copyright", "text", "copy bash"]) assert.equal(isCopyInfo(i), false, i);
  assert.equal(isCopyFence("```copy"), true);
  assert.equal(isCopyFence("  ```Text Copy"), true);
  assert.equal(isCopyFence("```python"), false);
});

test("a copy block renders as a card with its text as written; a code block stays a pre", () => {
  const root = renderMarkdown(REPLY, doc);
  const card = root.children.find((c) => c.className === "md-copy");
  assert.ok(card, "copy card");
  assert.equal(card.tagName, "DIV");
  assert.equal(card.textContent, DRAFT); // no fence, no markdown read into it, nothing added
  assert.equal(root.children.filter((c) => c.tagName === "PRE").length, 1); // the bash block
  assert.equal(root.children.some((c) => c.tagName === "PRE" && c.textContent.includes("Hi Sam")), false);
});

test("the copy button copies exactly the block's text: no fence, no trailing newline", () => {
  const card = renderMarkdown("```copy\n\n  12 Main St\nSpringfield\n\n```", doc).children[0];
  assert.equal(codeText(card.textContent), "  12 Main St\nSpringfield");
  assert.equal(codeText(renderMarkdown("```text copy\nOne line\n```\n", doc).children[0].textContent), "One line");
});

test("speech: the copy block is read in place and in order; the code block is a marker", () => {
  assert.deepEqual(spoken([REPLY]), ["Send this:", "Hi Sam, so glad to hear it.", "See you Friday.", "Then run:",
    "A bash code block, 1 line, is in the message.", "Done."]);
});

test("speech: plain code blocks and inline code are unchanged", () => {
  assert.deepEqual(spoken(["Run:\n```\nnpm test\n```\nOk."]), ["Run:", "A code block, 1 line, is in the message.", "Ok."]);
  assert.deepEqual(spoken(["Go.\n```python\na = 1"]), ["Go.", "A python code block, 1 line, is in the message."]);
  assert.deepEqual(spoken(["Then `npm run build --prod` again."]), ["Then a command again."]);
});

test("speech: each sentence once, also from a word inside the block", () => {
  const s = spoken([REPLY]);
  assert.equal(new Set(s).size, s.length);
  assert.deepEqual(spoken([REPLY], 0, REPLY.indexOf("glad")).slice(0, 2), ["glad to hear it.", "See you Friday."]);
});

test("streaming: an unclosed copy block is read as far as it has come, never the fence", () => {
  const parts = [null, "Send this:\n```copy\nHi Sam,", "Send this:\n```copy\nHi Sam,\nsee you at noon.", "Send this:\n```copy\nHi Sam,\nsee you at noon.\n```"];
  assert.deepEqual(spoken([parts[1]]), ["Send this:", "Hi Sam,"]);
  assert.deepEqual(spoken([parts[2]]), ["Send this:", "Hi Sam,", "see you at noon."]);
  assert.deepEqual(spoken([parts[3]]), ["Send this:", "Hi Sam,", "see you at noon."]);
  // The card shows while it streams too.
  assert.equal(renderMarkdown(parts[2], doc).children.find((c) => c.className === "md-copy")?.textContent, "Hi Sam,\nsee you at noon.");
});

test("a raw line (an agent's opening) says the copy block's words, not its fences", () => {
  assert.equal(unfenceCopy("Say:\n```copy\nHello there.\n```\nBye."), "Say:\n\nHello there.\n\nBye.");
  const code = "Run:\n```sh\nls\n```\n";
  assert.equal(unfenceCopy(code), code);
  assert.equal(unfenceCopy(unfenceCopy(REPLY)), unfenceCopy(REPLY));
  assert.equal(spellForSpeech("I drafted this:\n```copy\nThanks, see you soon.\n```"), "I drafted this:\n\nThanks, see you soon.\n");
});

console.log(`${passed} passed`);
