// A live Lightning round stop plays every unheard reply of the agent since his latest message there,
// oldest first, then the agent's opening (V-164). Casey, Dec 10, 2026, about 12:05 PM: [the owner's words, omitted]
//
//
// 
// Logged (client.log arrival-live-opening "left", receipts): 10:46:51 AM the agent left "Done. The
// calendar is signed in again ..." (10:41 AM); 11:07:40 AM it left "The weekly report is filed at ten
// fifty five ..."; 12:03:00 PM it left "Your garden watering plan is saved in the calendar at twelve oh one
// ..." (12:01:44 PM) and said only the Regina opening.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as LR from "../liveround.js";
import { planArrival } from "../arrival.js";

const here = dirname(fileURLToPath(import.meta.url));
const src = (f) => readFileSync(join(here, "..", f), "utf8");

const SID = "5cf21aea";
const SENT = 1796932860000; // his latest message to DemoBot, 12:01:00 PM (ms)
const STOP = { sid: SID, kind: "loop", loop: { live: true, ref: "demobot@redmac/lp-1", id: "lp-1", n: 15 } };
const OPENING = "The Regina booking is still waiting: \"No worries! Next week is pretty open for me.\" Should I book it?";
const turn = (id, t0s, texts, extra = {}) => ({ turn_id: id, t0: t0s, texts, needs: false, ...extra });

/** The live stop as app.js runs it: the arrival plan (route round), liveArrival, liveStopPlan. */
function stop(turns, { spoken = () => false, quiet = () => false, opening = OPENING } = {}) {
  const brief = { turns, count: turns.length };
  const plan = planArrival({ sid: SID, route: "round", brief, cut: SENT, sentAt: SENT, spoken });
  const la = LR.liveArrival(STOP, plan.say, { opening, quiet });
  const applied = LR.liveStopPlan(plan, la);
  return { plan, la, applied, said: [...applied.say.map((x) => x.turn), "opening"] };
}

test("one unheard reply after his message: it, then the opening", () => {
  const { said, la } = stop([turn("ext-0a9b25b32b", 1796932904, ["Your garden watering plan is saved in the calendar at twelve oh one, and the calendar shows it synced."])]);
  assert.deepEqual(said, ["ext-0a9b25b32b", "opening"]);
  assert.deepEqual(la.say, ["ext-0a9b25b32b", "opening"]);
});

test("three unheard after his message and one before: the one before is never played; oldest first", () => {
  const { said, plan } = stop([
    turn("c", 1796932990, ["Third, the newest."]),
    turn("before", 1796932800, ["From before his message, already history."]),
    turn("a", 1796932870, ["First, right after his message."]),
    turn("b", 1796932930, ["Second one in the middle."]),
  ]);
  assert.deepEqual(said, ["a", "b", "c", "opening"]);
  assert.equal(plan.log.before, 1);
});

test("one heard and two unheard: the heard one is skipped", () => {
  const spoken = (t, i) => t === "a" && i <= 1; // both sentences of a begun here before
  const { said } = stop([
    turn("a", 1796932870, ["Heard already.", "Both sentences."]),
    turn("b", 1796932930, ["Not heard yet."]),
    turn("c", 1796932990, ["Also not heard."]),
  ], { spoken });
  assert.deepEqual(said, ["b", "c", "opening"]);
});

test("a reply partly heard still plays (from its first sentence, the Dec 5 rule on arriving)", () => {
  const spoken = (t, i) => t === "a" && i === 0;
  const { applied } = stop([turn("a", 1796932870, ["Heard this one.", "Not this one."])], { spoken });
  assert.deepEqual(applied.say.map((x) => [x.turn, x.texts.length]), [["a", 2]]);
});

test("the opening the same words as the newest reply: said once", () => {
  const { said, la, applied } = stop([
    turn("a", 1796932870, ["Your watering plan is saved."]),
    turn("b", 1796932930, [OPENING]),
  ]);
  assert.deepEqual(said, ["a", "opening"]);
  assert.deepEqual(la.same, ["b"]);
  assert.ok(applied.onHeardToEnd.heard.includes("b")); // presented by the opening: no catch-up says it later
});

test("logged near-copies of the opening are said once (11:57 AM DemoBot, 12:00 PM CoinBot)", () => {
  assert.ok(LR.sameAsOpening(["Clara called.", "She asked whether you'll have eaten by 7, or want to join dinner, which is casual tacos and salad.", "Do you want dinner there?"],
    "Clara asked whether you'll have eaten by 7 tonight, or want to be included in dinner, which is casual tacos and salad. Do you want dinner there?"));
  assert.ok(LR.sameAsOpening(["It is noon, the time you set for the Colorado sales tax license sign-up.", "Are you at your computer and ready to start, about 15 minutes?"],
    "It is the time you set for the Colorado sales tax license sign-up, due Saturday. Can you sit at a Mac now for about 15 minutes so I can walk you through it?"));
  // A different message is never taken for the opening.
  assert.ok(!LR.sameAsOpening(["Your garden watering plan is saved in the calendar at twelve oh one."], OPENING));
  assert.ok(!LR.sameAsOpening(["Done.", "The calendar is signed in again, now under the published app.", "Syncing works."], OPENING));
});

test("quiet replies are skipped: the prepare reply, a [quiet] one, one the page knows is quiet or an ack", () => {
  const { said, la } = stop([
    turn("q1", 1796932870, ["[quiet] Opening ready."]),
    turn("q2", 1796932880, ["[quiet] Background note."]),
    turn("ack", 1796932890, ["Got it."]),
    turn("real", 1796932930, ["The draft is saved."]),
  ], { quiet: (t) => t === "ack" });
  assert.deepEqual(said, ["real", "opening"]);
  assert.deepEqual(la.quiet.sort(), ["ack", "q1", "q2"]);
});

test("nothing unheard: only the opening", () => {
  assert.deepEqual(stop([]).said, ["opening"]);
  const spoken = () => true;
  assert.deepEqual(stop([turn("a", 1796932870, ["Heard."])], { spoken }).said, ["opening"]);
});

test("wired: the live stop applies the plan (replies first), then the opening; a late copy of the opening is not said", () => {
  const app = src("app.js");
  const fn = app.slice(app.indexOf("async function rapidArrivePlanned("), app.indexOf("async function roundOwnWordsArrival("));
  const live = fn.slice(fn.indexOf("liveArrival(c,"), fn.indexOf("const plan = arrivalPlanFor(sid, route, { roundItem"));
  assert.ok(live.indexOf("applyArrival(sid, route, { plan })") > 0);
  assert.ok(live.indexOf("applyArrival(sid, route, { plan })") < live.indexOf("sayRoundOpening(sid,"));
  assert.ok(!/for \(const t of left\)/.test(live)); // no longer left unsaid
  const late = app.slice(app.indexOf("function arrivalLateLook("), app.indexOf("function arrivalPlanHeard("));
  assert.match(late, /liveSameAsOpening\(x\.texts, a\.opening\)/);
});
