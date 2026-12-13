// The bolt's number is true, the round is never stuck, and old loops get wrapped up (Dec 10, 2026).
// Casey, about 12:20 PM, the bolt at 3, all three loops of The Surveyor, which had said nothing because
// it was busy: [the owner's words, omitted]
// About 12:30 PM: [the owner's words, omitted]
//
//
//
// And: [the owner's words, omitted]
// 
//   node --test voice/web/tests/truecount_1210.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createLoopFeed } from "../loopfeed.js";
import { settledNow, liveHolders, waitTarget, stopsFor, SETTLED_MS } from "../liveround.js";
import { decide, roundComplete } from "../rapidfire.js";
import { sortRows, sinceLabel, agedLine, importanceStep, ageDays, BOOST_DAYS, OLD_DAYS } from "../loopslist.js";

const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "..", "app.js"), "utf8");
const body = (fn) => app.slice(app.indexOf(fn), app.indexOf("\n}\n", app.indexOf(fn)));
const NOW = new Date(2026, 11, 10, 12, 20).getTime();
const loop = (agent, sid, id, extra = {}) => ({ ref: `${agent}@redmac/${id}`, id, agent, machine: "redmac", sid, line: `${agent} ${id}?`, source: "question", sig: `s-${id}`, due: "", since: "2026-12-08", ...extra });

async function feedOf(items, { round = true, agents = {}, now = NOW } = {}) {
  const s = { round, agents, now };
  const f = createLoopFeed({
    on: () => true, round: () => s.round, now: () => s.now,
    live: () => (s.round ? { agents: s.agents, here: "" } : null),
    fetcher: async () => ({ ok: true, json: async () => ({ on: true, items: items.map((x) => ({ ...x })) }) }),
  });
  await f.tick(true);
  return { f, s };
}
const total = (f) => f.count({ activeId: "", here: true }).reduce((n, c) => n + c.n, 0);

// 12:20 PM as it was: OperatorLab's three loops, its answer "nothing", the round with nowhere to go.
const DEV = [loop("OperatorLab", "dev", "L-208"), loop("OperatorLab", "dev", "L-210"), loop("OperatorLab", "dev", "L-247")];

test("A: a loop that does not fit where he is is off the number; everything counted is a holder he can be taken to", async () => {
  const { f } = await feedOf([...DEV, loop("TeamClip", "cv", "L-7", { ctx_held: true })], { agents: { dev: { status: "asked" } } });
  assert.equal(total(f), 3, "TeamClip's shop loop is not in the number while he is at home");
  const holders = liveHolders({ items: f.counted(), agents: { dev: { status: "asked" } } });
  const counted = new Set(f.count({ activeId: "", here: true }).map((c) => c.sid));
  assert.deepEqual(holders, ["dev"]);
  for (const sid of counted) assert.ok(holders.includes(sid), `${sid} is counted, so the round can take him there`);
});

test("C: the loops an honest nothing settled leave the number at once, and come back if the feed still shows them later", async () => {
  const agents = { dev: { status: "nothing", settled: ["L-208", "L-210", "L-247"], settledAt: NOW - 1000 } };
  const { f, s } = await feedOf(DEV, { agents });
  assert.equal(total(f), 0, "settled (closed, put off, re-pointed): off the number before the feed's next read");
  assert.deepEqual(f.counted(), []);
  s.now = NOW + SETTLED_MS + 1;
  assert.equal(total(f), 3, "the feed still shows them long after: counted again (never hidden for good)");
  assert.equal(settledNow({ status: "asked", settled: ["L-208"] }, { id: "L-208" }, NOW), false);
  assert.equal(settledNow({ status: "nothing" }, { id: "L-208" }, NOW), false, "an older bridge names none: nothing left out");
});

test("B: a stale loop (recheck) counts and is a holder like any other", async () => {
  const { f } = await feedOf([loop("housekit", "home", "L-1", { since: "2026-11-30", recheck: { reason: "stale", touched: "2026-11-30" } })]);
  assert.equal(total(f), 1);
  assert.deepEqual(liveHolders({ items: f.counted() }), ["home"]);
});

test("D: holders: a hard block, then an ask, then the loops in the round's order; a skipped agent last", () => {
  const items = [loop("A", "a", "L-1"), loop("B", "b", "L-2"), loop("C", "c", "L-3")];
  const attn = [{ session_id: "c", tier: 1 }, { session_id: "x", tier: 0 }, { session_id: "z", tier: 2 }];
  assert.deepEqual(liveHolders({ attn, items, agents: { a: { status: "used" } } }), ["x", "c", "b", "a"]);
  assert.deepEqual(liveHolders({ items, canGo: (sid) => sid !== "b" }), ["a", "c"]);
});

test("D: the wait target: the first holder; the agent he just answered only when nobody else holds anything", () => {
  assert.equal(waitTarget(["dev", "bz"], "fs"), "dev");
  assert.equal(waitTarget(["dev", "bz"], "dev"), "", "he is with the top holder and has not sent: he waits there");
  assert.equal(waitTarget(["dev", "bz"], "dev", { leaveHere: true }), "bz", "his answer is on its way there: the next holder");
  assert.equal(waitTarget(["dev"], "dev", { leaveHere: true }), "", "nobody else: he waits where he is");
  assert.equal(waitTarget([], "dev"), "");
});

const WAIT = { sid: "dev", kind: "wait", key: "wait:dev", keys: ["wait:dev"], kinds: ["wait"], text: "", needs: false };
const base = { on: true, visible: true, here: true, settled: true, activeId: "fs", now: NOW };

test("D never stuck: his send with nobody ready takes him to the holder (the 12:20 PM case)", () => {
  const d = decide({ ...base, committed: true, visit: { by: "rapid", sid: "fs", sentAt: NOW - 100 }, queue: [WAIT] });
  assert.deepEqual(d, { act: "move", to: "dev" }, "the code before: stay, empty");
  const idle = decide({ ...base, visit: { by: "free" }, queue: [WAIT] });
  assert.deepEqual(idle, { act: "move", to: "dev" });
  const unanswered = decide({ ...base, visit: { by: "rapid", sid: "fs" }, queue: [WAIT] });
  assert.equal(unanswered.why, "waiting-answer", "a stop he has not answered still waits for him");
});

test("D: a ready agent is preferred on his send; the wait stop only when none is ready", () => {
  const ready = { sid: "bz", kind: "loop", key: "loop:bz", loop: { live: true } };
  const d = decide({ ...base, committed: true, visit: { by: "rapid", sid: "fs", sentAt: NOW - 100 }, queue: [ready, WAIT] });
  assert.deepEqual(d, { act: "move", to: "bz" });
});

test("D: at the wait stop the opening plays the moment it is ready (no settle wait); a reply playing ends first", () => {
  const opening = { sid: "dev", kind: "loop", key: "loop:dev", loop: { live: true } };
  const v = { by: "rapid", sid: "dev", waitFor: true, at: NOW - 3000 };
  assert.deepEqual(decide({ ...base, activeId: "dev", settled: false, visit: v, queue: [opening] }), { act: "move", to: "dev" });
  assert.equal(decide({ ...base, activeId: "dev", visit: v, queue: [opening], playing: { kind: "reply" } }).why, "playing");
  assert.equal(decide({ ...base, activeId: "dev", visit: v, queue: [] }).why, "empty", "nothing ready yet: he waits there");
  // another agent's opening ready first: he goes there
  assert.deepEqual(decide({ ...base, activeId: "dev", settled: false, visit: v, queue: [{ sid: "bz", kind: "loop", key: "k" }] }), { act: "move", to: "bz" });
  // never complete while a wait stop is offered or stops are counted
  assert.equal(roundComplete({ on: true, queue: [WAIT], committed: true, visible: true, here: true }, true), false);
});

test("in app.js: the wait stop is offered only after the queue, marked on arrival, asked again, never an empty stop", () => {
  const t = body("function rapidTick(");
  assert.match(t, /const w = rapidWaitStop\(q, f\);/);
  assert.match(t, /rapidDecide\(w \? \{ \.\.\.f, queue: dq \} : f\)/);
  assert.match(t, /rapidMove\(dq\.find\(\(c\) => c\.sid === d\.to\)\)/);
  const w = body("function rapidWaitStop(");
  assert.match(w, /c\.sid !== me\)\) return null/);
  assert.match(w, /rapidRoundCounts\(r\.countItems \|\| \[\]\)\.stops/);
  assert.match(w, /liveHolders\(/);
  assert.match(w, /clog\("round-wait-target"/);
  const m = body("async function rapidMove(");
  assert.match(m, /if \(c\.kind === "wait"\) r\.visit\.waitFor = true/);
  assert.match(m, /rapidWaitArrived\(c\)/);
  assert.match(body("function rapidWaitArrived("), /liveRound\.askOne\(stop, "wait"\)/);
  assert.match(body("function rapidSaid("), /c\.kind !== "wait"/);
});

test("E: old loops first within an importance; a loop open over 14 days one step up, never above high", () => {
  const now = new Date(2026, 11, 10, 9).getTime();
  const r = (id, since, extra = {}) => ({ agent: "A", id, since, due: "", priority: "", ...extra });
  assert.equal(BOOST_DAYS, 14);
  assert.equal(OLD_DAYS, 30);
  assert.equal(ageDays(r("x", "2026-12-02"), now), 8);
  assert.equal(importanceStep(r("x", "2026-12-02"), now), 2);
  assert.equal(importanceStep(r("x", "2026-11-20"), now), 1, "20 days: normal up to high");
  assert.equal(importanceStep(r("x", "2026-11-20", { important: "high" }), now), 1, "never above high");
  assert.equal(importanceStep(r("x", "2026-12-08", { important: "low" }), now), 3);
  assert.equal(importanceStep(r("x", "2026-11-01", { important: "low" }), now), 2);
  const rows = [r("L-3", "2026-12-08"), r("L-1", "2026-12-01"), r("L-2", "2026-11-10"), r("L-4", "2026-12-09", { important: "high" })];
  assert.deepEqual(sortRows(rows, "priority", { now }).map((x) => x.id), ["L-2", "L-4", "L-1", "L-3"]);
});

test("E: each row says how long it has been open; the list says how many are over 14 days", () => {
  const now = new Date(2026, 11, 10, 9).getTime();
  assert.equal(sinceLabel({ since: "2026-12-02" }, now), "since Dec 2, 8 days");
  assert.equal(sinceLabel({ since: "2026-12-09" }, now), "since Dec 9, 1 day");
  assert.equal(sinceLabel({ since: "2026-12-10" }, now), "since today");
  assert.equal(sinceLabel({ since: "2026-11-02" }, now), "old, since Nov 2, 38 days");
  assert.equal(sinceLabel({ since: "" }, now), "");
  assert.equal(agedLine([{ since: "2026-11-02" }, { since: "2026-11-20" }, { since: "2026-12-02" }, { since: "2026-11-01", owed: true }], now), "2 open more than 14 days");
  assert.equal(agedLine([{ since: "2026-12-02" }], now), "");
  assert.match(body("function loopsRowEl("), /loopsSince\(r\) \|\| loopsAge\(r\)/);
  assert.match(body("function renderLoopsList("), /loopsAgedLine\(rows\)/);
});

test("E: the round's prepare names each loop's Since so the agent sees which is old", () => {
  const stops = stopsFor([loop("A", "a", "L-1", { since: "2026-11-02" }), loop("A", "a", "L-2", { since: "" })], { now: NOW });
  assert.deepEqual(stops[0].loops, [{ id: "L-1", title: "", since: "2026-11-02" }, { id: "L-2", title: "" }]);
});
