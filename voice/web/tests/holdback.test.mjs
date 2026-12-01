// Run: node web/tests/holdback.test.mjs
// A remote button's talk waits a moment after release (web/holdback.js): cancel, send silently,
// talk again, or the window closing.
import assert from "node:assert/strict";
import { HoldBack, holdBackSec, hasUndoButton, HOLD_BACK_DEFAULT_SEC } from "../holdback.js";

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
