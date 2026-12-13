// replaytwice.test.mjs: a replay of a reply's bubble is that reply, so its owed answer is not offered
// again behind the replay (Casey, Dec 8, 4:59 PM, OperatorLab: [the owner's words, omitted]
// ).
// The case from his phone's client.log (Dec 8, device dev-927fc226b1bf21a1bfeb9f6f, web 4413d11374):
//   4:57:44 his message to OperatorLab (13c58009) is delivered; answer-expected turn a4a5d8dce802;
//           the Lightning round moves him to 80b7d115.
//   4:57:52 the [needs you] answer arrives while he is away: held-for-session index 0..10,
//           answer-owed sentences 11 heard 0.
//   4:57:57 he switches back; arrival-plan turns [a4a5d8dce802]; autoplay-start plan-hand. The
//           bubble is drawn from history with no turn id (reply-read turn 1796774271627 = its time).
//   4:58:01 a 2.7 s touch on the transcript drifts 34 px left: scrub-start at 1 of 11, scrub-end
//           steps -1, replay sentences 11 offset 0 (readFrom: the bubble's replay, no turn id).
//   4:58:03.945 kept-offered turn a4a5d8dce802 by send sentences 11, held-replies-play 11: the
//           1 s releaseHeld net offered the owed answer behind the replay, since the replay credited
//           it nothing (answer-closed at 4:59:27 shows heard 1).
//   4:59:05 the replay ends (11 grants kind replay); speech-owner kind reply turn a4a5d8dce802: the
//           same message again from its start, until his press at 4:59:10.
//   node --test web/tests/replaytwice.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { KeptUnheard, turnForBubble, replayHas } from "../keptunheard.js";
import { heardAll, hasUnheard } from "../owedanswers.js";

const SID = "13c58009-0000-cf06-27d1-acdd5477d136";
const TURN = "a4a5d8dce802";
// The answer as the bridge sent it (11 sentences, index 0 is the 55-character first clip).
const SENTS = [
  "Here's what changed while you were in your appointment.",
  "Friday is fully booked on your one yes.",
  "CoinBot at 9:30, FitBot at 10:15, the weekly review at 11:15, the app standards kickoff at 12:15, and me at 12:45.",
  "I fixed the gap that made the other agents unable to use a yes you'd given to me, so nobody had to ask you again.",
  "Both \"blocked with nothing to show\" bugs are fixed and live since 4:42 PM.",
  "A moved agent's first-run question now appears as a card on your phone. Beth's shop checklist now comes as one card with a copy button, and tasks that need your hands are held back while you drive.",
  "Three agents now live on goldmac: The Curator, TempBot and 2DBot, each verified and with its transcripts copied across.",
  "The migration is paused at a natural stop. DeskBot and PromoBot go next, together. The agents with their own background services come after that, then DemoBot, then the bridge.",
  "Things waiting on your hands at goldmac, none urgent: DeskBot's Discord bot token, which must exist on only one Mac, and a handful of other secrets to re-enter.",
  "The next decision for the later stages: the daily audit, the 8 AM reliability report and DemoBot's loop each run Claude on a timer on redmac.",
  "May those three timers run on goldmac the same way once their agents move?",
];
// The bubble as drawn from history (markdown rendered: no asterisks, list items run together).
const BUBBLE = "Here's what changed while you were in your appointment.\nFriday is fully booked on your one yes. CoinBot at 9:30, FitBot at 10:15, the weekly review at 11:15, the app standards kickoff at 12:15, and me at 12:45. I fixed the gap that made the other agents unable to use a yes you'd given to me, so nobody had to ask you again.\nBoth “blocked with nothing to show” bugs are fixed and live since 4:42 PM. A moved agent's first-run question now appears as a card on your phone. Beth's shop checklist now comes as one card with a copy button, and tasks that need your hands are held back while you drive.\nThree agents now live on goldmac: The Curator, TempBot and 2DBot, each verified and with its transcripts copied across.\nThe migration is paused at a natural stop. DeskBot and PromoBot go next, together. The agents with their own background services come after that, then DemoBot, then the bridge.\nThings waiting on your hands at goldmac, none urgent: DeskBot's Discord bot token, which must exist on only one Mac, and a handful of other secrets to re-enter.\nThe next decision for the later stages: the daily audit, the 8 AM reliability report and DemoBot's loop each run Claude on a timer on redmac.\nMay those three timers run on goldmac the same way once their agents move?";

function store() {
  const m = new Map();
  let t = Date.parse("2026-12-08T16:57:44-07:00");
  const k = new KeptUnheard({ get: (key, d) => (m.has(key) ? m.get(key) : d), set: (key, v) => m.set(key, v) }, () => t);
  k.expect(SID, TURN, t);
  t += 8000;
  for (const [i, s] of SENTS.entries()) k.sentence(SID, TURN, i, s);
  k.update(SID, TURN, { ended: true });
  return k;
}
// readFrom's replay items for the bubble: the turn is the bubble's own (none) or the kept entry's.
const replayItems = (turn) =>
  SENTS.map((text, i) => ({ text, meta: { force: true, replay: { start: i }, ...(turn ? { turn_id: turn, index: i } : {}) } }));
// keptToOffer's decision for an owed entry (the conditions that fired at 4:58:03.945).
const offers = (e, queued) => e.owed && e.ended && hasUnheard(e) && !replayHas(queued, e.turn);

test("the untagged history bubble resolves to the owed answer's turn", () => {
  const k = store();
  assert.equal(turnForBubble(k.list(SID), BUBBLE), TURN);
});

test("a reply that only shares a sentence or two is not taken for it", () => {
  const k = store();
  assert.equal(turnForBubble(k.list(SID), "Here's what changed while you were in your appointment. Nothing else to report."), null);
  assert.equal(turnForBubble(k.list(SID), ""), null);
  assert.equal(turnForBubble([{ turn: "x", texts: ["Done."] }], "Done. All of it."), null); // the entry is a small part of the bubble
});

test("Dec 8, 4:58:03: the scrub's replay keeps the owed answer from being queued behind it", () => {
  const k = store();
  const e = k.get(SID, TURN);
  // The old code: the replay carried no turn, so the answer was offered (kept-offered sentences 11).
  assert.equal(offers(e, replayItems(null)), true);
  // Now: the replay carries the kept turn, and nothing is offered while it plays.
  const turn = turnForBubble(k.list(SID), BUBBLE);
  assert.equal(offers(e, replayItems(turn)), false);
});

test("the replay heard to its end closes the owed answer, so nothing plays it after (4:59:05)", () => {
  const k = store();
  const turn = turnForBubble(k.list(SID), BUBBLE);
  // keptSentenceHeard: each replay sentence heard to its end, by the turn and index it carries.
  for (const it of replayItems(turn)) k.heardIndex(SID, it.meta.turn_id, it.meta.index);
  const e = k.get(SID, TURN);
  assert.equal(heardAll(e), true);
  assert.equal(offers(e, []), false);
});

test("a replay of some other turn does not hold this one back", () => {
  assert.equal(replayHas(replayItems("1796771390069"), TURN), false);
  assert.equal(replayHas([{ text: "x", meta: { turn_id: TURN, index: 0 } }], TURN), false); // a live clip, not a replay
  assert.equal(replayHas([null, undefined], TURN), false);
});
