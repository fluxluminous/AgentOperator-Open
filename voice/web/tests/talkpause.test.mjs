// Run: node web/tests/talkpause.test.mjs
// A talk press pauses the reply; one that says nothing gives it back (talkpause.js).
import assert from "node:assert/strict";
import { talkRevoke, nativeTalkVerdict, talkKeepsPause, heldTalkOutcome, NATIVE_TALK_MAX_MS } from "../talkpause.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

test("a talk the app started takes the floor: Push to Talk, the Action button, Siri, a background button", () => {
  for (const by of ["ptt-ble", "ptt-lock", "ptt-system", "action-button", "action-siri", "action-control", "action-shortcut", "ownmic"]) assert.equal(talkRevoke(by), true, by);
});

test("not a talk: the Action button's Stop slot, the page silent, he asked for another voice, nothing", () => {
  for (const by of ["action-stop", "silent", "replay", "asked", "", null, undefined, "pttx", "bgvoice", "ownmicx", "xownmic", "ownmic-send"]) assert.equal(talkRevoke(by), false, String(by));
});

const T0 = 1_000_000;
const pend = (o = {}) => ({ uid: null, kept: false, at: T0, ...o });

test("begin names the recording; a later begin of another one changes nothing", () => {
  assert.deepEqual(nativeTalkVerdict({ type: "begin", uid: "u1" }, pend(), T0 + 10), { act: "wait", uid: "u1", why: "begin" });
  assert.equal(nativeTalkVerdict({ type: "begin", uid: "u2" }, pend({ uid: "u1" }), T0 + 10), null);
});

test("dropped (too short, no voice, cancelled): resume", () => {
  assert.equal(nativeTalkVerdict({ type: "end", uid: "u1", kept: false }, pend({ uid: "u1" }), T0 + 500).act, "resume");
  assert.equal(nativeTalkVerdict({ type: "discarded", uid: "u1" }, pend({ uid: "u1" }), T0 + 500).act, "resume");
});

test("transcribed empty: resume; begin or capture that failed (nothing recorded): resume", () => {
  assert.equal(nativeTalkVerdict({ type: "failed", uid: "u1", op: "stt", reason: "empty" }, pend({ uid: "u1", kept: true }), T0 + 4000).act, "resume");
  assert.equal(nativeTalkVerdict({ type: "failed", op: "begin", reason: "busy" }, pend(), T0 + 100).act, "resume");
  assert.equal(nativeTalkVerdict({ type: "failed", op: "capture", reason: "x" }, pend({ uid: "u1" }), T0 + 100).act, "resume");
});

test("kept and sent: wait, then stop (a real utterance)", () => {
  const k = nativeTalkVerdict({ type: "recording", uid: "u1", ms: 2400 }, pend({ uid: "u1" }), T0 + 2500);
  assert.deepEqual(k, { act: "wait", kept: true, why: "recording" });
  assert.equal(nativeTalkVerdict({ type: "offer", uid: "u1" }, pend({ uid: "u1" }), T0 + 2500).act, "wait");
  assert.equal(nativeTalkVerdict({ type: "sent", uid: "u1" }, pend({ uid: "u1", kept: true }), T0 + 4000).act, "stop");
  assert.equal(nativeTalkVerdict({ type: "failed", uid: "u1", op: "send", reason: "offline" }, pend({ uid: "u1", kept: true }), T0 + 4000).act, "stop");
});

test("an event about another recording, a kept end, or an unrelated failure is not this talk's", () => {
  assert.equal(nativeTalkVerdict({ type: "end", uid: "u9", kept: false }, pend({ uid: "u1" }), T0 + 10), null);
  assert.equal(nativeTalkVerdict({ type: "sent", uid: "u9" }, pend({ uid: "u1" }), T0 + 10), null);
  assert.equal(nativeTalkVerdict({ type: "end", uid: "u1" }, pend({ uid: "u1" }), T0 + 10), null);
  assert.equal(nativeTalkVerdict({ type: "failed", op: "join", reason: "x" }, pend({ uid: "u1" }), T0 + 10), null);
  assert.equal(nativeTalkVerdict({ type: "state", status: {} }, pend(), T0 + 10), null);
  assert.equal(nativeTalkVerdict({ type: "end", kept: false }, null, T0), null);
});

test("an outcome long after the press (a page frozen meanwhile) never resumes", () => {
  assert.equal(nativeTalkVerdict({ type: "end", uid: "u1", kept: false }, pend({ uid: "u1" }), T0 + NATIVE_TALK_MAX_MS + 1).act, "stop");
});

// Locked screen: a Bluetooth button's single tap must not lose the reply's place. The failure was:
// its down paused the reply, the always-on mic's barge ("ownmic") stopped it for good, and the second tap played
// another reply from its start. A reply paused at the press keeps its place.
test("a talk over a paused reply keeps it paused (the always-on mic, Push to Talk, the Action button)", () => {
  for (const by of ["ownmic", "ptt-ble", "action-button"]) assert.equal(talkKeepsPause({ by, active: true, paused: true }), true, by);
});

test("not kept: a reply still playing (the talk pauses it as before), nothing loaded, or not a talk", () => {
  assert.equal(talkKeepsPause({ by: "ownmic", active: true, paused: false }), false);
  assert.equal(talkKeepsPause({ by: "ownmic", active: false, paused: false }), false);
  assert.equal(talkKeepsPause({ by: "ownmic", active: false, paused: true }), false);
  for (const by of ["action-stop", "silent", "asked", "", null]) assert.equal(talkKeepsPause({ by, active: true, paused: true }), false, String(by));
});

test("the paused reply under a talk: a tap's dropped capture keeps it paused, a sent message stops it", () => {
  const p = pend({ uid: "u1" });
  assert.equal(heldTalkOutcome(nativeTalkVerdict({ type: "begin", uid: "u1" }, pend(), T0 + 5)), null);
  assert.equal(heldTalkOutcome(nativeTalkVerdict({ type: "recording", uid: "u1", ms: 2000 }, p, T0 + 2100)), null);
  assert.equal(heldTalkOutcome(nativeTalkVerdict({ type: "end", uid: "u1", ms: 400, kept: false }, p, T0 + 420)), "keep");
  assert.equal(heldTalkOutcome(nativeTalkVerdict({ type: "discarded", uid: "u1" }, p, T0 + 420)), "keep");
  assert.equal(heldTalkOutcome(nativeTalkVerdict({ type: "failed", uid: "u1", op: "stt", reason: "empty" }, p, T0 + 3000)), "keep");
  assert.equal(heldTalkOutcome(nativeTalkVerdict({ type: "sent", uid: "u1" }, p, T0 + 4000)), "stop");
  assert.equal(heldTalkOutcome(nativeTalkVerdict({ type: "failed", uid: "u1", op: "send", reason: "offline" }, p, T0 + 4000)), "stop");
  assert.equal(heldTalkOutcome(nativeTalkVerdict({ type: "end", uid: "u9", kept: false }, p, T0 + 420)), null); // another recording
});

test("an outcome long after the press never stops a paused reply (it stays resumable)", () => {
  assert.equal(heldTalkOutcome(nativeTalkVerdict({ type: "sent", uid: "u1" }, pend({ uid: "u1" }), T0 + NATIVE_TALK_MAX_MS + 1)), "keep");
  assert.equal(heldTalkOutcome(null), null);
});

console.log(`${passed} passed`);
