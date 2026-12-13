// Run: node web/tests/holdback.test.mjs
// A remote button's talk waits a moment after release (web/holdback.js): cancel, send silently,
// talk again, or the window closing.
import assert from "node:assert/strict";
import { HoldBack, holdBackSec, hasUndoButton, HOLD_BACK_DEFAULT_SEC, slipWindowSec, longHold, releaseWindowMs, SLIP_WINDOW_DEFAULT_SEC, SLIP_LONG_HOLD_MS } from "../holdback.js";

let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log("ok  ", name);
  } catch (e) {
    failed++;
    console.log("FAIL", name, "\n   ", e?.message || e);
  }
}
function rig() {
  const c = { t: 0, pending: [], logs: [] };
  c.timer = (fn, ms) => c.pending.push([c.t + ms, fn]);
  c.until = (t) => {
    c.pending.sort((a, b) => a[0] - b[0]);
    while (c.pending.length && c.pending[0][0] <= t) {
      const [at, fn] = c.pending.shift();
      c.t = at;
      fn();
    }
    c.t = t;
  };
  c.hb = new HoldBack({ now: () => c.t, timer: c.timer, log: (ev, d) => c.logs.push(d) });
  return c;
}

await test("the setting: 0 to 4 s in half seconds, 0.5 by default", () => {
  assert.equal(HOLD_BACK_DEFAULT_SEC, 0.5);
  assert.equal(holdBackSec(undefined), 0.5);
  assert.equal(holdBackSec(null), 0.5);
  assert.equal(holdBackSec("x"), 0.5);
  assert.equal(holdBackSec(0), 0);
  assert.equal(holdBackSec(9), 4);
  assert.equal(holdBackSec(-1), 0);
  assert.equal(holdBackSec(1.3), 1.5);
});
await test("only a talk from a button whose device has Cancel or Send silently on another button", () => {
  const smart = { ptt: { press: null, hold: "talk" }, ch_up: { press: "cancel", hold: null }, ch_down: { press: "sendQuiet", hold: null } };
  assert.equal(hasUndoButton(smart, "ptt"), true);
  assert.equal(hasUndoButton({ ptt: { hold: "talk" }, ch_up: { press: "next" } }, "ptt"), false);
  assert.equal(hasUndoButton({ ptt: { hold: "talk", press: "cancel" } }, "ptt"), false, "its own press does not count");
});
await test("nothing pressed: it goes when the window closes (1.5 s after release)", async () => {
  const c = rig();
  const w = c.hb.open(7, 1500);
  let v = null;
  c.hb.wait(w).then((x) => (v = x));
  c.until(1499);
  await null;
  assert.equal(v, null);
  c.until(1500);
  await null;
  assert.equal(v, "send");
});
await test("Left inside the window: cancelled, at once; Right: a silent send, at once; too late: not taken", async () => {
  const c = rig();
  const w = c.hb.open(1, 1500);
  c.until(800);
  assert.equal(c.hb.act("cancel"), true);
  assert.equal(await c.hb.wait(w), "cancel");
  const w2 = c.hb.open(2, 1500);
  c.until(1200);
  assert.equal(c.hb.act("quiet"), true);
  assert.equal(await c.hb.wait(w2), "quiet");
  const w3 = c.hb.open(3, 500);
  c.until(3000);
  assert.equal(c.hb.act("cancel"), true, "past the window but not posted yet (still transcribing): still taken back");
  assert.equal(c.hb.outcome(w3), "cancel");
  const w4 = c.hb.open(4, 500);
  c.until(5000);
  c.hb.posted(w4);
  assert.equal(c.hb.act("cancel"), false, "posted: nothing here can reach it (the soft thud)");
  assert.equal(c.hb.outcome(w4), "send");
  const w5 = c.hb.open(5, 500);
  c.until(7000);
  assert.equal(c.hb.act("quiet"), true);
  assert.equal(c.hb.outcome(w5), "quiet", "late Right: still made silent");
  assert.equal(c.hb.act("send"), false);
});
await test("talking again ends the window early: the earlier message goes now", async () => {
  const c = rig();
  const w = c.hb.open(1, 1500);
  c.until(300);
  c.hb.close("send");
  assert.equal(await c.hb.wait(w), "send");
  const w2 = c.hb.open(2, 1500);
  const w3 = c.hb.open(3, 1500); // a second release before the first window closed
  assert.equal(await c.hb.wait(w2), "send");
  assert.equal(c.hb.forToken(3), w3);
  assert.equal(c.hb.forToken(2), null);
});
await test("no longer reachable once cancelled, or long after (a message dropped as silence never posts)", () => {
  const c = rig();
  c.hb.open(1, 500);
  assert.equal(c.hb.reachable, true);
  c.hb.act("cancel");
  assert.equal(c.hb.reachable, false, "cancelled: a later Cancel finds nothing");
  c.hb.open(2, 500);
  c.until(9000);
  assert.equal(c.hb.reachable, false);
});
await test("join (a slipped finger held again): decided only while undecided; then out of reach; the clip rides along", async () => {
  const c = rig();
  const w = c.hb.open(1, 500);
  w.clip = Promise.resolve("pcm1");
  c.until(51);
  c.hb.extend();
  c.until(651);
  assert.equal(c.hb.act("join"), true);
  assert.equal(await c.hb.wait(w), "join");
  assert.equal(c.hb.outcome(w), "join");
  assert.equal(await w.clip, "pcm1");
  assert.equal(c.hb.reachable, false, "it lives in the new hold now: Cancel acts on that hold");
  assert.equal(c.hb.act("cancel"), false);
  assert.equal(c.hb.act("join"), false);
  c.until(5000);
  assert.equal(c.hb.outcome(w), "join", "the extension's timeout does not send it");
  const w2 = c.hb.open(1, 500); // the joined hold's release: its own window, one message
  c.until(5500);
  assert.equal(await c.hb.wait(w2), "send");
  const w3 = c.hb.open(3, 500);
  c.until(6100);
  assert.equal(c.hb.act("join"), false, "already gone: no join");
  assert.equal(c.hb.outcome(w3), "send");
});
// ---- a long talk let go by accident (2026-11-30): the slip window ----
await test("slip setting: 0 to 2 s in tenths, 0.5 by default, 0 is off", () => {
  assert.equal(SLIP_WINDOW_DEFAULT_SEC, 0.5);
  assert.equal(SLIP_LONG_HOLD_MS, 3000);
  assert.equal(slipWindowSec(undefined), 0.5);
  assert.equal(slipWindowSec(null), 0.5);
  assert.equal(slipWindowSec("x"), 0.5);
  assert.equal(slipWindowSec(true), 0.5);
  assert.equal(slipWindowSec(0), 0);
  assert.equal(slipWindowSec(0.74), 0.7);
  assert.equal(slipWindowSec(9), 2);
  assert.equal(slipWindowSec(-1), 0);
});
await test("threshold: a talk of 3 s or more is long; shorter ones keep the hold-back exactly", () => {
  assert.equal(longHold(2999, 500), false);
  assert.equal(longHold(3000, 500), true);
  assert.equal(longHold(60000, 0), false, "setting 0: off");
  assert.equal(releaseWindowMs(2999, 0, 500), 0, "short talk, hold-back off: no added delay");
  assert.equal(releaseWindowMs(2000, 500, 500), 500, "short talk: the hold-back as before");
  assert.equal(releaseWindowMs(2000, 1500, 500), 1500);
  assert.equal(releaseWindowMs(3000, 0, 500), 500, "long talk: the slip window even with the hold-back off");
  assert.equal(releaseWindowMs(8000, 1500, 500), 1500, "long talk: never shorter than the hold-back");
  assert.equal(releaseWindowMs(8000, 0, 0), 0, "setting 0: as before");
});
await test("window: a long talk released, no press: it goes when the window closes, end cue then", async () => {
  const c = rig();
  const cue = [];
  const w = c.hb.open(1, releaseWindowMs(5000, 0, 500), { onSettle: (k) => cue.push([k, c.t]) });
  assert.ok(w);
  c.until(499);
  assert.deepEqual(cue, [], "no end cue inside the window");
  c.until(500);
  assert.deepEqual(cue, [["send", 500]]);
  assert.equal(await c.hb.wait(w), "send");
});
await test("re-press inside the window, held: the same message goes on, no end cue in between", async () => {
  const c = rig();
  const cue = [];
  const w = c.hb.open(1, 500, { onSettle: (k) => cue.push(k) });
  c.until(300);
  assert.equal(c.hb.windowOpen, true);
  c.hb.extend(); // the re-press began: undecided until it is a tap or a hold
  c.until(900); // past the window: still held for the press
  assert.deepEqual(cue, []);
  assert.equal(c.hb.act("join"), true); // held past the tap line
  assert.equal(await c.hb.wait(w), "join");
  assert.deepEqual(cue, ["join"], "settled as a join: the caller plays no end cue");
  c.until(5000);
  assert.deepEqual(cue, ["join"], "never a second verdict");
});
await test("cancel during the window (two taps): nothing goes; one tap: silent", async () => {
  let c = rig();
  let cue = [];
  let w = c.hb.open(1, 500, { onSettle: (k) => cue.push(k) });
  c.until(200);
  c.hb.extend();
  c.until(700);
  assert.equal(c.hb.act("cancel"), true);
  assert.equal(c.hb.outcome(w), "cancel");
  assert.deepEqual(cue, ["cancel"]);
  c = rig();
  cue = [];
  w = c.hb.open(1, 500, { onSettle: (k) => cue.push(k) });
  c.until(200);
  c.hb.extend();
  c.until(700);
  assert.equal(c.hb.act("quiet"), true);
  assert.deepEqual(cue, ["quiet"]);
});
await test("a re-press after the window is a new message", async () => {
  const c = rig();
  const w = c.hb.open(1, 500);
  c.until(600);
  assert.equal(c.hb.windowOpen, false);
  assert.equal(c.hb.act("join"), false, "too late: the first one went");
  assert.equal(await c.hb.wait(w), "send");
});
await test("short talk with the hold-back off: no window at all (unchanged)", () => {
  const c = rig();
  assert.equal(c.hb.open(1, releaseWindowMs(2500, 0, 500)), null);
});
await test("window 0: nothing is held", () => {
  const c = rig();
  assert.equal(c.hb.open(1, 0), null);
  assert.equal(c.hb.reachable, false);
  assert.equal(c.hb.act("cancel"), false);
});

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("all passed");
