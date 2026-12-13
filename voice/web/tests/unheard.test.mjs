import assert from "node:assert/strict";
import { pickUnheard, unheardAutoplay, DwellTracker, leaveCutForNewer, fromStart } from "../unheard.js";
import { setRoutineUnheard } from "../routine.js";

const now = 1_000_000;
const t = (id, ago, o = {}) => ({ turn_id: id, sentences: 2, heard: 0, muted: false, ended: true, ts: now - ago, ...o });
// A night old reply is still found; heard, muted, say- and announced ones are not.
const rec = [t("a", 8 * 3600), t("b", 100, { heard: 1 }), t("c", 100, { muted: true }), t("say-1", 50), t("d", 40), t("e", 3 * 86400)];
assert.deepEqual(pickUnheard(rec, { now, announced: new Set(["d"]) }).map((x) => x.turn_id), ["a"]);
assert.deepEqual(pickUnheard(rec, { now }).map((x) => x.turn_id), ["a", "d"]);
// Replies at or before readUpTo were read.
assert.deepEqual(pickUnheard(rec, { now, readUpTo: now - 3600 }).map((x) => x.turn_id), ["d"]);
// A no-op reply to a turn he did not start (routine, another agent) is never unheard, nor one
// in a run of identical twins; a real one is; a voice follow-up (a job he asked for by voice
// reporting back) still is; no origin (old bridge) is his. Override off: no quiet one is.
const REAL = ["Reminder: call the CNC house about the fixtures today.", "They close at five.", "The order number is in the notes."]; // news-length: a short one is a guessed ack (acksilent.js)
const TWIN = ["No new FABCO orders since lunch."];
const rq = [t("r1", 60, { origin: "routine", texts: ["silent"] }), t("g1", 50, { origin: "agent", texts: ["."] }), t("v1", 40, { origin: "routine", voice: true }),
  t("h1", 30, { origin: "him" }), t("o1", 20), t("r2", 25, { origin: "routine", texts: REAL }), t("g2", 22, { origin: "agent", texts: REAL }),
  t("w1", 70, { origin: "routine", texts: TWIN }), t("w2", 65, { origin: "routine", texts: TWIN })];
assert.deepEqual(pickUnheard(rq, { now }).map((x) => x.turn_id), ["v1", "h1", "o1", "r2", "g2"]);
setRoutineUnheard(false);
assert.deepEqual(pickUnheard(rq, { now }).map((x) => x.turn_id), ["v1", "h1", "o1"]);
setRoutineUnheard(true);
// Acknowledgements (Dec 6, acksilent.js): a declared [ack] is never caught up; a guessed one only
// when its turn was not started by his own message (a short routine line counts as one).
const ak = [t("k1", 30, { declared: "ack", texts: ["Got it."] }), t("k2", 29, { origin: "him", texts: ["Yes, it is deployed."] }),
  t("k3", 28, { origin: "agent", texts: ["Done."] }), t("k4", 27, { texts: ["Noted."] }), t("k5", 26, { origin: "result", texts: ["Reminder: call the CNC house today."] }),
  t("k6", 25, { origin: "him", sentences: 1 }), t("k7", 24, { origin: "routine", voice: true, texts: ["Done."] })];
assert.deepEqual(pickUnheard(ak, { now }).map((x) => x.turn_id), ["k2", "k4", "k6", "k7"]);
// Autoplay on load: talk-back on + visible + not away speaks; anything else holds.
assert.equal(unheardAutoplay({ talkback: true, visible: true, away: false }), "speak");
assert.equal(unheardAutoplay({ talkback: false, visible: true, away: false }), "hold");
assert.equal(unheardAutoplay({ talkback: true, visible: false, away: false }), "hold");
assert.equal(unheardAutoplay({ talkback: true, visible: true, away: true }), "hold");

// Dwell: not read until 3 s in view in the foreground; background resets.
const d = new DwellTracker(3000);
assert.equal(d.tick([10], 0, true), 0);
assert.equal(d.tick([10], 2000, true), 0);
assert.equal(d.tick([10], 3100, false), 0); // went to the background
assert.equal(d.tick([10], 3200, true), 0);
assert.equal(d.tick([10, 20], 6300, true), 10);
assert.equal(d.tick([20], 6400, true), 10);
assert.equal(d.tick([20], 9500, true), 20);

// Back in a session (Casey, Dec 5): a cut reply (begun, not heard to the end) does not play or
// resume ahead of a newer one; two never begun play oldest first; a cut one alone plays (from its start).
{
  const R1 = { turn_id: "r1", at: 1000 };
  const R2 = { turn_id: "r2", at: 2000 };
  const R0 = { turn_id: "r0", at: 500 };
  const cut = (...ids) => (x) => ids.includes(x.turn_id);
  const ids = (r) => r.items.map((x) => x.turn_id);
  let r = leaveCutForNewer([R1, R2], cut("r1"));
  assert.deepEqual(ids(r), ["r2"], "cut R1 plus new R2: R2 plays");
  assert.deepEqual(r.left.map((x) => x.turn_id), ["r1"], "R1 is left (announced, outlined)");
  assert.deepEqual(ids(leaveCutForNewer([R1, R2], cut())), ["r1", "r2"], "two never begun: oldest first");
  assert.deepEqual(ids(leaveCutForNewer([R1], cut("r1"))), ["r1"], "cut R1 alone: kept (it plays, from its beginning: fromStart)");
  assert.deepEqual(ids(leaveCutForNewer([R0, R1, R2], cut("r1"))), ["r0", "r2"], "an older one never begun still plays");
  assert.deepEqual(ids(leaveCutForNewer([R2, R1], cut("r1"))), ["r2"], "by time, not by list order");
  assert.deepEqual(ids(leaveCutForNewer([{ turn_id: "a" }, { turn_id: "b" }], cut("a"))), ["b"], "no times: the list order");
  assert.deepEqual(ids(leaveCutForNewer([R1, R2], cut("r1", "r2"))), ["r2"], "two cut: the newer one resumes");
  assert.deepEqual(leaveCutForNewer(null).items, []);
}
// Casey, Dec 5, 10:45 PM: [the owner's words, omitted]
// A cut reply he comes back to plays from its first sentence, never from where it was cut.
{
  const cutRest = [, "It has three steps in it.", "The last step is the deploy."]; // set aside from sentence 1
  const whole = ["Here is the first part of the plan.", "It has three steps in it.", "The last step is the deploy."];
  assert.deepEqual(fromStart(cutRest, whole), whole, "cut R1 alone restarts from the beginning on return");
  assert.deepEqual(fromStart(cutRest, null, whole), whole, "the first copy that has its start");
  assert.equal(fromStart(cutRest, ["Only one."]), cutRest, "a shorter copy is not the same reply: kept as is");
  assert.equal(fromStart(cutRest), cutRest, "nothing else known: as it is");
  assert.deepEqual(fromStart(whole, whole), whole);
}
console.log("unheard ok");
