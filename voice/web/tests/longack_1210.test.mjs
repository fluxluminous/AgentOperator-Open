// A long [ack] is news (trial, Dec 10, 2026): [the owner's words, omitted]
// The bridge decides it
// (quietmode.long_ack) and sends such a reply on declared "news"; the page's unmarked guess counts
// sentences the same way (replykind.js sentenceCount): code left out, each list item one sentence.
import { test } from "node:test";
import assert from "node:assert/strict";
import { sentenceCount, isShort, fallbackKind, roundAck, replyKind } from "../replykind.js";

test("sentences counted as the bridge counts a long ack", () => {
  assert.equal(sentenceCount(["Got it, will do."]), 1);
  assert.equal(sentenceCount(["Noted. I will push it tonight."]), 2);
  assert.equal(sentenceCount(["Done.\n```py\nx = 1. y.\n```"]), 1, "a code block is left out");
  assert.equal(sentenceCount(["- one. two.\n- three\n2. four. five."]), 3, "each list item is one sentence");
  assert.equal(sentenceCount(["One.", "Two.", "Three."]), 3, "the bridge's sentences, one each");
  assert.equal(sentenceCount([]), 0);
});

test("the unmarked guess: two sentences and 200 characters at most, counted that way", () => {
  assert.equal(isShort(["Done.\n```\nmake build. make test.\n```"]), true, "until Dec 10 the code block made it two-plus");
  assert.equal(isShort(["Noted. Will do. Pushed."]), false);
  assert.equal(fallbackKind(["- a. b.\n- c. d."]), "ack", "two list items, short");
  assert.equal(fallbackKind(["- a\n- b\n- c"]), "news");
});

test("an [ack] the bridge sent on as news is news on the page; a short one stays an ack", () => {
  const plan = ["A helper is re-reading the row now.", "It will also confirm the proposal.", "Then I'll add an A/B switch."];
  assert.equal(roundAck({ texts: plan, declared: "news" }).ack, false);
  assert.equal(replyKind({ texts: plan, declared: "news" }).kind, "news");
  assert.equal(roundAck({ texts: ["Got it.", "Will do."], declared: "ack" }).ack, true, "Dec 6 ruling kept for short acks");
  // An [ack] asking him something: the bridge sends it as news, and the page lifts it to needs.
  assert.equal(replyKind({ texts: ["Got it.", "Push now?"], declared: "news" }).kind, "needs");
  assert.equal(roundAck({ texts: ["Got it.", "Push now?"], declared: "news" }).ack, false);
});
