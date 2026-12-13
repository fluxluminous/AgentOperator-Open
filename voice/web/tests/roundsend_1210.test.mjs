// Dec 10, 2026: in a Lightning round his answer finishes in the background; the move never waits for it.
// Casey's words: [the owner's words, omitted]
//
//
// 
// Measured that day (client.log, 72 round answers): the move came a median 0.57 s after the button came
// up (0.5 s of it his own hold-back window), 90th percentile 1.3 s, worst 2.1 s; the extra wait was the
// hold's own detector segment still open after the release (33 answers) or the mic coming back after
// typing (micStarting), counted as a new talk. Delivery itself: median 2.0 s, 90th percentile 6.7 s.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRoundSends, STUCK_MS, STORE_KEY, backLine, answerGoes } from "../roundsend.js";
import { decide, newTalkSeg } from "../rapidfire.js";
import { createLiveRound, liveItems } from "../liveround.js";
import { createAfterthought, decide as afterthoughtDecide } from "../afterthought.js";

const here = dirname(fileURLToPath(import.meta.url));
const src = (f) => readFileSync(join(here, "..", f), "utf8");
const T = Date.parse("2026-12-10T14:32:43");

const clock = (t0 = T) => {
  let t = t0;
  return { now: () => t, tick: (ms) => (t += ms) };
};
const memStore = () => {
  const m = new Map();
  return { get: (k, d) => (m.has(k) ? JSON.parse(m.get(k)) : d), set: (k, v) => m.set(k, JSON.stringify(v)), raw: m };
};
const facts = (over = {}) => ({ on: true, visible: true, here: true, activeId: "surveyor", visit: { sid: "surveyor", by: "rapid", sentAt: T }, queue: [{ sid: "coinbot", kind: "loop" }], ...over });

test("the hold's own detector segment, open after his release, is not a new talk; a fresh one is", () => {
  assert.equal(newTalkSeg({ ended: false, overlappedHold: true }), false, "the hold's own audio, still open for its pause");
  assert.equal(newTalkSeg({ ended: false }), true, "speech after the release: a new talk");
  assert.equal(newTalkSeg({ ended: true }), false);
  assert.equal(newTalkSeg(null), false);
});

test("the move happens at his commit, with the transcription and the send still pending", () => {
  const c = clock();
  const sends = createRoundSends({ now: c.now });
  sends.commit({ uid: "u1", sid: "surveyor", live: { n: 2, loop: "L-254" }, how: "release" });
  // The words are not in, the bridge has nothing, the hold's detector segment is still open.
  const pressing = Boolean(newTalkSeg({ ended: false, overlappedHold: true }));
  const d = decide(facts({ committed: true, pressing, talking: true, sending: true, playing: { kind: "line" } }));
  assert.deepEqual(d, { act: "move", to: "coinbot" });
  assert.equal(sends.unsettled(), 1, "still on its way: the round counts it (no 'complete' meanwhile)");
  // Only a new press holds a committed send.
  assert.equal(decide(facts({ committed: true, pressing: true })).act, "stay");
  // Wiring: the page no longer counts the hold's segment or the mic coming back after typing as a press.
  const app = src("app.js");
  const pressLine = app.split("\n").find((l) => l.trim().startsWith("pressing: Boolean(talkOpen()"));
  assert.ok(pressLine.includes("rapidNewTalkSeg(state.seg)") && !pressLine.includes("micStarting"), pressLine);
});

test("his live answer is counted answered at the bridge only when the bridge accepts it, once", () => {
  const c = clock();
  const logs = [];
  const sends = createRoundSends({ now: c.now, clog: (ev, f) => logs.push(ev) });
  sends.commit({ uid: "u1", sid: "surveyor", how: "release" });
  assert.equal(sends.liveLater("surveyor", { n: 2, loop: "L-254" }), true, "deferred: the page does not post answered now");
  assert.equal(sends.liveLater("coinbot", { n: 1 }), false, "no answer of his on its way there: marked now, as before");
  c.tick(700);
  assert.deepEqual(sends.accepted({ id: "u1", sid: "surveyor", created: T }), { sid: "surveyor", n: 2, loop: "L-254" });
  assert.equal(sends.accepted({ id: "u1", sid: "surveyor", created: T }), null, "once");
  assert.equal(sends.unsettled(), 0);
  assert.ok(logs.includes("round-send-live-later") && logs.includes("round-send-accepted"));
  const app = src("app.js");
  assert.match(app, /onLiveAnswer: \(sid, a, words\) => roundSends\.liveLater\(sid, \{ n: a\.n, loop: a\.id \|\| "" \}\) \|\| liveRound\.answered\(/);
  assert.match(app, /const took = roundSends\.accepted\(it\);\n\s+if \(took\) liveRound\.answered\(took\.sid, took\.n/);
});

test("a typed Send is bound to its delivery by session and time", () => {
  const c = clock();
  const sends = createRoundSends({ now: c.now });
  sends.commit({ sid: "surveyor", how: "typed" });
  sends.liveLater("surveyor", { n: 4 });
  assert.equal(sends.accepted({ id: "m9", sid: "coinbot", created: T }), null, "another agent's message");
  assert.deepEqual(sends.accepted({ id: "m9", sid: "surveyor", created: T + 40 }), { sid: "surveyor", n: 4, loop: "" });
});

test("an empty transcription is not an answer: the stop he left comes back unanswered", async () => {
  const c = clock();
  const sends = createRoundSends({ now: c.now });
  sends.commit({ uid: "u2", sid: "coinbot", live: { n: 3, loop: "L-87" }, how: "release" });
  assert.equal(sends.outcome("u2", "sent"), null, "words in: it goes on");
  sends.commit({ uid: "u3", sid: "surveyor", live: { n: 5, loop: "L-210" }, how: "release" });
  const back = sends.outcome("u3", "empty");
  assert.equal(back?.sid, "surveyor");
  assert.equal(back?.why, "empty");
  assert.deepEqual(back?.live, { n: 5, loop: "L-210" });
  assert.equal(sends.unsettled("surveyor"), 0, "nothing of his on its way there: never counted answered");
  assert.ok(!answerGoes("ignored-noise") && !answerGoes("cancelled") && !answerGoes("wake") && answerGoes("sent"));
  // The live round: the opening he left (used when he landed there) is a ready stop again.
  const calls = [];
  const view = { ok: true, on: true, round: { id: "r1" }, ready_s: 75, agents: [{ session_id: "surveyor", agent: "The Surveyor", status: "used", n: 5, opening: "Ship the fix tonight?", round: "r1", loop: "L-210" }] };
  const fetcher = async (path, opts = {}) => (calls.push(path), { ok: true, status: 200, json: async () => view });
  const L = createLiveRound({ fetcher, now: c.now });
  await L.sync(true);
  assert.equal(L.agents().surveyor.status, "used");
  assert.equal(L.back("surveyor", 4), false, "another opening: nothing");
  assert.equal(L.back("surveyor", back.live.n), true);
  assert.equal(L.agents().surveyor.status, "ready");
  c.tick(5000);
  await L.sync(true); // the bridge still says used (it never had his answer): kept ready here
  assert.equal(L.agents().surveyor.status, "ready");
  assert.ok(!calls.includes("api/round/answered"), "the bridge is never told it was answered");
  const items = liveItems([{ sid: "surveyor", ref: "Surveyor@redmac/L-210", id: "L-210", agent: "The Surveyor" }], L.agents(), { here: "coinbot", rid: "r1" });
  assert.equal(items.length, 1, "a stop again in the round");
  L.landed("surveyor", 5, "t1");
  assert.equal(L.agents().surveyor.status, "used", "brought to it again: used again");
  // Wiring: every transcript outcome goes through roundSends.outcome; a back restores the stop.
  const app = src("app.js");
  assert.match(app, /const back = roundSends\.outcome\(uid, /);
  assert.match(app, /const live = e\.live \? liveRound\.back\(e\.sid, e\.live\.n\) : false;/);
});

test("a delivery that fails for good brings the stop back, and his next accepted message there counts it", () => {
  const c = clock();
  const sends = createRoundSends({ now: c.now });
  sends.commit({ uid: "u4", sid: "coinbot", how: "release" });
  sends.liveLater("coinbot", { n: 2, loop: "L-87" });
  const back = sends.failed({ id: "u4", sid: "coinbot", created: T });
  assert.equal(back.why, "failed");
  assert.deepEqual(back.liveLater, { n: 2, loop: "L-87" });
  c.tick(20000);
  // He put the words back and sent them again from the failed stop: accepted, the opening is answered.
  assert.deepEqual(sends.accepted({ id: "m5", sid: "coinbot", created: c.now() }), { sid: "coinbot", n: 2, loop: "L-87" });
  assert.equal(sends.accepted({ id: "m6", sid: "coinbot", created: c.now() }), null);
  const app = src("app.js");
  assert.match(app, /const backFailed = roundSends\.failed\(it\);/);
});

test("not accepted 60 s after the commit: circled back once, with the plain line; accepted later, it is gone", () => {
  const c = clock();
  const sends = createRoundSends({ now: c.now });
  sends.commit({ uid: "u7", sid: "tideos", how: "release" });
  sends.outcome("u7", "sent");
  // Dec 10, 4:35 PM: only after at least three failed attempts (sendretries_1210.test.mjs).
  for (let i = 0; i < 3; i++) sends.attempted({ id: "u7", sid: "tideos" }, { failed: true });
  c.tick(STUCK_MS - 1);
  assert.deepEqual(sends.due(), []);
  c.tick(1);
  const due = sends.due();
  assert.equal(due.length, 1);
  assert.equal(due[0].sid, "tideos");
  assert.equal(sends.stuck("tideos"), true);
  assert.deepEqual(sends.due(), [], "once");
  assert.equal(backLine("TideOS"), "Your answer to TideOS did not go through.");
  sends.accepted({ id: "u7", sid: "tideos", created: T });
  assert.equal(sends.stuck("tideos"), false, "through at last: the round's circle back is dropped (rapidFailedNow)");
  // A record whose delivery is already settled is dropped, never circled back.
  sends.commit({ uid: "u8", sid: "tideos", how: "release" });
  c.tick(STUCK_MS);
  assert.deepEqual(sends.due({ alive: () => false }), []);
  assert.equal(sends.unsettled(), 0);
  const app = src("app.js");
  assert.match(app, /for \(const e of roundSends\.due\(\{ alive: roundSendAlive, restarting: bridgeRestarting\(\) \}\)\) roundSendCircle\(e\);/);
  assert.match(app, /\|\| roundSends\.stuck\(sid\);/);
});

test("the record survives a reload: the live mark and the circle back still happen", () => {
  const c = clock();
  const store = memStore();
  const a = createRoundSends({ now: c.now, store });
  a.commit({ uid: "u9", sid: "surveyor", how: "release" });
  a.outcome("u9", "sent");
  a.liveLater("surveyor", { n: 6, loop: "L-247" });
  for (let i = 0; i < 3; i++) a.attempted({ id: "u9", sid: "surveyor" }, { failed: true }); // kept across the reload too
  assert.ok(store.raw.has(STORE_KEY));
  c.tick(3000);
  const b = createRoundSends({ now: c.now, store }); // the page reloaded
  assert.equal(b.restore(), 1);
  assert.equal(b.unsettled("surveyor"), 1);
  c.tick(STUCK_MS);
  assert.equal(b.due().length, 1, "still not through after the reload: circled back");
  assert.deepEqual(b.accepted({ id: "u9", sid: "surveyor", created: T }), { sid: "surveyor", n: 6, loop: "L-247" });
  const c2 = createRoundSends({ now: c.now, store });
  assert.equal(c2.restore(), 0, "accepted: nothing left after another reload");
});

test("the afterthought window still measures from the move, which is now at the commit", () => {
  const at = T; // his commit, and the move (no wait for the detector segment)
  const d = decide(facts({ committed: true, pressing: newTalkSeg({ ended: false, overlappedHold: true }) }));
  assert.equal(d.act, "move");
  const a = createAfterthought();
  a.moved({ from: "surveyor", to: d.to, at, sentAt: at });
  a.spoke("coinbot", at + 130);
  assert.deepEqual(afterthoughtDecide(a.last, { startAt: at + 600, startSid: "coinbot", activeId: "coinbot" }), { to: "surveyor", why: "window", ms: 600, spoke: 470 });
  assert.equal(afterthoughtDecide(a.last, { startAt: at + 1200, startSid: "coinbot", activeId: "coinbot" }), null, "past one second into the new agent: his words are for it");
  // The page routes an afterthought before any commit, so it never commits at the new agent.
  const app = src("app.js");
  assert.ok(app.indexOf("const after = !to && !dict && !intoField && uid ? afterthoughtRoute(") < app.indexOf('(roundSendCommit(sid0, uid, "release"), roundCommitted('));
});
