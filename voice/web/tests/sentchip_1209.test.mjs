// Dec 9, 2026, 3:12 PM: "No, yeah." was said at OperatorLab's L-195 stop and correctly sent there, but
// the round had moved him to TideOS at his release, and the chip "“No, yeah.” Sent to The Surveyor" sat
// under TideOS's L-37 question, reading as his answer to it. The chip now names the question its words
// answered, or says they were not for the agent on screen.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sentChipParts, QUESTION_MAX } from "../sentchip.js";

const L195 = { id: "L-195", line: "With Developer mode off, should the Mac names in Settings and the folder path on each session row also be hidden?" };

test("the incident: a loop answer names the question it answered", () => {
  const p = sentChipParts({ text: "No, yeah.", to: "The Surveyor", open: "TideOS (Blue Mac)", loop: L195 });
  assert.equal(p.quote, "“No, yeah.” ");
  assert.equal(p.button, "Sent to The Surveyor");
  assert.equal(p.tail, " for its question: “With Developer mode off, should the Mac names in Settings and the folder path on each…”");
  assert.ok(p.tail.length < QUESTION_MAX + 30);
  assert.equal(p.quote + p.button + p.tail, "“No, yeah.” Sent to The Surveyor for its question: “With Developer mode off, should the Mac names in Settings and the folder path on each…”");
});

test("not a loop answer: it says the words were not for the agent on screen", () => {
  const p = sentChipParts({ text: "Okay, go ahead.", to: "DemoBot", open: "TideOS (Blue Mac)" });
  assert.equal(p.quote + p.button + p.tail, "“Okay, go ahead.” Sent to DemoBot, not to TideOS (Blue Mac)");
});

test("a loop with no stored question line: its id; no agent on screen: as before", () => {
  assert.equal(sentChipParts({ text: "Yes", to: "DeskBot", open: "TideOS", loop: { id: "L-56" } }).tail, " for its L-56");
  assert.equal(sentChipParts({ text: "Yes", to: "DeskBot", open: "" }).tail, "");
  assert.equal(sentChipParts({ text: "Yes", to: "DeskBot", open: "DeskBot" }).tail, "");
});

test("his words are clipped at 120 characters as before", () => {
  const long = "a ".repeat(100);
  const q = sentChipParts({ text: long, to: "X" }).quote;
  assert.ok(q.length <= 124);
  assert.ok(q.endsWith("…” "));
});

test("app.js: the chip uses sentChipParts, with the loop the send answered", () => {
  const src = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const fn = src.slice(src.indexOf("function sentElsewhereChip("), src.indexOf("/** Returns \"sent\" (the outbox has it"));
  assert.match(fn, /sentChipParts\(/);
  assert.match(fn, /chipLoops\.get\(uid\)/);
  // The late transcript passes its utterance id, so the loop its words answered is known.
  assert.match(src, /sentElsewhereChip\(sid0, text, uid\)/);
  // sendText keeps the loop a send to another agent answered, by its utterance.
  assert.match(src, /chipLoops\.set\(uid,/);
});
