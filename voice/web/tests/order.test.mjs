// The transcript is always in time order (order.js), whatever order the items arrive in.
//   node --test web/tests/order.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { place, inOrder, historyTimes, SentTimes, atOf, stamp } from "../order.js";

// A small fake DOM: just what order.js uses.
class Box {
  constructor() {
    this.kids = [];
  }
  get firstElementChild() {
    return this.kids[0] || null;
  }
  get lastElementChild() {
    return this.kids[this.kids.length - 1] || null;
  }
  insertBefore(el, next) {
    if (el.parentNode) el.parentNode.kids.splice(el.parentNode.kids.indexOf(el), 1);
    const i = next ? this.kids.indexOf(next) : this.kids.length;
    this.kids.splice(i < 0 ? this.kids.length : i, 0, el);
    el.parentNode = this;
  }
}
class El {
  constructor(name) {
    this.name = name;
    this.dataset = {};
    this.parentNode = null;
  }
  get nextElementSibling() {
    const k = this.parentNode?.kids || [];
    return k[k.indexOf(this) + 1] || null;
  }
  get previousElementSibling() {
    const k = this.parentNode?.kids || [];
    const i = k.indexOf(this);
    return i > 0 ? k[i - 1] : null;
  }
}
const names = (box) => box.kids.map((e) => e.name);

function* permutations(a) {
  if (a.length <= 1) return yield a.slice();
  for (let i = 0; i < a.length; i++) {
    const rest = [...a.slice(0, i), ...a.slice(i + 1)];
    for (const p of permutations(rest)) yield [a[i], ...p];
  }
}

const T = (h, m, s = 0) => Date.UTC(2026, 10, 19, 9 + h - 1, m, s); // 1:mm AM PST as ms

test("a new item goes where its time puts it; ties keep arrival order", () => {
  const box = new Box();
  place(box, new El("b"), { at: 2000 });
  place(box, new El("d"), { at: 4000 });
  place(box, new El("a"), { at: 1000 });
  place(box, new El("c"), { at: 3000 });
  place(box, new El("c2"), { at: 3000 });
  assert.deepEqual(names(box), ["a", "b", "c", "c2", "d"]);
  assert.ok(inOrder(box));
});

test("placing an item again (a redraw, a reconnect) is idempotent", () => {
  const box = new Box();
  const els = [1, 2, 3].map((n) => place(box, new El(`m${n}`), { at: n * 1000 }));
  for (const e of els) place(box, e);
  assert.deepEqual(names(box), ["m1", "m2", "m3"]);
  place(box, els[0], { at: 5000 }); // a new time moves it
  assert.deepEqual(names(box), ["m2", "m3", "m1"]);
});

test("moving an item above the bottom goes through keep (the reader's place); appending does not", () => {
  const box = new Box();
  let kept = 0;
  const keep = (fn) => (kept++, fn());
  place(box, new El("a"), { at: 1000, keep });
  place(box, new El("c"), { at: 3000, keep });
  assert.equal(kept, 0);
  place(box, new El("b"), { at: 2000, keep });
  assert.equal(kept, 1);
  assert.deepEqual(names(box), ["a", "b", "c"]);
});

test("every arrival order of a mixed set renders in time order (with the one reply exception)", () => {
  // History (bluemac, about 100 s fast): his 1:03 message, its reply stamped before it, a note.
  const history = [
    { role: "user", text: "Are you there?", ts: new Date(T(1, 3, 40)).toISOString() },
    { role: "assistant", text: "Yes, I'm here.", ts: new Date(T(1, 2, 5)).toISOString() }, // skewed: before his message
    { role: "compaction", text: "summary", ts: new Date(T(1, 0, 0)).toISOString() },
  ];
  const sent = new SentTimes(null, { now: () => T(1, 10) }); // a fixed clock: the 3-day window is relative to now
  sent.note("s", "Are you there?", T(1, 3, 37)); // the phone's send time (on his bubble)
  const times = historyTimes(history, sent.matcher("s"));
  assert.equal(times[0], T(1, 3, 37)); // his message: the phone's time, not the transcript's
  assert.equal(times[1], T(1, 3, 37) + 1); // the reply never above the message it answers
  const items = [
    { name: "compaction", at: times[2] },
    { name: "his 1:03 (history)", at: times[0] },
    { name: "reply (skewed, clamped)", at: times[1] },
    { name: "note 1:04", at: T(1, 4, 0) },
    { name: "his 1:05 (sending)", at: T(1, 5, 21) },
    { name: "live reply 1:05", at: T(1, 5, 37) },
  ];
  const want = [...items].sort((a, b) => a.at - b.at).map((x) => x.name);
  let n = 0;
  for (const order of permutations(items)) {
    const box = new Box();
    const els = order.map((x) => place(box, new El(x.name), { at: x.at }));
    // a reconnect replay: some arrive again
    for (const e of els.filter((_, i) => i % 2)) place(box, e);
    assert.deepEqual(names(box), want, `arrival order: ${order.map((x) => x.name).join(", ")}`);
    assert.ok(inOrder(box));
    n++;
  }
  assert.equal(n, 720);
});

test("regression, TIDE OS 1:05 AM PST 2026-11-19: his pending 1:05 message never sits above his delivered 1:03 one", () => {
  // The sequence that drew it wrong: the history load (an empty answer) kept what was drawn
  // while it loaded (his 1:05 message, sending), then redrew his delivered 1:03 message.
  const box = new Box();
  const none = place(box, new El("No history yet."), { at: 0 });
  const pending = place(box, new El("1:05 sending"), { at: T(1, 5, 21) });
  place(box, new El("1:03 delivered (redrawn)"), { at: T(1, 3, 37) });
  assert.deepEqual(names(box), ["No history yet.", "1:03 delivered (redrawn)", "1:05 sending"]);
  place(box, pending); // the delivered tick repaint
  place(box, none);
  assert.deepEqual(names(box), ["No history yet.", "1:03 delivered (redrawn)", "1:05 sending"]);
});

test("an element with no time is a stop: nothing is placed above it", () => {
  const box = new Box();
  place(box, new El("a"), { at: 1000 });
  const s = new El("unstamped");
  box.insertBefore(s, null);
  place(box, new El("early"), { at: 10 });
  assert.deepEqual(names(box), ["a", "unstamped", "early"]);
});

test("historyTimes: a reply clamps only when it would sort above his message; others keep their time", () => {
  const h = [
    { role: "user", text: "one", ts: 1000 },
    { role: "assistant", text: "r1", ts: 2000 },
    { role: "user", text: "two", ts: 5000 },
    { role: "assistant", text: "r2", ts: 4000 },
    { role: "assistant", text: "r3", ts: 6000 },
    { role: "user", text: "three", ts: 7000, at: 6500 }, // bridge-corrected time wins over ts
  ];
  assert.deepEqual(historyTimes(h), [1000000, 2000000, 5000000, 5000001, 6000000, 6500000]);
});

test("SentTimes: each record matches one history message, in order, within the window; survives a reload", () => {
  const store = new Map();
  const ls = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const s = new SentTimes(ls, { now: () => T(1, 10) });
  s.note("a", "Yes", T(1, 0));
  s.note("a", "Yes", T(1, 5));
  s.note("b", "Yes", T(1, 6));
  const again = new SentTimes(ls, { now: () => T(1, 10) });
  const m = again.matcher("a");
  assert.equal(m({ role: "user", text: "yes.", ts: new Date(T(1, 0, 3)).toISOString() }), T(1, 0));
  assert.equal(m({ role: "user", text: "Yes", ts: new Date(T(1, 5, 2)).toISOString() }), T(1, 5));
  assert.ok(Number.isNaN(m({ role: "user", text: "Yes", ts: new Date(T(1, 9)).toISOString() }))); // used up
  assert.ok(Number.isNaN(again.matcher("a")({ role: "user", text: "Yes", ts: new Date(T(2, 0)).toISOString() }))); // too long after
  assert.ok(Number.isNaN(again.matcher("c")({ role: "user", text: "Yes", ts: new Date(T(1, 0)).toISOString() })));
});

test("SentTimes works with no storage at all, and with storage that throws", () => {
  const bad = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
  for (const st of [null, bad]) {
    const s = new SentTimes(st, { now: () => T(1, 10) });
    s.note("a", "hello there", T(1, 0));
    assert.equal(s.matcher("a")({ role: "user", text: "hello there", ts: T(1, 0, 4) }), T(1, 0));
  }
});

test("a new time is a new arrival: re-stamped in the same millisecond, it goes after", () => {
  const e = stamp(new El("x"), 1700000000); // seconds
  assert.equal(atOf(e), 1700000000000);
  const box = new Box();
  const act = place(box, new El("activity"), { at: 5000 });
  place(box, new El("reply"), { at: 5000 });
  place(box, act, { at: 5000 }); // the activity line moved under the reply, same ms
  assert.deepEqual(names(box), ["reply", "activity"]);
  place(box, act); // placed again without a new time: stays
  assert.deepEqual(names(box), ["reply", "activity"]);
});
