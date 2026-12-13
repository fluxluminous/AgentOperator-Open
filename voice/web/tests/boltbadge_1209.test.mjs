// The bolt's badge, the same number in every state (Casey, Dec 9, 2026, about 8:10 PM). His question:
// [the owner's words, omitted]
// His ruling: "Now it
// should always show the number of open loops."
// The phone's log that evening (client.log, rapid-count): 7:48:08 PM off, 29 (8 needs and 21 open
// loops of 9 agents); his press at 7:48:20 PM, 8 (the needs only: no agent ready yet), then 9, 10, 11
// as agents became ready (each ready agent one stop, its own reply folded into it). Each test below
// fails on the code before: count() took the ready openings with the round on, and there was no
// liveHeld().
//   node --test voice/web/tests/boltbadge_1209.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createLoopFeed } from "../loopfeed.js";
import { roundCounts } from "../roundcounts.js";
import { roundEndState } from "../roundend.js";

const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "..", "app.js"), "utf8");
const body = (fn) => app.slice(app.indexOf(fn), app.indexOf("\n}\n", app.indexOf(fn)));
const NOW = new Date(2026, 11, 9, 19, 48, 8).getTime();
const loop = (agent, sid, id, extra = {}) => ({ ref: `${agent}@redmac/${id}`, id, agent, machine: "redmac", sid, line: `${agent} ${id}?`, source: "question", sig: `s-${id}`, due: "", since: "2026-12-08", ...extra });
const ROWS = [
  { session_id: "fs", persona: "ZestStuff", machine: "redmac" },
  { session_id: "biz", persona: "DeskBot", machine: "redmac" },
  { session_id: "home", persona: "housekit", machine: "redmac" },
];
const ITEMS = [
  loop("ZestStuff", "fs", "L-9"), loop("ZestStuff", "fs", "L-10"), loop("ZestStuff", "fs", "L-11"),
  loop("DeskBot", "biz", "L-59"), loop("DeskBot", "biz", "L-60"),
  loop("housekit", "home", "L-1", { ctx_held: true }), // a context he is not in: off the number since Dec 10
];
// Dec 10, 2026 (Casey, about 12:30 PM: [the owner's words, omitted]
// ): a loop held for where he is (ctx_held) is off the number, as it is off the
// round. From Dec 9, 8:10 PM to Dec 10 it was counted (each number below was one higher).

/** A feed whose round and live view the test switches, as the bolt's press and the agents do. */
async function setup(items = ITEMS) {
  const s = { round: false, agents: {}, items: items.map((x) => ({ ...x })) };
  const feed = createLoopFeed({
    on: () => true, round: () => s.round, now: () => NOW,
    live: () => (s.round ? { agents: s.agents, here: "" } : null),
    fetcher: async () => ({ ok: true, json: async () => ({ on: true, items: s.items }) }),
  });
  await feed.tick(true);
  const badge = (queue = []) => {
    const needs = feed.merge(queue, { activeId: "", canGo: () => true }).filter((c) => c.kind !== "loop" && c.kind !== "unseen");
    const items = [...needs, ...(feed.liveHeld?.() || []).filter((c) => c.kind !== "unseen"), ...feed.count({ activeId: "", here: true })];
    return roundCounts({ items, rows: ROWS }).stops;
  };
  return { s, feed, badge };
}
const ready = (n, opening) => ({ status: "ready", opening, n: 1, loop: n, round: "r1" });

test("the same number off and on: his press does not change it", async () => {
  const { s, badge } = await setup();
  const off = badge();
  s.round = true; // his press: the live round starts, every agent asked, none ready yet
  s.agents = { fs: { status: "asked" }, biz: { status: "asked" }, home: { status: "asked" } };
  assert.equal(badge(), off, "the code before: 0, no agent ready");
  assert.equal(off, 5, "every open loop he can be brought to; the one held for where he is left out (Dec 10)");
});

test("stable while agents prepare: ready, preparing, timed out or with nothing, the badge holds", async () => {
  const { s, badge } = await setup();
  const queue = [{ sid: "fs", kind: "reply", key: "r-fs", texts: ["Earlier reply."] }, { sid: "biz", kind: "ask", key: "a-biz" }];
  const off = badge(queue);
  s.round = true;
  s.agents = { fs: { status: "asked" }, biz: { status: "asked" }, home: { status: "asked" } };
  const seen = [badge(queue)];
  s.agents = { ...s.agents, fs: ready("L-9", "ZestStuff here. Which logo?") }; // its reply gives way to the opening
  seen.push(badge(queue));
  s.agents = { ...s.agents, biz: ready("L-59", "DeskBot. Budget?"), home: { status: "timeout" } };
  seen.push(badge(queue));
  s.round = false; // and off again
  seen.push(badge(queue));
  assert.deepEqual(seen, [off, off, off, off], "the code before: 2, 2, 2 while on (the ready openings and what was left of the needs)");
  assert.equal(off, 7, "two needs and five open loops (the context-held one left out, Dec 10)");
});

test("liveHeld: what a ready opening stood in for, only from the logged merge, nothing with the round off", async () => {
  const { s, feed } = await setup();
  s.round = true;
  s.agents = { fs: ready("L-9", "ZestStuff here. Which logo?") };
  const reply = { sid: "fs", kind: "reply", key: "r-fs", texts: ["Earlier reply."] };
  const prompt = { sid: "fs", kind: "prompt", key: "p-fs" }; // a prompt stays in the queue (KEEP_KINDS)
  const q = feed.merge([reply, prompt], { activeId: "", canGo: () => true });
  assert.ok(!q.includes(reply) && q.includes(prompt));
  assert.deepEqual(feed.liveHeld(), [reply]);
  feed.merge([], { activeId: "", canGo: () => true, log: false }); // a side read (the keys lookup) does not reset it
  assert.deepEqual(feed.liveHeld(), [reply]);
  s.round = false;
  assert.deepEqual(feed.liveHeld(), []);
});

test("down only when a loop is answered or closed, round on; a pass or a talk hold leaves it", async () => {
  const { s, feed, badge } = await setup();
  s.round = true;
  s.agents = { fs: ready("L-9", "ZestStuff here. Which logo?"), biz: ready("L-59", "DeskBot. Budget?") };
  assert.equal(badge(), 5);
  feed.pass({ sid: "biz", loop: { ref: ITEMS[3].ref, sig: ITEMS[3].sig } }); // he says next
  assert.equal(badge(), 5, "passed is not answered");
  feed.answer("fs", "a plain message", null); // the talk hold on ZestStuff's loops
  assert.equal(badge(), 5, "held for a minute is not answered");
  feed.record("fs", { ref: ITEMS[0].ref, sig: ITEMS[0].sig }, {}, "The round one."); // his answer to ZestStuff L-9 (words: Dec 10)
  assert.equal(badge(), 4, "the code before: still 2, the ready agents");
  s.items = s.items.filter((x) => x.id !== "L-60"); // DeskBot closes L-60
  await feed.tick(true);
  assert.equal(badge(), 3);
});

test("caught up stays honest: no ready stop while loops remain is not caught up", () => {
  // The round's end state gets the badge's number as its stops (app.js renderRapidCount).
  assert.equal(roundEndState({ on: true, ready: true, stops: 4, queue: 0 }).caughtUp, false);
  assert.equal(roundEndState({ on: true, ready: true, stops: 0, queue: 0 }).caughtUp, true);
  const r = body("function renderRapidCount(");
  assert.match(r, /roundEndRender\(\{ ready: true, stops: counts\.stops/);
  assert.match(r, /rapidCountLabel\(state\.rapid\.on, counts\.stops\)/);
});

test("in app.js: the count adds what the openings stood in for and no longer passes the round's holds", () => {
  const c = body("function rapidCountItems(");
  assert.match(c, /loops\(\)\.liveHeld\(\)\.filter\(\(c\) => rapidNeeds\(c\) && rapidPresents\(c\)\.ok\)/);
  assert.doesNotMatch(c, /current/);
  // The bolt's accessibility label uses the same number.
  assert.match(body("function renderRapid("), /rapidRoundCounts\(rapidRoundItems\(q\)\)\.stops/);
});
