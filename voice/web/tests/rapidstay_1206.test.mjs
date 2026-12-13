// rapidstay_1206.test.mjs: Lightning round never leaves a stop by itself (Casey, Dec 6 about 5:40 PM:
// [the owner's words, omitted], then [the owner's words, omitted]
//
// ).
//
// The stops below are replayed from client.log (phone, web f12e74658d, Dec 6): from 5:36:54 to
// 5:39:43 PM eight stops in a row left by rapid-news-heard with no action of his (four unseen, two of
// them a summary with a needs item, and four owed answers that ask nothing), each about 6 s after its
// speech ended; and a muted Mac (5:31:15 PM) left two stops 1.0 and 0.5 s after arriving with nothing
// played. Every test here but the guard that his response still moves him fails on the code before
// the fix (decide moved on heard news; newsHeard had no `since`; his own visit was released after two
// idle minutes; no empty-stop notion).
import test from "node:test";
import assert from "node:assert/strict";
import { decide, newsHeard, NEWS_PAUSE_MS, visitAfterSwitch } from "../rapidfire.js";

const T0 = 1796603814124; // 5:36:54.124 PM, the move to 63315d4b
const base = { on: true, visible: true, here: true, settled: true, queue: [{ sid: "c0534d48", kind: "unseen" }] };

test("5:36:54 PM 63315d4b (unseen, a 4-reply summary): heard to its end, he still stays until he responds", () => {
  const visit = { ...visitAfterSwitch("63315d4b", "rapid", T0), kind: "unseen", asks: false, said: true, saidAt: T0 + 900 };
  const lastEnd = T0 + 8100; // playback-end 8.1 s after the arrival
  const now = T0 + 14600; // the old code left here (rapid-news-heard, then rapid-moved)
  const heard = newsHeard({ kind: "unseen", said: true, playing: false, lastEnd, since: visit.saidAt, now });
  assert.equal(heard, true, "it was heard (logged as rapid-news-heard)");
  assert.deepEqual(decide({ ...base, visit, heard, now }), { act: "stay", why: "waiting-answer" });
  assert.equal(decide({ ...base, visit, heard, now: now + 10 * 60 * 1000 }).act, "stay", "still there ten minutes later");
});

test("5:38:03 PM 1b1dad0f (an owed answer that asks nothing): never left by itself", () => {
  const at = T0 + 69053;
  const visit = { ...visitAfterSwitch("1b1dad0f", "rapid", at), kind: "answer", asks: false, said: true, saidAt: at + 1900 };
  const heard = newsHeard({ kind: "answer", asks: false, said: true, playing: false, lastEnd: at + 17400, since: visit.saidAt, now: at + 23700 });
  assert.equal(decide({ ...base, visit, heard, now: at + 23700 }).why, "waiting-answer");
});

test("a summary that holds a needs item (c0534d48, bb391278) waits for him", () => {
  const visit = { ...visitAfterSwitch("c0534d48", "rapid", T0), kind: "unseen", asks: false, said: true, saidAt: T0 + 300 };
  assert.equal(decide({ ...base, visit, heard: true, now: T0 + 18100 }).act, "stay");
});

test("his response still moves him: his send committed, his message delivered, the prompt answered", () => {
  const visit = { ...visitAfterSwitch("a", "rapid", T0), kind: "unseen", said: true };
  assert.deepEqual(decide({ ...base, visit, committed: true, now: T0 + 5000 }), { act: "move", to: "c0534d48" });
  assert.equal(decide({ ...base, visit: { ...visit, answeredAt: T0 + 4000 }, now: T0 + 9000 }).act, "move");
  assert.equal(decide({ ...base, visit, gone: true, now: T0 + 9000 }).act, "move");
});

test("5:31:15 PM, muted Mac: nothing played is not heard (1b1dad0f after 1.0 s, 867ec1ca after 0.5 s)", () => {
  const at = 1796603475445;
  const saidAt = at + 830; // rapid-question 5:31:16.273
  const lastEnd = at - 60000; // the last sound on that page was long before the arrival
  const f = { kind: "answer", asks: false, said: true, playing: false, lastEnd, now: at + 1002 };
  assert.equal(newsHeard({ ...f, since: saidAt }), false, "no sound ended after it was said");
  assert.equal(newsHeard({ ...f, since: saidAt, lastEnd: saidAt + 4000, now: saidAt + 4000 + NEWS_PAUSE_MS }), true, "played to its end here: heard");
});

test("his own switch is held until he responds, however long he is idle", () => {
  const v = visitAfterSwitch("A", "tap", 100000);
  assert.equal(decide({ ...base, visit: v, now: 100000 + 2 * 60 * 1000 }).why, "his-choice");
  assert.equal(decide({ ...base, visit: v, now: 100000 + 60 * 60 * 1000 }).why, "his-choice");
});

test("an arrival with nothing at all to present is not a stop: the round goes on", () => {
  const visit = { ...visitAfterSwitch("a", "rapid", T0), said: true, empty: true };
  assert.equal(decide({ ...base, visit, now: T0 + 3000 }).act, "move");
});
