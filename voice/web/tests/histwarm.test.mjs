// The kept history of other sessions, brought up to date in the background (histwarm.js): which
// sessions, when, how many asks, and that what it writes is what a switch draws.
//   node --test web/tests/histwarm.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { HistoryCache, mergeHistory } from "../histcache.js";
import { HistoryWarmer, warmTargets, WARM_MAX } from "../histwarm.js";

const at = (s) => new Date(Date.UTC(2026, 10, 26, 9, 0, 0) + s * 1000).toISOString();
const u = (t, s) => ({ role: "user", text: t, ts: at(s) });
const a = (t, s) => ({ role: "assistant", text: t, ts: at(s) });

/** A fake bridge: each session's whole history; ?since= answers from that item on. */
function bridge(hist) {
  const asks = [];
  const fetch = async (sid, limit, since) => {
    asks.push({ sid, since });
    const all = hist[sid] || [];
    if (!since) return all.slice(-limit);
    const i = all.findIndex((m) => m.ts >= since);
    return i < 0 ? [] : all.slice(i);
  };
  return { asks, fetch };
}
const mem = () => {
  const m = new Map();
  return { get: (k, d) => (m.has(k) ? JSON.parse(m.get(k)) : d), set: (k, v) => m.set(k, JSON.stringify(v)) };
};
function warmer(hist, opts = {}) {
  let t = 1_000_000;
  const b = bridge(hist);
  const cache = new HistoryCache({ idb: null, now: () => t });
  const w = new HistoryWarmer({ cache, fetch: b.fetch, sleep: async () => {}, now: () => t, synced: mem(), page: 3, ...opts });
  return { w, b, cache, advance: (ms) => (t += ms) };
}
const row = (sid, last_active, status = "idle") => ({ session_id: sid, last_active, status, attachable: true });

test("targets: pinned first, then recent, never the open one, attachable only, bounded", () => {
  const sessions = ["p1", "p2", "r1", "r2", "open", "gone"].map((sid) => ({ session_id: sid, attachable: sid !== "gone" }));
  assert.deepEqual(warmTargets({ sessions, activeId: "open", pinned: ["p1", "p2"], recent: ["open", "r1", "p1", "gone", "r2"] }), ["p1", "p2", "r1", "r2"]);
  const many = Array.from({ length: 30 }, (_, i) => ({ session_id: `s${i}` }));
  assert.equal(warmTargets({ sessions: many, recent: many.map((s) => s.session_id) }).length, WARM_MAX);
  assert.deepEqual(warmTargets({ sessions, pinned: ["unknown"] }), []);
});

test("a reply that arrives while the session is not in view lands in the kept history", async () => {
  const hist = { s1: [u("q", 1), a("old answer", 2)] };
  const { w, cache, advance } = warmer(hist, { page: 50 });
  await w.tick(["s1"], [row("s1", 100)]);
  assert.deepEqual((await cache.get("s1")).map((m) => m.text), ["q", "old answer"]);
  hist.s1.push(u("next", 3), a("new while away", 4));
  advance(20000);
  await w.tick(["s1"], [row("s1", 200)]);
  assert.deepEqual((await cache.get("s1")).map((m) => m.text), ["q", "old answer", "next", "new while away"]);
});

test("nothing is asked when nothing was written, while busy, hidden or talking, or for the open session", async () => {
  const hist = { s1: [u("q", 1)], s2: [u("x", 1)] };
  let run = true;
  let open = null;
  const { w, b, advance } = warmer(hist, { canRun: () => run, skip: (sid) => sid === open });
  await w.tick(["s1", "s2"], [row("s1", 100), row("s2", 100)]);
  assert.equal(b.asks.length, 2); // first sight: each once
  advance(20000);
  await w.tick(["s1", "s2"], [row("s1", 100), row("s2", 100)]);
  assert.equal(b.asks.length, 2, "nothing written since");
  advance(20000);
  await w.tick(["s1"], [row("s1", 300, "busy")]);
  assert.equal(b.asks.length, 2, "its turn is still going");
  run = false;
  advance(20000);
  await w.tick(["s1"], [row("s1", 400)]);
  assert.equal(b.asks.length, 2, "page hidden, Mac away, or speech or dictation under way");
  run = true;
  open = "s1";
  advance(20000);
  await w.tick(["s1"], [row("s1", 400)]);
  assert.equal(b.asks.length, 2, "the session on screen has its own load");
  open = null;
  advance(20000);
  await w.tick(["s1"], [row("s1", 400)]);
  assert.equal(b.asks.length, 3);
});

test("rate: a few per round, rounds spaced out; a background reply asks even while the roster says busy", async () => {
  const sids = Array.from({ length: 10 }, (_, i) => `s${i}`);
  const hist = Object.fromEntries(sids.map((s) => [s, [u("q", 1)]]));
  const { w, b, advance } = warmer(hist);
  const rows = sids.map((s) => row(s, 100));
  assert.equal(await w.tick(sids, rows), 3);
  assert.equal(await w.tick(sids, rows), 0, "a roster load right after starts no round");
  advance(18000);
  assert.equal(await w.tick(sids, rows), 3);
  assert.equal(b.asks.length, 6);
  w.poke("s0");
  advance(18000);
  await w.tick(["s0"], [row("s0", 100, "busy")]);
  assert.equal(b.asks.at(-1).sid, "s0");
});

test("reconcile: a switch drawing the kept history then merging the bridge's newest adds nothing twice", async () => {
  const hist = { s1: [u("1", 1), a("2", 2), u("3", 3), a("4", 4)] };
  const { w, b, cache } = warmer(hist);
  await w.tick(["s1"], [row("s1", 100)]);
  const kept = await cache.get("s1");
  // What loadTranscript does on the switch: only what is new since the newest kept item.
  const m = mergeHistory(kept, await b.fetch("s1", 3, kept.at(-1).ts));
  assert.ok(m.ok && !m.changed, "nothing redrawn: no flicker, no duplicates");
  assert.deepEqual(m.items.map((x) => x.text), ["2", "3", "4"]);
});

test("a background refresh keeps when he last used a session, so it never pushes out one he opened", async () => {
  let t = 0;
  const cache = new HistoryCache({ idb: null, now: () => t, maxSessions: 2 });
  t = 1;
  await cache.put("bg", [u("b", 1)]);
  t = 2;
  await cache.put("opened", [u("mine", 1)]);
  t = 3;
  await cache.put("bg", [u("b", 1), a("c", 2)], { touch: false });
  assert.equal(cache.mem.get("bg").used, 1);
  t = 4;
  await cache.put("next", [u("n", 1)]); // over the cap: the least recently used goes
  assert.equal(await cache.get("bg"), null);
  assert.ok(await cache.get("opened"));
});

test("what it writes is only the history: no heard, unheard or held state, and only warm sessions are remembered", async () => {
  const hist = { s1: [u("q", 1), a("r", 2)] };
  const synced = mem();
  let t = 0;
  const cache = new HistoryCache({ idb: null, now: () => t });
  const w = new HistoryWarmer({ cache, fetch: bridge(hist).fetch, sleep: async () => {}, now: () => (t += 20000), synced });
  await w.tick(["s1"], [row("s1", 100)]);
  assert.deepEqual(Object.keys(synced.get("histWarm", {})), ["s1"]);
  assert.deepEqual(Object.keys((await cache.get("s1"))[1]).sort(), ["role", "text", "ts"]);
  await w.tick([], []);
  assert.deepEqual(synced.get("histWarm", {}), {}, "no longer warm: forgotten");
  // A reload: what was brought up to date is not asked again.
  const again = new HistoryWarmer({ cache, fetch: async () => assert.fail("asked again"), synced: (() => { const s = mem(); s.set("histWarm", { s1: 100 }); return s; })(), now: () => 1e9 });
  assert.equal(await again.tick(["s1"], [row("s1", 100)]), 0);
});

test("a failed ask keeps what is kept and asks again next round", async () => {
  let fail = true;
  const hist = { s1: [u("q", 1)] };
  const b = bridge(hist);
  let t = 0;
  const cache = new HistoryCache({ idb: null, now: () => t });
  await cache.put("s1", [u("q", 1)]);
  const w = new HistoryWarmer({ cache, fetch: async (...x) => { if (fail) throw new Error("down"); return b.fetch(...x); }, sleep: async () => {}, now: () => (t += 20000), synced: mem() });
  await w.tick(["s1"], [row("s1", 100)]);
  assert.deepEqual((await cache.get("s1")).map((m) => m.text), ["q"]);
  fail = false;
  assert.equal(await w.tick(["s1"], [row("s1", 100)]), 1);
});
