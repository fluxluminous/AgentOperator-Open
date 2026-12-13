// GTD pass 1b (Dec 8 2026): Lightning round and the list round bring only the loop questions he can
// deal with where he is (the bridge's ctx_held mark, bridge herenow.py, setting contextFilter).
// Casey, Dec 8, about 12:10 AM, of the plan [the owner's words, omitted]: [the owner's words, omitted]
// Counts never change (Dec 7: [the owner's words, omitted]
// ); the stop he is on is never pulled; the setting off is today exactly.
import test from "node:test";
import assert from "node:assert/strict";
import { loopEntries, loopAgents, batchPick, refreshPick, ctxHeld, ctxHeldRefs } from "../loopround.js";
import { createLoopFeed } from "../loopfeed.js";
import { liveOf } from "./liveview.mjs"; // every agent ready with its own opening (no stored line is a stop since Dec 9, 7:05 PM)
import { agentItems, createAgentRound } from "../agentround.js";
import { feedItems, counts } from "../listround.js";

const DEC8 = new Date(2026, 11, 8, 9).getTime();
const item = (agent, id, sid, extra = {}) => ({ ref: `${agent}@redmac/${id}`, id, agent, machine: "redmac", sid, line: `${agent} ${id}?`, source: "question", due: "", since: "2026-12-01", sig: `s-${agent}-${id}`, ...extra });

test("ctxHeld: the bridge's mark, never the stop he is on", () => {
  assert.equal(ctxHeld(item("A", "L-1", "a", { ctx_held: true })), true);
  assert.equal(ctxHeld(item("A", "L-1", "a", { ctx_held: true }), "A@redmac/L-1"), false);
  assert.equal(ctxHeld(item("A", "L-1", "a", { context: "desk" })), false); // only the bridge decides
  assert.deepEqual(ctxHeldRefs([item("A", "L-1", "a", { ctx_held: true }), item("B", "L-2", "b")]), ["A@redmac/L-1"]);
});

test("held stops do not come; untagged and fitting ones do; the count is what the round can ask (Dec 9)", () => {
  const items = [item("A", "L-1", "a", { context: "desk", ctx_held: true, due: "2026-12-08" }), item("A", "L-2", "a", { context: "voice", due: "2026-12-08" }), item("B", "L-3", "b"), item("C", "L-4", "c", { context: "screen", ctx_held: true })];
  const { entries, excluded } = loopEntries(items, { now: DEC8 });
  assert.deepEqual(entries.map((e) => e.loop.ref), ["A@redmac/L-2", "B@redmac/L-3"]);
  assert.equal(excluded.context, 2);
  // Until Dec 9 the count kept held loops (H-043 "Counts never change": 2, 1, 1). Casey, Dec 9, 12:36
  // PM: [the owner's words, omitted]
  assert.deepEqual(loopAgents(items, { now: DEC8 }).map((a) => [a.sid, a.n]), [["a", 1], ["b", 1]]);
});

test("a held loop never starts a batch and is never asked to refresh", () => {
  const items = [item("A", "L-1", "a", { ctx_held: true }), item("B", "L-2", "b"), item("C", "L-3", "c", { ctx_held: true })];
  const b = batchPick(items, null, { now: DEC8 });
  assert.deepEqual(b.batch.refs, ["B@redmac/L-2"]);
  assert.deepEqual(refreshPick(items, { now: DEC8 }).map((it) => it.ref), ["B@redmac/L-2"]);
  // The batch's loop held later: the batch is done (it comes back at the next round entry).
  const later = batchPick([item("B", "L-2", "b", { ctx_held: true })], b.batch, { now: DEC8 });
  assert.equal(later.finished, true);
});

test("all held while others fit elsewhere: the round is empty as today", () => {
  const items = [item("A", "L-1", "a", { ctx_held: true })];
  const { entries } = loopEntries(items, { now: DEC8 });
  assert.deepEqual(entries, []);
  const feed = createLoopFeed({ on: () => true, round: () => true, now: () => DEC8 });
  feed.state.items = items;
  const q = [{ sid: "r", needs: true }];
  assert.deepEqual(feed.merge(q, { activeId: "z" }), q);
});

test("the stop he is on is never pulled when the set changes", () => {
  const items = [item("A", "L-1", "a", { ctx_held: true }), item("A", "L-2", "a")];
  const current = { sid: "a", loop: { ref: "A@redmac/L-1" } };
  const feed = createLoopFeed({ on: () => true, round: () => true, now: () => DEC8 });
  feed.state.items = items;
  // He is on A's L-1 (made held by a new read): it is not counted as held for him there.
  const { excluded } = loopEntries(items, { activeId: "a", current: "A@redmac/L-1", now: DEC8 });
  assert.equal(excluded.context, undefined);
  assert.equal(excluded.here, 1); // the stop he is on; A's L-2 is his next stop there (Dec 9: asked in place)
  feed.merge([], { activeId: "a", current });
  assert.deepEqual(ctxHeldRefs(items, "A@redmac/L-1"), []);
});

test("a round entry logs the held stops once (ids only); with the setting off the marks are dropped", async () => {
  const logs = [];
  let ctxOn = true;
  const body = { on: true, items: [item("A", "L-1", "a", { ctx_held: true, context: "desk" }), item("B", "L-2", "b")], here: { contexts: ["voice", "screen"], why: "known" } };
  const fetcher = async () => ({ ok: true, json: async () => JSON.parse(JSON.stringify(body)) });
  let t = DEC8;
  let feed = null;
  feed = createLoopFeed({ on: () => true, round: () => true, clog: (e, f) => logs.push([e, f]), fetcher, now: () => t, ctx: () => ctxOn, live: liveOf(() => feed) });
  await feed.tick(true);
  feed.newRound();
  feed.merge([], { activeId: "z" });
  feed.merge([], { activeId: "z" });
  const held = logs.filter(([e]) => e === "loop-context-held");
  assert.equal(held.length, 1);
  assert.deepEqual(held[0][1], { n: 1, refs: ["A@redmac/L-1"], contexts: ["voice", "screen"], why: "known" });
  assert.ok(!JSON.stringify(held).includes("A L-1?"), "never the question's words");
  ctxOn = false;
  t += 60000;
  await feed.tick(true);
  assert.ok(feed.state.items.every((it) => !("ctx_held" in it)));
  assert.equal(feed.state.here, null);
  feed.newRound();
  logs.length = 0;
  const q = feed.merge([], { activeId: "z" });
  assert.ok(!logs.some(([e]) => e === "loop-context-held"));
  assert.deepEqual(q.map((c) => c.sid).sort(), ["a", "b"], "off: every loop as before");
});

test("no ctx_held anywhere (the bridge's filter off): today's behaviour exactly", () => {
  const items = [item("A", "L-1", "a", { context: "desk" }), item("B", "L-2", "b", { context: "shop", due: "2026-12-08" })];
  const a = loopEntries(items, { now: DEC8 });
  assert.deepEqual(a.entries.map((e) => e.loop.ref), ["B@redmac/L-2", "A@redmac/L-1"]);
  assert.equal(a.excluded.context, undefined);
});

test("a round for one agent leaves held loops out and passes by one held later", () => {
  const items = [item("A", "L-1", "a", { ctx_held: true }), item("A", "L-2", "a"), item("A", "L-3", "a")];
  const mine = agentItems(items, { sid: "a", now: DEC8 });
  assert.deepEqual(mine.map((it) => it.ref), ["A@redmac/L-2", "A@redmac/L-3"]);
  const logs = [];
  const heldNow = new Set();
  const r = createAgentRound({ log: (e, f) => logs.push([e, f]), held: (it) => heldNow.has(it.ref), now: () => DEC8 });
  r.start({ sid: "a", items: mine });
  assert.equal(r.advance("start").item.ref, "A@redmac/L-2");
  heldNow.add("A@redmac/L-2"); // the stop he is on: never pulled
  assert.equal(r.state.cur.item.ref, "A@redmac/L-2");
  heldNow.add("A@redmac/L-3"); // he started driving: the next one waits
  assert.equal(r.advance("answer"), null);
  assert.deepEqual(logs.filter(([e]) => e === "agent-round-context-held").map(([, f]) => f.ref), ["A@redmac/L-3"]);
});

test("the list round passes held loops by; its count keeps them", () => {
  const feed = { ok: true, items: [{ id: "t1", line: "x" }, { id: "loop:A@redmac/L-1", line: "y", ctx_held: true, loop: { ref: "A@redmac/L-1" } }] };
  assert.deepEqual(feedItems(feed, { skipHeld: true }).map((i) => i.id), ["t1"]);
  assert.equal(feedItems(feed).length, 2);
  assert.equal(counts({ todos: feed }, { mode: "todos" }).todos, 2);
});
