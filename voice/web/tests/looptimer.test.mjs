import test from "node:test";
import assert from "node:assert/strict";
import { createLoopTimer, activeMs, loopOf, closedIn, loopSignal, STORE_KEY, CHECK_MS } from "../looptimer.js";
import { createLoopFeed } from "../loopfeed.js";

function rig({ items = null } = {}) {
  const env = { t: 1_000_000, active: "s1", hidden: false, posts: [], logs: [], store: new Map(), tick: null };
  env.items = items;
  const fetcher = async (url, opts = {}) => {
    if (url === "api/loops/time") env.posts.push(JSON.parse(opts.body));
    if (url === "api/loops/all") return { ok: true, json: async () => env.items };
    return { ok: true, json: async () => ({}) };
  };
  const store = { getItem: (k) => env.store.get(k) ?? null, setItem: (k, v) => env.store.set(k, v), removeItem: (k) => env.store.delete(k) };
  const timer = createLoopTimer({
    active: () => env.active,
    hidden: () => env.hidden,
    clog: (ev, f) => env.logs.push([ev, f]),
    fetcher,
    now: () => env.t,
    store,
    every: (fn) => ((env.tick = fn), 1),
    cancel: () => (env.tick = null),
  });
  return { env, timer };
}
const row = { agent: "DeskBot", machine: "redmac", id: "L-3", ref: "DeskBot@redmac/L-3", kind: "", estimate_min: 5, line: "Matte or gloss?" };
const flush = () => new Promise((r) => setTimeout(r, 0));

test("segments: only time in front counts", () => {
  assert.equal(activeMs([[0, 10], [20, null]], 25), 15);
  assert.equal(activeMs([[0, 10], [20, 30]], 5), 5);
  assert.deepEqual(loopOf({ id: "L-1", agent: "A", loop_kind: "conversation", estimate_min: "12", title: "T" }), { agent: "A", machine: "", loop_id: "L-1", ref: "", kind: "conversation", estimate_min: 12, title: "T" });
  assert.equal(loopOf({ kind: "to-do" }).kind, "");
});

test("a pick starts it; his first send answers it; background time is not counted", async () => {
  const { env, timer } = rig();
  assert.equal(timer.open(row, "s1", "list"), true);
  assert.equal(env.logs[0][0], "loop-timer-start");
  env.t += 60_000;
  env.hidden = true;
  timer.onVisibility();
  env.t += 600_000; // ten minutes in his pocket
  env.hidden = false;
  timer.onVisibility();
  env.t += 30_000;
  loopSignal("sent", { sid: "s2" }); // another agent: not this loop
  assert.ok(timer.state());
  loopSignal("sent", { sid: "s1" });
  await flush();
  assert.equal(timer.state(), null);
  assert.equal(env.posts.length, 1);
  const p = env.posts[0];
  assert.equal(p.active_s, 90);
  assert.equal(p.reason, "answered");
  assert.equal(p.source, "list");
  assert.equal(p.title, "Matte or gloss?");
  assert.equal(env.store.has(STORE_KEY), false);
  assert.deepEqual(env.logs.at(-1), ["loop-timer-stop", { agent: "DeskBot", id: "L-3", reason: "answered", s: 90, source: "list" }]);
  timer.off();
});

test("a conversation runs on past his sends and stops when he leaves", async () => {
  const { env, timer } = rig();
  timer.open({ ...row, kind: "conversation" }, "s1");
  env.t += 120_000;
  loopSignal("sent", { sid: "s1" });
  assert.ok(timer.state());
  env.t += 120_000;
  env.active = "s9";
  env.tick();
  await flush();
  assert.equal(env.posts[0].reason, "left");
  assert.equal(env.posts[0].active_s, 240);
  assert.equal(env.posts[0].kind, "conversation");
  timer.off();
});

test("the loop closing stops it at the time of the read that saw it gone", async () => {
  const { env, timer } = rig();
  timer.open({ ...row, kind: "conversation" }, "s1");
  env.items = { items: [{ ref: row.ref }], at: (env.t + 1000) / 1000 };
  env.t += CHECK_MS;
  env.tick();
  await flush();
  assert.ok(timer.state()); // still open
  env.t += CHECK_MS;
  env.items = { items: [], at: (env.t - 30_000) / 1000, unreachable: ["bluemac"] };
  env.tick();
  await flush();
  await flush();
  assert.equal(env.posts.length, 1);
  assert.equal(env.posts[0].reason, "closed");
  assert.equal(env.posts[0].active_s, (2 * CHECK_MS - 30_000) / 1000);
  timer.off();
});

test("closed only on a fresh, complete read", () => {
  const t = { ref: "A@m/L-1", machine: "m", start: 5_000 };
  assert.equal(closedIn({ items: [], at: 10 }, t), true);
  assert.equal(closedIn({ items: [], at: 1 }, t), false); // older than the timer
  assert.equal(closedIn({ items: [], at: 10, pending: true }, t), false);
  assert.equal(closedIn({ items: [], at: 10, unreachable: ["M"] }, t), false); // its Mac did not answer
  assert.equal(closedIn({ items: [{ ref: "A@m/L-1" }], at: 10 }, t), false);
});

test("Lightning round's arrival starts one with the feed's kind and estimate; another loop replaces it", async () => {
  const { env, timer } = rig();
  const feed = createLoopFeed({ on: () => true, clog: () => {}, fetcher: async () => ({ ok: true, json: async () => ({ items: [{ ref: "A@m/L-7", id: "L-7", agent: "A", machine: "m", sid: "s1", sig: "x", line: "Q?", title: "Price it", loop_kind: "conversation", estimate_min: 15 }] }) }), now: () => env.t });
  await feed.tick();
  const c = { kind: "loop", sid: "s1", loop: { ref: "A@m/L-7", id: "L-7", agent: "A", sig: "x", source: "question" } };
  assert.equal(feed.arrived(c, { sid: "s1" }), true);
  const st = timer.state();
  assert.equal(st.source, "round");
  assert.equal(st.kind, "conversation");
  assert.equal(st.estimate_min, 15);
  assert.equal(st.title, "Price it");
  env.t += 10_000;
  timer.open(row, "s1", "list");
  await flush();
  assert.equal(env.posts[0].reason, "replaced");
  assert.equal(env.posts[0].loop_id, "L-7");
  timer.off();
});

test("a timer a reload cut off is posted with what was measured up to its last save", async () => {
  const { env, timer } = rig();
  timer.open(row, "s1");
  env.t += 45_000;
  env.tick(); // saves
  timer.off();
  const again = rig();
  again.env.store = env.store;
  again.env.t = env.t + 3_600_000;
  // A fresh page with the same store.
  const t2 = createLoopTimer({ store: { getItem: (k) => env.store.get(k) ?? null, removeItem: (k) => env.store.delete(k), setItem: () => {} }, fetcher: async (u, o) => (again.env.posts.push(JSON.parse(o.body)), { ok: true }), now: () => again.env.t, every: () => 1, cancel: () => {} });
  await t2.recover();
  assert.equal(again.env.posts[0].reason, "reload");
  assert.equal(again.env.posts[0].active_s, 45);
  assert.equal(env.store.has(STORE_KEY), false);
  t2.off();
  again.timer.off();
});
