// Run: node web/tests/delivery.test.mjs
// The outbox owns a message until the bridge says delivered (delivery.js), on a fake clock.
import assert from "node:assert/strict";
import { Deliveries, RETRY_MS, retryable, UNKNOWN_AFTER_MS, FAILED_KEEP_MS, QUIET_RETRY_MS, retryShown } from "../delivery.js";

let passed = 0;
const tests = [];
const test = (n, f) => tests.push([n, f]);

function clock() {
  let t = 0;
  let timers = [];
  let seq = 0;
  return {
    now: () => t,
    setTimer: (f, ms) => { const id = ++seq; timers.push({ id, at: t + ms, f }); return id; },
    clearTimer: (id) => { timers = timers.filter((x) => x.id !== id); },
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers[0];
        if (!next || next.at > end) break;
        timers.shift();
        t = next.at;
        next.f();
        for (let i = 0; i < 5; i++) await Promise.resolve();
      }
      t = end;
      for (let i = 0; i < 5; i++) await Promise.resolve();
    },
  };
}

const err = (status, detail = "") => Object.assign(new Error(detail || `HTTP ${status}`), { status, detail });

function rig({ bridge }) {
  const c = clock();
  const store = new Map();
  const changes = [];
  const posts = [];
  const d = new Deliveries({
    post: async (it) => { posts.push(it.id); return bridge.post(it); },
    query: async (ids) => bridge.query(ids),
    store: { put: (r) => store.set(r.id, structuredClone(r)), del: (k) => store.delete(k) },
    now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer,
    onChange: (it, prev) => changes.push([it.id, prev, it.state, it.code || null]),
  });
  return { c, d, store, changes, posts };
}

/** A fake bridge with the new lifecycle: it remembers ids (never queues one twice). */
function lifecycleBridge() {
  const known = new Map();
  const b = {
    down: false, updating: false, refuse: null, typedCount: 0,
    next: { state: "queued" },
    async post(it) {
      if (b.down) throw err(undefined);
      if (b.updating) throw err(503, "bridge updating, send again in a moment");
      if (b.refuse) throw err(b.refuse, "unknown session");
      if (known.has(it.id)) return { ...known.get(it.id), duplicate: true };
      const v = { id: it.id, turn_id: `t-${it.id}`, session_id: it.sid, ...b.next };
      known.set(it.id, v);
      return v;
    },
    async query(ids) {
      if (b.down) throw err(undefined);
      return { items: Object.fromEntries(ids.filter((i) => known.has(i)).map((i) => [i, known.get(i)])) };
    },
    set(id, v) { known.set(id, { ...known.get(id), ...v }); },
    known,
  };
  return b;
}

test("delivered only when the bridge says so; the outbox keeps it until then", async () => {
  const b = lifecycleBridge();
  const { c, d, store, changes } = rig({ bridge: b });
  const r = await d.add({ id: "m1", sid: "s", text: "hello" });
  assert.equal(r.outcome, "accepted");
  assert.equal(d.get("m1").state, "queued");
  assert.ok(store.has("msg:m1"));
  b.set("m1", { state: "typing", code: "unsent_text", reason: "the terminal has unsent text" });
  await c.advance(1000);
  assert.equal(d.get("m1").state, "typing");
  assert.equal(d.get("m1").code, "unsent_text");
  assert.ok(store.has("msg:m1"));
  b.set("m1", { state: "delivered", code: null, reason: null });
  await c.advance(1000);
  assert.equal(d.get("m1").state, "delivered");
  assert.ok(!store.has("msg:m1"));
  assert.deepEqual(changes.map((x) => x[2]), ["posting", "queued", "typing", "delivered"]);
});

test("a network error retries with backoff until it goes out, same id, no duplicate", async () => {
  const b = lifecycleBridge();
  b.down = true;
  const { c, d, posts, store } = rig({ bridge: b });
  const r = await d.add({ id: "m2", sid: "s", text: "offline words" });
  assert.equal(r.outcome, "pending");
  assert.equal(d.get("m2").cause, "offline");
  assert.ok(store.has("msg:m2"));
  await c.advance(RETRY_MS[0] + RETRY_MS[1] + 10);
  assert.equal(posts.length, 3);
  b.down = false;
  await c.advance(RETRY_MS[2]);
  assert.equal(d.get("m2").state, "queued");
  assert.equal(b.known.size, 1);
  b.set("m2", { state: "delivered" });
  await c.advance(1000);
  assert.equal(d.get("m2").state, "delivered");
  await c.advance(60000);
  assert.equal(posts.length, 4); // nothing more after it landed
});

test("offline, in order per session: a newer message waits for the older one, whatever the timers say (2026-11-13)", async () => {
  const b = lifecycleBridge();
  b.down = true;
  const order = [];
  const post0 = b.post;
  b.post = async (it) => { const v = await post0(it); order.push(it.id); return v; };
  const { c, d, posts } = rig({ bridge: b });
  await d.add({ id: "a1", sid: "s", text: "first, said offline" });
  await c.advance(RETRY_MS[0] + RETRY_MS[1] + RETRY_MS[2] + RETRY_MS[3] + 10); // a1's backoff is long now
  const n = posts.length;
  const r = await d.add({ id: "a2", sid: "s", text: "second" });
  assert.equal(r.outcome, "pending");
  assert.equal(r.waiting, true);
  assert.equal(posts.length, n, "a2 is not posted while a1 waits");
  assert.equal(d.get("a2").cause, "offline", "its bubble says why");
  await d.add({ id: "x1", sid: "other", text: "another session goes on its own" });
  b.down = false;
  await c.advance(RETRY_MS[0] + 5); // a fresh message's retry would fire before a1's long one
  assert.ok(!order.includes("a2"), "a2 never goes before a1");
  d.retryNow();
  await c.advance(10);
  assert.deepEqual(order.filter((x) => x !== "x1"), ["a1", "a2"]);
  // A said-before order (a recording kept offline, sent later) goes before a typed one made earlier.
  b.down = true;
  await d.add({ id: "t1", sid: "s", text: "typed", created: 1000 });
  await d.add({ id: "v1", sid: "s", text: "voice", created: 5000, order: 500 });
  b.down = false;
  order.length = 0;
  d.retryNow();
  await c.advance(10);
  assert.deepEqual(order, ["v1", "t1"]);
});

test("holdFor: a message waits for an older recording still waiting for its words", async () => {
  const b = lifecycleBridge();
  let hold = true;
  const c = clock();
  const posts = [];
  const d = new Deliveries({
    post: async (it) => { posts.push(it.id); return b.post(it); },
    query: async (ids) => b.query(ids),
    store: { put: () => {}, del: () => {} },
    now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer,
    holdFor: (it) => hold && it.id === "typed",
  });
  const r = await d.add({ id: "typed", sid: "s", text: "typed after the recording" });
  assert.equal(r.waiting, true);
  assert.equal(posts.length, 0);
  hold = false;
  d.retryNow();
  await c.advance(10);
  assert.deepEqual(posts, ["typed"]);
});

test("5xx and 'bridge updating' are retried; retryNow goes at once", async () => {
  const b = lifecycleBridge();
  b.updating = true;
  const { d, posts } = rig({ bridge: b });
  await d.add({ id: "m3", sid: "s", text: "during a deploy" });
  assert.equal(d.get("m3").cause, "updating");
  b.updating = false;
  d.retryNow();
  for (let i = 0; i < 6; i++) await Promise.resolve(); // each attempt races its own timeout (SEND_TIMEOUT_MS): one tick more
  assert.equal(posts.length, 2);
  assert.equal(d.get("m3").state, "queued");
  assert.ok(retryable(err(500)) && retryable(err(502)) && retryable(err(undefined)) && !retryable(err(404)) && !retryable(err(409)));
});

test("a refusal (4xx) is final and keeps the words", async () => {
  const b = lifecycleBridge();
  b.refuse = 404;
  const { d, store } = rig({ bridge: b });
  const r = await d.add({ id: "m4", sid: "gone", text: "keep me" });
  assert.equal(r.outcome, "refused");
  assert.equal(d.get("m4").state, "failed");
  assert.equal(store.get("msg:m4").text, "keep me");
  d.dismiss("m4");
  assert.ok(!store.has("msg:m4"));
});

test("a bridge 'failed' is final; the reason is kept", async () => {
  const b = lifecycleBridge();
  const { c, d } = rig({ bridge: b });
  await d.add({ id: "m5", sid: "s", text: "x" });
  b.set("m5", { state: "failed", code: "gone", reason: "terminal pane %3 is gone" });
  await c.advance(1000);
  assert.equal(d.get("m5").state, "failed");
  assert.equal(d.get("m5").code, "gone");
});

test("an old bridge (no state, no /api/delivery) counts accepted as delivered", async () => {
  const old = { post: async (it) => ({ turn_id: "t1" }), query: async () => { throw err(404); } };
  const { d, store } = rig({ bridge: old });
  await d.add({ id: "m6", sid: "s", text: "x" });
  assert.equal(d.get("m6").state, "delivered");
  assert.equal(d.get("m6").legacy, true);
  assert.ok(!store.has("msg:m6"));
});

test("after a reload: kept messages come back, asked about or posted again, never twice", async () => {
  const b = lifecycleBridge();
  const first = rig({ bridge: b });
  b.down = true;
  await first.d.add({ id: "u1", sid: "s", text: "never got out" });
  b.down = false;
  await first.d.add({ id: "u2", sid: "s", text: "posted, waiting" });
  b.set("u2", { state: "typing", code: "menu", reason: "menu" });
  const records = [...first.store.values()];
  // the page reloads: a new Deliveries over the same outbox
  const second = rig({ bridge: b });
  for (const r of records) second.store.set(r.id, r);
  const back = second.d.restore(records);
  assert.deepEqual(back.map((x) => x.id).sort(), ["u1", "u2"]);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(second.d.get("u1").state, "queued"); // posted now
  await second.c.advance(1000);
  assert.equal(second.d.get("u2").code, "menu");
  assert.equal(b.known.size, 2);
  assert.ok(second.d.get("u1").restored);
});

test("an id the bridge does not know any more is posted again (same id)", async () => {
  const b = lifecycleBridge();
  const { c, d, posts } = rig({ bridge: b });
  await d.add({ id: "m7", sid: "s", text: "x" });
  b.known.delete("m7"); // the bridge lost its record
  await c.advance(1000);
  assert.equal(posts.filter((x) => x === "m7").length, 2);
  assert.equal(d.get("m7").state, "queued");
});

test("an id the bridge forgot, posted over a day ago, is never posted again: unknown", async () => {
  const b = lifecycleBridge();
  const H = 3600 * 1000;
  const first = rig({ bridge: b });
  await first.d.add({ id: "old", sid: "s", text: "sent before the trip" });
  await first.d.add({ id: "young", sid: "s", text: "sent an hour ago", created: 0 });
  const records = [...first.store.values()];
  // The device was away for three days; the bridge has forgotten both ids (48 h ledger).
  b.known.clear();
  const second = rig({ bridge: b });
  await second.c.advance(3 * 24 * H);
  // "young" is re-created as an hour old; "old" keeps its first creation time
  const recs = records.map((r) => (r.mid === "young" ? { ...r, created: second.c.now() - H } : r));
  for (const r of recs) second.store.set(r.id, r);
  second.d.restore(recs);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  const old = second.d.get("old");
  assert.equal(old.state, "unknown");
  assert.equal(old.code, "unknown");
  assert.equal(second.posts.filter((x) => x === "old").length, 0, "never posted again");
  assert.ok(second.store.has("msg:old"), "kept until dismissed");
  assert.equal(second.store.get("msg:old").state, "unknown");
  assert.deepEqual(second.changes.filter((x) => x[0] === "old").map((x) => x[2]), ["queued", "unknown"]);
  // younger than a day: today's behaviour, posted again under the same id
  assert.equal(second.posts.filter((x) => x === "young").length, 1);
  assert.equal(second.d.get("young").state, "queued");
  assert.equal(second.d.pending().map((x) => x.id).join(), "young");
  // no further polls ask about it, it is not pending
  await second.c.advance(5000);
  assert.equal(second.posts.filter((x) => x === "old").length, 0);
  // a reload brings it back as unknown, not posted
  const third = rig({ bridge: b });
  await third.c.advance(3 * 24 * H + 10000);
  const again = [...second.store.values()];
  for (const r of again) third.store.set(r.id, r);
  third.d.restore(again);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(third.d.get("old").state, "unknown");
  assert.equal(third.posts.filter((x) => x === "old").length, 0);
  // dismissed: gone from the outbox
  third.d.dismiss("old");
  assert.equal(third.store.has("msg:old"), false);
  // not dismissed: dropped after the keep period, counted from when it became unknown
  const fourth = rig({ bridge: b });
  await fourth.c.advance(3 * 24 * H + FAILED_KEEP_MS + 20000);
  const late = again.filter((r) => r.mid === "old");
  for (const r of late) fourth.store.set(r.id, r);
  assert.equal(fourth.d.restore(late).length, 0);
  assert.equal(fourth.store.has("msg:old"), false);
});

test("the unknown rule starts just past a day; younger messages are posted again", async () => {
  const b = lifecycleBridge();
  const { c, d, posts } = rig({ bridge: b });
  await d.add({ id: "edge", sid: "s", text: "x", created: 0 });
  await c.advance(UNKNOWN_AFTER_MS - 5000);
  b.known.delete("edge");
  await c.advance(1000);
  assert.equal(posts.filter((x) => x === "edge").length, 2, "under a day: posted again");
  await c.advance(10000); // now just past a day, still known: still waiting
  assert.equal(d.get("edge").state, "queued");
  b.known.delete("edge");
  await c.advance(1000);
  assert.equal(d.get("edge").state, "unknown");
  assert.equal(posts.filter((x) => x === "edge").length, 2);
});

test("a stream event settles it at once", async () => {
  const b = lifecycleBridge();
  const { d } = rig({ bridge: b });
  await d.add({ id: "m8", sid: "s", text: "x" });
  d.apply({ id: "m8", turn_id: "t-m8", state: "delivered" });
  assert.equal(d.get("m8").state, "delivered");
  assert.equal(d.pending().length, 0);
});

test("kept while the Mac is away: quiet first, then said; failingSince clears once accepted", async () => {
  const b = lifecycleBridge();
  const { c, d } = rig({ bridge: b });
  b.down = true;
  await d.add({ id: "k1", sid: "s", text: "kept words" });
  const it = d.get("k1");
  assert.equal(it.state, "posting");
  assert.equal(it.failingSince, 0);
  assert.equal(retryShown(it.failingSince, c.now()), false, "a restart's few seconds: quiet");
  await c.advance(QUIET_RETRY_MS);
  assert.equal(retryShown(it.failingSince, c.now()), true, "past the quiet window: said");
  b.down = false;
  await c.advance(20000);
  assert.equal(it.posted, true);
  assert.equal(it.failingSince, null);
});

test("withdraw: a message not yet accepted is taken back for good; an accepted one is not", async () => {
  const b = lifecycleBridge();
  const { c, d, store, posts } = rig({ bridge: b });
  b.down = true;
  await d.add({ id: "w1", sid: "s", text: "take me back" });
  assert.equal(store.has("msg:w1"), true);
  assert.equal(d.withdraw("w1"), true);
  assert.equal(store.has("msg:w1"), false, "gone from the outbox");
  assert.equal(d.get("w1"), null);
  b.down = false;
  d.retryNow();
  await c.advance(30000);
  assert.equal(posts.filter((x) => x === "w1").length, 1, "never posted again after the first failed try");
  await d.add({ id: "w2", sid: "s", text: "already there" });
  assert.equal(d.get("w2").posted, true);
  assert.equal(d.withdraw("w2"), false, "accepted: it goes as it is");
});

test("keep: old words are offered as not sent, never posted, and never expire by themselves", async () => {
  const b = lifecycleBridge();
  const { c, d, store, posts } = rig({ bridge: b });
  await c.advance(5 * 24 * 3600 * 1000);
  d.keep({ id: "old", sid: "s", text: "from days ago", shown: "from days ago", created: 0 });
  assert.equal(d.get("old").state, "failed");
  assert.equal(d.get("old").code, "stale");
  assert.equal(posts.length, 0);
  const rec = store.get("msg:old");
  // a reload a week later: still offered
  const r2 = rig({ bridge: b });
  await r2.c.advance(12 * 24 * 3600 * 1000);
  r2.d.restore([rec]);
  assert.equal(r2.d.get("old")?.state, "failed", "kept until he puts it back or discards it");
  assert.equal(r2.posts.length, 0);
});

for (const [n, f] of tests) {
  await f();
  passed++;
  console.log(`ok - ${n}`);
}
console.log(`${passed} passed`);
