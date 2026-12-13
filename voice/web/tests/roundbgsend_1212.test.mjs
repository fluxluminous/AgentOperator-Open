// roundbgsend_1212.test.mjs: Lightning round moves on after a send made while the app is in the
// background (Casey, Dec 12, 2026, approved: [the owner's words, omitted]).
//
// Replayed from client.log (goldmac, round 1c546512, Dec 12): at 3:09:16 to 3:09:20 PM he pressed the
// AirPods button with the phone in his pocket at AntiChat (89e8b92f). The shell sent it itself; the
// page stayed "hidden" while okrbot (f3375cd8) and coinbot (b7db408e) were ready, then on his return
// at 3:10:09 PM stayed "first-action" until he tapped a row at 3:10:19 PM. Before the fix decide
// returned stay "hidden" for every hidden page, and every return armed the first-action hold.
import test from "node:test";
import assert from "node:assert/strict";
import { decide, holdOnReturn, committedNow, visitAfterSwitch } from "../rapidfire.js";

const HIDE = Date.parse("2026-12-12T15:08:43-07:00"); // the app goes to the background
const SEND = Date.parse("2026-12-12T15:09:20-07:00"); // his button send, committed (rapidCommitted "native")
const BACK = Date.parse("2026-12-12T15:10:09-07:00"); // the app comes back to the front
const ME = "89e8b92f";
const queue = [{ sid: "f3375cd8", kind: "live" }, { sid: "b7db408e", kind: "live" }];
const visitSent = { ...visitAfterSwitch(ME, "rapid", HIDE - 30000), sentAt: SEND, playedAfterSend: false };
const base = { on: true, here: true, settled: true, queue, activeId: ME };

test("hidden, the shell can follow, his send committed: he goes to the next ready agent at once", () => {
  const now = SEND + 50;
  const f = { ...base, visible: false, bgFollow: true, visit: visitSent, committed: committedNow(visitSent, now), now };
  assert.deepEqual(decide(f), { act: "move", to: "f3375cd8" });
});

test("hidden without the shell to follow him: stays hidden as before (nothing he could hear)", () => {
  const now = SEND + 50;
  assert.deepEqual(decide({ ...base, visible: false, bgFollow: false, visit: visitSent, committed: true, now }), { act: "stay", why: "hidden" });
});

test("hidden, no send of his (idle in his pocket): nobody moves him", () => {
  const visit = visitAfterSwitch(ME, "rapid", HIDE - 30000);
  assert.deepEqual(decide({ ...base, visible: false, bgFollow: true, visit, committed: false, now: SEND }), { act: "stay", why: "hidden" });
});

test("hidden, a new press after his send: waits for it", () => {
  assert.deepEqual(decide({ ...base, visible: false, bgFollow: true, visit: visitSent, committed: true, pressing: true, now: SEND + 500 }), { act: "stay", why: "hidden" });
});

test("hidden with only his own agent queued: stays (empty), never back to the agent he answered", () => {
  const r = decide({ ...base, queue: [{ sid: ME, kind: "live" }], visible: false, bgFollow: true, visit: visitSent, committed: true, now: SEND + 50 });
  assert.deepEqual(r, { act: "stay", why: "empty" });
});

test("on return after a send made while away: no first-action hold, and he goes on", () => {
  assert.equal(holdOnReturn(visitSent, HIDE), false, "his send from the background was his action");
  // 49 s after the send, its reply heard by the shell meanwhile: the send no longer counts as committed,
  // but it was delivered (answeredAt); nothing plays now, so the next ready agent comes at once.
  const visit = { ...visitSent, answeredAt: SEND + 900 };
  const f = { ...base, visible: true, firstAction: holdOnReturn(visit, HIDE), visit, committed: committedNow(visit, BACK), now: BACK };
  assert.equal(f.committed, false);
  assert.deepEqual(decide(f), { act: "move", to: "f3375cd8" });
});

test("on return soon after the send (still committed): he goes at once", () => {
  const now = SEND + 5000;
  const f = { ...base, visible: true, firstAction: holdOnReturn(visitSent, HIDE), visit: visitSent, committed: committedNow(visitSent, now), now };
  assert.deepEqual(decide(f), { act: "move", to: "f3375cd8" });
});

test("on return with no send while away: the first-action hold stays (A4, Dec 5)", () => {
  const before = { ...visitAfterSwitch(ME, "rapid", HIDE - 30000), sentAt: HIDE - 20000 };
  assert.equal(holdOnReturn(before, HIDE), true, "sent before he left: not a send from the background");
  assert.equal(holdOnReturn(visitAfterSwitch(ME, "rapid", HIDE), HIDE), true, "no send at all");
  assert.equal(holdOnReturn(null, HIDE), true);
  assert.equal(holdOnReturn(visitSent, 0), true, "never hidden: nothing to skip");
  assert.deepEqual(decide({ ...base, visible: true, firstAction: true, visit: before, now: BACK }), { act: "stay", why: "first-action" });
});
