// loopfollow_1207.test.mjs: his answer to one loop never settles the same agent's next loop
// (Lightning round analysis, Dec 7, 2026, recommendation 2). Five times on the night of Dec 6 to 7
// he answered a loop, the round put him on that agent's next loop (rapidLoopHere, no switch), its
// question began, and 6 to 15 s later the round took him to another agent mid-question; four of
// those questions were read to him again later.
//
// Cause: the delivery of his answer to the first loop (onDelivered -> rapidAnswered) came 0.3 to
// 4 s after the follow move had already armed a fresh visit for the next loop in the same session.
// rapidAnswered only checked the session, so it stamped answeredAt on the NEW visit, decide() saw
// that stop as answered, and once its question ended ("settling") it moved him on: rapid-leave
// why "answered", 6.6 s after the question began.
//
// Fixture from the phone's client.log, OperatorLab 56e90419, 11:32 PM Dec 6 (ids and times only):
//   23:31:15.6  rapid visit for OperatorLab L-149
//   23:32:21.405 his hold let go (the bubble's time), 21.908 rapid-sent, 22.016 send posted
//   23:32:22.278 rapid-moved same: true, loop-arrival L-157 follow: true (a fresh visit)
//   23:32:22.600 send-delivered, rapid-answered (on the L-157 visit: the fault)
//   23:32:26.314 settling, 23:32:28.835 rapid-moved to fitbot, rapid-leave why "answered"
// The same sequence at 11:37:20 PM (sketch2cnc L-64 -> L-65), 11:44:35 PM (PromoBot L-18 ->
// L-19), 12:06:53 AM (1999_CORE L-5 -> L-8) and 12:08:05 AM (ZestFX L-8 -> L-15).
//
// The test runs the real rapidAnswered from app.js (extracted, with its few helpers stubbed) and
// the real decide() and visitAfterSwitch() from rapidfire.js. It fails on the code before the fix.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { decide, visitAfterSwitch, visitedAdd, leaveWhy } from "../rapidfire.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const app = readFileSync(join(root, "app.js"), "utf8");

/** app.js rapidAnswered, bound to a stub page: { fn, logs, state }. */
function rapidAnsweredOn(state) {
  const start = app.indexOf("function rapidAnswered(it) {");
  assert.ok(start > 0, "app.js has rapidAnswered");
  const end = app.indexOf("\n}\n", start);
  const src = app.slice(start, end + 2);
  const logs = [];
  const done = [];
  const make = new Function("state", "rapidMarkDone", "rapidVisitedAdd", "rapidQueue", "clog", `${src}\nreturn rapidAnswered;`);
  const fn = make(state, (sid) => done.push(sid), visitedAdd, () => state.rapid.queue || [], (ev, f) => logs.push([ev, f]));
  return { fn, logs, done };
}

/** The visit rapidLoopHere arms for the agent's next loop, built from app.js's own line. */
function followVisit(sid, at, loop) {
  const start = app.indexOf("async function rapidLoopHere(");
  const line = app.slice(start).split("\n").find((l) => l.includes("r.visit = {"));
  assert.ok(/inPlace: true/.test(line), "rapidLoopHere marks its visit as armed in place");
  return { ...visitAfterSwitch(sid, "rapid", at), inPlace: true, kind: "loop", asks: true, loop };
}

const SID = "56e90419-0000-ca48-2430-2e7c823bac77";
const HB = "f09d1aeb-0000-c1ce-2ca7-8592668cfe34";
const T = {
  visit149: 1796625075600, // 23:31:15.6
  said: 1796625141405, // 23:32:21.405, his hold let go: the bubble's time (the message's created)
  committed: 1796625141908, // 23:32:21.908 rapid-sent
  posted: 1796625142016, // 23:32:22.016 send (sendText's sentAt)
  follow: 1796625142278, // 23:32:22.278 rapid-moved same: true, L-157
  delivered: 1796625142600, // 23:32:22.600 send-delivered
  settled: 1796625148835, // 23:32:28.835 the moment the old code moved him on
};
const facts = (visit, extra = {}) => ({ on: true, visible: true, here: true, queue: [{ sid: HB, kind: "loop" }], visit, settled: true, playing: null, now: T.settled, ...extra });

function round() {
  const visit = { ...visitAfterSwitch(SID, "rapid", T.visit149), kind: "loop", asks: true, loop: { id: "L-149" } };
  return { activeId: SID, rapid: { on: true, visit, skipped: [], visited: [], queue: [{ sid: HB }] } };
}

test("11:32 PM: his answer to L-149, delivered after the follow move, does not settle L-157", () => {
  const state = round();
  const { fn, logs } = rapidAnsweredOn(state);
  // His send on L-149 is committed (rapidCommitted), then the round arms that agent's next loop
  // here: a fresh visit, as rapidLoopHere makes it.
  state.rapid.visit.sentAt = T.committed;
  state.rapid.visit = followVisit(SID, T.follow, { id: "L-157" });
  // Its delivery: the L-149 message (said at 21.405, posted at 22.016) reaches OperatorLab.
  fn({ sid: SID, created: T.said, sentAt: T.posted });
  assert.equal(state.rapid.visit.answeredAt, 0, "the L-157 stop is not answered by the L-149 message");
  assert.ok(!logs.some(([ev]) => ev === "rapid-answered"), "no rapid-answered for the L-157 visit");
  assert.ok(logs.some(([ev]) => ev === "rapid-answered-earlier"), "the skipped delivery is logged");
  // Its question ended and the stop settled: he stays until he answers or skips it.
  assert.deepEqual(decide(facts(state.rapid.visit)), { act: "stay", why: "waiting-answer" });
});

test("then his own answer to L-157 settles it, and the round goes on as before", () => {
  const state = round();
  const { fn, logs } = rapidAnsweredOn(state);
  state.rapid.visit = followVisit(SID, T.follow, { id: "L-157" });
  fn({ sid: SID, created: T.said, sentAt: T.posted }); // the L-149 answer: not this stop's
  const at = T.follow + 9000;
  fn({ sid: SID, created: at, sentAt: at + 100 }); // his answer to L-157
  assert.ok(state.rapid.visit.answeredAt > 0);
  assert.ok(logs.some(([ev]) => ev === "rapid-answered"));
  assert.deepEqual(decide(facts(state.rapid.visit, { now: at + 6000 })), { act: "move", to: HB });
  assert.equal(leaveWhy({ visit: state.rapid.visit }), "answered");
});

test("unchanged: a message made at the stop he is on still settles it when delivered", () => {
  const state = round();
  const { fn } = rapidAnsweredOn(state);
  fn({ sid: SID, created: T.said, sentAt: T.posted }); // no follow: the L-149 visit is still his
  assert.ok(state.rapid.visit.answeredAt > 0);
  assert.equal(decide(facts(state.rapid.visit)).act, "move");
  // A delivery with no times at all (an old record) counts, as before.
  const s2 = round();
  rapidAnsweredOn(s2).fn({ sid: SID });
  assert.ok(s2.rapid.visit.answeredAt > 0);
  // A visit made by a switch (not armed in place) is judged as before, by the session: a
  // "Hey <agent>, ..." message made just before its wake switch still counts there.
  const s3 = round();
  s3.rapid.visit = { ...visitAfterSwitch(SID, "manual", T.follow) };
  rapidAnsweredOn(s3).fn({ sid: SID, created: T.said, sentAt: T.posted });
  assert.ok(s3.rapid.visit.answeredAt > 0);
});

test("the old rule would have settled L-157: the guard is what holds him", () => {
  // The same delivery, judged by the session alone (the code before Dec 7): answered.
  const visit = { ...visitAfterSwitch(SID, "rapid", T.follow), kind: "loop", asks: true };
  const old = { ...visit, answeredAt: T.delivered };
  assert.deepEqual(decide(facts(old)), { act: "move", to: HB });
  assert.equal(leaveWhy({ visit: old }), "answered");
});
