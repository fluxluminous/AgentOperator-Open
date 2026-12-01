import assert from "node:assert/strict";
import { pickUnheard, unheardAutoplay, DwellTracker } from "../unheard.js";
import { setRoutineUnheard } from "../routine.js";

const now = 1_000_000;
const t = (id, ago, o = {}) => ({ turn_id: id, sentences: 2, heard: 0, muted: false, ended: true, ts: now - ago, ...o });
// A night old reply is still found; heard, muted, say- and announced ones are not.
const rec = [t("a", 8 * 3600), t("b", 100, { heard: 1 }), t("c", 100, { muted: true }), t("say-1", 50), t("d", 40), t("e", 3 * 86400)];
assert.deepEqual(pickUnheard(rec, { now, announced: new Set(["d"]) }).map((x) => x.turn_id), ["a"]);
assert.deepEqual(pickUnheard(rec, { now }).map((x) => x.turn_id), ["a", "d"]);
// Replies at or before readUpTo were read.
assert.deepEqual(pickUnheard(rec, { now, readUpTo: now - 3600 }).map((x) => x.turn_id), ["d"]);
// A no-op reply to a turn the owner did not start (routine, another agent) is never unheard, nor one
// in a run of identical twins; a real one is; a voice follow-up (a job the owner asked for by voice
// reporting back) still is; no origin (old bridge) is the owner's. Override off: no quiet one is.
const REAL = ["Reminder: send the trail report to the print shop today."];
const TWIN = ["No new overdue books since noon."];
const rq = [t("r1", 60, { origin: "routine", texts: ["silent"] }), t("g1", 50, { origin: "agent", texts: ["."] }), t("v1", 40, { origin: "routine", voice: true }),
  t("h1", 30, { origin: "him" }), t("o1", 20), t("r2", 25, { origin: "routine", texts: REAL }), t("g2", 22, { origin: "agent", texts: REAL }),
  t("w1", 70, { origin: "routine", texts: TWIN }), t("w2", 65, { origin: "routine", texts: TWIN })];
assert.deepEqual(pickUnheard(rq, { now }).map((x) => x.turn_id), ["v1", "h1", "o1", "r2", "g2"]);
setRoutineUnheard(false);
assert.deepEqual(pickUnheard(rq, { now }).map((x) => x.turn_id), ["v1", "h1", "o1"]);
setRoutineUnheard(true);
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
console.log("unheard ok");
