import assert from "node:assert/strict";
import { talkSelection, spliceWords, talkPreview, selPlace, insertLog, PRESS_FRESH_MS } from "../talkinsert.js";

const S = (text, sel, words) => spliceWords(text, sel, words).text;
const at = (text, part) => ({ start: text.indexOf(part), end: text.indexOf(part) + part.length });

// Casey's case: a selection at the end is replaced by what he says.
{
  const t = "Send the report to Bob tomorrow";
  assert.equal(S(t, at(t, "tomorrow"), "on Friday"), "Send the report to Bob on Friday");
  assert.equal(S(t, at(t, " tomorrow"), "on Friday."), "Send the report to Bob on Friday."); // selection took the space: one comes back
}
// A selection in the middle: replaced in place; the speech engine's capital and closing period fit the sentence.
{
  const t = "Send the report to Bob tomorrow";
  const r = spliceWords(t, at(t, "to Bob"), "To Alice.");
  assert.equal(r.text, "Send the report to Alice tomorrow");
  assert.equal(r.caret, "Send the report to Alice".length); // the caret after the inserted words
  assert.equal(r.replaced, 6);
  assert.equal(r.parts.join(""), r.text);
}
// A selection at the start: a capital, and the text after keeps its content.
{
  const t = "please check the logs";
  assert.equal(S(t, at(t, "please"), "could you"), "Could you check the logs");
}
// The whole text selected: the words alone, as dictated.
assert.equal(S("old words", { start: 0, end: 9 }, "brand new"), "brand new");
// A caret inside the text (no selection): inserted there with one space on each side.
{
  const t = "Check the logs and report";
  const c = t.indexOf(" and");
  assert.equal(S(t, { start: c, end: c }, "on redmac"), "Check the logs on redmac and report");
  const c2 = t.indexOf("and");
  assert.equal(S(t, { start: c2, end: c2 }, "On redmac"), "Check the logs on redmac and report"); // caret before a word: no double space
}
// Names keep their capital mid-sentence; common words lose the engine's.
assert.equal(S("Tell X now", { start: 5, end: 6 }, "Casey"), "Tell Casey now");
assert.equal(S("Tell X now", { start: 5, end: 6 }, "The team"), "Tell the team now");
assert.equal(S("Tell X now", { start: 5, end: 6 }, "I think"), "Tell I think now");
// After a sentence end: a capital; before a new sentence: his period kept.
assert.equal(S("Done. X Next one.", { start: 6, end: 7 }, "the logs are clean."), "Done. The logs are clean. Next one.");
// Before punctuation: no space, and no doubled punctuation.
assert.equal(S("Ship it today, please.", at("Ship it today, please.", "today"), "tomorrow."), "Ship it tomorrow, please.");
assert.equal(S("Ship it today.", at("Ship it today.", "today"), "Tomorrow."), "Ship it tomorrow.");
// No double spaces when the selection had spaces around it.
assert.equal(S("one  two  three", { start: 3, end: 10 }, "middle"), "one middle three");
// Inside an opening bracket: no space after it.
assert.equal(S("call (X) now", { start: 6, end: 7 }, "Maybe"), "call (maybe) now");
// A line break before: a new line starts with a capital and no space.
assert.equal(S("First line\nX", { start: 11, end: 12 }, "second line"), "First line\nSecond line");
// No selection: appended at the end, as typedjoin.js joinTyped did.
assert.equal(S("my typed words", null, "and the dictated ones"), "my typed words and the dictated ones");
assert.equal(S("Check the logs ", null, "  and tell me "), "Check the logs and tell me");
assert.equal(S("  leading space", null, "x"), "leading space x");
assert.equal(S("", null, "only dictated"), "only dictated");
assert.equal(S("Done.", null, "next thing"), "Done. next thing"); // a plain append: as before, untouched
assert.equal(S("First line\n", null, "second line"), "First line\nsecond line");
// No words: nothing changes (the selection is deleted only once speech gives words).
{
  const r = spliceWords("keep all of this", { start: 5, end: 8 }, "   ");
  assert.equal(r.text, "keep all of this");
  assert.equal(r.caret, null);
  assert.equal(r.replaced, 0);
}

// Which selection a talk acts on.
{
  const value = "hello there world";
  // The field still has focus: its own selection, a caret too.
  assert.deepEqual(talkSelection({ focused: true, value, live: { start: 6, end: 11 } }), { start: 6, end: 11, how: "focus" });
  assert.deepEqual(talkSelection({ focused: true, value, live: { start: 3, end: 3 } }), { start: 3, end: 3, how: "focus" });
  // The caret at the end: append, as before.
  assert.equal(talkSelection({ focused: true, value, live: { start: value.length, end: value.length } }), null);
  // Captured at the press (the field blurred since): used while fresh and the text unchanged.
  const press = { value, start: 6, end: 6, at: 1000 };
  assert.deepEqual(talkSelection({ value, press, now: 1500 }), { start: 6, end: 6, how: "press" });
  assert.equal(talkSelection({ value, press, now: 1000 + PRESS_FRESH_MS + 1 }), null); // stale
  assert.equal(talkSelection({ value: value + "!", press, now: 1500 }), null); // the text changed since
  // Kept from when the field lost focus: a real selection only, never a bare caret.
  assert.deepEqual(talkSelection({ value, kept: { value, start: 0, end: 5 } }), { start: 0, end: 5, how: "kept" });
  assert.equal(talkSelection({ value, kept: { value, start: 4, end: 4 } }), null);
  assert.equal(talkSelection({ value: "other", kept: { value, start: 0, end: 5 } }), null);
  // An empty field: nothing to act on. A reversed selection is put in order.
  assert.equal(talkSelection({ focused: true, value: "  ", live: { start: 0, end: 1 } }), null);
  assert.deepEqual(talkSelection({ focused: true, value, live: { start: 11, end: 6 } }), { start: 6, end: 11, how: "focus" });
}

// The bubble during the talk: the selection shown until words come, then the words in place.
{
  const t = "Send it to Bob now";
  const sel = at(t, "Bob");
  assert.deepEqual(talkPreview(t, sel, ""), { parts: ["Send it to ", "Bob", " now"], mark: "sel" });
  assert.deepEqual(talkPreview(t, { start: 7, end: 7 }, ""), { parts: ["Send it", "", " to Bob now"], mark: "caret" });
  const p = talkPreview(t, sel, "Alice");
  assert.equal(p.mark, "words");
  assert.equal(p.parts.join(""), "Send it to Alice now");
  assert.deepEqual(talkPreview("typed", null, "spoken"), { parts: ["typed ", "spoken", ""], mark: null });
  assert.deepEqual(talkPreview("", null, ""), { parts: ["", "", ""], mark: null });
}

// Where, for the log; and the log carries lengths only.
assert.equal(selPlace("a b c", { start: 4, end: 5 }), "end");
assert.equal(selPlace("a b c", { start: 0, end: 1 }), "start");
assert.equal(selPlace("a b c", { start: 2, end: 3 }), "middle");
assert.equal(selPlace("a b c", { start: 0, end: 5 }), "all");
{
  const t = "secret words here";
  const sel = at(t, "words");
  const r = spliceWords(t, sel, "private");
  const line = insertLog(t, sel, r, "claim");
  assert.deepEqual(line, { via: "claim", at: "middle", selected: 5, inserted: 7, total: r.text.length });
  assert.ok(!JSON.stringify(line).includes("secret") && !JSON.stringify(line).includes("private"));
}
console.log("talkinsert ok");
