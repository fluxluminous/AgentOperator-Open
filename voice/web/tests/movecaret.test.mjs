// Words moved to the text field (swipe down, or the button action "text"): the caret ends at the
// very end of the whole text (Casey 2026-12-12), and a later talk then appends (V-163).
import assert from "node:assert/strict";
import { caretAtEnd, spliceWords, talkSelection } from "../talkinsert.js";
import { landWordsAt } from "../drafts.js";

// An empty field: the words alone, the caret after them.
{
  const r = landWordsAt("", { base: "", placed: "", sel: null }, "Send the report to Bob");
  assert.equal(r.text, "Send the report to Bob");
  // The web view put the caret at the start after its focus settled: it goes to the end again.
  assert.deepEqual(caretAtEnd({ value: r.text, placed: r.text, start: 0, end: 0 }), { start: r.text.length, end: r.text.length });
}
// The field already held text: the join rule stands, the caret at the end of the combined text.
{
  const r = spliceWords("Call Alice", null, "and then Casey.");
  assert.equal(r.text, "Call Alice and then Casey.");
  assert.deepEqual(caretAtEnd({ value: r.text, placed: r.text, start: 0, end: 0 }), { start: r.text.length, end: r.text.length });
}
// A selection in the middle was replaced: the caret still goes to the very end of the whole text.
{
  const t = "Send the report to Bob tomorrow";
  const r = spliceWords(t, { start: 16, end: 22 }, "to Alice");
  assert.equal(r.text, "Send the report to Alice tomorrow");
  assert.notEqual(r.caret, r.text.length);
  assert.deepEqual(caretAtEnd({ value: r.text, placed: r.text, start: r.caret, end: r.caret }), { start: r.text.length, end: r.text.length });
}
// Already at the end: nothing to do.
{
  const v = "Hello Casey";
  assert.equal(caretAtEnd({ value: v, placed: v, start: v.length, end: v.length }), null);
}
// He tapped or typed in the field meanwhile, or the text changed: his caret is left alone.
{
  const v = "Hello Casey";
  assert.equal(caretAtEnd({ value: v, placed: v, start: 0, end: 0, touched: true }), null);
  assert.equal(caretAtEnd({ value: v + "!", placed: v, start: 0, end: 0 }), null);
}
// With the caret at the end, a later talk appends (talkinsert: no selection, so no insert mid-text).
{
  const v = "Call Alice and then Casey.";
  assert.equal(talkSelection({ focused: true, value: v, live: { start: v.length, end: v.length } }), null);
  assert.equal(spliceWords(v, null, "Thanks.").text, "Call Alice and then Casey. Thanks.");
}
console.log("movecaret: ok");
