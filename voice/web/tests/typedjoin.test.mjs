import assert from "node:assert/strict";
import { joinTyped, stackDraft, draftAfterJoin, claimable, claimFate, joinVia } from "../typedjoin.js";
import { swipeGesture } from "../micstart.js";

// Joining: typed words first, one space, dictated words after; each part once.
assert.equal(joinTyped("Check the logs", "and tell me what broke"), "Check the logs and tell me what broke");
assert.equal(joinTyped("Check the logs ", "  and tell me "), "Check the logs and tell me");
assert.equal(joinTyped("  leading space", "x"), "leading space x");
assert.equal(joinTyped("First line\n", "second line"), "First line\nsecond line"); // he ended with a line break
assert.equal(joinTyped("Two\nlines", "more"), "Two\nlines more"); // inner breaks kept
assert.equal(joinTyped("", "only dictated"), "only dictated");
assert.equal(joinTyped("   ", "only dictated"), "only dictated");
assert.equal(joinTyped("only typed", ""), "only typed");
assert.equal(joinTyped(null, undefined), "");
// Short typed words that the dictation happens to start with are still kept (never dropped).
assert.equal(joinTyped("ok", "okay let's go"), "ok okay let's go");
assert.equal(joinTyped("so", "so then"), "so so then");

// The stored draft while words are claimed: claimed first, anything typed since after.
assert.equal(stackDraft("typed", ""), "typed");
assert.equal(stackDraft("", "later"), "later");
assert.equal(stackDraft("typed", "later"), "typed later");
assert.equal(stackDraft("typed ", "later"), "typed later");
assert.equal(stackDraft("typed\n", "later"), "typed\nlater");

// After the joined message went: what is left of a stored draft (never lose words).
assert.equal(draftAfterJoin("typed words", "typed words"), "");
assert.equal(draftAfterJoin("typed words more since", "typed words"), "more since");
assert.equal(draftAfterJoin("something else", "typed words"), "something else"); // changed meanwhile: left whole
assert.equal(draftAfterJoin("typed", ""), "typed");

// Worth a claim: words or files.
assert.equal(claimable({ text: "x" }), true);
assert.equal(claimable({ text: "  ", files: 0 }), false);
assert.equal(claimable({ text: "", files: 1 }), true);
assert.equal(claimable(), false);

// Gesture outcomes for the claimed words (the gestures as micstart.js decides them).
const fateOf = (dx, dy) => claimFate({ up: "cancel", down: "text", side: "quiet" }[swipeGesture(dx, dy)] || null);
assert.equal(fateOf(0, 0), "join"); // released: one message, typed + dictated + tray
assert.equal(fateOf(0, 200), "field"); // dragged down: all of it into the field
assert.equal(fateOf(0, -200), "back"); // swiped up: cancelled, typed words back untouched
assert.equal(fateOf(200, 0), "join"); // sideways: sent quietly, still one message
assert.equal(claimFate("cancelled"), "back");
assert.equal(claimFate("tap"), "back"); // only a tap: nothing taken
assert.equal(claimFate(null, { error: true }), "back"); // the mic failed: back
assert.equal(claimFate("text", { error: true }), "back");

// Which voice sends join, and from where.
const A = "A", B = "B";
// A hold claimed A's words: its send to A joins them, wherever he is now (a switch mid-hold).
assert.equal(joinVia({ dest: A, activeId: A, from: A, claimSid: A }), "claim");
assert.equal(joinVia({ dest: A, activeId: B, from: A, claimSid: A }), "claim");
assert.equal(joinVia({ dest: A, activeId: B, from: null, claimSid: A, aside: true }), "claim"); // a quiet send after a switch
// Hands-free or a "Hey" message begun on A, sent to A on screen: the field's words and tray.
assert.equal(joinVia({ dest: A, activeId: A, from: A, field: "typed" }), "field");
assert.equal(joinVia({ dest: A, activeId: A, from: A, field: "", files: 1 }), "field"); // only a queued picture
assert.equal(joinVia({ dest: A, activeId: A, from: A, field: "  " }), null); // nothing to join
// Begun on B, sent to A (a "Hey A" from B switched him): A's stored draft is not his talk.
assert.equal(joinVia({ dest: A, activeId: A, from: B, field: "old draft" }), null);
// Not a dictation of his (a Send on a "Not sent" line): alone.
assert.equal(joinVia({ dest: A, activeId: A, from: null, field: "typed" }), null);
// To another agent (a row's hold, "Quietly X"): alone.
assert.equal(joinVia({ dest: B, activeId: A, from: A, field: "typed" }), null);
assert.equal(joinVia({ dest: A, activeId: A, from: A, field: "typed", aside: true }), null);
// Typed Send: never through here.
assert.equal(joinVia({ voice: false, dest: A, activeId: A, from: A, claimSid: A, field: "typed" }), null);
// A claim of another session does not join this one's send.
assert.equal(joinVia({ dest: B, activeId: B, from: B, claimSid: A, field: "" }), null);

// A recording kept while the Mac was out of reach carries its claimed words; on replay they lead it
// (V-057 follow-up, 2026-12-06: before, they waited in the field, not joined).
{
  const { replayJoin } = await import("../typedjoin.js");
  assert.deepEqual(replayJoin("Look at this", "and fix the header"), { text: "Look at this and fix the header", back: "" });
  assert.deepEqual(replayJoin("First line\n", "said part"), { text: "First line\nsaid part", back: "" });
  assert.deepEqual(replayJoin("typed words", ""), { text: "", back: "typed words" }, "nothing sent (a wake, a command): the words go back");
  assert.deepEqual(replayJoin("", "only said"), { text: "only said", back: "" });
  assert.deepEqual(replayJoin(undefined, "only said"), { text: "only said", back: "" });
  // The selection his talk replaced goes with the kept recording (V-163).
  assert.deepEqual(replayJoin("Send it to Bob now", "Alice", { start: 11, end: 14 }), { text: "Send it to Alice now", back: "" });
  assert.deepEqual(replayJoin("Send it to Bob now", "", { start: 11, end: 14 }), { text: "", back: "Send it to Bob now" });
}

console.log("typedjoin ok");
