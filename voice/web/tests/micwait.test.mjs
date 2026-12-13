// Run: node web/tests/micwait.test.mjs
// A10 (2026-12-06): every mic "connecting" state ends (micwait.js), and the rebuild funnel
// takes a forced request (micstart.js). Casey, Dec 5: [the owner's words, omitted]
// 
import assert from "node:assert/strict";
import { stuckStep, autoRetryMs, hungCounts, connectingLabel, labelLife, zeroHold, MIC_STUCK_MS, HUNG_LIMIT_MS, MIC_BACKOFF_STEADY_MS, ZERO_HOLD_DB } from "../micwait.js";
import { RebuildFunnel } from "../micstart.js";

let passed = 0;
const test = (n, f) => { f(); passed++; console.log(`ok - ${n}`); };

test("Starting... and Mic paused... are retried after 10 s, never left forever", () => {
  assert.equal(MIC_STUCK_MS, 10000);
  for (const health of ["starting", "recovering"]) {
    assert.equal(stuckStep({ health, stuckMs: 0 }), "wait");
    assert.equal(stuckStep({ health, stuckMs: 9999 }), "wait");
    assert.equal(stuckStep({ health, stuckMs: 10000 }), "force");
    assert.equal(stuckStep({ health, stuckMs: 60 * 60000 }), "force");
  }
  assert.equal(stuckStep({ health: "ok", stuckMs: 1e9 }), "wait");
  assert.equal(stuckStep({ health: "lost", stuckMs: 1e9 }), "wait"); // the automatic retries own it
});

test("automatic retries: 1, 3, 10 s, then every 10 s (was 30 s)", () => {
  assert.deepEqual([1, 2, 3, 4, 9].map(autoRetryMs), [3000, 10000, MIC_BACKOFF_STEADY_MS, MIC_BACKOFF_STEADY_MS, MIC_BACKOFF_STEADY_MS]);
  assert.equal(MIC_BACKOFF_STEADY_MS, 10000);
});

test("a hung native op holds rebuilds back for 20 s, not for good", () => {
  assert.equal(HUNG_LIMIT_MS, 20000);
  assert.equal(hungCounts(1000, 1000 + 19999), true);
  assert.equal(hungCounts(1000, 1000 + 20000), false);
  assert.equal(hungCounts(0, 5), false);
});

test("the funnel: a forced request rebuilds past alive and spaced; a start still declines it", () => {
  let t = 100000;
  const f = new RebuildFunnel({ now: () => t, spacingMs: 15000 });
  assert.equal(f.decide({ frameAgoMs: 10, soundAgoMs: 10 }), "alive");
  assert.equal(f.decide({ frameAgoMs: 10, soundAgoMs: 10, force: true }), "rebuild");
  f.noteRebuild();
  t += 1000;
  assert.equal(f.decide({ frameAgoMs: 1e9, soundAgoMs: 1e9 }), "spaced");
  assert.equal(f.decide({ frameAgoMs: 1e9, soundAgoMs: 1e9, force: true }), "rebuild");
  assert.equal(f.decide({ starting: true, force: true }), "starting");
});

test("which labels must end by themselves", () => {
  for (const s of ["Starting...", "Starting microphone...", "Still connecting the mic...", "Resuming audio...", "Reconnecting the microphone", "Mic paused..."]) assert.equal(connectingLabel(s), true, s);
  for (const s of ["Hands-free", "Holding", "Mic failed, tap to retry", "Waiting for Hey", "", null]) assert.equal(connectingLabel(s), false, String(s));
});

test("a label set outside renderMic: kept while true, redrawn once its state is gone, waits on a running start", () => {
  assert.equal(labelLife({ same: true, busy: false }), "keep");
  assert.equal(labelLife({ same: false, busy: true }), "later");
  assert.equal(labelLife({ same: false, busy: false }), "redraw");
});

test("a hold of pure digital silence is a mic failure; a quiet room or a tap is not", () => {
  assert.equal(ZERO_HOLD_DB, -110);
  assert.equal(zeroHold(-120, 2.1), true); // all zeros (rmsDb's floor)
  assert.equal(zeroHold(-113.4, 4), true); // Dec 6 12:36 AM
  assert.equal(zeroHold(-92, 3), false); // a pause press after playback: a live mic
  assert.equal(zeroHold(-62, 3), false);
  assert.equal(zeroHold(-120, 0.3), false); // a tap
  assert.equal(zeroHold(NaN, 3), false);
});

console.log(`${passed} passed`);
