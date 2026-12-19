// Run: node web/tests/attention.test.mjs
// Spoken attention requests, the page's part (attention.js, L-125): urgent in the first gap after
// the reply that is playing; routine only in a real pause; never while he talks, while a call
// holds the audio, while muted or on a device that is not the one speaking; the setting.
import assert from "node:assert/strict";
import { urgentGap, routineGap, wantSay, notices, noticeWords, modeOf, busy, BusyClock, SETTLE_MS, ROUTINE_QUIET_MS } from "../attention.js";

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok ${name}`); };
const NOW = 10_000_000;
const calm = (over = {}) => ({ now: NOW, replyAt: NOW - 60000, playEnd: NOW - 60000, busyAt: NOW - 60000, ...over });
const due = (urgent, routine) => ({ due: { urgent, routine }, items: [] });

t("urgent gap: right after a reply, never over one", () => {
  assert.equal(urgentGap(calm()), true);
  assert.equal(urgentGap(calm({ speaking: true })), false);
  assert.equal(urgentGap(calm({ playEnd: NOW - SETTLE_MS + 100 })), false); // the reply just ended
  assert.equal(urgentGap(calm({ playEnd: NOW - SETTLE_MS })), true);
  assert.equal(urgentGap(calm({ replyAt: NOW - 500 })), false); // a reply is still streaming
  assert.equal(urgentGap(calm({ thinking: true, awaiting: true })), true); // a turn in flight is fine for urgent
});

t("never while he talks, a call, muted, away, or another device speaks", () => {
  for (const k of ["talking", "waiting", "away", "quiet", "muted", "interrupted", "elsewhere"]) {
    assert.equal(urgentGap(calm({ [k]: true })), false, k);
    assert.equal(routineGap(calm({ [k]: true })), false, k);
  }
});

t("routine gap: a real pause only", () => {
  assert.equal(routineGap(calm()), true);
  assert.equal(routineGap(calm({ thinking: true })), false); // a reply is coming
  assert.equal(routineGap(calm({ awaiting: true })), false);
  assert.equal(routineGap(calm({ handoff: true })), false); // in a live handoff
  assert.equal(routineGap(calm({ busyAt: NOW - ROUTINE_QUIET_MS + 1000 })), false); // he was busy moments ago
  assert.equal(routineGap(calm({ playEnd: NOW - 10000 })), false); // a reply ended 10 s ago
  assert.equal(routineGap(calm({ busyAt: NOW - ROUTINE_QUIET_MS })), true);
});

t("wantSay follows what is due, the gap and the setting", () => {
  assert.equal(wantSay(due(false, false), calm()), null);
  assert.deepEqual(wantSay(due(false, true), calm()), { routine: true });
  assert.deepEqual(wantSay(due(true, false), calm({ thinking: true })), { routine: false });
  assert.equal(wantSay(due(false, true), calm({ thinking: true })), null);
  assert.deepEqual(wantSay(due(true, true), calm({ thinking: true })), { routine: false }); // urgent now, routine later
  assert.equal(wantSay(due(true, true), calm(), "off"), null);
  assert.equal(wantSay(due(false, true), calm(), "urgent"), null);
  assert.deepEqual(wantSay(due(true, true), calm(), "urgent"), { routine: false });
  assert.equal(wantSay(null, calm()), null);
  assert.equal(modeOf("bogus"), "on");
  assert.equal(modeOf("urgent"), "urgent");
});

t("busy clock keeps the last busy moment", () => {
  const c = new BusyClock(0);
  assert.equal(c.note({ now: 50 }), 0);
  assert.equal(c.note({ now: 60, speaking: true }), 60);
  assert.equal(c.note({ now: 90 }), 60);
  assert.equal(busy({ handoff: true }), true);
});

t("notices: every request not yet opened or dismissed, said or not (Dec 17); their words", () => {
  const items = [
    { id: "A-1", sid: "s1", agent: "FitBot", tier: "routine", headline: "the daily check-in", said: 1, done: "" },
    { id: "A-2", sid: "s2", agent: "CoinBot", tier: "urgent", headline: "the order", why: "it closes at 5 PM", said: 2, done: "" },
    { id: "A-3", sid: "s3", agent: "DeskBot", tier: "routine", said: 0, done: "" },
    { id: "A-4", sid: "s4", agent: "X", tier: "routine", said: 1, done: "dismissed" },
    { id: "A-5", sid: "s5", agent: "Y", tier: "routine", said: 0, done: "folded" },
    { id: "A-6", sid: "s6", agent: "Z", tier: "routine", said: 0, done: "opened" },
  ];
  assert.deepEqual(notices({ items }).map((x) => x.id), ["A-1", "A-2", "A-3", "A-5"]);
  assert.deepEqual(noticeWords(items[0]), { title: "FitBot would like to talk", text: "the daily check-in" });
  assert.deepEqual(noticeWords(items[1], () => "Coin Bot"), { title: "Urgent: Coin Bot would like to talk", text: "the order. It closes at 5 PM" });
  assert.equal(noticeWords({ agent: "V", hard_block: true, tier: "urgent" }).title, "Urgent: V is blocked and needs you");
});

console.log(`${n} tests passed`);
