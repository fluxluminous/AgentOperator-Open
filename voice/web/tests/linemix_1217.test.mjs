// linemix_1217.test.mjs (Dec 17, 2026, L-299). Two of his asks about the line next and the pills follow:
// 1. 3:44 PM: the pills were . For each way an agent is
//    left out of his line (Flow's picked group, the Lightning round's selection in either form, the
//    operator left out), the pills, the count and next agree: no pill, not counted, never next. A blocked
//    agent the interrupt rule lets through (V-172) is kept in all three.
// 2. every Nth move goes to the
//    agent waiting longest (olderturn.js, setting flowOlderEvery).
//   node web/tests/linemix_1217.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { keepBreakIns, outOfLine, lineOf, pillsInLine, blocked, blockedFirst, rowWordOf } from "../nextline.js";
import { parsePick, pickedList } from "../roundpick.js";
import { withoutOperator } from "../rapidfire.js";
import { olderFirst, afterMove, due, countRestore, oldestOf } from "../olderturn.js";
import { tuning, TUNING, order as flowOrder, wall as flowWall } from "../flow.js";
import { byPriority } from "../rapidfire.js";
import { SYNCED } from "../settings.js";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const app = read("../app.js");
const T0 = 1_800_000_000_000;
const S = 1000;

const rows = [
  { session_id: "A", persona: "alpha", machine: "goldmac" },
  { session_id: "B", persona: "bravo", machine: "goldmac" },
  { session_id: "C", persona: "charlie", machine: "redmac" },
  { session_id: "OP", persona: "operator", machine: "goldmac", op: true },
];
const isOp = (r) => Boolean(r.op);
const open = () => [
  { sid: "A", kind: "reply", kinds: ["reply"], needs: true, at: T0 - 300 * S },
  { sid: "B", kind: "ask", kinds: ["ask"], needs: true, at: T0 - 100 * S },
  { sid: "C", kind: "prompt", kinds: ["prompt"], needs: true, at: T0 - 50 * S },
  { sid: "OP", kind: "reply", kinds: ["reply"], needs: true, at: T0 - 20 * S },
];

// The queue as app.js rapidQueue builds it (rapidNoOperator: rapidPicked, then the operator, each
// keeping a blocked agent that breaks in), blocked first; the pills as renderHeldChips (pillsAdmitted:
// outOfLine with the same filters, then pillsInLine); the count as the bolt (agents needing him in the queue).
function model({ pick = "all", opOn = true, breaksIn = () => false }) {
  const p = parsePick(pick);
  const narrowed = p.mode === "only" || p.mode === "except";
  const groupOut = (c) => narrowed && !pickedList([c], p, rows).list.length;
  const opOut = (c) => opOn && withoutOperator([c], rows, isOp, { all: true }).skipped.length > 0;
  let q = open();
  if (narrowed) q = keepBreakIns(q, pickedList(q, p, rows), breaksIn).list;
  if (opOn) q = keepBreakIns(q, withoutOperator(q, rows, isOp, { all: true }), breaksIn).list;
  q = blockedFirst(q);
  const line = lineOf(q, { activeId: "" });
  const pills = pillsInLine(open().filter((c) => !outOfLine(c, { groupOut, opOut, breaksIn })), line);
  return { next: line[0]?.sid || null, line: line.map((c) => c.sid), pills: pills.map((c) => c.sid), count: new Set(q.filter((c) => c.needs).map((c) => c.sid)).size };
}
const agree = (m, out) => {
  assert.deepEqual(m.pills, m.line, "the pills are the line");
  assert.equal(m.pills[0], m.next, "the top pill is next");
  assert.equal(m.count, m.line.length, "the count is the line's agents");
  for (const sid of out) assert.ok(!m.pills.includes(sid) && !m.line.includes(sid), `${sid} has no pill and is not next`);
};

test("Flow's picked group, only: the others have no pill, no count, never next", () => {
  const m = model({ pick: "only:alpha@goldmac|bravo@goldmac" });
  agree(m, ["C", "OP"]);
  assert.deepEqual(m.line, ["A", "B"]);
});

test("the picked group, except (everyone but one): that one is out of all three", () => {
  const m = model({ pick: "except:charlie@redmac" });
  agree(m, ["C", "OP"]);
  assert.equal(m.count, 2);
});

test("the operator left out (rapidExcludeOperator): no pill either; with the setting off it is back", () => {
  agree(model({}), ["OP"]);
  const on = model({ opOn: false });
  agree(on, []);
  assert.ok(on.pills.includes("OP"));
});

test("everyone in: nothing left out, blocked first in the pills and next", () => {
  const m = model({ pick: "all" , opOn: false });
  agree(m, []);
  assert.equal(m.next, "C");
});

test("a blocked agent he left out that may interrupt (V-172) keeps its pill, its count and is next", () => {
  const breaksIn = (c) => blocked(c) && c.sid === "C";
  const m = model({ pick: "only:alpha@goldmac", breaksIn });
  agree(m, ["B", "OP"]);
  assert.equal(m.next, "C");
  assert.equal(m.pills[0], "C");
  // Not allowed to interrupt: excluded means excluded.
  agree(model({ pick: "only:alpha@goldmac" }), ["B", "C", "OP"]);
});

test("app.js wires the pills to the line's set and Flow's group into the queue (count and loops follow)", () => {
  assert.match(app, /const open = pillsAdmitted\(stackItems\(\)\);/);
  assert.match(app, /const rapidPick = \(\) => roundPickInForce\(\{ on: Boolean\(state\.rapid\?\.on\), picking: rapidPicking\(\), agentRound: agentRoundOn\(\), saved: savedPick\(\) \}\);/); // every round since Dec 18 (roundexclude_1218)
  assert.match(app, /const got = lineKeepBreakIns\(list, roundPickedList\(list, p, state\.sessions \|\| \[\]\), "group"\);/);
  assert.match(app, /lineKeepBreakIns\(list, rapidWithoutOperator\(list, state\.sessions \|\| \[\], isOperator, \{ all: prefs\.get\("rapidExcludeOperator", false\) === true \}\), "operator"\)/);
  assert.match(app, /if \(!rapidPicking\(\) && !flowGroupOn\(\)\) return false;/); // the loops of a left-out agent: not offered, not counted
  assert.match(app, /return mayInterruptSid\(c\.sid\)\.ok|\(nextBlocked\(c\) \|\| pillBlocked\(c\)\) && mayInterruptSid\(c\.sid\)\.ok/);
});

// ---------- the older turn ----------
const q3 = () => [
  { sid: "X", kind: "reply", needs: true, at: T0 - 10 * S },
  { sid: "Y", kind: "reply", needs: true, at: T0 - 20 * S },
  { sid: "OLD", kind: "reply", needs: true, at: T0 - 3600 * S },
  { sid: "NEWS", kind: "unseen", needs: false, at: T0 - 9000 * S },
];
const needs = (c) => c.kind !== "unseen" && c.kind !== "loop";

test("with N = 3 the third move goes to the agent waiting longest, the pills show it first, then the count starts again", () => {
  let st = { n: 0 };
  const went = [];
  for (let i = 0; i < 6; i++) {
    const got = olderFirst(q3(), { every: 3, count: st.n, needs, isBlocked: blocked });
    const line = lineOf(got.line, { activeId: "" });
    assert.deepEqual(pillsInLine(q3(), line).map((c) => c.sid)[0], line[0].sid, "the top pill is where next goes");
    went.push(line[0].sid);
    st = afterMove(st, { every: 3, blocked: false });
  }
  assert.deepEqual(went, ["X", "X", "OLD", "X", "X", "OLD"]);
  assert.equal(oldestOf(q3(), { needs }).sid, "OLD", "news never counts as waiting on him");
});

test("0 turns it off; nobody older than the normal target is a normal move and the count still resets", () => {
  assert.equal(due(9, 0), false);
  assert.deepEqual(afterMove({ n: 5 }, { every: 0 }), { n: 0, reset: false });
  const first = [{ sid: "OLD", kind: "reply", at: T0 - 999 * S }, { sid: "X", kind: "reply", at: T0 - 1 * S }];
  const got = olderFirst(first, { every: 3, count: 2, needs });
  assert.equal(got.why, "is-first");
  assert.equal(got.older, null);
  assert.deepEqual(afterMove({ n: 2 }, { every: 3 }), { n: 0, reset: true });
});

test("a blocked first stays first; the older turn stays due for the move after", () => {
  const q = [{ sid: "B", kind: "prompt", kinds: ["prompt"], at: T0 - 1 * S }, ...q3()];
  const got = olderFirst(q, { every: 3, count: 2, needs, isBlocked: blocked });
  assert.equal(got.why, "blocked");
  assert.equal(got.line[0].sid, "B");
  assert.deepEqual(afterMove({ n: 2 }, { every: 3, blocked: true }), { n: 2, reset: false });
});

test("a changed value is honoured live (read at each use), clamped 0 to 50, default 10; the count survives a reload", () => {
  const store = {};
  const get = (k) => store[k];
  assert.equal(tuning(get).olderEvery, 10);
  store.flowOlderEvery = 3;
  assert.equal(tuning(get).olderEvery, 3);
  assert.equal(olderFirst(q3(), { every: tuning(get).olderEvery, count: 2, needs }).line[0].sid, "OLD");
  store.flowOlderEvery = 0;
  assert.equal(olderFirst(q3(), { every: tuning(get).olderEvery, count: 2, needs }).line[0].sid, "X");
  store.flowOlderEvery = 99;
  assert.equal(tuning(get).olderEvery, 50);
  assert.deepEqual([TUNING.flowOlderEvery.min, TUNING.flowOlderEvery.max, TUNING.flowOlderEvery.def], [0, 50, 10]);
  assert.equal(SYNCED.flowOlderEvery, "global");
  assert.deepEqual(countRestore(JSON.stringify({ n: 7, t: T0 })), { n: 7 });
  assert.deepEqual(countRestore("garbage"), { n: 0 });
});

test("app.js: one place applies the older turn (the line), every line move counts, each older move is logged", () => {
  assert.match(app, /return olderLine\(r\.failed\?\.length \? rapidWithFailed/);
  assert.match(app, /return olderLine\(nextLineOf\(quiet \? nextSkippedLast\(flowWalled/);
  assert.match(app, /if \(c\.sid !== from\) olderMoved\(c, by\);/);
  assert.match(app, /if \(c\.sid !== from\) olderMoved\(c, "next-urgent"\);/);
  assert.match(app, /clog\("line-older-turn", \{ sid:/);
  assert.match(app, /localStorage\.setItem\(OLDER_KEY/);
  const html = read("../index.html");
  assert.ok(html.includes('id="flowOlderRange"') && html.includes('max="50"'));
});

// ---------- one pool (3:55 PM) ----------
test("one pool: for each kind of state the sidebar's word, the pills, the count and next agree", () => {
  const states = [
    { sid: "A", kind: "reply", kinds: ["reply"], needs: true, at: T0 - 9 * S }, // a reply for him
    { sid: "B", kind: "answer", kinds: ["answer"], needs: true, at: T0 - 8 * S }, // an owed answer
    { sid: "C", kind: "prompt", kinds: ["prompt"], needs: true, at: T0 - 7 * S }, // blocked on a prompt
    { sid: "OP", kind: "ask", kinds: ["ask"], needs: true, at: 0 }, // the operator, left out
  ];
  const pick = parsePick("except:bravo@goldmac");
  const groupOut = (c) => !pickedList([c], pick, rows).list.length;
  const opOut = (c) => withoutOperator([c], rows, isOp, { all: true }).skipped.length > 0;
  const out = (c) => outOfLine(c, { groupOut, opOut });
  let q = keepBreakIns(states, pickedList(states, pick, rows)).list;
  q = keepBreakIns(q, withoutOperator(q, rows, isOp, { all: true })).list;
  const line = lineOf(blockedFirst(q), { activeId: "" });
  const pills = pillsInLine(states.filter((c) => !out(c)), line);
  const words = Object.fromEntries(states.map((c) => [c.sid, rowWordOf(c, out(c))]));
  assert.deepEqual(words, { A: "reply for you", B: "reply for you (left out)", C: "needs you", OP: "needs you (left out)" });
  for (const c of states) {
    const inLine = line.some((x) => x.sid === c.sid);
    assert.equal(pills.some((x) => x.sid === c.sid), inLine, c.sid);
    assert.equal(!words[c.sid].endsWith("(left out)"), inLine, `${c.sid}: the row says left out exactly when next skips it`);
  }
  assert.equal(line[0].sid, "C");
  assert.equal(pills[0].sid, line[0].sid);
  assert.equal(new Set(q.map((c) => c.sid)).size, 2, "counted: A and C");
  assert.equal(rowWordOf(null), "", "nothing in the pool (a heard reply, an acknowledgement): no word on the row");
});

test("app.js: the row's word comes from the pills' pool, not its own unread rule", () => {
  // A muted session's row says "muted" (session mute 027ab75, F-178); every other row's word is the line's.
  assert.match(app, /const c = rowPool\(\)\.get\(sid\);\n  return c \? rowWordOf\(c, c\.muted \? "muted" : lineOut\(c\)\) : "";/);
  assert.doesNotMatch(app, /readStore\.unreadHeld\(sid, state\.sessionHeld\[sid\]\)\) return "reply for you"/);
});

// ---------- One shares the line (4:00 PM) ----------
test("the same roster gives the same next in One, Flow and a Lightning round", () => {
  const roster = [
    { sid: "HERE", kind: "reply", kinds: ["reply"], needs: true, rank: 2, at: T0 - 5 * S },
    { sid: "OLDREPLY", kind: "reply", kinds: ["reply"], needs: true, rank: 2, at: T0 - 600 * S },
    { sid: "NEWREPLY", kind: "reply", kinds: ["reply"], needs: true, rank: 2, at: T0 - 30 * S },
    { sid: "BLOCK", kind: "prompt", kinds: ["prompt"], needs: true, rank: 0, at: T0 - 1 * S },
  ];
  const flowQ = blockedFirst(flowOrder([...roster].sort(byPriority))); // app.js rapidQueue in Flow and One
  const roundQ = blockedFirst([...roster].sort(byPriority)); // in a Lightning round: the round's priority order
  const one = lineOf(flowQ, { activeId: "HERE" })[0].sid; // One: no wall, the same queue
  const flow = lineOf(flowWall(flowQ, { face: "flow", activeId: "HERE" }), { activeId: "HERE" })[0].sid;
  const round = lineOf(roundQ, { activeId: "HERE" })[0].sid;
  assert.deepEqual([one, flow, round], ["BLOCK", "BLOCK", "BLOCK"]);
  const calm = roster.filter((c) => c.sid !== "BLOCK");
  const f2 = blockedFirst(flowOrder([...calm].sort(byPriority)));
  assert.equal(lineOf(f2, { activeId: "HERE" })[0].sid, lineOf(flowWall(f2, { face: "flow", activeId: "HERE" }), { activeId: "HERE" })[0].sid, "One equals Flow");
  assert.equal(lineOf(f2, { activeId: "HERE" })[0].sid, "OLDREPLY");
  // The older turn applies the same in all three: due, the longest waiting is first everywhere.
  for (const q of [f2, blockedFirst([...calm].sort(byPriority))]) assert.equal(olderFirst(lineOf(q, { activeId: "HERE" }), { every: 3, count: 2, needs }).line[0].sid, "OLDREPLY");
});
