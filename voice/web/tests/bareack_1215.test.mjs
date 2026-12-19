// Dec 15, 2026: a bare acknowledgement stays silent, anything with content is spoken when he is at
// that agent.
// The 10:16 AM Courier reply below was silent under the Dec 6 rule (12 words or fewer, no question).
import test from "node:test";
import assert from "node:assert/strict";
import { ackVerdict, ackMayBeSilent } from "../owedanswers.js";

const v = (texts) => ackVerdict({ texts, declared: "ack" }).verdict;

test("bare acknowledgements stay silent", () => {
  for (const t of [["Got it."], ["Noted, will do."], ["Okay, done."], ["Will do."], ["Understood."]]) assert.equal(v(t), "silent", t[0]);
});

test("an acknowledgement that adds content is spoken", () => {
  // The Courier at 10:16 AM, as one text and as the two sentences the bridge sends.
  assert.equal(v(["Got it, you'll skip the viewing. A short decline is up next."]), "overridden");
  assert.equal(v(["Got it, you'll skip the viewing.", "A short decline is up next."]), "overridden");
  // A 12-word example like his (silent before this change).
  assert.equal(v(["Okay, got it, also, you still have one question open now"]), "overridden");
  assert.equal(v(["Okay, got it.", "Also, you still have one question open now."]), "overridden");
});

test("while the sentences still come: a bare first sentence waits, content after it is said", () => {
  assert.equal(ackMayBeSilent(["Got it."]), true);
  assert.equal(ackMayBeSilent(["Got it.", "A short decline is up next."]), false);
  assert.equal(ackMayBeSilent(["Got it, you'll skip the viewing."]), false, "six words: said from the first sentence");
});
