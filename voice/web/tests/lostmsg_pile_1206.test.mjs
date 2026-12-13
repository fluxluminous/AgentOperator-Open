// Run: node --test web/tests/lostmsg_pile_1206.test.mjs
// Dec 6, 2026, replayed by ids and timings (no message text).
//
// A (OperatorLab 56e90419): his recordings at 2:22:23.8 and 2:23:12.5 PM sat on the phone while
// the page's requests got no answer (the check of their words, api/stt, had no time limit, so no
// retry and no "Kept" line); they reached the session at 2:24:57 and 2:24:58, after later
// messages. Now: a hung check gives up and retries, a message never overtakes an earlier recording
// of the same session (it says it waits behind it), and a late one is dated for the session.
//
// C (f09d1aeb, 2:15:36 PM, and four more entries): the summary was being made at the 1 s arrival
// look; the newest reply was said, and the bubble turned into the collapsed summary 5.2 s later.
// Now the summary found late is said (the collapsed bubble says the summary).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Deliveries, heldBehindVoice, VOICE_ORDER_MAX_MS } from "../delivery.js";
import { stripBridgeNote } from "../receipts.js";
import { api, STT_TEXT_TIMEOUT_MS } from "../api.js";

const OPDEV = "56e90419-0000-ca48-2430-2e7c823bac77";
const OTHER = "dc83b964-0000-cdec-bc90-9e8f354abdad";
const SAID_1 = 1796592143800; // 2:22:23.8 PM MST
const SAID_2 = 1796592192500; // 2:23:12.5 PM MST
const U1 = "b7971e86-0000-c893-9046-234a6c87a8d3";
const U2 = "c1635855-0000-c2d0-9b2a-ccb4bfc3de5c";

// -- A: strict order per session ------------------------------------------------------------------

test("A: a message waits behind an earlier recording of the same session still waiting for its words", () => {
  const recs = [{ uid: U1, sid: OPDEV, created: SAID_1 }];
  const later = { id: "m-later", sid: OPDEV, created: SAID_2, order: SAID_2 };
  assert.equal(heldBehindVoice(later, recs, { now: SAID_2 + 1000 })?.uid, U1);
  assert.equal(heldBehindVoice({ ...later, sid: OTHER }, recs, { now: SAID_2 }), null, "another session goes");
  assert.equal(heldBehindVoice({ ...later, order: SAID_1 - 1 }, recs, { now: SAID_2 }), null, "said before it: goes");
  assert.equal(heldBehindVoice({ id: "m1", sid: OPDEV, order: SAID_2, utterance: U1 }, recs, { now: SAID_2 }), null, "its own recording");
  assert.equal(heldBehindVoice(later, recs, { now: SAID_1 + VOICE_ORDER_MAX_MS + 1 }), null, "no longer after half an hour");
  const two = [{ uid: U2, sid: OPDEV, created: SAID_2 }, { uid: U1, sid: OPDEV, created: SAID_1 }];
  assert.equal(heldBehindVoice({ id: "m3", sid: OPDEV, order: SAID_2 + 5000 }, two, { now: SAID_2 + 6000 })?.uid, U1, "the oldest it waits for");
});

function clock(t0) {
  let t = t0;
  let timers = [];
  let seq = 0;
  return {
    now: () => t,
    setTimer: (f, ms) => { const id = ++seq; timers.push({ id, at: t + ms, f }); return id; },
    clearTimer: (id) => { timers = timers.filter((x) => x.id !== id); },
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers[0];
        if (!next || next.at > end) break;
        timers.shift();
        t = next.at;
        next.f();
        for (let i = 0; i < 5; i++) await Promise.resolve();
      }
      t = end;
      for (let i = 0; i < 5; i++) await Promise.resolve();
    },
  };
}

test("A: the later message never overtakes; its bubble is marked waiting; both go in the order said", async () => {
  const c = clock(SAID_2 + 1000);
  const recordings = [{ uid: U1, sid: OPDEV, created: SAID_1 }]; // his 2:22 recording, words not checked yet
  const posts = [];
  const changes = [];
  const d = new Deliveries({
    post: async (it) => (posts.push(it.id), { id: it.id, turn_id: `t-${it.id}`, session_id: it.sid, state: "queued" }),
    query: async () => ({ items: {} }),
    store: { put: () => {}, del: () => {} },
    now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer,
    onChange: (it) => changes.push([it.id, it.state, Boolean(it.heldBehind)]),
    holdFor: (it) => Boolean(heldBehindVoice(it, recordings, { now: c.now() })),
  });
  void d.add({ id: "m-2223", sid: OPDEV, text: "x", created: SAID_2, order: SAID_2 });
  await c.advance(30000);
  assert.deepEqual(posts, [], "held behind the 2:22 recording (the old page posted it at once)");
  assert.ok(d.get("m-2223").heldBehind, "its bubble says it waits behind the earlier message");
  assert.ok(changes.some(([id, , held]) => id === "m-2223" && held));
  // The 2:22 recording's words come back: it becomes a message (said first), the recording ends.
  recordings.length = 0;
  void d.add({ id: "m-2222", sid: OPDEV, text: "x", created: SAID_1, order: SAID_1 });
  d.retryNow();
  await c.advance(5000);
  assert.deepEqual(posts, ["m-2222", "m-2223"], "in the order he said them");
  assert.ok(!d.get("m-2223")?.heldBehind);
});

test("A: the check of his words has a time limit (a hung request retries and says it is kept)", async () => {
  const seen = [];
  const prev = globalThis.fetch;
  globalThis.fetch = async (url, init) => (seen.push(init.signal), { ok: true, status: 200, headers: { get: () => "application/json" }, json: async () => ({ text: "ok" }) });
  try {
    await api.sttText("words");
    assert.ok(seen[0], "a signal is always given (none before: it waited with no end)");
    assert.ok(STT_TEXT_TIMEOUT_MS <= 20000);
  } finally {
    globalThis.fetch = prev;
  }
});

test("A: the late note is taken off his bubble", () => {
  assert.equal(stripBridgeNote("Look at the deploy.\n[Sent at 2:22 PM, arrived 3 min late]"), "Look at the deploy.");
  assert.equal(stripBridgeNote("Look.\n[Sent at 12:05 AM, arrived 14 min late]"), "Look.");
  assert.equal(stripBridgeNote("Sent at 2:22 PM is fine"), "Sent at 2:22 PM is fine");
});

// -- C and B are gone with the behaviour (the summary overhaul, Dec 6 evening) ----------------------
// Removed: "C: the summary made after the arrival look is said ...", "C: a summary made after the
// fallback reply started ...", "C: not said late when he is talking ...", "C: Lightning round entry
// (now) says the summary itself ...", "B: one reply arriving during the summary is said after it ...",
// "B: several replies during the summary become one follow-up summary". An arrival never looks late
// (arrival.js plans from the bridge's U); a reply arriving during the bubble is live and plays after
// it in the queue's order, and there are no follow-up summaries (design rule 9).
