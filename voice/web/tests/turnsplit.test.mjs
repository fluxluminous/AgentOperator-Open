import { test } from "node:test";
import assert from "node:assert/strict";
import { continuationText, restAfter, sealCut, userAfter } from "../turnsplit.js";

const node = (cls) => ({ classList: { contains: (c) => cls.split(" ").includes(c) }, nextElementSibling: null });
const chain = (...els) => {
  els.forEach((e, i) => (e.nextElementSibling = els[i + 1] || null));
  return els;
};

test("his message after a reply bubble is found; activity lines and replies are not his", () => {
  const [reply, act, mine] = chain(node("msg assistant live"), node("line activity"), node("msg user"));
  assert.equal(userAfter(reply), true);
  assert.equal(userAfter(act), true);
  assert.equal(userAfter(mine), false);
  const [r2] = chain(node("msg assistant live"), node("line activity"), node("msg assistant"));
  assert.equal(userAfter(r2), false);
  assert.equal(userAfter(null), false);
});

test("the newest bubble shows only what the earlier ones do not", () => {
  const full = "Reading the catalogue.\n\nShelf 2 holds 5 new arrivals.\n\nGot it.";
  assert.equal(restAfter("Reading the catalogue.", full), "Shelf 2 holds 5 new arrivals.\n\nGot it.");
  assert.equal(restAfter("Reading the catalogue.\n\nShelf 2 holds 5 new arrivals.", full), "Got it.");
  assert.equal(restAfter("", full), full);
  assert.equal(restAfter(undefined, full), full);
  assert.equal(restAfter("Something else", full), full); // never drops words
  assert.equal(restAfter(full, full), "");
  assert.equal(restAfter("a", undefined), "");
});

test("a continuation bubble starts without the blank lines between blocks", () => {
  assert.equal(continuationText("", "\n\n", true), "");
  assert.equal(continuationText("", "Shelf 2 is full.", true), "Shelf 2 is full.");
  assert.equal(continuationText("Shelf", " two", true), " two");
  assert.equal(continuationText("", "  indented first words", false), "  indented first words");
});

test("sealCut: a bubble sealed by his message ends at its last whole sentence, never mid-sentence", () => {
  assert.equal(sealCut("Two plus two is four. That"), "Two plus two is four.".length); // "That ..." goes on below
  assert.equal(sealCut("Two plus two is four."), "Two plus two is four.".length);
  assert.equal(sealCut("Still writing the first"), 0); // not one sentence yet: the whole bubble moves below
  assert.equal(sealCut("Para one\n\nPara two start"), "Para one\n\n".length); // a paragraph ends a block too
  assert.equal(sealCut('He said "done." Next'), 'He said "done."'.length);
  assert.equal(sealCut("Version 2.5 is"), 0); // a decimal point is not a sentence end
});
