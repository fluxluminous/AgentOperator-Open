// Lightning round on a picked group (L-217, Dec 9, 2026, 6:21 to 6:30 AM). Casey, about 6:29 AM:
// [the owner's words, omitted] His rule,
// about 6:58 AM: "the whole point of the lightning round is that the second you send the question,
// you get jumped over to the next agent, so you never have to wait around."
// Each test fails on the code before it:
//   A. rapidQueue merged the loops in BEFORE taking out the agents outside the group (and the
//      operator), so the flood guard saw their needs and never started a batch: the picked agents'
//      undated loops were never offered ("offered 0" in every loop-items) and his send moved nowhere.
//   C. the send-to-move record (r.lat) was never cleared: a move minutes later, not caused by his
//      send, was logged as a 166 s move.
// (B, a feedback note counted as talk, is in voice/bridge/tests/test_loopfeed_feedback_1209.py.)
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createLoopFeed } from "../loopfeed.js";
import { parsePick, pickedList, pickedLoopOut } from "../roundpick.js";
import { decide, withoutOperator, operatorLoop, latencyAfterMove } from "../rapidfire.js";
import { liveOf } from "./liveview.mjs"; // every agent ready with its own opening: no stored line is a stop since Dec 9, 7:05 PM

const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "..", "app.js"), "utf8");
const AT = new Date(2026, 11, 9, 6, 24, 37).getTime();
const ROWS = [
  { session_id: "dev", persona: "OperatorLab", name: "OperatorLab", machine: "redmac" },
  { session_id: "mb", persona: "PromoBot", name: "PromoBot", machine: "goldmac" },
  { session_id: "hb", persona: "FitBot", name: "FitBot", machine: "goldmac" },
  { session_id: "ha", persona: "HouseKit", name: "HouseKit", machine: "redmac" },
  { session_id: "op", persona: "operator", name: "operator", machine: "redmac" },
];
const isOp = (r) => r.persona === "operator";
const PICK = parsePick("only:operatorlab@redmac|promobot@goldmac|fitbot@goldmac");
const loop = (agent, sid, id, machine = "redmac") => ({ ref: `${agent}@${machine}/${id}`, id, agent, machine, sid, line: `${agent} ${id}?`, source: "question", sig: `s-${id}`, due: "", since: "2026-12-08" });
const DEV = ["L-178", "L-195", "L-196"].map((id) => loop("OperatorLab", "dev", id));
// What needed him at 6:24 AM: HouseKit's owed answer (outside the group) and the operator's answer.
const OUTSIDE = [{ sid: "ha", kind: "owed", key: "owed:ha:t1", turn: "t1", needs: true }, { sid: "op", kind: "unseen", key: "unseen:op:t2", turn: "t2", needs: true }];
const base = { on: true, visible: true, here: true, settled: true };

async function feed(items, skip) {
  let f = null;
  f = createLoopFeed({ live: liveOf(() => f), on: () => true, round: () => true, now: () => AT, skip, fetcher: async () => ({ ok: true, json: async () => ({ on: true, items }) }) });
  await f.tick(true);
  f.newRound();
  return f;
}
const filter = (list) => withoutOperator(pickedList(list, PICK, ROWS).list, ROWS, isOp).list;
const skipOut = (it) => pickedLoopOut(PICK, ROWS)(it) || operatorLoop(ROWS, isOp)(it);

test("A, as it was, now harmless: merged first, the needs outside the group hold nothing (no flood guard since Dec 9, 7:05 PM)", async () => {
  // On L-217 the flood guard saw HouseKit and the operator and held every picked stored line (q was
  // empty, his send moved nowhere). The live round has no guard: the picked agent's opening comes.
  const f = await feed(DEV, skipOut);
  const q = filter(f.merge(OUTSIDE, { activeId: "mb" }));
  assert.equal(f.state.batch, null);
  assert.deepEqual(q.map((c) => c.sid), ["dev"]);
  assert.deepEqual(decide({ ...base, committed: true, queue: q }), { act: "move", to: "dev" });
});

test("A, fixed: the group filtered first, the picked agent's own opening comes; his send moves him at once", async () => {
  // (Until Dec 9, 7:05 PM a batch of its stored lines started here; the live round has no batch.)
  const f = await feed(DEV, skipOut);
  const q = f.merge(filter(OUTSIDE), { activeId: "mb" });
  assert.equal(f.state.batch, null);
  assert.equal(q[0].loop.live, true);
  assert.equal(q[0].sid, "dev");
  assert.equal(q[0].loop.ref, DEV[0].ref);
  assert.deepEqual(decide({ ...base, committed: true, queue: q }), { act: "move", to: "dev" }, "the second he sends, the next agent");
});

test("A, the regular round: only the operator needs him; the other agents' undated loops come", async () => {
  const items = [loop("CoinBot", "pb", "L-26"), loop("operator", "op", "L-20")];
  const f = await feed(items, operatorLoop(ROWS, isOp));
  const q = f.merge(withoutOperator([OUTSIDE[1]], ROWS, isOp).list, { activeId: "dev" });
  assert.deepEqual(q.map((c) => c.loop?.ref), ["CoinBot@redmac/L-26"]);
});

test("A, in app.js: rapidQueue takes the agents out before the merge, and the decision has no pick-only branch", () => {
  const body = app.slice(app.indexOf("function rapidQueue("), app.indexOf("\n}\n", app.indexOf("function rapidQueue(")));
  assert.match(body, /const asked = rapidNoOperator\(rapidQuestions\(/);
  assert.match(body, /loops\(\)\.merge\(asked, /);
  assert.doesNotMatch(body, /rapidNoOperator\(loops\(\)\.merge\(/);
  // Same press, same result: the move after his send is decided from the same facts in every round.
  for (const fn of ["function rapidFacts(", "function rapidCommitted("]) {
    const at = app.indexOf(fn);
    const b = app.slice(at, app.indexOf("\n}\n", at));
    // roundPickOpen: the picker sheet open holds him in any round while he chooses (H-048).
    assert.doesNotMatch(b, /rapidPick|rapidSelected|roundPick(?!Open\(\))/, `${fn} has no branch for a picked group`);
  }
});

test("C: only a move away from the visit he sent in is measured; any other move drops the record", () => {
  const lat = { at: 1000, how: "release", from: "mb" };
  const sent = { sid: "mb", sentAt: 1000 };
  assert.deepEqual(latencyAfterMove(lat, { left: sent, to: "dev", by: "rapid", now: 3100 }), { ...lat, movedAt: 3100, to: "dev", by: "rapid" });
  assert.equal(latencyAfterMove(lat, { left: { sid: "mb", sentAt: 0, by: "free" }, to: "dev", by: "rapid", now: 167000 }), null, "a later visit (round on again)");
  assert.equal(latencyAfterMove(lat, { left: sent, to: "dev", by: "row", now: 9000 }), null, "his own row");
  assert.equal(latencyAfterMove(lat, { left: { sid: "mb", sentAt: 5000 }, to: "dev", by: "rapid", now: 9000 }), null, "a newer send there makes its own record");
  assert.equal(latencyAfterMove(lat, { left: sent, to: "mb", by: "rapid" }), lat, "back where he sent: still waiting");
  const done = { ...lat, movedAt: 3100, to: "dev" };
  assert.equal(latencyAfterMove(done, { left: null, to: "hb", by: "row" }), done, "already measured: kept for its first sound");
  assert.equal(latencyAfterMove(null, { to: "dev", by: "rapid" }), null);
});

test("C, in app.js: the record is cleared at round complete and when the round is switched", () => {
  const at = (fn) => app.slice(app.indexOf(fn), app.indexOf("\n}\n", app.indexOf(fn)));
  assert.match(at("function rapidComplete("), /r\.lat = null;/);
  assert.match(at("function rapidSet("), /r\.lat = null;/);
  assert.match(at("function rapidSwitched("), /r\.lat = rapidLatencyAfterMove\(r\.lat, \{ left, to: id, by,/);
});
