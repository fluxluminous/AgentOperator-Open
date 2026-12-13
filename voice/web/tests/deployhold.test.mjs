import { test } from "node:test";
import assert from "node:assert/strict";
import { deployHold, voiceHold, AWAIT_REPLY_HOLD_MS, AUDIBLE_GRACE_MS } from "../deployhold.js";

const idle = { talking: false, transcribing: false, sending: false, audible: false, muted: false, awaitingReply: false };

test("talking, transcribing and sending hold a deploy", () => {
  const h = deployHold();
  assert.equal(h(idle, 0), false);
  assert.equal(h({ ...idle, talking: true }, 1), true);
  assert.equal(h({ ...idle, transcribing: true }, 2), true);
  assert.equal(h({ ...idle, sending: true }, 3), true);
});

test("a reply sounding holds, and briefly after (the gap between clips)", () => {
  const h = deployHold();
  assert.equal(h({ ...idle, audible: true }, 1000), true);
  assert.equal(h(idle, 1000 + AUDIBLE_GRACE_MS - 1), true);
  assert.equal(h(idle, 1000 + AUDIBLE_GRACE_MS), false);
});

test("a paused or parked reply never holds, however long it waits", () => {
  const h = deployHold();
  h({ ...idle, audible: true }, 0);
  // Paused (or parked): queue still has items, nothing sounds.
  assert.equal(h(idle, AUDIBLE_GRACE_MS + 1), false);
  assert.equal(h(idle, 30 * 60 * 1000), false);
});

test("a muted reply never holds, even right after it sounded", () => {
  const h = deployHold();
  h({ ...idle, audible: true }, 0);
  assert.equal(h({ ...idle, audible: true, muted: true }, 100), false);
  assert.equal(h(idle, 200), false);
});

test("waiting for a reply holds only for a bounded time after the send", () => {
  const h = deployHold();
  const t0 = 5000;
  assert.equal(h({ ...idle, awaitingReply: true }, t0), true);
  assert.equal(h({ ...idle, awaitingReply: true }, t0 + AWAIT_REPLY_HOLD_MS - 1), true);
  assert.equal(h({ ...idle, awaitingReply: true }, t0 + AWAIT_REPLY_HOLD_MS), false);
  // A new send restarts the window.
  assert.equal(h(idle, t0 + AWAIT_REPLY_HOLD_MS + 1), false);
  assert.equal(h({ ...idle, awaitingReply: true }, t0 + AWAIT_REPLY_HOLD_MS + 2), true);
});

test("the bound is two minutes", () => {
  assert.equal(AWAIT_REPLY_HOLD_MS, 120000);
});

// A Lightning round's deploy (Casey, Dec 7, 2026): it waits only while he speaks, records or sends,
// or a reply sounds; waiting for a reply is the bridge's turn in flight, not the page's hold.
test("the round's hold: speaking, recording and sending hold, waiting for a reply does not", () => {
  const v = voiceHold();
  const h = deployHold();
  const waiting = { ...idle, awaitingReply: true };
  assert.equal(h(waiting, 500), true); // the full hold, outside a round, unchanged
  assert.equal(v(waiting, 500), false);
  assert.equal(v({ ...waiting, talking: true }, 501), true);
  assert.equal(v({ ...waiting, transcribing: true }, 502), true);
  assert.equal(v({ ...waiting, sending: true }, 503), true);
  assert.equal(v({ ...idle, audible: true }, 1000), true); // a reply sounding
  assert.equal(v(idle, 1000 + AUDIBLE_GRACE_MS - 1), true); // between two of its clips
  assert.equal(v(idle, 1000 + AUDIBLE_GRACE_MS), false);
  assert.equal(v({ ...idle, audible: true, muted: true }, 9000), false);
});
