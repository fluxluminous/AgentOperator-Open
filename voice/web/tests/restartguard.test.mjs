// restartguard.test.mjs: a reply playing now or heard to its end is never started again on its own
// (Casey, Dec 6, about 11:40 AM: [the owner's words, omitted]
// ).
// The sequences from his phone's client.log, Dec 6 (OperatorLab 56e90419):
//   11:21:53 headline of turn e9a00e34744f: 0 "Fair." 1 [the owner's words, omitted] 2 "Making new ones ..."
//   11:22:00 sentence 0 plays; 11:22:02 the final reply (3, 4, 5) is queued and the turn ends;
//   11:22:02.325 kept-offered (by send, 6 sentences) + held-replies-play: speak-dup-skipped 1..5,
//            but 0 (said, no longer queued) went through on fromStart, to the end of the queue;
//   11:22:21.9 answer-closed heard 6/6 as "Fair." starts; 11:22:22.9 playback-end.
//   node --test web/tests/restartguard.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { restartBlock } from "../restartguard.js";

const TURN = "e9a00e34744f";
const TEXTS = ["Fair.", "I steered them too soft.", "Making new ones that actually sound like lightning.",
  "Fair, and that was my mistake: I told the first agent to avoid zaps and thunder, so you got bells and sparkles.",
  "Four new ones are being made that read as lightning on first hearing.",
  "I'll put them in the same drafts folder when they're rendered."];

/** A tiny model of the page's dedupe (app.js speak): queued and spoken keys, the queue, and the guard. */
function page() {
  const spoken = new Set();
  const queued = new Set();
  const queue = []; // {turn, index}
  const said = [];
  const blocked = [];
  const speak = (meta, { guard = true } = {}) => {
    const key = `${meta.turn_id}:${meta.index}`;
    if (guard && !queued.has(key)) {
      const why = restartBlock(meta, { spoken: (t, i) => spoken.has(`${t}:${i}`), inQueue: (t, i) => queue.some((x) => x.turn === t && x.index > i), texts: TEXTS });
      if (why) return void blocked.push({ key, why });
    }
    if (queued.has(key) || (!meta.fromStart && spoken.has(key))) return;
    queued.add(key);
    queue.push({ turn: meta.turn_id, index: meta.index });
  };
  const playOne = () => {
    const it = queue[0];
    spoken.add(`${it.turn}:${it.index}`); // marked at its start (app.js onStart markSpoken)
    said.push(it.index);
    queue.shift();
    queued.delete(`${it.turn}:${it.index}`);
  };
  return { speak, playOne, said, blocked, queue, spoken };
}

function todaysSequence(guard) {
  const p = page();
  [0, 1, 2].forEach((index) => p.speak({ turn_id: TURN, index }, { guard }));
  p.playOne(); // 11:22:00 "Fair." said (with "To your latest:")
  [3, 4, 5].forEach((index) => p.speak({ turn_id: TURN, index }, { guard })); // the final reply streams in
  // 11:22:02.325 the safety net offers the owed answer from its first sentence (keptToOffer).
  TEXTS.forEach((_, index) => p.speak({ turn_id: TURN, index, fromStart: true, heldNeverHeard: true }, { guard }));
  while (p.queue.length) p.playOne();
  return p;
}

test("the 11:22 AM sequence on the old code says 'Fair.' again after the last sentence", () => {
  const p = todaysSequence(false);
  assert.deepEqual(p.said, [0, 1, 2, 3, 4, 5, 0], "the old rule: the said sentence 0 went to the end of the queue");
});

test("the 11:22 AM sequence: every sentence once, in order, and the restart is logged", () => {
  const p = todaysSequence(true);
  assert.deepEqual(p.said, [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(p.blocked, [{ key: `${TURN}:0`, why: "playing" }]);
});

test("a reply heard to its end is not started again by itself (10:08 and 10:53 cases, after the queue drained)", () => {
  const p = page();
  TEXTS.forEach((_, index) => p.speak({ turn_id: TURN, index }));
  while (p.queue.length) p.playOne();
  TEXTS.forEach((_, index) => p.speak({ turn_id: TURN, index, fromStart: true, earlier: true }));
  assert.equal(p.queue.length, 0);
  assert.equal(p.blocked.length, TEXTS.length);
  assert.ok(p.blocked.every((b) => b.why === "heard-to-end"));
});

test("a reply he heard part of and comes back to still plays from its first sentence (Dec 5, 10:45 PM)", () => {
  const p = page();
  [0, 1].forEach((index) => p.speak({ turn_id: TURN, index }));
  p.playOne();
  p.playOne(); // then he switched away: the rest never queued
  TEXTS.forEach((_, index) => p.speak({ turn_id: TURN, index, fromStart: true }));
  assert.deepEqual(p.queue.map((x) => x.index), [0, 1, 2, 3, 4, 5]);
  assert.equal(p.blocked.length, 0);
});

test("a from-the-start run under way is not restarted by a second offer (10:53:54 then 10:53:55)", () => {
  const p = page();
  TEXTS.forEach((_, index) => p.speak({ turn_id: TURN, index, fromStart: true }));
  p.playOne();
  p.playOne();
  TEXTS.forEach((_, index) => p.speak({ turn_id: TURN, index, fromStart: true, earlier: true }));
  while (p.queue.length) p.playOne();
  assert.deepEqual(p.said, [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(p.blocked.map((b) => b.why), ["playing", "playing"]);
});

test("an unheard reply on entering a session plays from its first sentence", () => {
  const p = page();
  TEXTS.forEach((_, index) => p.speak({ turn_id: TURN, index, fromStart: true }));
  assert.deepEqual(p.queue.map((x) => x.index), [0, 1, 2, 3, 4, 5]);
});

test("his own press is never stopped", () => {
  const spoken = () => true;
  const inQueue = () => true;
  assert.equal(restartBlock({ turn_id: TURN, index: 0, fromStart: true, force: true }, { spoken, inQueue, texts: TEXTS }), null);
  assert.equal(restartBlock({ turn_id: TURN, index: 0, fromStart: true, replay: true }, { spoken, inQueue, texts: TEXTS }), null);
  assert.equal(restartBlock({ turn_id: TURN, index: 0 }, { spoken, inQueue, texts: TEXTS }), null, "not fromStart: the usual dedupe decides");
  assert.equal(restartBlock({ turn_id: TURN, index: 0, fromStart: true, system: true }, { spoken, inQueue }), null);
});

test("unknown texts never block a reply that is not playing", () => {
  assert.equal(restartBlock({ turn_id: TURN, index: 0, fromStart: true }, { spoken: () => true, inQueue: () => false, texts: [] }), null);
});

// ---------- Dec 10, 8:30 to 8:33 AM, AntiChat b98b29a6, owed answer 2dc3fda2ed00 (4 sentences) ----------
// Casey, 8:32 AM: [the owner's words, omitted]
//   8:30:48 the Lightning round arrival (plan-round) says sentence 0, heard to its end; sentence 1 starts;
//   8:31:01 his press pauses it 11.8 s into sentence 1; 8:31:51 he plays another bubble (msg:114, 6
//   sentences), which drops the paused clip from the queue; 8:31:52 the 1 s safety net (keptToOffer)
//   offers the owed answer again from its first sentence, nothing of it queued now, so sentence 0
//   and sentence 1 were said again from the start at 8:32:22 (answer-closed heard 4/4 at 8:33:06).
const DEC10 = "2dc3fda2ed00";
const DEC10_TEXTS = ["The off-topic button is being built.", "It goes on the review card next to send.", "You can try it in a few minutes.", "Want it on the phone too?"];

/** The page of the Dec 10 morning: arrivalHeard (heard to its end in this visit) next to spokenKeys. */
function visitPage() {
  const spoken = new Set();
  const heardHere = new Set(); // app.js arrivalHeard: cleared at a switch
  const queued = new Set();
  const queue = [];
  const said = [];
  const blocked = [];
  const speak = (meta) => {
    const key = `${meta.turn_id}:${meta.index}`;
    if (!queued.has(key)) {
      const why = restartBlock(meta, { spoken: (t, i) => spoken.has(`${t}:${i}`), heardHere: (t, i) => heardHere.has(`${t}:${i}`), inQueue: (t, i) => queue.some((x) => x.turn === t && x.index > i), texts: DEC10_TEXTS });
      if (why) return void blocked.push({ key, why });
    }
    if (queued.has(key) || (!meta.fromStart && spoken.has(key))) return;
    queued.add(key);
    queue.push({ turn: meta.turn_id, index: meta.index });
  };
  const start = () => (spoken.add(`${queue[0].turn}:${queue[0].index}`), said.push(queue[0].index)); // onPlay markSpoken
  const end = (heard) => {
    const it = queue.shift();
    queued.delete(`${it.turn}:${it.index}`);
    if (heard) heardHere.add(`${it.turn}:${it.index}`); // onDone: arrivalHeard
  };
  const dropAll = () => queue.splice(0).forEach((it) => queued.delete(`${it.turn}:${it.index}`));
  const switchAway = () => heardHere.clear();
  return { speak, start, end, dropAll, switchAway, said, blocked, queue };
}

test("Dec 10, 8:32 AM: a reply paused in this visit goes on from the sentence where it stopped, never from its start", () => {
  const p = visitPage();
  DEC10_TEXTS.forEach((_, index) => p.speak({ turn_id: DEC10, index, fromStart: true, planned: "round" })); // 8:30:43 plan-round
  p.start();
  p.end(true); // sentence 0 heard to its end
  p.start(); // sentence 1 sounding: 8:31:01 his pause
  p.dropAll(); // 8:31:51 his bubble play replaces the queue (the paused clip ends unheard)
  // 8:31:52 the safety net offers the owed answer from its first sentence (keptToOffer).
  DEC10_TEXTS.forEach((_, index) => p.speak({ turn_id: DEC10, index, fromStart: true, heldNeverHeard: true, whileTalking: true }));
  assert.deepEqual(p.queue.map((x) => x.index), [1, 2, 3], "sentence 0 was heard here: not said again; sentence 1 was cut: said again whole");
  assert.deepEqual(p.blocked, [{ key: `${DEC10}:0`, why: "heard-here" }]);
});

test("Dec 10, 8:32 AM on the old rule (no heardHere): sentence 0 went through a second time", () => {
  const spoken = (t, i) => i <= 1; // sentences 0 and 1 began here, nothing queued, not all spoken
  assert.equal(restartBlock({ turn_id: DEC10, index: 0, fromStart: true }, { spoken, inQueue: () => false, texts: DEC10_TEXTS }), null);
  assert.equal(restartBlock({ turn_id: DEC10, index: 0, fromStart: true }, { spoken, heardHere: (t, i) => i === 0, inQueue: () => false, texts: DEC10_TEXTS }), "heard-here");
  assert.equal(restartBlock({ turn_id: DEC10, index: 1, fromStart: true }, { spoken, heardHere: (t, i) => i === 0, inQueue: () => false, texts: DEC10_TEXTS }), null, "the cut sentence is said again whole");
});

test("after a switch the same reply still plays from its first sentence (Dec 5 reopen rule unchanged)", () => {
  const p = visitPage();
  DEC10_TEXTS.forEach((_, index) => p.speak({ turn_id: DEC10, index, fromStart: true }));
  p.start();
  p.end(true);
  p.start();
  p.dropAll();
  p.switchAway(); // he went to another agent and came back: a new visit
  DEC10_TEXTS.forEach((_, index) => p.speak({ turn_id: DEC10, index, fromStart: true, planned: "round" }));
  assert.deepEqual(p.queue.map((x) => x.index), [0, 1, 2, 3]);
  assert.equal(p.blocked.length, 0);
});

test("heard here in full: the whole offer is refused, and his replay or play press still plays it", () => {
  const p = visitPage();
  DEC10_TEXTS.forEach((_, index) => p.speak({ turn_id: DEC10, index, fromStart: true }));
  DEC10_TEXTS.forEach(() => (p.start(), p.end(true)));
  DEC10_TEXTS.forEach((_, index) => p.speak({ turn_id: DEC10, index, fromStart: true, heldNeverHeard: true }));
  assert.equal(p.queue.length, 0);
  assert.ok(p.blocked.length === DEC10_TEXTS.length && p.blocked.every((b) => b.why === "heard-here"));
  assert.equal(restartBlock({ turn_id: DEC10, index: 0, fromStart: true, replay: true }, { spoken: () => true, heardHere: () => true }), null);
  assert.equal(restartBlock({ turn_id: DEC10, index: 0, fromStart: true, force: true }, { spoken: () => true, heardHere: () => true }), null);
});
