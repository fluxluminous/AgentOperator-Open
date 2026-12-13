// Acknowledgements are never circled back to (Casey, Dec 6, 2026, about 10:45 PM: [the owner's words, omitted]
//
//
// ).
// His phone's log, 10:15 to 10:33 PM (build be0b4b8822): 9 round stops came for a reply the agent had
// marked [ack] (15 to 50 words, no question), each the answer to his own send while the round had
// moved him on: owed (owedanswers.js rule 5: an [ack] over 12 words "is an answer"), so a stop of
// kind "answer" brought him back to it. replykind.js roundAck, rapidfire.js openItems and queueKind,
// owedanswers.js macOwed.
//   node --test web/tests/ackround_1206.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { roundAck, confirmsOnly } from "../replykind.js";
import { openItems, queueKind } from "../rapidfire.js";
import { macOwed } from "../owedanswers.js";

const A = "aaaaaaaa-1111-4222-8333-000000000001";
const NOW = 1796620000000;
// The shape of his cases: a declared [ack] of 24 words, two sentences, no question, no number.
const ACK24 = ["Got it, I have noted your answer on the loop and will carry it forward with the rest of the plan.", "Nothing else is needed from you."];

test("roundAck: a declared [ack] is one whatever its length", () => {
  assert.deepEqual(roundAck({ texts: ACK24, declared: "ack" }), { ack: true, how: "declared", why: "declared" });
  assert.equal(roundAck({ texts: ["word ".repeat(50)], declared: "ack" }).ack, true);
});

test("roundAck: an unmarked reply that only confirms is a guessed one", () => {
  for (const t of ["Got it, will do.", "Noted.", "Understood, I'll leave it as it is.", "Will do.", "Okay, moving on.", "Yes, got it.", "Thanks, on it."]) {
    assert.deepEqual(roundAck({ texts: [t] }), { ack: true, how: "guessed", why: "confirm" }, t);
  }
});

test("roundAck: when unsure, not an ack (a question, a number, a link, a long reply, no confirming opening)", () => {
  assert.equal(roundAck({ texts: ["Got it, should I deploy now?"] }).ack, false);
  assert.equal(roundAck({ texts: ["Got it, deployed 3 files."] }).ack, false);
  assert.equal(roundAck({ texts: ["Noted, the page is at https://example.com now."] }).ack, false);
  assert.equal(roundAck({ texts: ["The build is live."] }).ack, false);
  assert.equal(roundAck({ texts: ["Yes, the fix is in."] }).ack, false, "a real answer to his yes/no question");
  assert.equal(roundAck({ texts: ["Noted, the build is green and I pushed it."] }).ack, false, "a new fact after the confirming phrase");
  assert.equal(roundAck({ texts: ["Got it, " + "and more words here ".repeat(6)] }).ack, false);
  assert.equal(confirmsOnly(["The build is live."]), "opening");
  assert.equal(confirmsOnly(["Got it, should I?"]), "question");
});

test("roundAck: a [news] under 12 words that only confirms is one; [needs you] and [quiet] never", () => {
  assert.deepEqual(roundAck({ texts: ["Noted, thanks."], declared: "news" }), { ack: true, how: "guessed", why: "news-confirm" });
  assert.equal(roundAck({ texts: ["Understood, I will keep the plan as it is and tell the team about it tomorrow."], declared: "news" }).ack, false);
  assert.equal(roundAck({ texts: ["Got it."], declared: "needs" }).ack, false);
  assert.equal(roundAck({ texts: ["Got it."], declared: "quiet" }).ack, false);
});

test("queueKind: a [news] that only confirms is never a reason; real news still is", () => {
  assert.equal(queueKind(["Noted, thanks."], "news"), null);
  assert.equal(queueKind(["The deploy finished and the site is live on the new domain now."], "news"), "unseen");
});

test("his case: an owed [ack] answer of 24 words is never a stop, never counted (failed on the old code)", () => {
  const kept = { [A]: [{ turn: "a3104350bb42", at: NOW - 5000, texts: ACK24, declared: "ack", owed: true, ended: true, heard: [] }] };
  const items = openItems({ rows: [{ session_id: A, state: "idle" }], kept, activeId: "other", now: NOW });
  assert.deepEqual(items.filter((c) => c.sid === A), [], JSON.stringify(items));
});

test("an owed unmarked reply that only confirms is not a stop; an owed real answer still is", () => {
  const ok = { [A]: [{ turn: "t1", at: NOW - 5000, texts: ["Got it, will do."], declared: null, owed: true, ended: true, heard: [] }] };
  assert.deepEqual(openItems({ rows: [{ session_id: A }], kept: ok, activeId: "other", now: NOW }).filter((c) => c.sid === A), []);
  const real = { [A]: [{ turn: "t2", at: NOW - 5000, texts: ["The deploy finished and the site is live on the new domain now."], declared: null, owed: true, ended: true, heard: [] }] };
  const items = openItems({ rows: [{ session_id: A }], kept: real, activeId: "other", now: NOW });
  assert.equal(items.filter((c) => c.sid === A && c.kinds.includes("answer")).length, 1, JSON.stringify(items));
});

test("macOwed: a Mac-typed answer marked [ack] is never owed, whatever its length", () => {
  const r = { turn_id: "ext-1", origin: "him", ended: true, texts: ACK24, sentences: 2, declared: "ack", ts: (NOW - 10 * 60 * 1000) / 1000, t0: (NOW - 11 * 60 * 1000) / 1000 };
  assert.equal(macOwed(r, { now: NOW, since: 1 }), "ack");
});

test("SproutBot, 11:02 PM (build 3da9e472c7): its [ack] answer of 23 words, found away by the sweep, is no stop", () => {
  const G = "867ec1ca-0000-c1e3-92e7-0f269f10a3a1";
  const texts = ["Got it, thanks for handling the reply to Peter yourself.", "I closed that loop and nothing else is waiting on you until Wednesday."];
  const kept = { [G]: [{ turn: "518d3d10a47a", at: NOW - 40000, texts, declared: "ack", owed: true, ended: true, heard: [] }] };
  const receipts = { [G]: [{ turn_id: "518d3d10a47a", t0: (NOW - 45000) / 1000, ts: (NOW - 40000) / 1000, texts, sentences: 2, heard: 0, ended: true, declared: "ack" }] };
  assert.deepEqual(openItems({ rows: [{ session_id: G }], kept, receipts, activeId: "other", now: NOW }).filter((c) => c.sid === G), []);
});
