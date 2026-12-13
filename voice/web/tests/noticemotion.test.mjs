// noticemotion.test.mjs: the notices at the top, fresh on top for 20 s, then their priority place
// (Casey, Dec 6, 3:05 PM: [the owner's words, omitted]
// ), and the
// tap guard while they move.
//   node web/tests/noticemotion.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { FreshClock, freshOrder, freshSecOf, tapGuarded, FRESH_SEC, SETTLE_MS, TAP_GUARD_MS } from "../noticemotion.js";
import { openItems, byPriority } from "../rapidfire.js";

const T0 = 1_800_000_000_000;
const S = 1000;
const F = FRESH_SEC * S;
// Priority order as openItems gives it: P (a permission prompt) above N (news).
const item = (sid, key, at, extra = {}) => ({ sid, key, at, keyAt: { [key]: at }, ...extra });
const order = (items, clock, now, freshMs = F) => freshOrder(items, (sid) => clock.startOf(sid), now, freshMs).list.map((c) => c.sid);
const started = (startedAt = T0 - 60 * S) => new FreshClock(startedAt);

test("the default is 20 s; garbage reads as 20; 0 is off; negative is 0", () => {
  assert.equal(FRESH_SEC, 20);
  assert.equal(freshSecOf(undefined), 20);
  assert.equal(freshSecOf("x"), 20);
  assert.equal(freshSecOf(true), 20);
  assert.equal(freshSecOf(0), 0);
  assert.equal(freshSecOf(-3), 0);
  assert.equal(freshSecOf("7"), 7);
  assert.equal(freshSecOf(9999), 600);
});

test("a fresh notice sits on top over a higher-priority one (a prompt), then returns to its place after 20 s", () => {
  const clock = started();
  const P = item("P", "prompt:P:1", T0 - 300 * S); // an old prompt: higher priority
  clock.note([P], T0 - 60 * S); // already there
  const N = item("N", "reply:N:n1", T0); // a news reply arriving now
  const items = [P, N]; // the priority order (byPriority)
  clock.note(items, T0);
  assert.deepEqual(order(items, clock, T0), ["N", "P"], "fresh on top");
  assert.deepEqual(order(items, clock, T0 + 19.9 * S), ["N", "P"], "still within its 20 s");
  assert.deepEqual(order(items, clock, T0 + 20 * S), ["P", "N"], "its time ended: priority order");
  const r = freshOrder(items, (sid) => clock.startOf(sid), T0 + 5 * S, F);
  assert.deepEqual(r.fresh, [{ sid: "N", start: T0, until: T0 + F }]);
});

test("two fresh ones: the newest on top, each with its own 20 s", () => {
  const clock = started();
  const P = item("P", "prompt:P:1", T0 - 300 * S);
  const A = item("A", "reply:A:a1", T0);
  const B = item("B", "reply:B:b1", T0 + 5 * S);
  clock.note([P, A], T0);
  clock.note([P, A, B], T0 + 5 * S);
  const items = [P, A, B];
  assert.deepEqual(order(items, clock, T0 + 6 * S), ["B", "A", "P"]);
  assert.deepEqual(order(items, clock, T0 + 21 * S), ["B", "P", "A"], "A's 20 s ended, B's has not");
  assert.deepEqual(order(items, clock, T0 + 26 * S), ["P", "A", "B"]);
});

test("a re-render, a count going down or a reason seen before never makes it fresh again", () => {
  const clock = started();
  const N = item("N", "reply:N:n1", T0 - 60 * S, { n: 3 });
  const P = item("P", "prompt:P:1", T0 - 300 * S);
  clock.note([P, N], T0 - 50 * S);
  assert.deepEqual(clock.note([N], T0), [], "the same keys");
  assert.deepEqual(clock.note([{ ...N, n: 2 }], T0 + S), [], "a count going down");
  assert.deepEqual(order([P, N], clock, T0 + S), ["P", "N"]);
  // A new reply of N: fresh again, from its own time.
  const N2 = { ...N, key: "reply:N:n2", keyAt: { "reply:N:n1": T0 - 60 * S, "reply:N:n2": T0 + 2 * S } };
  assert.deepEqual(clock.note([P, N2], T0 + 2 * S), [{ sid: "N", start: T0 + 2 * S }]);
  assert.deepEqual(order([P, N2], clock, T0 + 3 * S), ["N", "P"]);
});

test("a reload keeps the remaining time: a notice 15 s old at reload is fresh 5 s more; an old one is not fresh", () => {
  const clock = new FreshClock(T0); // the page just loaded
  const P = item("P", "prompt:P:1", T0 - 300 * S);
  const N = item("N", "reply:N:n1", T0 - 15 * S);
  const O = item("O", "reply:O:o1", T0 - 120 * S);
  clock.note([P, N, O], T0);
  assert.deepEqual(order([P, N, O], clock, T0), ["N", "P", "O"]);
  assert.deepEqual(order([P, N, O], clock, T0 + 5 * S), ["P", "N", "O"], "5 s later its time is over");
});

test("a reason with no time of its own (an ask) restored at load is not fresh; one that comes later is", () => {
  const clock = new FreshClock(T0);
  const P = item("P", "prompt:P:1", T0 - 300 * S);
  const A = item("A", "ask:1", 0);
  clock.note([P, A], T0 + 2 * S);
  assert.deepEqual(order([P, A], clock, T0 + 2 * S), ["P", "A"], "restored by the reload");
  const B = item("B", "ask:2", 0);
  const now = T0 + SETTLE_MS + 1;
  clock.note([P, A, B], now);
  assert.deepEqual(order([P, A, B], clock, now), ["B", "P", "A"], "a new ask after the page settled");
});

test("an event dated ahead of this clock counts from now (never fresh for longer than 20 s)", () => {
  const clock = started();
  const N = item("N", "reply:N:n1", T0 + 60 * S);
  clock.note([N], T0);
  assert.equal(clock.startOf("N"), T0);
});

test("setting 0 turns it off: the priority order only", () => {
  const clock = started();
  const P = item("P", "prompt:P:1", T0 - 300 * S);
  const N = item("N", "reply:N:n1", T0);
  clock.note([P, N], T0);
  assert.deepEqual(order([P, N], clock, T0, 0), ["P", "N"]);
  assert.deepEqual(freshOrder([P, N], (sid) => clock.startOf(sid), T0, 0).fresh, []);
});

test("openItems dates a reply the receipts know by when it reached this page (keyAt), not its turn's start", () => {
  const NOW = T0;
  const NEWS = ["The board is routed.", "Should I order it?"];
  const rec = { N: [{ turn_id: "n1", texts: NEWS, sentences: 2, heard: 0, seen: null, ended: true, t0: (NOW - 300 * S) / 1000 }] };
  const held = { N: NEWS.map((text, index) => ({ text, meta: { turn_id: "n1", index, at: NOW - 3 * S } })) };
  const [c] = openItems({ now: NOW, receipts: rec, held });
  assert.equal(c.sid, "N");
  assert.equal(c.keyAt["reply:N:n1"], NOW - 3 * S);
  const [d] = openItems({ now: NOW, receipts: rec });
  assert.equal(d.keyAt["reply:N:n1"], NOW - 300 * S, "without a held copy: the receipts' time");
  assert.equal(typeof byPriority, "function");
});

test("tap guard: within 300 ms of a move, a press on a notice that moved under the finger is ignored; the same one is not", () => {
  const before = [{ sid: "A", left: 0, top: 10, right: 300, bottom: 56 }, { sid: "B", left: 0, top: 62, right: 300, bottom: 108 }];
  const at = 1000;
  assert.deepEqual(tapGuarded({ downAt: at + 100, reorderAt: at, before, x: 50, y: 30, sid: "B" }), { guard: true, was: "A" }, "B moved into A's place");
  assert.deepEqual(tapGuarded({ downAt: at + 100, reorderAt: at, before, x: 50, y: 30, sid: "A" }), { guard: false, was: "A" }, "the same one");
  assert.equal(tapGuarded({ downAt: at + TAP_GUARD_MS, reorderAt: at, before, x: 50, y: 30, sid: "B" }).guard, false, "300 ms later");
  assert.equal(tapGuarded({ downAt: at + 100, reorderAt: at, before, x: 50, y: 130, sid: "C" }).guard, true, "a place that was empty in a stack that had notices");
  assert.equal(tapGuarded({ downAt: at + 100, reorderAt: at, before: [], x: 50, y: 30, sid: "A" }).guard, false, "nothing was there: the first notice");
  assert.equal(tapGuarded({ downAt: at - 5, reorderAt: at, before, x: 50, y: 30, sid: "B" }).guard, false, "pressed before the move");
  assert.equal(tapGuarded({ downAt: at, reorderAt: 0, before, x: 50, y: 30, sid: "B" }).guard, false, "never moved");
});
