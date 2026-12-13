// Run: node web/tests/cutoff.test.mjs
import assert from "node:assert/strict";
import { CUT_SUFFIX, CUT_WAKE_FRESH_MS, cutAgentText, cutChecksWake, cutLabel, cutTarget, cutWakeAction, cutWords, nextCutRetryMs } from "../cutoff.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

const HOLD = { confirmed: true, released: false, cancelled: false, gesture: null, error: null };

test("the agent gets his words as they are plus a plain suffix", () => {
  assert.equal(cutAgentText("recently purchased multiple of the"), "recently purchased multiple of the [recording cut off]");
  assert.equal(cutAgentText("  so  "), "so" + CUT_SUFFIX);
});

test("his bubble's marker names the cause in plain words", () => {
  assert.equal(cutLabel("background"), "cut off when the app went to the background");
  assert.equal(cutLabel("interrupted"), "cut off by an audio interruption");
  assert.equal(cutLabel("mic-stopped"), "cut off when the microphone stopped");
  assert.equal(cutLabel("something new"), "cut off");
});

test("a cut message is the parts already heard, then the clip", () => {
  assert.equal(cutWords("I bought three", "of the red ones"), "I bought three of the red ones");
  assert.equal(cutWords("", "of the"), "of the");
  assert.equal(cutWords("I bought three", ""), "I bought three");
  assert.equal(cutWords("", ""), "");
});

test("a hold is cut whatever the cause; one not yet a hold or swiped is released as before", () => {
  for (const cause of ["background", "interrupted", "mic-stopped", "focus-lost", "hold-lost"]) {
    assert.equal(cutTarget({ cause, hold: HOLD }), "hold", cause);
  }
  assert.equal(cutTarget({ cause: "background", hold: { ...HOLD, confirmed: false } }), "release");
  assert.equal(cutTarget({ cause: "background", hold: { ...HOLD, gesture: "cancel" } }), "release");
  assert.equal(cutTarget({ cause: "background", hold: { ...HOLD, gesture: "text" } }), "release");
  assert.equal(cutTarget({ cause: "interrupted", hold: { ...HOLD, confirmed: false } }), null);
  assert.equal(cutTarget({ cause: "hold-lost", hold: { ...HOLD, error: new Error("x") } }), null);
});

test("a button hold keeps recording when the app leaves the screen, unless capture stops", () => {
  const button = { ...HOLD, button: true };
  for (const cause of ["background", "focus-lost"]) {
    assert.equal(cutTarget({ cause, hold: button, captureStops: false }), null, cause);
    assert.equal(cutTarget({ cause, hold: button, captureStops: true }), "hold", cause);
  }
  for (const cause of ["closed", "interrupted", "mic-stopped", "hold-lost"]) assert.equal(cutTarget({ cause, hold: button }), "hold", cause);
  assert.equal(cutTarget({ cause: "background", hold: HOLD, captureStops: false }), "hold"); // a finger's hold: its finger is gone
});

test("a hold already released is the release's: a clip is cut only if capture stops", () => {
  const released = { ...HOLD, released: true };
  assert.equal(cutTarget({ cause: "background", hold: released, seg: false, captureStops: true }), null);
  assert.equal(cutTarget({ cause: "background", hold: released, seg: true, captureStops: true }), "seg");
});

test("a hands-free clip is cut only when capture really stops", () => {
  assert.equal(cutTarget({ cause: "background", seg: true, captureStops: true }), "seg");
  assert.equal(cutTarget({ cause: "background", seg: true, captureStops: false }), null); // the browser path keeps capturing
  assert.equal(cutTarget({ cause: "mic-stopped", seg: true, captureStops: true }), "seg");
});

test("Off (wake listening): an open clip is addressed to no one, unless a message is open", () => {
  assert.equal(cutTarget({ cause: "background", seg: true, standbyIdle: true, captureStops: true }), null);
  assert.equal(cutTarget({ cause: "background", seg: true, standbyIdle: true, dict: true, captureStops: true }), "seg");
});

test("an open message with words and no clip is cut too (its words are kept)", () => {
  assert.equal(cutTarget({ cause: "background", dict: true, captureStops: true }), "dict");
  assert.equal(cutTarget({ cause: "background", dict: false, captureStops: true }), null);
  assert.equal(cutTarget({ cause: "background", dict: true, captureStops: false }), null);
});

test("retries back off from 5 s to at most 60 s", () => {
  const seq = [];
  let ms = 0;
  for (let i = 0; i < 6; i++) seq.push((ms = nextCutRetryMs(ms)));
  assert.deepEqual(seq, [5000, 10000, 20000, 40000, 60000, 60000]);
});

test("a cut hold that began with a wake (2026-11-12 13:41, 'Hey operator' twice, cut by a tap)", () => {
  const it = { kind: "hold", prefix: "", relayFrom: null, early: false, created: 1000, attempts: 1, sid: "dev" };
  const w = { id: "op", name: "Operator", rest: "" };
  assert.equal(cutChecksWake(it), true);
  assert.deepEqual(cutWakeAction(it, w, "", 2000), { action: "wake" }); // fresh: the wake it would have been
  assert.deepEqual(cutWakeAction(it, { ...w, rest: "check the logs" }, "check the logs", 1000 + CUT_WAKE_FRESH_MS + 1),
    { action: "send", sid: "op", words: "check the logs" }); // late: only the words, to that agent
  assert.deepEqual(cutWakeAction({ ...it, attempts: 2 }, w, "", 2000), { action: "drop" }); // a retry of a bare wake
  assert.equal(cutWakeAction(it, null, "", 2000), null); // no wake: sent as usual
});

test("only a press's own clip is wake-checked when cut", () => {
  const it = { kind: "hold", prefix: "", relayFrom: null, early: false };
  assert.equal(cutChecksWake({ ...it, kind: "handsfree" }), false);
  assert.equal(cutChecksWake({ ...it, prefix: "words of an open message" }), false);
  assert.equal(cutChecksWake({ ...it, relayFrom: "OperatorLab" }), false);
  assert.equal(cutChecksWake({ ...it, early: true }), false);
  assert.equal(cutWakeAction({ ...it, kind: "dictation", created: 0, attempts: 1 }, { id: "op" }, "", 1), null);
});

console.log(`${passed} passed`);
