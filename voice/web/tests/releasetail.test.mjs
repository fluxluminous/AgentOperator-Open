// Run: node web/tests/releasetail.test.mjs
import assert from "node:assert/strict";
import { RELEASE_TAIL, releaseDecision, newTail, tailStep, tailJoinable } from "../releasetail.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

// A fake clock: the detector reports a frame every 32 ms; `voice` says which times are speech.
function run({ releasedAt = 10000, voicedUntil = 0, talkAgain = null, framesUntil = Infinity, until = 6000, minMs = 0 }) {
  let t = newTail(releasedAt, minMs);
  let lastVoicedAt = voicedUntil;
  const seen = [];
  for (let now = releasedAt; now <= releasedAt + until && !t.done; now += 32) {
    if (now <= voicedUntil || (talkAgain && now >= talkAgain[0] && now <= talkAgain[1])) lastVoicedAt = now;
    const lastFrameAt = now <= framesUntil ? now : framesUntil;
    t = tailStep(t, { now, lastVoicedAt, lastFrameAt });
    if (!seen.length || seen[seen.length - 1].phase !== t.phase) seen.push({ phase: t.phase, at: now - releasedAt });
    if (t.done) return { t, doneAt: now - releasedAt, seen };
  }
  return { t, doneAt: null, seen };
}

test("released quiet (the normal case): no tail, send at once", () => {
  const d = releaseDecision({ now: 10000, holdStartAt: 5000, lastVoicedAt: 9000, lastFrameAt: 9990 });
  assert.equal(d.grace, false);
  assert.equal(d.msSinceSpeech, 1000);
  assert.equal(d.detector, true);
});

test("released while speaking (speech within 400 ms): the tail runs", () => {
  assert.equal(releaseDecision({ now: 10000, holdStartAt: 5000, lastVoicedAt: 9700, lastFrameAt: 9990 }).grace, true);
  assert.equal(releaseDecision({ now: 10000, holdStartAt: 5000, lastVoicedAt: 9600, lastFrameAt: 9990 }).grace, true); // exactly 400
  assert.equal(releaseDecision({ now: 10000, holdStartAt: 5000, lastVoicedAt: 9590, lastFrameAt: 9990 }).grace, false);
});

test("no tail without a live detector, for a swipe (not a send), or for a Bluetooth button", () => {
  assert.equal(releaseDecision({ now: 10000, holdStartAt: 5000, lastVoicedAt: 9900, lastFrameAt: 9000 }).grace, false); // frames stopped
  assert.equal(releaseDecision({ now: 10000, holdStartAt: 5000, lastVoicedAt: 9900, lastFrameAt: 0 }).grace, false); // Mic off, cold hold
  assert.equal(releaseDecision({ now: 10000, holdStartAt: 5000, lastVoicedAt: 9900, lastFrameAt: 9990, sends: false }).grace, false);
  assert.equal(releaseDecision({ now: 10000, holdStartAt: 5000, lastVoicedAt: 9900, lastFrameAt: 9990, button: true }).grace, false);
});

test("speech from before the hold is not speech in the hold", () => {
  const d = releaseDecision({ now: 10000, holdStartAt: 9950, lastVoicedAt: 9900, lastFrameAt: 9990 });
  assert.equal(d.msSinceSpeech, null);
  assert.equal(d.grace, false);
});

test("the normal release, right at the last word: no speech after the lift, sent 350 ms after the last voiced frame, no window", () => {
  let r = run({ voicedUntil: 9980 });
  assert.equal(r.t.heardAfterLift, false);
  assert.equal(r.t.why, "quiet");
  assert.ok(r.doneAt >= 300 && r.doneAt < 360, String(r.doneAt));
  // Frames of speech from before the lift still arriving just after it (batches) are not a slip.
  r = run({ voicedUntil: 10100 });
  assert.equal(r.t.heardAfterLift, false);
  assert.ok(r.doneAt >= 400 && r.doneAt < 480, String(r.doneAt));
});

test("a long talk (slip window, 2026-11-30): released at the last word, the send still waits the window for a re-press", () => {
  let r = run({ voicedUntil: 9980, minMs: 500 });
  assert.equal(r.t.heardAfterLift, false);
  assert.ok(r.doneAt >= 500 && r.doneAt < 540, String(r.doneAt));
  // joinable until then: a press inside it continues the message
  let t = newTail(10000, 500);
  t = tailStep(t, { now: 10400, lastVoicedAt: 9980, lastFrameAt: 10400 });
  assert.equal(t.phase, "window");
  assert.equal(tailJoinable(t), true);
  t = tailStep(t, { now: 10520, lastVoicedAt: 9980, lastFrameAt: 10520 });
  assert.equal(tailJoinable(t), false);
  // a slip's own 1.5 s window is longer: unchanged by a shorter slip window
  r = run({ voicedUntil: 10600, minMs: 500 });
  assert.ok(r.doneAt >= 1500, String(r.doneAt));
  // minMs 0 (short talks, or the setting off): exactly as before
  assert.equal(run({ voicedUntil: 9980, minMs: 0 }).doneAt, run({ voicedUntil: 9980 }).doneAt);
});

test("a slip (speech after the lift): 600 ms quiet ends the grace, the send waits out the 1.5 s re-press window", () => {
  const r = run({ voicedUntil: 10200 });
  assert.equal(r.t.heardAfterLift, true);
  assert.equal(r.t.why, "quiet");
  assert.ok(r.t.graceEndAt - 10200 >= RELEASE_TAIL.quietMs && r.t.graceEndAt - 10200 < RELEASE_TAIL.quietMs + 40, String(r.t.graceEndAt));
  assert.ok(r.doneAt >= RELEASE_TAIL.rejoinMs && r.doneAt < RELEASE_TAIL.rejoinMs + 40, String(r.doneAt));
  assert.deepEqual(r.seen.map((s) => s.phase), ["grace", "window"]);
});

test("he keeps talking: the hard limit ends it 2.5 s after the lift", () => {
  const r = run({ voicedUntil: 20000 });
  assert.equal(r.t.why, "limit");
  assert.ok(r.doneAt >= RELEASE_TAIL.maxMs && r.doneAt < RELEASE_TAIL.maxMs + 40, String(r.doneAt));
});

test("a slip with a pause past 1.5 s: the send goes when the pause is long enough", () => {
  const r = run({ voicedUntil: 11500 });
  assert.equal(r.t.why, "quiet");
  assert.ok(r.doneAt >= 2060 && r.doneAt < 2140, String(r.doneAt)); // about 1500 + 600 (32 ms frames)
});

test("speech again in the window goes back to listening", () => {
  const r = run({ voicedUntil: 10200, talkAgain: [10900, 11000] });
  assert.deepEqual(r.seen.map((s) => s.phase), ["grace", "window", "grace", "window"]);
  assert.ok(r.doneAt >= 1560 && r.doneAt < 1640, String(r.doneAt)); // about 1000 + 600
});

test("the capture stops in a slip's tail: it ends (lost), still after the re-press window", () => {
  const r = run({ voicedUntil: 20000, framesUntil: 10300 });
  assert.equal(r.t.why, "lost");
  assert.ok(r.doneAt >= RELEASE_TAIL.rejoinMs && r.doneAt < RELEASE_TAIL.rejoinMs + 40, String(r.doneAt));
});

test("a press continues the message only while its send is held back", () => {
  // A slip: joinable through the grace and the window, not after the send.
  let t = newTail(10000);
  assert.equal(tailJoinable(t), true);
  t = tailStep(t, { now: 10300, lastVoicedAt: 10250, lastFrameAt: 10300 });
  assert.equal(t.phase, "grace");
  t = tailStep(t, { now: 10900, lastVoicedAt: 10250, lastFrameAt: 10900 });
  assert.equal(t.phase, "window");
  assert.equal(tailJoinable(t), true);
  t = tailStep(t, { now: 11500, lastVoicedAt: 10250, lastFrameAt: 11500 });
  assert.equal(t.done, true);
  assert.equal(tailJoinable(t), false); // sent: a new press is a new message
  assert.equal(tailStep(t, { now: 99999 }), t); // done stays done
  // The normal case: done as soon as the short grace ends; a press after that is a new message.
  let u = newTail(10000);
  u = tailStep(u, { now: 10400, lastVoicedAt: 10000, lastFrameAt: 10400 });
  assert.equal(u.done, true);
  assert.equal(tailJoinable(u), false);
  assert.equal(tailJoinable(null), false);
});

console.log(`${passed} passed`);
