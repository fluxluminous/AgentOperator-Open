// Run: node web/tests/voicesync.test.mjs
// A session voice changed outside the page (an agent's set_session_voice) reaches what the page
// speaks in. 2026-11-28: Sketch2CNC set af_sarah, then my:sketch-maker; the phone kept speaking
// am_liam because the page held the voice it read when it opened the session.
import assert from "node:assert/strict";
import { applyVoiceEvent, bridgeSpeed, makeEditClock, syncVoices } from "../voicesync.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

const VEC = "a45367fa-0000-c6d1-b5cd-673810b2f1b7";
const row = (voice, speed = 1.25, sid = VEC) => ({ session_id: sid, voice, speed });

test("the roster's newer voice replaces the one read at open", () => {
  const voiceBy = { [VEC]: { voice: "am_liam", speed: 1.25 } };
  const changed = syncVoices(voiceBy, [row("my:sketch-maker")], { askedAt: 1000 });
  assert.deepEqual(changed, [VEC]);
  assert.deepEqual(voiceBy[VEC], { voice: "my:sketch-maker", speed: 1.25 });
});

test("nothing changes when the roster agrees", () => {
  const voiceBy = { [VEC]: { voice: "am_liam", speed: 1.25 } };
  assert.deepEqual(syncVoices(voiceBy, [row("am_liam")], { askedAt: 1000 }), []);
});

test("sessions this page never opened are left to the roster row", () => {
  const voiceBy = {};
  assert.deepEqual(syncVoices(voiceBy, [row("af_sarah")], { askedAt: 1000 }), []);
  assert.deepEqual(voiceBy, {});
});

test("this page's own save in flight is not undone by an older roster", () => {
  const clock = makeEditClock();
  const voiceBy = { [VEC]: { voice: "bf_emma", speed: 1.25 } };
  clock.begin(VEC);
  assert.deepEqual(syncVoices(voiceBy, [row("am_liam")], { askedAt: 5000, editedAt: clock.at }), []);
  clock.settle(VEC, 6000);
  assert.deepEqual(syncVoices(voiceBy, [row("am_liam")], { askedAt: 5500, editedAt: clock.at }), []); // asked before it landed
  assert.equal(voiceBy[VEC].voice, "bf_emma");
  assert.deepEqual(syncVoices(voiceBy, [row("af_sarah")], { askedAt: 7000, editedAt: clock.at }), [VEC]); // a later change elsewhere wins
  assert.equal(voiceBy[VEC].voice, "af_sarah");
});

test("the bridge event applies at once, speed clamped", () => {
  const voiceBy = { [VEC]: { voice: "am_liam", speed: 1.25 } };
  const changed = applyVoiceEvent(voiceBy, { type: "voice_changed", session_id: VEC, voice: "my:sketch-maker", speed: 9 }, { clamp: (s) => Math.min(4, s) });
  assert.deepEqual(changed, [VEC]);
  assert.deepEqual(voiceBy[VEC], { voice: "my:sketch-maker", speed: 4 });
});

test("an event for a session not opened yet is held for voiceFor", () => {
  const voiceBy = {};
  assert.deepEqual(applyVoiceEvent(voiceBy, { session_id: "other", voice: "af_nova", speed: 1 }), ["other"]);
  assert.deepEqual(voiceBy.other, { voice: "af_nova", speed: 1 });
});

test("an event while this page's save is in flight waits for the roster", () => {
  const clock = makeEditClock();
  const voiceBy = { [VEC]: { voice: "bf_emma", speed: 1.25 } };
  clock.begin(VEC);
  assert.deepEqual(applyVoiceEvent(voiceBy, { session_id: VEC, voice: "am_liam", speed: 1.25 }, { editedAt: clock.at }), []);
  assert.equal(voiceBy[VEC].voice, "bf_emma");
});

test("an event with no voice changes nothing", () => {
  const voiceBy = { [VEC]: { voice: "am_liam", speed: 1.25 } };
  assert.deepEqual(applyVoiceEvent(voiceBy, { session_id: VEC }), []);
  assert.deepEqual(applyVoiceEvent(voiceBy, null), []);
  assert.equal(voiceBy[VEC].voice, "am_liam");
});

test("the one speed: the bridge's rows carry it, unless this page's own save may be newer", () => {
  assert.equal(bridgeSpeed([{ session_id: "a" }, row("af_heart", 1.5)], { askedAt: 1000 }), 1.5);
  assert.equal(bridgeSpeed([row("af_heart", 1.5)], { askedAt: 1000, editedAt: { [VEC]: Infinity } }), null);
  assert.equal(bridgeSpeed([row("af_heart", 1.5)], { askedAt: 1000, editedAt: { other: 1200 } }), null);
  assert.equal(bridgeSpeed([row("af_heart", 1.5)], { askedAt: 1000, editedAt: { other: 900 } }), 1.5);
  assert.equal(bridgeSpeed([], { askedAt: 1000 }), null);
  assert.equal(bridgeSpeed([{ speed: 9 }], { askedAt: 1, clamp: (s) => Math.min(4, s) }), 4);
});

console.log(`${passed} passed`);
