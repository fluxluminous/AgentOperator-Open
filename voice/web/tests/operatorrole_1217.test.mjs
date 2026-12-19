// The operator in his line (the owner, Dec 17, 6:10 PM, L-299): its OWN content counts like any
// agent's (its own ask_owner ask, hard block, terminal prompt, its own loops); a stop made only of
// its replies (where a relay of another agent's need shows, e.g. "Yes to log it, or what should
// change?" for CoinBot's timesheet) does not. rapidExcludeOperator on: out entirely, as before.
// Fails on the code before it: withoutOperator dropped every operator item.
import test from "node:test";
import assert from "node:assert/strict";
import { openItems, withoutOperator, operatorOwn } from "../rapidfire.js";
import { isOperator } from "../wake.js";

const NOW = new Date(2026, 11, 17, 18, 30).getTime();
const op = { session_id: "op1", name: "Agent Operator", persona: "operator", aliases: ["operator"], machine: "goldmac", cwd: "/Users/x/.agentoperator/operator" };
const profit = { session_id: "pb1", name: "CoinBot", persona: "coinbot", machine: "goldmac", cwd: "/Users/x/code/CoinProjects" };

test("the operator's own ledger ask is in the pool", () => {
  const rows = [{ ...op, state: "idle", ledger_ask: { id: "A-900", text: "Shall I restart redmac's fleet tonight?", at: NOW / 1000 } }, profit];
  const open = openItems({ rows, now: NOW });
  const got = withoutOperator(open, rows, isOperator);
  assert.deepEqual(got.list.map((c) => [c.sid, c.kind]), [["op1", "ask"]]);
  assert.equal(got.skipped.length, 0);
});

test("a relayed need (only the operator's reply verdict) is not in the pool; the asking agent's ask is", () => {
  const rows = [
    { ...op, state: "blocked", need: "Yes to log it, or what should change?", status_at: NOW / 1000 - 60, last_user_active: NOW / 1000 - 600 },
    { ...profit, state: "idle", ledger_ask: { id: "A-901", text: "Timesheet Dec 12 to 17, 38 hours: yes to log it?", at: NOW / 1000 } },
  ];
  const open = openItems({ rows, now: NOW });
  assert.ok(open.some((c) => c.sid === "op1"), "the operator's verdict is an open item before the filter");
  const got = withoutOperator(open, rows, isOperator);
  assert.deepEqual(got.list.map((c) => c.sid), ["pb1"]);
  assert.deepEqual(got.skipped.map((c) => [c.sid, c.kind]), [["op1", "verdict"]]);
});

test("own kinds: ask, block, prompt and a loop agent entry; reply-only kinds are not", () => {
  assert.equal(operatorOwn({ sid: "op1", kind: "ask" }), true);
  assert.equal(operatorOwn({ sid: "op1", kind: "block" }), true);
  assert.equal(operatorOwn({ sid: "op1", kind: "prompt" }), true);
  assert.equal(operatorOwn({ sid: "op1", kind: "verdict", kinds: ["verdict", "ask"] }), true);
  assert.equal(operatorOwn({ sid: "op1", who: "operator@goldmac" }), true); // its own loops
  assert.equal(operatorOwn({ sid: "op1", kind: "verdict", kinds: ["verdict", "unseen"] }), false);
  assert.equal(operatorOwn({ sid: "op1", kind: "reply" }), false);
});

test("rapidExcludeOperator on (all): the operator is out entirely, its own ask too", () => {
  const rows = [{ ...op, state: "idle", ledger_ask: { id: "A-900", text: "Shall I restart redmac's fleet tonight?", at: NOW / 1000 } }];
  const got = withoutOperator(openItems({ rows, now: NOW }), rows, isOperator, { all: true });
  assert.deepEqual(got.list, []);
  assert.equal(got.skipped.length, 1);
});

test("other agents are never touched", () => {
  const items = [{ sid: "pb1", kind: "verdict" }, { sid: "pb1", kind: "reply" }];
  assert.deepEqual(withoutOperator(items, [op, profit], isOperator), { list: items, skipped: [] });
});
