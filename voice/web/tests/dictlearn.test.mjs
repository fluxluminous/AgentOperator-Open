// Run: node web/tests/dictlearn.test.mjs
// A word he fixed by hand, offered for the dictionary (dictlearn.js, Dec 12, 2026), and the
// Dictionary screen's rows (dictscreen.js). Fictional names only; the clock is a fake.
import assert from "node:assert/strict";
import { wordEdit, nameLike, offerText, createDictEdits, KEEP_MS, OFFER_MS, likeness, alike, soundKey, selectionEdit, pickEdit, muchLonger } from "../dictlearn.js";
import { rowLines } from "../dictscreen.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

test("DeskPot changed to DeskBot is offered", () => {
  assert.deepEqual(wordEdit("DeskPot", "DeskBot"), { ok: true, heard: "DeskPot", meant: "DeskBot" });
  assert.deepEqual(wordEdit("ask DeskPot to check the logs", "ask DeskBot to check the logs"), { ok: true, heard: "DeskPot", meant: "DeskBot" });
  assert.deepEqual(wordEdit("Is DeskPot's build done?", "Is DeskBot's build done?"), { ok: true, heard: "DeskPot", meant: "DeskBot" });
  assert.equal(offerText("DeskBot"), 'Add "DeskBot" to the dictionary?');
  assert.equal(OFFER_MS, 6000);
});

test("two words to one, one to two", () => {
  assert.deepEqual(wordEdit("tell desk pot the plan is ready", "tell DeskBot the plan is ready"), { ok: true, heard: "desk pot", meant: "DeskBot" });
  assert.deepEqual(wordEdit("send it to Zorblax today", "send it to Zor Blax today"), { ok: true, heard: "Zorblax", meant: "Zor Blax" });
});

test("not offered: insertions, deletions, several changes, rewrites, capitals, punctuation", () => {
  assert.equal(wordEdit("check the logs", "check the logs and the build").why, "words added");
  assert.equal(wordEdit("check the logs now please", "check the logs").why, "words removed");
  assert.equal(wordEdit("ask Lena and Deskpot", "ask Mila and DeskBot").why, "several changes");
  assert.equal(wordEdit("ask the three bots to check", "ask Mila Jo Bo to check").why, "more than two words changed");
  assert.equal(wordEdit("yes do it", "No Way").ok, false);
  assert.equal(wordEdit("ask deskbot now", "ask DeskBot now").why, "unchanged apart from capitals or punctuation");
  assert.equal(wordEdit("hi there", "hi, there.").why, "unchanged apart from capitals or punctuation");
  assert.equal(wordEdit("their car is here", "there car is here").why, "not a name"); // an ordinary word
  assert.equal(wordEdit("", "x").why, "empty");
});

test("a name: capital inside, a digit, a capital mid-sentence, before a comma, or known", () => {
  assert.equal(nameLike(["DeskBot"], { atStart: true }), true);
  assert.equal(nameLike(["R2"], { atStart: true }), true);
  assert.equal(nameLike(["Mila"], { atStart: false }), true);
  assert.equal(nameLike(["Mila"], { atStart: true }), false);
  assert.equal(nameLike(["Mila,"], { atStart: true }), true);
  assert.equal(nameLike(["mila"], { atStart: false, known: ["Mila"] }), true);
  assert.deepEqual(wordEdit("Lena, check it", "Mila, check it"), { ok: true, heard: "Lena", meant: "Mila" });
  assert.equal(wordEdit("Lena check it", "Mila check it").why, "not a name");
  assert.equal(wordEdit("Lena check it", "Mila check it", { known: ["Mila"] }).ok, true);
});

test("the field's dictated words wait for its send, per session, and go with it", () => {
  let t = 1000;
  const d = createDictEdits({ now: () => t });
  assert.equal(d.sent("s1", "anything"), null); // nothing dictated
  d.placed("s1", "ask DeskPot");
  assert.equal(d.sent("s2", "ask DeskBot"), null); // another session's field
  assert.deepEqual(d.sent("s1", "ask DeskBot"), { dictated: "ask DeskPot", overwrites: [], sentText: "ask DeskBot" });
  assert.equal(d.sent("s1", "ask DeskBot"), null); // used once
  d.placed("s1", "ask DeskPot ");
  assert.equal(d.sent("s1", "ask DeskPot"), null); // sent as dictated
  d.placed("s1", "ask DeskPot");
  t += KEEP_MS + 1;
  assert.equal(d.sent("s1", "ask DeskBot"), null); // too old
});

test("screen rows say what is heard, what is meant, learned or added", () => {
  assert.deepEqual(rowLines({ heard: "DeskPot", meant: "DeskBot", learned: true }), { main: '"DeskPot" is written "DeskBot"', sub: "Learned from your edits" });
  assert.deepEqual(rowLines({ heard: "", meant: "Quelly", learned: false }), { main: "Quelly", sub: "Added" });
});

// He selected words and typed over them: o is the field and its selection at that moment.
const over = (text, words) => {
  const start = text.indexOf(words);
  return { before: text, start, end: start + words.length };
};

test("likeness: a mishearing fixed is alike, a change of mind is not", () => {
  assert.ok(alike("DeskPot", "DeskBot"));
  assert.ok(alike("desk pot", "DeskBot"));
  assert.ok(alike("Mila", "Meela"));
  assert.ok(alike("their", "there"));
  assert.ok(!alike("Tuesday", "Friday"));
  assert.ok(!alike("cancel", "confirm"));
  assert.ok(!alike("Monday", "Sunday"));
  assert.equal(soundKey("Meela"), soundKey("Mila"));
  assert.ok(likeness("x", "") === 0);
  assert.ok(muchLonger("it", "the whole plan"));
  assert.ok(!muchLonger("DeskPot", "DeskBot"));
});

test("typed-over selection in the body, alike: offered, name or not", () => {
  const t = "please ask DeskPot to check the logs";
  assert.deepEqual(selectionEdit(over(t, "DeskPot"), "please ask DeskBot to check the logs"), { ok: true, heard: "DeskPot", meant: "DeskBot" });
  const u = "put their car in the shade";
  assert.deepEqual(selectionEdit(over(u, "their"), "put there car in the shade"), { ok: true, heard: "their", meant: "there" });
  const v = "tell desk pot the plan is ready";
  assert.deepEqual(selectionEdit(over(v, "desk pot"), "tell DeskBot the plan is ready"), { ok: true, heard: "desk pot", meant: "DeskBot" });
  // other edits elsewhere do not hide it: more words added at the end afterwards
  assert.deepEqual(selectionEdit(over(t, "DeskPot"), "please ask DeskBot to check the logs and the build"), { ok: true, heard: "DeskPot", meant: "DeskBot" });
});

test("typed-over selection in the body, unlike: still offered (a pop-up costs little)", () => {
  const t = "meet on Tuesday at the office";
  assert.deepEqual(selectionEdit(over(t, "Tuesday"), "meet on Friday at the office"), { ok: true, heard: "Tuesday", meant: "Friday" });
});

test("typed-over selection at the end: offered only when alike", () => {
  const t = "please ask the bot to cancel";
  assert.equal(selectionEdit(over(t, "cancel"), "please ask the bot to confirm").why, "at the end and unlike: a change of mind");
  const u = "send it to Mila.";
  assert.deepEqual(selectionEdit(over(u, "Mila"), "send it to Meela."), { ok: true, heard: "Mila", meant: "Meela" });
});

test("typed-over selection: three words, much longer, part of a word, removed, unchanged: skipped", () => {
  const t = "ask the three bots to check now";
  assert.equal(selectionEdit(over(t, "the three bots"), "ask Mila to check now").why, "three or more words");
  assert.equal(selectionEdit(over(t, "bots"), "ask the three big new shiny bots to check now").why, "three or more words");
  assert.equal(selectionEdit(over(t, "three"), "ask the extraordinarily bots to check now").why, "much longer than what it replaces");
  assert.equal(selectionEdit({ before: t, start: 5, end: 7 }, "ask tXe three bots to check now").why, "part of a word");
  assert.equal(selectionEdit(over(t, "three"), "ask the bots to check now").why, "words removed");
  assert.equal(selectionEdit(over(t, "three"), t).why, "unchanged");
  assert.equal(selectionEdit(over(t, "three"), "ask the Three bots to check now").why, "capitals only");
});

test("pickEdit: the selection's verdict stands; without one, the name path with likeness at the end", () => {
  const t = "please ask the bot to cancel";
  const sel = pickEdit({ dictated: t, sent: "please ask the bot to confirm", overwrites: [over(t, "cancel")] });
  assert.equal(sel.ok, false);
  assert.equal(sel.how, "selection");
  // no selection: the name path, offered in the body as before
  assert.deepEqual(pickEdit({ dictated: "ask DeskPot to check", sent: "ask DeskBot to check" }), { ok: true, heard: "DeskPot", meant: "DeskBot", how: "words" });
  // the name path at the end: only when alike
  assert.equal(wordEdit("send it to Lena", "send it to Mila").why, "at the end and unlike: a change of mind");
  assert.deepEqual(wordEdit("send it to Mila", "send it to Meela"), { ok: true, heard: "Mila", meant: "Meela" });
  assert.equal(wordEdit("ask Bo to check", "ask Bartholomew Smithers to check").why, "much longer than what it replaces");
});

test("the field keeps his typed-over selections until its send, newest 20, reset by new dictation", () => {
  const d = createDictEdits({ now: () => 1 });
  d.edited("s1", over("ask DeskPot now", "DeskPot")); // nothing dictated yet: not kept
  d.placed("s1", "ask DeskPot now");
  d.edited("s1", { before: "ask DeskPot now", start: 3, end: 3 }); // a caret, not a selection
  d.edited("s1", over("ask DeskPot now", "DeskPot"));
  const r = d.sent("s1", "ask DeskBot now");
  assert.equal(r.overwrites.length, 1);
  assert.equal(pickEdit({ dictated: r.dictated, sent: r.sentText, overwrites: r.overwrites }).meant, "DeskBot");
  d.placed("s1", "a");
  for (let i = 0; i < 25; i++) d.edited("s1", { before: "a b", start: 0, end: 1 });
  d.placed("s1", "a b"); // new dictation: earlier selections forgotten
  assert.equal(d.sent("s1", "a c").overwrites.length, 0);
});

console.log(`${passed} passed`);
