// Run: node web/tests/replay.test.mjs
import assert from "node:assert/strict";
import { splitSentences, wordStartAt, planFrom, locateSentence, runGroup } from "../replay.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

const A = "The build passed. Two tests were flaky! Should I rerun them?";
const B = "Also, FitBot asked about the timer.";

test("sentences with ranges", () => {
  const s = splitSentences(A);
  assert.deepEqual(s.map((x) => x.text), ["The build passed.", "Two tests were flaky!", "Should I rerun them?"]);
  for (const x of s) assert.equal(A.slice(x.start, x.end), x.text);
});

test("snap to word start", () => {
  const i = A.indexOf("flaky") + 2; // inside "flaky"
  assert.equal(A.slice(wordStartAt(A, i)), "flaky! Should I rerun them?");
});

test("read from a word to the end, then the later messages of the turn", () => {
  const plan = planFrom([A, B], 0, A.indexOf("tests") + 1);
  assert.deepEqual(plan.map((p) => p.text), ["tests were flaky!", "Should I rerun them?", B]);
  assert.deepEqual(plan.map((p) => [p.msg, p.idx]), [[0, 1], [0, 2], [1, 0]]);
});

test("from the start reads everything", () => {
  assert.equal(planFrom([A], 0, 0).length, 3);
});

test("locate a spoken sentence in the bubble text", () => {
  const at = (t, s, f) => { const r = locateSentence(t, s, f); return r && t.slice(r[0], r[1]); };
  assert.equal(at(A, "Two tests were flaky!"), "Two tests were flaky!");
  // cleaned-up speech text (no markdown, different spacing and punctuation)
  assert.equal(at("Run **npm test** now:  it  passes.", "Run npm test now, it passes."), "Run **npm test** now:  it  passes.");
  // a repeated sentence lands on the copy at or after `from`
  const R = "Done. Then more. Done.";
  assert.equal(locateSentence(R, "Done.", 6)[0], 17);
  assert.equal(locateSentence(R, "Done.")[0], 0);
  // the tail differs: still lands on the start
  assert.equal(locateSentence("The build passed on CI today.", "The build passed on CI yesterday.")?.[0], 0);
  assert.equal(locateSentence(A, "Nothing like this here at all."), null);
  assert.equal(locateSentence(A, "..."), null);
});

test("whole matches only (loose: false): a sentence that differs by its numbers is not this one", () => {
  // Dec 10, followsmooth c-rerender: "Paragraph 3 line 4" was lit as "Paragraph 1 line 3" of the
  // turn's earlier bubble, and the view went up to it. The page asks every bubble whole first.
  const P = (p) => [1, 2, 3, 4].map((i) => `Paragraph ${p} line ${i} is long enough to wrap.`).join(" ");
  const earlier = `${P(1)}\n${P(2)}`;
  const s = "Paragraph 3 line 4 is **long enough** to wrap.";
  assert.notEqual(locateSentence(earlier, s, earlier.length), null); // the loose match (kept as the fallback)
  assert.equal(locateSentence(earlier, s, earlier.length, { loose: false }), null);
  const later = P(3);
  const r = locateSentence(later, s, 0, { loose: false });
  assert.equal(later.slice(r[0], r[1]), "Paragraph 3 line 4 is long enough to wrap.");
  // spelled for speech still counts as whole ("15.8.3" heard as words)
  assert.notEqual(locateSentence("Version 15.8.3 is out.", "Version fifteen point eight point three is out.", 0, { loose: false }), null);
});

console.log(`${passed} passed`);

test("runGroup: the pressed reply, then every later one with text, heard or not, in order", () => {
  const b = (text, unplayed) => ({ dataset: { text }, classList: { contains: (c) => c === "unplayed" && unplayed } });
  const [a, c, d, e, f] = [b("a", false), b("c", true), b("d", false), b("e", true), b("", true)];
  assert.deepEqual(runGroup([a, c, d, e, f], a), [a, c, d, e]); // d was heard: still played
  assert.deepEqual(runGroup([a, c, d, e, f], d), [d, e]);
  assert.deepEqual(runGroup([a, b("x", false), b("y", false)], a).length, 3); // all heard: all played
  assert.deepEqual(runGroup([a, c], b("x", true)).length, 1);
});

import { alignShown } from "../replay.js";
import { renderMarkdown } from "../markdown.js";
test("alignShown: a tap on the drawn reply maps to its own text, and back (2026-12-04)", () => {
  // The rendered reply's visible text, as the page's text nodes join it (a tiny fake document).
  class N { constructor(t) { this.tag = t; this.children = []; this.className = ""; }
    append(...c) { this.children.push(...c); } set textContent(v) { this.children = [{ text: String(v) }]; } }
  const doc = { createElement: (t) => new N(t), createTextNode: (t) => ({ text: t }) };
  const texts = (n) => (n.text !== undefined ? [n.text] : n.children.flatMap(texts));
  const src = [
    "**Her side**",
    "",
    "| | Employee | Contractor |",
    "|---|---|---|",
    "| Gross pay | $52,000 | $52,000 |",
    "| Misclassification risk | none | high at 40 hours |",
    "",
    "- First, buy the **seeds**.",
    "2. Then water them.",
    "Done here.",
  ].join("\n");
  const pieces = texts(renderMarkdown(src, doc));
  const shown = pieces.join("");
  assert.ok(!shown.includes("|") && !shown.includes("**"), shown);
  const map = alignShown(src, pieces);
  for (const w of ["Her", "Employee", "Gross", "Misclassification", "high", "hours", "First", "seeds", "Then", "Done"]) {
    const i = shown.indexOf(w);
    assert.equal(src.slice(map.toSource(i), map.toSource(i) + w.length), w, `shown ${w} -> source`);
    assert.equal(shown.slice(map.toShown(src.indexOf(w)), map.toShown(src.indexOf(w)) + w.length), w, `source ${w} -> shown`);
  }
  // A word start with its markers ("**Her") lands on the word shown; the end maps to the end.
  assert.equal(map.toShown(src.indexOf("**Her")), shown.indexOf("Her"));
  assert.equal(map.toShown(src.length), shown.length);
  // "52" twice in a row: each lands on its own cell, in order.
  const second = shown.indexOf("52", shown.indexOf("52") + 1);
  assert.equal(map.toSource(second), src.indexOf("52", src.indexOf("52") + 1));
  // Plain text: offsets are the same.
  const plain = alignShown("Just words. More.", "Just words. More.");
  assert.equal(plain.toSource(6), 6);
  assert.equal(plain.toShown(12), 12);
});

import { planFrom as planForTable } from "../replay.js";
{
  // A table is one line, never read (Casey, 2026-12-05: [the owner's words, omitted]
  // ).
  const T = "There is a table in the chat.";
  const plan = planForTable(["Intro.\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 |  |\nAfter."]);
  assert.deepEqual(plan.map((p) => p.text), ["Intro.", T, "After."]);
  assert.deepEqual(planForTable(["| x | y |\n| z | w |"]).map((p) => p.text), [T]); // no header
  assert.deepEqual(planForTable(["| Only | Head |\n|---|---|\nDone."]).map((p) => p.text), [T, "Done."]);
  assert.deepEqual(planForTable(["| a |\n| b |\nMid.\n| c |\n| d |"]).map((p) => p.text), [T, "Mid.", T]); // once per table
  const src = "Intro.\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\nAfter.";
  const mid = planForTable([src], 0, src.indexOf("| 3"));
  assert.deepEqual(mid.map((p) => p.text), [T, "After."]); // read from inside a table: still one line
}

import { findSpokenText } from "../replay.js";
test("findSpokenText: the newest bubble holding the sentence, by words", () => {
  const T = ["Hello there. All good.", "Something else entirely.", "Ok. Hello there, friend. Bye."];
  assert.equal(findSpokenText(T, "hello THERE"), 2); // newest first
  assert.equal(findSpokenText(T, "All good!"), 0);
  assert.equal(findSpokenText(T, "Not in any of them."), -1);
  assert.equal(findSpokenText(T, "..."), -1);
  // A link spoken differently: the first 40 letters still find it.
  const L = ["The full story of this whole long thing is in the docs at https://example.com/a/b."];
  assert.equal(findSpokenText(L, "The full story of this whole long thing is in the docs at link to example.com."), 0);
});

import { speakableText, planFrom as planSpoken } from "../replay.js";
test("speakableText: no markdown markers are read aloud", () => {
  assert.equal(speakableText("**Bold** and *it* and `code` and ~~gone~~ and __u__."), "Bold and it and code and gone and u.");
  assert.equal(speakableText("- First item."), "First item.");
  assert.equal(speakableText("## A heading"), "A heading");
  assert.equal(speakableText("See [the docs](https://example.com/a)."), "See the docs.");
  assert.equal(speakableText("2 * 3 is six."), "2 * 3 is six."); // a lone star between spaces is arithmetic
});
test("planFrom: what a replay or scrub speaks is clean, a code block said as a marker, list numbers skipped", () => {
  const plan = planSpoken(["Intro **here**.\n\n```js\nconst a = 1;\nconst b = 2;\n```\n# Head\n- one item.\n2. two item.\nDone."]);
  assert.deepEqual(plan.map((p) => p.text), ["Intro here.", "A js code block, 2 lines, is in the message.", "Head", "one item.", "two item.", "Done."]);
  assert.ok(plan.every((p) => !/[*`#]/.test(p.text)));
  // from inside the block: the marker once; a block left open at the end still said
  const t = "Go.\n```\nx\ny\nz\n```\nEnd.";
  assert.deepEqual(planSpoken([t], 0, t.indexOf("y")).map((p) => p.text), ["A code block, 3 lines, is in the message.", "End."]);
  assert.deepEqual(planSpoken(["Go.\n```python\na = 1"]).map((p) => p.text), ["Go.", "A python code block, 1 line, is in the message."]);
  assert.deepEqual(planSpoken(["```\n```\nOk."]).map((p) => p.text), ["A code block is in the message.", "Ok."]);
});
