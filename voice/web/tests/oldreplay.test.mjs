// oldreplay.test.mjs: an old reply never starts on its own after his send, and a pile of three or
// more is one summary, never the replies one by one (Casey, Dec 6, 2026, about 12:50 PM, to
// OperatorLab: [the owner's words, omitted]
//
//
// ).
//
// Today's two sequences from his phone's client.log (OperatorLab 56e90419; ids and times only):
//  B, 12:45:53 PM: the page reloads and reopens on the session ("restore": no pile asked for). At
//    12:45:55.611 the owed-answer offer plays 566643fd44ce (the [needs you] answer to his 12:00:45
//    message, 10 sentences, 3 heard before the page died at 12:01:50) and ext-17628bb2ee (the answer
//    to his 12:40:32 Mac-typed message, 15 sentences): "held-replies-play 25, earlier true".
//  A, 12:46:42.121 PM: his send (talk from 12:46:38.8). At 12:46:42.816 "kept-offered 566643fd44ce
//    by send, 10 sentences" and "held-replies-play 10, earlier true": the 45-minute-old answer again.
//   node --test web/tests/oldreplay.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { heldAsOld, messageStart, MESSAGE_SPAN_MS } from "../keptunheard.js";
import { pileKinds } from "../pile.js";
import { planArrival } from "../arrival.js";
import { mountPileView } from "../pileview.js";

const T = (h, m, s, ms = 0) => new Date(2026, 11, 6, h, m, s, ms).getTime();
const OPDEV = "56e90419-0000-ca48-2430-2e7c823bac77";
const words = (n) => "w".repeat(Math.max(1, n - 1)) + "."; // placeholder sentences of the logged lengths

// The kept store's entries as they stood (owed answers; the Mac-typed one dated by its end).
const E566 = { turn: "566643fd44ce", owed: true, ended: true, at: T(12, 1, 29, 595), heard: [1, 2, 3], offeredAt: T(12, 45, 55, 611),
  texts: [0, 17, 127, 16, 130, 164, 141, 117, 125, 148, 125].map((n) => (n ? words(n) : "")) };
const E1762 = { turn: "ext-17628bb2ee", owed: true, mac: true, ended: true, at: T(12, 41, 15), heard: [], offeredAt: 0,
  texts: [51, 115, 43, 60, 87, 140, 70, 116, 177, 75, 18, 99, 86, 28, 41].map(words) };
// f819cda4a91a: the answer to his 12:46:42 send, first words at 12:46:51.8 while he held to talk
// again (tap 12:46:46.2); his next send at 12:47:11.5: it plays after it ("From earlier"), as before.
const F819 = { turn: "f819cda4a91a", owed: true, ended: true, at: T(12, 46, 51, 797), heard: [] };

test("A: after his 12:46:42 send the 45-minute-old answer is held, not played", () => {
  const start = messageStart({ sentAt: T(12, 46, 42, 121), busyStart: T(12, 46, 38, 828) });
  assert.equal(start, T(12, 46, 38, 828), "his message began with his talk");
  const old = heldAsOld(E566, { start, now: T(12, 46, 42, 816) });
  assert.ok(old, "566643fd44ce came 45 minutes before his message: it may not start on its own");
  assert.equal(old.ageS, 2713);
  assert.match(old.why, /answer older than his message/);
});

test("A: a reply that came while he was talking that message still plays after it (From earlier)", () => {
  const start = messageStart({ sentAt: T(12, 47, 11, 527), busyStart: T(12, 46, 46, 247) });
  assert.equal(heldAsOld(F819, { start, now: T(12, 47, 11, 577) }), null);
});

test("B: on the reload, the answer to his Mac-typed 12:40:32 message is his newest exchange; the 12:01 one is old", () => {
  const start = messageStart({ sentAt: T(12, 40, 32), busyStart: 0 }); // a reload: no talk on this page yet
  assert.equal(heldAsOld(E1762, { start }), null);
  assert.ok(heldAsOld(E566, { start }));
});

test("messageStart: a talk stretch counts only when it began at most MESSAGE_SPAN_MS before the send", () => {
  assert.equal(messageStart({ sentAt: 0, busyStart: 5 }), 0);
  assert.equal(messageStart({ sentAt: 1000, busyStart: 2000 }), 1000, "a stretch after the send is another message");
  assert.equal(messageStart({ sentAt: MESSAGE_SPAN_MS + 2000, busyStart: 1000 }), MESSAGE_SPAN_MS + 2000);
  assert.equal(heldAsOld({ turn: "x", at: 0, keptAt: 0 }, { start: 10 }), null, "no date: nothing to judge");
});

// The pile the bridge finds at 12:45:53 under the new rule (bridge tests/test_pilesum.py
// test_today_operatorlab_at_1245_is_a_pile_of_three).
const PILE_1245 = (state = "ready") => ({
  hash: "h1245", count: 3, needs: true, settled: true, state, reason: null, kinds: { needs: 1, news: 1, answer: 1 },
  turns: [
    { turn_id: "ext-5f8a87464a", t0: 1796583932.43, quiet: false, needs: true, kind: "needs", text: words(114), headline: words(114) },
    { turn_id: "ext-65ffd4cbcc", t0: 1796584285.44, quiet: false, needs: false, kind: "news", text: words(120), headline: words(120) },
    { turn_id: "ext-17628bb2ee", t0: 1796586040.02, quiet: false, needs: true, kind: "answer", text: words(51), headline: words(51) },
  ],
  summary: state === "ready" ? { text: "I pushed the working version. Should I make the repo public now?", spoken: "", needs: "", changed: "" } : null,
});

// Since the summary overhaul (Dec 6 evening) the reload, like every arrival, takes one plan
// (arrival.js) from the bridge's U: no look, no wait, no fallback reply, no summary offered after the
// answer. Removed here, with the behaviour: "pileFallback and pileKinds", "B: the reload looks for the
// pile ...", "B: no summary in time ...", "after the answer to his message ..." (pileFallback,
// AFTER_ANSWER_WAIT_MS, ARRIVAL_WAIT_MS, arrive/pending/sayIfReady are gone).
test("B: the reload's plan: one bubble with the summary, said once, the covered replies never raw", () => {
  const pile = PILE_1245();
  const brief = { count: 3, seen: 0, hash: pile.hash, words: 120, turns: pile.turns.map(({ text, ...t }) => t), pile };
  const plan = planArrival({ sid: OPDEV, route: "reload", brief });
  assert.equal(plan.kind, "bubble");
  assert.deepEqual(plan.say.map((x) => x.kind), ["bubble"]);
  assert.equal(plan.say[0].text, pile.summary.text);
  assert.deepEqual(pileKinds(pile), { needs: 1, news: 1, answer: 1 });
  const v = mountPileView({ transcript: () => null, activeId: () => OPDEV, speak: () => {}, fetchImpl: async () => ({ ok: true, json: async () => ({ pile }) }) });
  v.arrive(OPDEV, plan);
  assert.ok(v.covers(OPDEV, "ext-17628bb2ee") && v.covers(OPDEV, "ext-5f8a87464a"));
  assert.ok(v.suppresses(OPDEV, { turn_id: "ext-17628bb2ee", index: 0 }), "the owed answer is not said raw after it");
  assert.ok(!v.covers(OPDEV, "566643fd44ce"));
});
