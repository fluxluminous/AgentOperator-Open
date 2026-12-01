// Run: node web/tests/nativehold.test.mjs
// A Bluetooth button's talk begun locked or in another app is the app's own recording; opened
// with the button still down, the page shows it as a button hold and a finger's slides decide it
// (nativehold.js: a slide can cancel the message, and the same gestures work the same
// regardless of where the talk started).
import assert from "node:assert/strict";
import { openButtonTalk, gestureAct, clipPlan, mustClaim, NATIVE_HOLD_MAX_MS, NativeTalks, NATIVE_TALK_OPEN_MAX_MS, NATIVE_TALK_SEND_MAX_MS } from "../nativehold.js";

let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log("ok  ", name);
  } catch (e) {
    failed++;
    console.log("FAIL", name, "\n   ", e?.message || e);
  }
}

const now = 1_000_000_000;
test("an open Bluetooth button recording is found", () => {
  assert.equal(openButtonTalk([{ uid: "a", state: "recording", source: "ble", created: now - 2000 }], now), "a");
});
test("anything else is not a held talk: sent, recorded, another source, a leftover, junk", () => {
  assert.equal(openButtonTalk([{ uid: "a", state: "recorded", source: "ble", created: now }], now), null);
  assert.equal(openButtonTalk([{ uid: "a", state: "sent", source: "ble", created: now }], now), null);
  assert.equal(openButtonTalk([{ uid: "a", state: "recording", source: "action", created: now }], now), null);
  assert.equal(openButtonTalk([{ uid: "a", state: "recording", source: "ble", created: now - NATIVE_HOLD_MAX_MS - 1 }], now), null);
  assert.equal(openButtonTalk(null, now), null);
  assert.equal(openButtonTalk([null, {}], now), null);
});
test("each slide asks the app for what a finger hold does", () => {
  assert.deepEqual(gestureAct("cancel"), { act: "cancel", fate: "cancel" }); // up: nothing sent
  assert.deepEqual(gestureAct("quiet"), { act: "quiet", fate: "quiet" }); // sideways: sent silently
  assert.deepEqual(gestureAct("text"), { act: "send", fate: "text" }); // down: the clip comes to the page, into the field
  assert.deepEqual(gestureAct(null), { act: null, fate: null }); // nothing armed: the button's release decides
});
test("the clip that reaches the page follows the slide", () => {
  assert.equal(clipPlan("cancel"), "drop");
  assert.equal(clipPlan("cancel", { here: false }), "drop");
  assert.equal(clipPlan("text", { here: false }), "text");
  assert.equal(clipPlan("quiet"), "quiet");
  assert.equal(clipPlan(null), "send");
  assert.equal(clipPlan(null, { quiet: true }), "quiet", "the button's own silent send stands");
  assert.equal(clipPlan(null, { here: false }), "release", "another session's clip with nothing decided: the app sends it");
  assert.equal(clipPlan("quiet", { here: false }), "release");
});
test("the page takes a cancelled, to-text or still held clip away from the app", () => {
  assert.equal(mustClaim("cancel"), true);
  assert.equal(mustClaim("text"), true);
  assert.equal(mustClaim("pending"), true);
  assert.equal(mustClaim("quiet"), false);
  assert.equal(mustClaim(null), false);
  assert.equal(mustClaim(undefined), false);
});

// A talk the app records is open: no new speech starts until it is over and the user's message
// went (new session messages are never played while the button is held).
test("NativeTalks: open from the begin until the app sent it", () => {
  const n = new NativeTalks();
  assert.equal(n.open(now), false);
  assert.equal(n.event({ type: "begin", uid: "a", source: "ble" }, now), false);
  assert.equal(n.open(now + 1000), true);
  assert.equal(n.event({ type: "recording", uid: "a" }, now + 30_000), false); // released, being sent
  assert.equal(n.open(now + 31_000), true);
  assert.equal(n.event({ type: "sent", uid: "a" }, now + 32_000), true);
  assert.equal(n.open(now + 32_000), false);
});
test("NativeTalks: nothing kept, discarded, stale or failed closes it", () => {
  for (const ev of [{ type: "end", kept: false }, { type: "discarded" }, { type: "stale" }, { type: "failed", op: "send" }]) {
    const n = new NativeTalks();
    n.event({ type: "begin", uid: "a" }, now);
    assert.equal(n.event({ ...ev, uid: "a" }, now + 10), true, ev.type);
    assert.equal(n.open(now + 10), false, ev.type);
  }
});
test("NativeTalks: events for other uids and a failure with no uid leave it open", () => {
  const n = new NativeTalks();
  n.event({ type: "begin", uid: "a" }, now);
  assert.equal(n.event({ type: "sent", uid: "b" }, now + 10), false);
  assert.equal(n.event({ type: "failed", op: "capture" }, now + 10), false);
  assert.equal(n.event({ type: "state", status: {} }, now + 10), false);
  assert.equal(n.open(now + 20), true);
});
test("NativeTalks: the page taking the clip closes it", () => {
  const n = new NativeTalks();
  n.event({ type: "begin", uid: "a" }, now);
  n.event({ type: "offer", uid: "a" }, now + 5000);
  assert.equal(n.taken("a"), true);
  assert.equal(n.open(now + 5001), false);
});
test("NativeTalks: the app's list closes a talk gone or sent, keeps one recording", () => {
  const n = new NativeTalks();
  n.event({ type: "begin", uid: "a" }, now);
  assert.equal(n.items([], now + 1000), false); // not stored yet so soon after the begin
  assert.equal(n.open(now + 1000), true);
  assert.equal(n.items([{ uid: "a", state: "recording" }], now + 20_000), false);
  assert.equal(n.open(now + 20_000), true);
  assert.equal(n.items([{ uid: "a", state: "sent", sentAt: now + 21_000 }], now + 21_000), true);
  const m = new NativeTalks();
  m.event({ type: "begin", uid: "b" }, now);
  assert.equal(m.items([], now + 6000), true); // gone from the list: over
});
test("NativeTalks: a lost end never holds speech for long", () => {
  const n = new NativeTalks();
  n.event({ type: "begin", uid: "a" }, now);
  assert.equal(n.open(now + NATIVE_TALK_OPEN_MAX_MS - 1), true);
  assert.equal(n.open(now + NATIVE_TALK_OPEN_MAX_MS + 1), false);
  const m = new NativeTalks();
  m.event({ type: "begin", uid: "a" }, now);
  m.event({ type: "recording", uid: "a" }, now + 1000);
  assert.equal(m.open(now + 1000 + NATIVE_TALK_SEND_MAX_MS + 1), false);
  // A new begin: the one before it missed its end; it is only waited on for its send.
  const k = new NativeTalks();
  k.event({ type: "begin", uid: "a" }, now);
  k.event({ type: "begin", uid: "b" }, now + 2000);
  k.event({ type: "end", uid: "b", kept: false }, now + 3000);
  assert.equal(k.open(now + 3000), true);
  assert.equal(k.open(now + 2000 + NATIVE_TALK_SEND_MAX_MS + 1), false);
});

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
