// H-041 (Dec 7, 2026): Lightning round's numbers. One definition for both: everything waiting on him
// (each open loop, each reply, prompt, verdict, ask or owed answer that needs him). The bolt's yellow
// badge is the sum of the rows of the Sessions list, so they always add up (his words about 6:00 PM:
// nothing at zero; the line under the name is
// the Mac (the "<n> here · <m> agents" line was dropped about 5:15 PM).
//   node web/tests/roundcounts_1207.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { roundCounts, rowCounts, rowLabel } from "../roundcounts.js";
import { loopAgents, pendingAdd } from "../loopround.js";
import { createLoopFeed } from "../loopfeed.js";
import { withoutOperator, openItems } from "../rapidfire.js";
import * as rc from "../roundcounts.js";

const item = (agent, id, sid, extra = {}) => ({ ref: `${agent}@redmac/${id}`, id, agent, machine: "redmac", sid, line: `${agent} ${id} line.`, source: "title", due: "", since: "2026-12-01", sig: `s-${agent}-${id}`, ...extra });
const rows = [
  { session_id: "a", persona: "ZestFX", machine: "bluemac" },
  { session_id: "a2", persona: "ZestFX", machine: "bluemac" },
  { session_id: "b", persona: "DeskBot", machine: "redmac" },
  { session_id: "c", persona: "FitBot", machine: "redmac" },
  { session_id: "op", persona: "operator", machine: "redmac" },
];
const sum = (m) => [...m.values()].reduce((a, b) => a + b, 0);
const isOp = (r) => r.persona === "operator";

test("the bolt: a need is one stop, an agent's loops are n; the bolt is the rows' sum", () => {
  const items = [{ sid: "c", kind: "reply" }, { sid: "a", kind: "loop", n: 3, who: "zestfx@bluemac" }, { sid: "b", kind: "loop", n: 2 }, { sid: "c", kind: "loop", n: 1 }];
  const r = roundCounts({ items, rows });
  assert.equal(r.stops, 7);
  assert.equal(r.agents, 3);
  assert.equal(r.unlisted, 0);
  assert.deepEqual(Object.fromEntries(r.rows), { a: 3, b: 2, c: 2 }, "FitBot: its reply and its loop");
  // An agent whose session he cannot be put in counts on a listed row of its name and Mac.
  assert.deepEqual(Object.fromEntries(roundCounts({ items: [{ sid: "", who: "deskbot@redmac", kind: "loop", n: 4 }], rows }).rows), { b: 4 });
  // An agent with no row in the list at all: nowhere (the round cannot go there either), logged only.
  const ghost = roundCounts({ items: [{ sid: "", who: "ghost@graymac", kind: "loop", n: 4 }], rows });
  assert.deepEqual([ghost.stops, ghost.rows.size, ghost.unlisted], [0, 0, 4]);
  assert.deepEqual(roundCounts({}), { stops: 0, rows: new Map(), agents: 0, unlisted: 0 });
  assert.equal(rc.headerLine, undefined); // no header line any more (dropped Dec 7, 5:15 PM)
});

test("the Sessions list: each stop on one row only (two sessions of one agent never doubled), nothing at zero", () => {
  const items = [{ sid: "c", kind: "reply" }, { sid: "a", kind: "loop", n: 3 }, { sid: "a2", kind: "prompt" }, { sid: "b", kind: "loop", n: 2 }];
  const m = rowCounts({ items, rows });
  assert.deepEqual(Object.fromEntries(m), { a: 3, a2: 1, b: 2, c: 1 }, "a reply alone now counts: FitBot's row shows 1");
  assert.equal(sum(m), roundCounts({ items, rows }).stops);
  assert.equal(m.has("op"), false);
  // A session the list hides: its stops go to the first listed row of the same agent.
  const listed = rows.filter((r) => r.session_id !== "a");
  assert.deepEqual(Object.fromEntries(rowCounts({ items: [{ sid: "a", kind: "loop", n: 2 }], rows, listed })), { a2: 2 });
  assert.equal(rowCounts({ items: [], rows }).size, 0);
  assert.equal(rowCounts({}).size, 0);
  assert.equal(rowLabel(0), "");
  assert.equal(rowLabel(3), "3");
  assert.equal(rowLabel(120), "99+");
});

test("the rows always add up to the bolt over mixed data from the real sources (loops, a [needs you] reply, a prompt, a prompt-only agent, an agent with zero)", async () => {
  const R = [
    { session_id: "a", persona: "ZestFX", machine: "bluemac", state: "idle" },
    { session_id: "b", persona: "DeskBot", machine: "redmac", state: "idle" },
    { session_id: "c", persona: "FitBot", machine: "redmac", state: "needs_attention", need: "Allow Bash?", need_at: 1700 }, // a permission prompt, no loops
    { session_id: "d", persona: "CoinBot", machine: "redmac", state: "idle" }, // nothing waiting
    { session_id: "e", persona: "PromoBot", machine: "redmac", state: "needs_attention", need: "Allow Edit?", need_at: 1800 }, // a prompt and a loop
    { session_id: "op", persona: "operator", machine: "redmac", state: "needs_attention", need: "Allow?", need_at: 1900 },
  ];
  const now = 5e12;
  // ZestFX: a [needs you] reply held here and two loops; DeskBot: one loop; PromoBot: a loop and its prompt.
  const held = { a: [{ text: "Should I ship the board today?", meta: { turn_id: "t1", index: 0, at: now - 1000, declared: "needs" } }] };
  const needs = openItems({ rows: R, held, now, activeId: "zz" }).filter((c) => c.kind !== "unseen");
  assert.deepEqual(needs.map((c) => [c.sid, c.kind]).sort(), [["a", "reply"], ["c", "prompt"], ["e", "prompt"], ["op", "prompt"]]);
  const loopItems = [item("ZestFX", "L-1", "a", { machine: "bluemac" }), item("ZestFX", "L-2", "a", { machine: "bluemac" }), item("DeskBot", "L-1", "b"), item("PromoBot", "L-3", "e"), item("operator", "L-9", "op")];
  const feed = createLoopFeed({ on: () => true, round: () => true, fetcher: async (url) => ({ ok: true, json: async () => (String(url).includes("owner") ? { on: true, items: loopItems } : {}) }), now: () => now });
  await feed.tick(true);
  // As app.js rapidCountItems: the needs, then every agent's loops, the operator left out (the default).
  const list = (excludeOp = true) => {
    const ls = feed.count({ activeId: "zz", here: true });
    const q = excludeOp ? withoutOperator(needs, R, isOp, { all: true }).list : needs;
    return [...q, ...(excludeOp ? withoutOperator(ls, R, isOp, { all: true }).list : ls)];
  };
  const r = roundCounts({ items: list(), rows: R });
  assert.deepEqual(Object.fromEntries(r.rows), { a: 3, b: 1, c: 1, e: 2 });
  assert.equal(r.rows.has("d"), false, "zero: CoinBot's row shows nothing");
  assert.equal(r.rows.has("op"), false, "the operator is left out of the bolt, so its row shows nothing");
  assert.equal(r.stops, 7);
  assert.equal(sum(r.rows), r.stops, "the rows add up to the bolt");
  // The operator kept in (rapidExcludeOperator off): its stops count on the bolt and on its row alike.
  const withOp = roundCounts({ items: list(false), rows: R });
  assert.deepEqual([withOp.rows.get("op"), withOp.stops], [2, 9]);
  assert.equal(sum(withOp.rows), withOp.stops);
  // Live: ZestFX's L-1 answered and FitBot's prompt answered on its card: both numbers drop together.
  feed.record("a", { ref: loopItems[0].ref, sig: loopItems[0].sig }, {}, "Yes."); // with words (Dec 10)
  const after = roundCounts({ items: list().filter((c) => c.sid !== "c"), rows: R });
  assert.deepEqual([after.stops, after.rows.get("a"), after.rows.has("c")], [5, 2, false]);
  assert.equal(sum(after.rows), after.stops);
});

test("loopAgents: n per agent; here keeps the agent he is on; passed loops leave; the default is unchanged", () => {
  const now = 5e12;
  const items = [item("ZestFX", "L-1", "a"), item("ZestFX", "L-2", "a"), item("ZestFX", "L-3", "a"), item("DeskBot", "L-1", "b"), item("DeskBot", "L-2", "b")];
  const old = loopAgents(items, { activeId: "a", now });
  assert.deepEqual(old.map((c) => [c.sid, c.n]), [["b", 2]], "the agent he is on is still left out by default");
  const all = loopAgents(items, { activeId: "a", now, here: true });
  assert.deepEqual(all.map((c) => [c.sid, c.n]), [["a", 3], ["b", 2]]);
  const answered = loopAgents(items, { activeId: "a", now, here: true, pending: pendingAdd({}, items[0].ref, items[0].sig, now), passed: { [items[3].ref]: now } });
  assert.deepEqual(answered.map((c) => [c.sid, c.n]), [["a", 2], ["b", 1]], "answered and passed loops are not stops");
});

test("live: the bolt and the rows follow loops answered, dismissed, closed and arriving; a pass leaves it open; the operator is left out", async () => {
  let items = [item("ZestFX", "L-1", "a"), item("ZestFX", "L-2", "a"), item("DeskBot", "L-1", "b"), item("operator", "L-9", "op")];
  const fetcher = async (url) => ({ ok: true, json: async () => (String(url).includes("owner") ? { on: true, items } : {}) });
  const feed = createLoopFeed({ on: () => true, round: () => true, fetcher, now: () => 5e12 });
  await feed.tick(true);
  const list = () => withoutOperator(feed.count({ activeId: "a", here: true }), rows, isOp, { all: true }).list;
  const stops = () => roundCounts({ items: list(), rows }).stops;
  const row = () => Object.fromEntries(rowCounts({ items: list(), rows }));
  assert.equal(stops(), 3);
  assert.deepEqual(row(), { a: 2, b: 1 });
  feed.record("a", { ref: items[0].ref, sig: items[0].sig }, {}, "Yes."); // he answers ZestFX L-1 here (words: Dec 10)
  assert.equal(stops(), 2);
  assert.deepEqual(row(), { a: 1, b: 1 });
  feed.hide(items[2].ref, items[2].sig); // "No longer relevant" on DeskBot's
  assert.equal(stops(), 1);
  assert.deepEqual(row(), { a: 1 });
  feed.pass({ sid: "a", loop: { ref: items[1].ref, sig: items[1].sig } }); // next on ZestFX L-2
  // Still open (Dec 9, about 8:10 PM: "Now it should always show the number of open loops."); until
  // then a pass took it off the bolt.
  assert.equal(stops(), 1);
  assert.deepEqual(row(), { a: 1 });
  items = [item("FitBot", "L-4", "c"), item("FitBot", "L-5", "c")]; // a new loop arrives, a closed one is gone
  await feed.tick(true);
  assert.equal(stops(), 2);
  assert.deepEqual(row(), { c: 2 });
});
