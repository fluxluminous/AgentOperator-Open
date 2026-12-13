// Dec 8, 2026, about 2:15 AM: Casey's Lightning round and bolt showed nothing while loops waited on
// him. The bridge's feed offered 11 loops (bridge.log loop-items): coinbot L-26, TeamClip L-7 and
// nine of the operator's own (L-20, 1, 4, 5, 6, 8, 9, 12, 13). He passed L-7 (1:59 AM) and L-26
// (2:12 AM); the batch of loops without a due date started at 2:02:14 AM, the instant he tapped the
// operator's chip, so the operator's loops were "here" and only L-26 went in; and the operator's
// loops were left out of the round and the bolt as if they restated other agents' needs (rapidfire.js
// withoutOperator, Dec 6), although they are in nobody else's queue. The client log at 2:14 AM:
// rapid-count n 0, loop-items offered 0, held 10. Replayed here from those refs, clock pinned.
//   node --test web/tests/roundempty_1208.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createLoopFeed } from "../loopfeed.js";
import { withoutOperator, operatorLoop } from "../rapidfire.js";
import { roundCounts } from "../roundcounts.js";
import { liveOf } from "./liveview.mjs"; // every agent ready with its own opening (no stored line is a stop since Dec 9, 7:05 PM)

const AT = new Date(2026, 11, 8, 2, 15).getTime();
const it = (agent, id, sid, machine, since) => ({ ref: `${agent}@${machine}/${id}`, id, agent, machine, sid, line: `${agent} ${id}?`, source: "question", due: "", since, sig: `s-${agent}-${id}` });
const OPS = ["L-20", "L-1", "L-4", "L-5", "L-6", "L-8", "L-9", "L-12", "L-13"];
const ITEMS = [it("coinbot", "L-26", "pb", "redmac", "2026-11-09"), ...OPS.map((id) => it("operator", id, "op", "redmac", id === "L-20" ? "2026-11-26" : "2026-11-28")), it("TeamClip", "L-7", "cv", "greenmac", "2026-12-04")];
const ROWS = [
  { session_id: "op", persona: "operator", machine: "redmac" },
  { session_id: "pb", persona: "coinbot", machine: "redmac" },
  { session_id: "cv", persona: "TeamClip", machine: "greenmac" },
  { session_id: "dev", persona: "OperatorLab", machine: "redmac" },
];
const isOp = (r) => r.persona === "operator";

async function night() {
  let feed = null;
  feed = createLoopFeed({ live: liveOf(() => feed), on: () => true, round: () => true, now: () => AT, fetcher: async () => ({ ok: true, json: async () => ({ on: true, items: ITEMS }) }) });
  await feed.tick(true);
  feed.newRound(); // 1:47:49 AM, Lightning round on
  feed.pass({ sid: "cv", loop: { ref: ITEMS[10].ref, sig: ITEMS[10].sig } }); // 1:59:32 AM
  feed.merge([], { activeId: "op" }); // 2:02:14 AM, on the operator: the batch started then
  const batch = feed.state.batch;
  feed.pass({ sid: "pb", loop: { ref: ITEMS[0].ref, sig: ITEMS[0].sig } }); // 2:12:16 AM
  const q = feed.merge([], { activeId: "dev" }); // the batch is done
  return { feed, batch, q };
}

test("the night replayed in the live round: no batch holds anyone back; the agent not passed still comes", async () => {
  // That night the batch took only L-26 and then held the rest (the flood guard). Since Dec 9, 7:05 PM
  // each stop is an agent's own opening, with no batch.
  const { batch, q } = await night();
  assert.equal(batch, null);
  assert.deepEqual(q.map((c) => [c.sid, c.loop.live]), [["op", true]]);
});

// Dec 8, about 9:55 AM, Casey: [the owner's words, omitted]
//
// . The operator's own loops are out of the round again, and now out before the batch
// and every count (loopfeed.js skip, rapidfire.js operatorLoop): the bolt never holds a loop the round
// will not offer, and a batch is never spent on them (Dec 7, 7:00 and 8:48 PM).
const skipFeed = async () => {
  let feed = null;
  feed = createLoopFeed({ live: liveOf(() => feed), on: () => true, round: () => true, now: () => AT, skip: operatorLoop(ROWS, isOp), fetcher: async () => ({ ok: true, json: async () => ({ on: true, items: ITEMS }) }) });
  await feed.tick(true);
  return feed;
};

test("the operator's own loops: not in the round, the batch or the bolt; the count equals what the round offers", async () => {
  const feed = await skipFeed();
  feed.newRound();
  const q = withoutOperator(feed.merge([], { activeId: "dev" }), ROWS, isOp).list;
  assert.equal(feed.state.batch, null, "no batch (the live round)");
  assert.deepEqual(q.map((c) => c.loop.ref), ["coinbot@redmac/L-26", "TeamClip@greenmac/L-7"]);
  const counted = withoutOperator(feed.count({ activeId: "dev", here: true }), ROWS, isOp).list;
  assert.equal(roundCounts({ items: counted, rows: ROWS }).stops, q.length, "the bolt counts exactly the round's stops");
  assert.equal(counted.some((c) => c.sid === "op"), false);
  const next = feed.merge([], { activeId: "dev", guard: false, log: false });
  assert.equal(next.some((c) => c.sid === "op"), false, "his next press never reaches them either");
  assert.equal(feed.state.items.filter((x) => x.agent === "operator").length, 9, "still in the feed's items: the open loops list and a round for one agent on the operator keep them");
});

// Until Dec 9, about 8:10 PM the bolt then read 0 with the round. Casey: [the owner's words, omitted]
// : both are still open, so it reads 2 (and the round is not caught up).
test("the night replayed with the rule: once he passed both, the round is empty and the bolt still counts both open loops", async () => {
  const feed = await skipFeed();
  feed.newRound();
  feed.pass({ sid: "cv", loop: { ref: ITEMS[10].ref, sig: ITEMS[10].sig } });
  feed.merge([], { activeId: "op" });
  feed.pass({ sid: "pb", loop: { ref: ITEMS[0].ref, sig: ITEMS[0].sig } });
  const q = feed.merge([], { activeId: "dev" });
  const counted = feed.count({ activeId: "dev", here: true });
  assert.deepEqual(q, []);
  assert.equal(roundCounts({ items: counted, rows: ROWS }).stops, 2);
});

test("the setting off (rapidExcludeOperator false: no skip): the operator's loops come and count as any agent's", async () => {
  const feed = createLoopFeed({ on: () => true, round: () => true, now: () => AT, fetcher: async () => ({ ok: true, json: async () => ({ on: true, items: ITEMS }) }) });
  await feed.tick(true);
  assert.deepEqual(feed.count({ activeId: "dev", here: true }).find((c) => c.sid === "op")?.n, 9);
});

test("operatorLoop: by session, or by agent@mac with no session; no operator in the roster: nothing", () => {
  const is = operatorLoop(ROWS, isOp);
  assert.equal(is({ sid: "op", agent: "operator", machine: "redmac" }), true);
  assert.equal(is({ sid: "", agent: "Operator", machine: "redmac" }), true);
  assert.equal(is({ sid: "", agent: "operator", machine: "bluemac" }), false);
  assert.equal(is({ sid: "pb", agent: "coinbot", machine: "redmac" }), false);
  assert.equal(operatorLoop(ROWS.filter((r) => !isOp(r)), isOp)({ sid: "op", agent: "operator", machine: "redmac" }), false);
});
