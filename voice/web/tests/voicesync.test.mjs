// Run: node web/tests/voicesync.test.mjs
// A session voice changed outside the page (an agent's set_session_voice) reaches what the page
// speaks in. Otherwise an agent that sets af_sarah, then my:warm-narrator, still hears am_liam on
// the phone, because the page held the voice it read when it opened the session.
import assert from "node:assert/strict";
import { applyVoiceEvent, makeEditClock, syncVoices } from "../voicesync.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

const DES = "11111111-2222-3333-4444-555555555555";
const row = (voice, speed = 1.25, sid = DES) => ({ session_id: sid, voice, speed });

test("the roster's newer voice replaces the one read at open", () => {
  const voiceBy = { [DES]: { voice: "am_liam", speed: 1.25 } };
  const changed = syncVoices(voiceBy, [row("my:warm-narrator")], { askedAt: 1000 });
  assert.deepEqual(changed, [DES]);
  assert.deepEqual(voiceBy[DES], { voice: "my:warm-narrator", speed: 1.25 });
});

test("nothing changes when the roster agrees", () => {
  const voiceBy = { [DES]: { voice: "am_liam", speed: 1.25 } };
  assert.deepEqual(syncVoices(voiceBy, [row("am_liam")], { askedAt: 1000 }), []);
});

test("sessions this page never opened are left to the roster row", () => {
  const voiceBy = {};
  assert.deepEqual(syncVoices(voiceBy, [row("af_sarah")], { askedAt: 1000 }), []);
  assert.deepEqual(voiceBy, {});
});

test("this page's own save in flight is not undone by an older roster", () => {
  const clock = makeEditClock();
  const voiceBy = { [DES]: { voice: "bf_emma", speed: 1.25 } };
  clock.begin(DES);
  assert.deepEqual(syncVoices(voiceBy, [row("am_liam")], { askedAt: 5000, editedAt: clock.at }), []);
  clock.settle(DES, 6000);
  assert.deepEqual(syncVoices(voiceBy, [row("am_liam")], { askedAt: 5500, editedAt: clock.at }), []); // asked before it landed
  assert.equal(voiceBy[DES].voice, "bf_emma");
  assert.deepEqual(syncVoices(voiceBy, [row("af_sarah")], { askedAt: 7000, editedAt: clock.at }), [DES]); // a later change elsewhere wins
  assert.equal(voiceBy[DES].voice, "af_sarah");
});

test("the bridge event applies at once, speed clamped", () => {
  const voiceBy = { [DES]: { voice: "am_liam", speed: 1.25 } };
  const changed = applyVoiceEvent(voiceBy, { type: "voice_changed", session_id: DES, voice: "my:warm-narrator", speed: 9 }, { clamp: (s) => Math.min(4, s) });
  assert.deepEqual(changed, [DES]);
  assert.deepEqual(voiceBy[DES], { voice: "my:warm-narrator", speed: 4 });
});

test("an event for a session not opened yet is held for voiceFor", () => {
  const voiceBy = {};
  assert.deepEqual(applyVoiceEvent(voiceBy, { session_id: "other", voice: "af_nova", speed: 1 }), ["other"]);
  assert.deepEqual(voiceBy.other, { voice: "af_nova", speed: 1 });
});

test("an event while this page's save is in flight waits for the roster", () => {
  const clock = makeEditClock();
  const voiceBy = { [DES]: { voice: "bf_emma", speed: 1.25 } };
  clock.begin(DES);
  assert.deepEqual(applyVoiceEvent(voiceBy, { session_id: DES, voice: "am_liam", speed: 1.25 }, { editedAt: clock.at }), []);
  assert.equal(voiceBy[DES].voice, "bf_emma");
});

test("an event with no voice changes nothing", () => {
  const voiceBy = { [DES]: { voice: "am_liam", speed: 1.25 } };
  assert.deepEqual(applyVoiceEvent(voiceBy, { session_id: DES }), []);
  assert.deepEqual(applyVoiceEvent(voiceBy, null), []);
  assert.equal(voiceBy[DES].voice, "am_liam");
});

console.log(`${passed} passed`);
