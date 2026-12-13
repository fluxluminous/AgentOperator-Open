import test from "node:test";
import assert from "node:assert/strict";
import { landingTarget, replyStart, verdictPlay, logRef, findText, LAND_SLACK_MS } from "../landing.js";

const MIN = 60000;
const T = Date.parse("2026-12-06T00:00:00-08:00");
const a = (text, at, turn = "") => ({ role: "assistant", text, at, turn });
const u = (text, at) => ({ role: "user", text, at });
const p = (at) => ({ role: "other", text: "", at }); // a fleet prompt or a system line

// Casey's OPERATOR at 12:31 AM, Dec 6: his last message 11:24 PM, the 11:24 PM replies, then a
// background run (fleet prompts and quiet replies) ending 12:08 AM; the verdict's turn ended at 12:08:54.
const OPERATOR = [
  u("And can you put me through with them?", T - 36 * MIN),
  a("PromoBot. Its first box got only six characters, so Shopify rejected it.", T - 36 * MIN + 5000),
  a("Putting you through to PromoBot.", T - 36 * MIN + 9000),
  p(T + 2 * MIN),
  a("TideOS restarted.", T + 2 * MIN + 20000),
  p(T + 7 * MIN),
  a("Checked TideOS again.", T + 7 * MIN + 30000),
  a("TideOS came back from its restart, but its \"restart done\" note is sitting typed and unsent.", T + 8 * MIN + 40000),
];
const VERDICT_AT = T + 8 * MIN + 54000;

test("a verdict lands on the newest reply at its turn end, from that reply's first message", () => {
  const r = landingTarget(OPERATOR, { verdictAt: VERDICT_AT });
  assert.equal(r.how, "verdict");
  assert.equal(r.index, 7);
  assert.equal(r.start, 6); // the turn's two messages after the fleet prompt
  // Never the 11:24 PM "Putting you through" (the receipts' newest non-quiet reply).
  assert.notEqual(r.index, 2);
});

test("a verdict's reply written a few seconds after its turn-end stamp still counts; a later turn does not", () => {
  const items = [...OPERATOR, a("A later turn.", VERDICT_AT + 5 * MIN)];
  assert.equal(landingTarget(items, { verdictAt: VERDICT_AT }).index, 7);
  const late = [...OPERATOR.slice(0, 7), a("Stamped late.", VERDICT_AT + LAND_SLACK_MS - 1000)];
  assert.equal(landingTarget(late, { verdictAt: VERDICT_AT }).index, 7);
});

test("a verdict whose turn he started wrote nothing: not landed (answered)", () => {
  const items = [...OPERATOR, u("Go ahead.", VERDICT_AT - 3000)];
  assert.deepEqual(landingTarget(items, { verdictAt: VERDICT_AT }), { index: -1, why: "answered" });
});

test("a verdict older than everything loaded: older than loaded (the caller loads more)", () => {
  const r = landingTarget(OPERATOR.slice(3), { verdictAt: T - 60 * MIN });
  assert.deepEqual(r, { index: -1, why: "older than loaded" });
});

test("a reply lands by its turn id first, then by its first sentence, then by when it began", () => {
  const items = [u("hi", 1000), a("One. Two.", 2000, "t1"), a("Three. Four.", 3000)];
  assert.deepEqual(landingTarget(items, { turn: "t1", text: "Four." }), { index: 1, start: 1, how: "turn" });
  assert.deepEqual(landingTarget(items, { turn: "zz", text: "Three." }), { index: 2, start: 2, how: "text" });
  assert.deepEqual(landingTarget(items, { turn: "zz", text: "nowhere", at: 2900 }), { index: 1, start: 1, how: "time" });
});

test("a reply not on screen: not found, or older than loaded when it began before the oldest", () => {
  const items = [u("hi", 100000), a("One.", 101000)];
  assert.deepEqual(landingTarget(items, { text: "Gone." }), { index: -1, why: "not found" });
  assert.deepEqual(landingTarget(items, { text: "Gone.", at: 50000 }), { index: -1, why: "older than loaded" });
  assert.deepEqual(landingTarget([], { text: "x" }), { index: -1, why: "nothing loaded" });
  assert.deepEqual(landingTarget(items, {}), { index: -1, why: "nothing to find" });
});

test("a time match far after the reply began is not taken (an unrelated later reply)", () => {
  const items = [u("hi", 0), a("Much later.", 60 * MIN)];
  assert.equal(landingTarget(items, { at: 1000 }).index, -1);
});

test("the start of a reply: back over the agent's messages to his message or a prompt", () => {
  assert.equal(replyStart(OPERATOR, 2), 1);
  assert.equal(replyStart(OPERATOR, 7), 6);
  assert.equal(replyStart(OPERATOR, 4), 4);
  assert.equal(replyStart([a("x", 1)], 0), 0);
});

test("a verdict plays the receipts' reply only when it is the one on screen", () => {
  const onScreen = OPERATOR[7].text;
  assert.equal(verdictPlay(onScreen, ["Putting you through to PromoBot."]), "bubble"); // the incident
  assert.equal(verdictPlay(onScreen, []), "bubble"); // a quiet reply: no words in the receipts
  assert.equal(verdictPlay(onScreen, ["", "TideOS came back from its restart, but its \"restart done\" note is sitting typed and unsent."]), "receipt");
  assert.equal(verdictPlay("", ["Anything."]), "text"); // not on screen: its own words
});

test("log refs carry no words", () => {
  const key = "verdict:57a5d867-2ddb:press Enter in TideOS's terminal on bluemac (or send it a message) to continue";
  const ref = logRef(key);
  assert.match(ref, /^verdict#[0-9a-f]{8}$/);
  assert.equal(logRef(key), ref); // stable
  assert.equal(logRef("55ec72d27abc"), "55ec72d27abc");
  assert.equal(logRef("ask:abc123"), "ask:abc123");
  assert.equal(logRef(null), null);
  assert.ok(!/Enter|TideOS/.test(logRef("x".repeat(90) + " TideOS")));
});

test("default text search: the newest text that holds the sentence, spaces and case aside", () => {
  assert.equal(findText(["One  two.", "one two. three"], "ONE two."), 1);
  assert.equal(findText(["a"], ""), -1);
});
