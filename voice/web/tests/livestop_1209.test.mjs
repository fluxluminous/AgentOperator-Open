// A live Lightning round stop, Dec 9, 2026, from the logged event order (phone build 4a87ee38e7,
// SproutBot 867ec1ca, round 54ee0783; client.log around 7:48 PM).
//   7:48:34.3 rapid-moved to SproutBot (kind loop); name announced
//   7:48:35.0 arrival-plan route round, say ["reply","line"], turns ["ext-7fed250182"] (its 6:54 PM
//             reply: the opening it gave the round before, "[quiet]" and a question, lifted to a reply)
//   7:48:35.8 that reply spoken (112 chars), then 7:48:42.5 the new opening (133 chars): heard twice
//   7:48:37.1 reply-kind ext-c169d3c677 "[quiet] Opening ready." kind ack, declared null (one line)
//   7:48:48.6 that line spoken too, and shown as a reply bubble
//   7:49 he answered; SproutBot said "Got it, two weeks out." and kept working; the round stayed.
// Casey: "Session repeated itself twice over voice, but it is not shown twice in text" and [the owner's words, omitted]
// 
// Namespace imports, so a function missing on old code fails its own test only.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as LR from "../liveround.js";
import * as RK from "../replykind.js";
import { planArrival } from "../arrival.js";
import { decide, roundComplete, COMMIT_MS } from "../rapidfire.js";

const here = dirname(fileURLToPath(import.meta.url));
const src = (f) => readFileSync(join(here, "..", f), "utf8");
const NOW = 1796870914300; // 7:48:34.3 PM, the move to SproutBot

const OLD = "SproutBot here. First coaching hour: still Thursday at 4 over the voice app, or push to Tuesday the 15th at 4 since you're sick?";
const NEW = "SproutBot here. First coaching hour: tomorrow, Thursday at 4 over the voice app, or push to Tuesday the 15th at 4 since you're sick?";
const STOP = { sid: "867ec1ca", kind: "loop", loop: { live: true, ref: "sproutbot@goldmac/L-1", id: "L-1", n: 1 }, text: NEW };

test("fault 1: the arrival at a live stop never says the agent's older reply with the opening's words first", () => {
  // The plan the old path used: the older unheard reply in full, then the stop's line.
  const brief = { turns: [{ turn_id: "ext-7fed250182", texts: [OLD], t0: 1796867660, needs: true }], count: 1 };
  const plan = planArrival({ sid: STOP.sid, route: "round", brief, roundItem: { kind: "loop", text: NEW } });
  assert.deepEqual(plan.say.map((x) => x.kind), ["reply", "line"]); // as logged: said ["reply","line"]
  assert.equal(typeof LR.liveArrival, "function");
  // Since Dec 10 (roundunheard_1210.test.mjs) the unheard replies since his message play before the
  // opening, but this one says what the opening says: covered by it, the opening said once.
  const a = LR.liveArrival(STOP, plan.say, { opening: NEW });
  assert.deepEqual(a.say, ["opening"]); // spoken once per landing
  assert.deepEqual(a.same, ["ext-7fed250182"]); // covered by the opening, kept from the unheard catch-up
  assert.equal(LR.liveArrival({ ...STOP, loop: { ...STOP.loop, live: false } }, plan.say), null); // other stops as before
  assert.equal(LR.liveArrival({ sid: "x", kind: "reply" }, plan.say), null);
  // Wired before the plan that reads replies, at the round's arrival.
  const app = src("app.js");
  const fn = app.slice(app.indexOf("async function rapidArrivePlanned("), app.indexOf("async function rapidSayQuestion("));
  assert.ok(fn.indexOf("liveArrival(c,") > 0 && fn.indexOf("liveArrival(c,") < fn.indexOf("roundItem: line ?"));
  assert.match(fn, /liveStopPlan\(livePlan, la\)/);
});

test("fault 2: the prepare acknowledgement is quiet in every form, whatever the bridge said", () => {
  assert.equal(typeof RK.prepareAck, "function");
  for (const t of ["[quiet] Opening ready.", "[quiet]\nOpening ready.", "Opening ready.", "[quiet] Nothing for him.", "[quiet]\nNothing for him.", "[quiet] Opening not kept."]) {
    assert.ok(RK.prepareAck([t]), t);
    assert.deepEqual([RK.replyKind({ texts: [t] }).kind, RK.replyKind({ texts: [t] }).why], ["quiet", "prepare"], t);
  }
  // As logged it was kind ack, declared null: an acknowledgement that answers his message is spoken.
  assert.equal(RK.replyKind({ texts: ["[quiet] Opening ready."], declared: null }).kind, "quiet");
  for (const t of ["Opening ready. Should I also move the invite?", NEW, "Got it, two weeks out."]) assert.ok(!RK.prepareAck([t]), t);
  // The page never speaks one, on any sentence path (rapidAckSentence serves all three).
  const app = src("app.js");
  const fn = app.slice(app.indexOf("function rapidAckSentence("), app.indexOf("function rapidAckHeld("));
  assert.match(fn, /prepareAck\(\[ev\.text\]\)/);
  assert.equal((app.match(/rapidAckSentence\(/g) || []).length >= 4, true);
});

const READY = [{ sid: "aa49a2fb" }, { sid: "09da4c22" }, { sid: "411cdfab" }, { sid: "b98b29a6" }]; // round-live-first after the landing
const base = { on: true, visible: true, here: true, activeId: STOP.sid, settled: false, queue: READY };
const visit = { sid: STOP.sid, by: "rapid", at: NOW, sentAt: NOW + 72000, loop: STOP.loop };

test("move at once: his send at a live stop takes him to the next ready opening (0 ms after the send)", () => {
  const sent = NOW + 72000; // he sent "Let's defer by two weeks."
  // The very instant of the send: words still on their way, the agent not yet answered, nothing settled.
  const f = { ...base, now: sent, visit, committed: true, sending: true, liveStop: true, liveDone: false, loopWait: true };
  assert.deepEqual(decide(f), { act: "move", to: "aa49a2fb" });
  // The agent's "Got it, two weeks out." playing does not hold him either (his send already stopped it).
  assert.deepEqual(decide({ ...f, playing: { kind: "reply" }, sending: false }), { act: "move", to: "aa49a2fb" });
  // A new press (he holds to talk again) keeps him: that is how he stays to talk.
  assert.deepEqual(decide({ ...f, pressing: true }), { act: "stay", why: "talking" });
  // Nobody else ready: he stays where he is (waiting is fine only then).
  assert.deepEqual(decide({ ...f, queue: [] }), { act: "stay", why: "empty" });
  assert.deepEqual(decide({ ...f, queue: [{ sid: STOP.sid }] }), { act: "stay", why: "empty" });
  // He stayed (nobody was ready) and the commit window passed: the next opening ready moves him with no settle wait.
  const later = { ...base, now: sent + COMMIT_MS + 1, visit: { ...visit, answeredAt: sent + 900 }, committed: false, liveStop: true, liveDone: false };
  assert.deepEqual(decide(later), { act: "move", to: "aa49a2fb" });
  // Still not "complete" while he is talking there with nobody else ready.
  assert.equal(roundComplete({ ...later, queue: [] }, true), false);
});

test("his answer's reply: an acknowledgement never becomes a stop, a question back does", () => {
  // The move leaves the reply to that session (rapidLeaving has no live exception any more).
  const app = src("app.js");
  const fn = app.slice(app.indexOf("function rapidLeaving("), app.indexOf("function rapidAwaitFirst("));
  assert.ok(!/liveStopDone/.test(fn));
  // "Got it, two weeks out.": an acknowledgement, never a stop or counted (roundAck), never spoken in the round.
  assert.equal(RK.roundAck({ texts: ["Got it, two weeks out."] }).ack, true);
  assert.notEqual(RK.replyKind({ texts: ["Got it, two weeks out."] }).kind, "needs");
  // A reply that asks him back needs him: a stop on a later pass (its opening was used; the reply is not it).
  const back = "Moved two weeks out, to Thursday the 24th at 4. Should I move the calendar invite too?";
  assert.equal(RK.replyKind({ texts: [back] }).kind, "needs");
  const agents = { [STOP.sid]: { status: "used", opening: NEW, n: 1, usedAt: NOW } };
  const q = [{ sid: STOP.sid, kind: "reply", texts: [back], at: NOW + 80000 }, { sid: STOP.sid, kind: "reply", texts: [NEW], at: NOW }];
  const out = LR.liveOwn(q, new Set(), agents);
  assert.deepEqual(out.queue.map((c) => c.texts[0]), [back]); // the opening itself never comes back; the question does
});
