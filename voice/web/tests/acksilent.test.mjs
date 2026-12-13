// Acknowledgements are shown, never spoken (Dec 6, 2026; Casey: [the owner's words, omitted]).
import test from "node:test";
import assert from "node:assert/strict";
import { toHisMessage, ackSilence, AckGate } from "../acksilent.js";

test("whose message started the turn", () => {
  assert.equal(toHisMessage(undefined), true, "the app's own turns: his");
  assert.equal(toHisMessage("him"), true, "typed at the Mac or the terminal");
  assert.equal(toHisMessage("answer"), true, "the fleet carried back the answer to his question");
  assert.equal(toHisMessage("agent", true), true, "a voice follow-up he asked for");
  for (const o of ["agent", "routine", "result"]) assert.equal(toHisMessage(o), false, o);
});

test("a declared [ack] is always silent, in or out of Lightning round, his turn or not", () => {
  for (const toHim of [true, false]) for (const rapid of [true, false]) for (const away of [true, false]) {
    const d = ackSilence({ kind: "ack", declared: "ack", toHim, rapid, away });
    assert.deepEqual(d, { silent: true, how: "declared", why: "declared" });
  }
  // Even when the fallback would call it news or a question: the label decides silence.
  assert.equal(ackSilence({ kind: "needs", declared: "ACK" }).silent, true);
});

test("a guessed ack is silent only when it is not the reply to his own message", () => {
  // "Yes, it is deployed." answering his question in that session: spoken as before.
  assert.deepEqual(ackSilence({ kind: "ack", toHim: true }), { silent: false, how: "guessed", why: "reply-to-his-message" });
  // A routine's or another agent's "Done." in a turn he did not start: silent.
  assert.deepEqual(ackSilence({ kind: "ack", toHim: false }), { silent: true, how: "guessed", why: "not-his-message" });
  // Lightning round keeps its rule for a reply held where he was moved away from.
  assert.deepEqual(ackSilence({ kind: "ack", toHim: true, rapid: true, away: true }), { silent: true, how: "guessed", why: "lightning-round-away" });
  assert.equal(ackSilence({ kind: "ack", toHim: true, rapid: true, away: false }).silent, false, "on screen in Lightning round: as outside it");
  assert.equal(ackSilence({ kind: "ack", toHim: true, rapid: false, away: true }).silent, false, "away outside Lightning round: his reply waits to be heard");
  for (const kind of ["news", "needs", "quiet"]) assert.equal(ackSilence({ kind, toHim: false }).silent, false, kind);
});

test("the gate: a short reply with no question waits, and is dropped at its end when an ack", () => {
  const g = new AckGate();
  g.open("t1");
  assert.deepEqual(g.push("t1", "s0", "Done."), []);
  assert.deepEqual(g.push("t1", "s1", "The cache is cleared."), []);
  const e = g.end("t1", "Done. The cache is cleared.");
  assert.deepEqual(e, { say: [], silent: ["s0", "s1"], kind: "ack" });
  assert.equal(g.has("t1"), false);
});

test("the gate lets a reply go, in order, once it is longer or asks him", () => {
  const g = new AckGate();
  g.open("t2");
  assert.deepEqual(g.push("t2", "a", "The deploy finished."), []);
  assert.deepEqual(g.push("t2", "b", "All checks are green."), []);
  assert.deepEqual(g.push("t2", "c", "The new page is live on both hosts."), ["a", "b", "c"], "a third sentence: news");
  assert.deepEqual(g.push("t2", "d", "More."), ["d"], "after that, straight through");
  assert.deepEqual(g.end("t2", "x"), { say: [], silent: [], kind: "ack" }, "nothing left held");
  g.open("t3");
  assert.deepEqual(g.push("t3", "q", "Should I ship it?"), ["q"], "a question to him: at once");
  g.open("t4");
  assert.deepEqual(g.push("t4", "n", "Short news.", "Casey", "news"), ["n"], "declared news: at once");
  g.open("t5");
  const long = "x".repeat(210) + ".";
  assert.deepEqual(g.push("t5", "l", long), ["l"], "over 200 characters: news");
});

test("the gate at the end: news or needs held so far is said", () => {
  const g = new AckGate();
  g.open("t6");
  g.push("t6", "h", "Checking the logs now.");
  assert.deepEqual(g.end("t6", "Checking the logs now.", "needs"), { say: ["h"], silent: [], kind: "needs" });
  g.open("t7");
  g.push("t7", "h", "On it.");
  assert.deepEqual(g.end("t7", "On it.\n\nOkay, noted.", "ack").silent, ["h"], "headline then [ack]: the whole reply is silent");
  assert.deepEqual(new AckGate().push("free", "z", "Hi."), ["z"], "a turn never opened is not gated");
  assert.deepEqual(new AckGate().end("none", "x"), { say: [], silent: [], kind: null });
});

test("the gate forgets the oldest turns past its limit", () => {
  const g = new AckGate(2);
  g.open("a");
  g.open("b");
  g.open("c");
  assert.equal(g.has("a"), false);
  assert.equal(g.has("c"), true);
});
