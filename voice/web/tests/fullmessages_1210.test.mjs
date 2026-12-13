// Full messages (Casey, Dec 10, 2026, 11:08 AM, his words confirmed): [the owner's words, omitted]
//
// He saw an agent's Lightning round opening (a long text with a copy block) end in "..." at 320
// characters, and heard it cut too; the app notes quoting an opening back came cut mid-word ("...when
// units ship with a f..."). Fakes only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as LR from "../liveround.js";
import { noteQuote, QUOTE_CUT, loopNote, LINE_MAX } from "../loopround.js";
import { presentedText } from "../presented.js";
import { foldAt, foldedLine, SHOW_ALL } from "../fulltext.js";
import { APP_NOTE_RE } from "../receipts.js";

const here = dirname(fileURLToPath(import.meta.url));
const src = (f) => readFileSync(join(here, "..", f), "utf8");

const LONG = "Here's the release note in plain words:\n```copy\nSorry for the delay on this one! A post went viral and the shop has been completely flooded with questions and orders. The new production run adds touch interactivity, expected to land at the end of the month, so the upgraded unit will likely be available at the beginning of January.\n```\nFile that in the changelog?";
const SAY = ["Here's the release note in plain words:", "Sorry for the delay on this one!", "A post went viral and the shop has been completely flooded with questions and orders.", "The new production run adds touch interactivity, expected to land at the end of the month, so the upgraded unit will likely be available at the beginning of January.", "File that in the changelog?"];

test("a ready opening is the item's line whole, line breaks and copy block kept, with its spoken sentences", () => {
  assert.ok(LONG.length > 320);
  const out = LR.liveItems([], { demo: { status: "ready", opening: LONG, say: SAY, n: 8, round: "r1", agent: "DemoBot", loop: "gm-1" } }, { rid: "r1" });
  assert.equal(out.length, 1);
  assert.equal(out[0].line, LONG);
  assert.deepEqual(out[0].say, SAY);
  assert.ok(!out[0].line.endsWith("..."));
  // A bridge from before Dec 10 (no say): no say on the item, the page says the line itself.
  const old = LR.liveItems([], { demo: { status: "ready", opening: "Hi there.", n: 1, round: "r1", agent: "DemoBot" } }, { rid: "r1" });
  assert.equal(old[0].say, undefined);
  assert.equal(LR.OPENING_MAX, 20000);
});

test("the page keeps an opening's spoken sentences from the bridge's view and its event", async () => {
  const view = { on: true, round: { id: "r1" }, agents: [{ session_id: "demo", status: "ready", n: 8, opening: LONG, say: SAY, round: "r1", agent: "DemoBot" }] };
  const lr = LR.createLiveRound({ fetcher: async () => ({ ok: true, status: 200, json: async () => view }) });
  await lr.sync(true);
  assert.deepEqual(lr.agents().demo.say, SAY);
  assert.equal(lr.agents().demo.opening, LONG);
  lr.onEvent({ session_id: "demo", status: "ready", n: 9, opening: "Regina can't do Friday morning. Friday afternoon, or next week?", say: ["Regina can't do Friday morning.", "Friday afternoon, or next week?"] });
  assert.deepEqual(lr.agents().demo.say, ["Regina can't do Friday morning.", "Friday afternoon, or next week?"]);
  assert.equal(lr.agents().demo.opening, "Regina can't do Friday morning. Friday afternoon, or next week?");
});

test("sayRoundOpening shows the whole opening and says every sentence of it", () => {
  const app = src("app.js");
  const fn = app.slice(app.indexOf("function sayRoundOpening("), app.indexOf("function storedLineRefused("));
  // Dec 10, 1:11 PM: li.line could be the loop feed's stored Question; the text is the agent's own
  // opening only (cannedrefused_1210.test.mjs).
  assert.match(fn, /text = own\.text \|\| liveOpeningText\(text\);/);
  assert.match(fn, /state\.turnSentences\[tid\] = say;/);
  assert.match(fn, /say\.forEach\(\(t, k\) => t && speak\(t, sid, \{ rapidText: true, turn_id: tid, index: k/);
  assert.ok(!/clip\(a\.opening/.test(src("liveround.js")));
});

test("the app note quotes a long opening whole up to its limit, then cut at a word and marked, on one line", () => {
  const note = LR.liveNote({ name: "Casey", opening: LONG, id: "gm-1" });
  assert.ok(note.includes("at the beginning of January. ``` File that in the changelog?\"."), note);
  assert.equal(`Yes.\n${note}`.replace(APP_NOTE_RE, ""), "Yes.");
  // The Omi opening (Dec 10 morning) came back as "...when units ship with a f...": now whole.
  const omi = "DemoBot here. Omi's note says 30937 was the free replacement, so the paid order without one is 30579. Shall I add this to the returns log: \"Return order 30579 for a refund and keep the others. If the orders are mixed up, check which one wasn't replaced. And ask when units ship with a fixed bootloader.\"";
  assert.ok(LR.liveNote({ opening: omi, id: "gm-2" }).includes("ship with a fixed bootloader.\""));
  // Past NOTE_QUOTE_MAX: its start to a whole word, marked, and the loop id still there.
  const long = `${"alpha beta gamma ".repeat(120)}end`;
  const n2 = LR.liveNote({ opening: long, id: "L-9" });
  const q = n2.split(': "')[1].split('".')[0];
  assert.ok(q.endsWith(LR.NOTE_QUOTE_CUT) && n2.includes("(L-9)"));
  const words = q.slice(0, -LR.NOTE_QUOTE_CUT.length).split(" ");
  assert.ok(["alpha", "beta", "gamma"].includes(words.at(-1)), words.at(-1));
  assert.ok(!n2.includes("..."));
});

test("noteQuote: whole when it fits, else cut at a whole word with a marker, never bare dots", () => {
  assert.equal(noteQuote("  a  b\nc ", 10), "a b c");
  assert.equal(noteQuote("one two three", 9), `one two${QUOTE_CUT}`);
  assert.equal(noteQuote("one two three", 7), `one two${QUOTE_CUT}`);
  assert.equal(noteQuote("one, two three", 6), `one${QUOTE_CUT}`);
  assert.equal(noteQuote("x".repeat(20), 5), `xxxxx${QUOTE_CUT}`);
  assert.equal(noteQuote("one two", 3, " [more]"), "one [more]");
  assert.equal(noteQuote("", 5), "");
  // A stored loop line in its note: 600 now (300, cut mid-word, until Dec 10).
  assert.equal(LINE_MAX, 600);
  const line = `${"word ".repeat(100)}tail`;
  assert.ok(loopNote({ id: "L-1", line, how: "at" }).includes("word tail"));
});

test("a presented line or ask is quoted to a word too (presented.js)", () => {
  const p = { kind: "ask", id: "A-7", text: `${"long words here ".repeat(60)}end`, at: 1 };
  const out = presentedText(p, "Yes.", { now: 2 });
  assert.ok(out.includes(QUOTE_CUT) && !out.includes("..."));
});

test("foldAt and foldedLine: a short line shows its start at a word and Show all puts the whole text in place", () => {
  assert.deepEqual(foldAt("short", 10), { shown: "short", cut: false });
  assert.deepEqual(foldAt("alpha beta gamma", 12), { shown: "alpha beta", cut: true });
  assert.deepEqual(foldAt("abcdefghij", 4), { shown: "abcd", cut: true });
  const made = [];
  const doc = { createElement: () => { const b = { listeners: {}, addEventListener: (k, f) => (b.listeners[k] = f) }; made.push(b); return b; } };
  const el = { textContent: "", kids: [], appendChild(x) { this.kids.push(x); } };
  const text = `${"fleet words ".repeat(40)}end`;
  assert.equal(foldedLine(el, text, 280, doc), true);
  assert.ok(el.textContent.length <= 281 && !el.textContent.includes("..."));
  assert.equal(made[0].textContent, SHOW_ALL);
  made[0].listeners.click({ stopPropagation() {} });
  assert.equal(el.textContent, text);
  const el2 = { textContent: "", appendChild() { throw new Error("no button"); } };
  assert.equal(foldedLine(el2, "fits", 280, doc), false);
  assert.equal(el2.textContent, "fits");
  // The transcript's small system line uses it (cut with "..." and nothing behind it until Dec 10).
  assert.ok(src("app.js").includes("foldedLine(el, text, 280);"));
  assert.ok(!src("app.js").includes('text.slice(0, 278) + "..."'));
});
