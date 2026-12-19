// Lightning round leaves the operator out (Casey, Dec 6, about 3:30 PM)
// The first
// tests fail on the code before it: rapidfire.js had no withoutOperator, so the operator's items were
// stops and counted on the bolt.
import test from "node:test";
import assert from "node:assert/strict";
import { openItems, withoutOperator, agentCount, rotate } from "../rapidfire.js";
import { isOperator } from "../wake.js";
import { loopAgents } from "../loopround.js";
import { agentItems } from "../agentround.js";

const DEC6 = new Date(2026, 11, 6, 15, 30).getTime();
const op = { session_id: "op1", name: "Agent Operator", persona: "operator", aliases: ["operator"], machine: "redmac", cwd: "/Users/x/.agentoperator/operator" };
const biz = { session_id: "biz1", name: "DeskBot", persona: "DeskBot", machine: "redmac", cwd: "/Users/x/code/biz" };
const ask = (id, sid, extra = {}) => ({ id, sid, headline: "May I?", tier: "normal", ...extra });

/** The round's list and the bolt's number, as app.js builds them (rapidQueue, rapidCountItems). */
function round(rows, attention, loops = []) {
  const open = openItems({ rows, attention, now: DEC6 });
  const queue = rotate(withoutOperator(open, rows, isOperator, { all: true }).list);
  const loopCount = withoutOperator(loopAgents(loops, { now: DEC6 }), rows, isOperator, { all: true }).list;
  const needs = queue.filter((c) => c.needs);
  return { open, queue, count: agentCount([...needs, ...loopCount], rows) };
}

test("an operator need is not a round stop and does not raise the bolt's number", () => {
  const rows = [op, biz];
  const { queue, count } = round(rows, [ask("a1", "op1")]);
  assert.deepEqual(queue.map((c) => c.sid), []);
  assert.equal(count, 0);
});

test("another agent's need still is a stop and counts, with the operator's beside it", () => {
  const rows = [op, biz];
  const { queue, count } = round(rows, [ask("a1", "op1"), ask("a2", "biz1")]);
  assert.deepEqual(queue.map((c) => c.sid), ["biz1"]);
  assert.equal(queue[0].sid, "biz1"); // the next agent (rapidSkipTarget: the queue's first) is never the operator
  assert.equal(count, 1);
});

test("the operator's loops do not count on the bolt; another agent's do", () => {
  const rows = [op, biz];
  const loop = (id, agent, sid) => ({ ref: `${agent}@redmac/${id}`, id, agent, machine: "redmac", sid, line: "Q?", sig: id });
  assert.equal(round(rows, [], [loop("L-1", "operator", "op1")]).count, 0);
  assert.equal(round(rows, [], [loop("L-1", "operator", ""), loop("L-2", "DeskBot", "biz1")]).count, 1); // one with no session: by persona@mac
});

test("an operator prompt is still in the open list (its notice and prompt card) and only the round skips it", () => {
  const rows = [{ ...op, state: "needs_attention", need: "Allow Bash?", need_at: 100 }, biz];
  const { open, queue } = round(rows, []);
  assert.deepEqual(open.map((c) => [c.sid, c.kind]), [["op1", "prompt"]]);
  assert.equal(queue.length, 0);
  const skipped = withoutOperator(open, rows, isOperator, { all: true }).skipped;
  assert.deepEqual(skipped.map((c) => c.sid), ["op1"]);
});

test("with no operator in the roster nothing is skipped", () => {
  const items = [{ sid: "biz1" }, { sid: "", who: "operator@redmac" }];
  assert.deepEqual(withoutOperator(items, [biz], isOperator, { all: true }), { list: items, skipped: [] });
});

test("a round for one agent started on the operator still has its loops", () => {
  const items = [{ ref: "operator@redmac/L-3", id: "L-3", agent: "operator", machine: "redmac", sid: "op1", line: "Q?", sig: "s", since: "2026-12-06" }];
  assert.deepEqual(agentItems(items, { sid: "op1", agent: "operator", machine: "redmac", now: DEC6 }).map((it) => it.id), ["L-3"]);
});
