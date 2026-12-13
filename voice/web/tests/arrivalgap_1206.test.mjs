// Run: node --test web/tests/arrivalgap_1206.test.mjs
// Dec 6, 2026, about 4:00 PM (Casey, arriving at OperatorLab 56e90419 by the Lightning round): [the owner's words, omitted]
//
//
// 
//
// client.log, 3:58:25.989 PM rapid-moved to 56e90419: the name sounded 26.47 to 28.30; the reply he
// came for (ext-e7326ca6ec) first sounded at 40.765: 12.46 s of silence. The pile look took 899 ms
// and was over (27.33) before the name ended, so it cost nothing. The silence was 30 sentences of two
// older kept replies (6f916e88d372 index 1 to 19, 8b92c1826f48 index 1 to 11) queued ahead of it:
// each was synthesized on the phone (0.4 to 3.4 s each) and only then refused by the forward gate
// (speech-backward-blocked, 28.454 to 40.725), the reply granted 11 ms after the last refusal. The
// same at 3:45:32 PM (20 refused, 8.1 s, until he pressed play himself).
//
// Every test here fails on the old code: the queue had no skipEarly (each refused clip was made
// first), pile.js had no arrivalPlan/pileUpperBound, pileview.js no prefetch, capMs or waitSound.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SpeechQueue } from "../audio.js";
import { ForwardMarks, backwardBlock } from "../forwardgate.js";

const OPDEV = "56e90419-0000-ca48-2430-2e7c823bac77";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 8000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await sleep(2);
  }
};

class FakeAudio {
  static last = null;
  constructor() { FakeAudio.last = this; this.src = ""; }
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
  removeAttribute() {}
  load() {}
  end() { this.ended = true; this.onended?.(); }
}

// -- the queue: a clip the gate will refuse is never made ------------------------------------------

function rig({ early = true, synthMs = 40 } = {}) {
  const marks = new ForwardMarks();
  // ext-e7326ca6ec had played here before (the mark), so the two older kept replies are refused.
  marks.note(OPDEV, { turn_id: "ext-e7326ca6ec", at: 1796597157000 });
  const made = [];
  const played = [];
  const gate = (item) => !backwardBlock(item.meta, marks.get(OPDEV));
  let engine = Promise.resolve(); // the phone's voice makes one clip at a time (phonetts.js)
  const q = new SpeechQueue({
    budget: null, tickMs: 5, createAudio: () => new FakeAudio(),
    fetchAudio: (text) => {
      made.push(text);
      const p = engine.then(() => sleep(synthMs)).then(() => new Blob([text]));
      engine = p;
      return p;
    },
    shouldPlay: gate,
    skipEarly: early ? (item) => !gate(item) : null,
    onPlay: (item) => {
      played.push({ text: item.text, at: Date.now() });
      setTimeout(() => FakeAudio.last.end(), item.meta.agentName ? 60 : 5);
    },
  });
  return { q, made, played };
}
function enqueueArrival(q) {
  q.enqueue("OperatorLab.", {}, { sid: OPDEV, system: true, agentName: true });
  // sayKeptFirst: the two kept replies, oldest first, each from its first sentence (as at 3:58:27.349)
  for (let k = 1; k <= 19; k++) q.enqueue(`old kept ${k}.`, {}, { sid: OPDEV, turn_id: "6f916e88d372", index: k, at: 1796594000000, fromStart: true, heldNeverHeard: true });
  for (let k = 1; k <= 11; k++) q.enqueue(`kept ${k}.`, {}, { sid: OPDEV, turn_id: "8b92c1826f48", index: k, at: 1796595300000, fromStart: true, heldNeverHeard: true });
  q.enqueue("The reply he came for.", {}, { sid: OPDEV, turn_id: "ext-e7326ca6ec", index: 0, at: 1796597157000, fromStart: true });
}

test("3:58 PM arrival: the 30 refused kept sentences are never synthesized; the reply follows the name at once", async () => {
  const { q, made, played } = rig();
  enqueueArrival(q);
  await until(() => played.length === 2);
  assert.deepEqual(made, ["OperatorLab.", "The reply he came for."], "only what sounds is made");
  assert.equal(q.skippedEarly, 30);
  const nameEnd = played[0].at + 60;
  const gap = played[1].at - nameEnd;
  assert.ok(gap < 400, `name end to first word ${gap} ms (target under 400)`);
});

test("the old queue (no skipEarly) made all 30 first: the gap grows with each refused sentence", async () => {
  const { q, made, played } = rig({ early: false, synthMs: 20 });
  enqueueArrival(q);
  await until(() => played.length === 2, 15000);
  assert.equal(made.length, 32);
  assert.ok(played[1].at - (played[0].at + 60) > 30 * 15, "the head of the line waited for every refused clip");
});

// -- the summary wait is gone (the summary overhaul, Dec 6 evening) ---------------------------------
// Removed with the behaviour: "rows with fewer than three unheard ...", "arrival with no pile ...",
// "arrival with a summary made ahead ...", "a bridge that does not answer at all ...", "arrival with a
// slow summary ..." (arrivalPlan, pileUpperBound, RAPID_SUMMARY_CAP_MS, pileview prefetch, capMs and
// waitSound are gone). An arrival never waits: tests/arrival_1206.test.mjs (7: no network on arrival).
