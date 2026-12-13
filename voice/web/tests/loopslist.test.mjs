import test from "node:test";
import assert from "node:assert/strict";
import { sortRows, dueLabel, dueStyle, dueTier, setDueSoonDays, DUE_SOON_DAYS, ageLabel, estimateLabel, loopRows, feedRows, owedRows, sortOf, DEFAULT_SORT } from "../loopslist.js";

const r = (agent, id, extra = {}) => ({ agent, id, line: `${agent} ${id}`, due: "", overdue: false, since: "2026-12-01", estimate_min: null, priority: "", ...extra });
const now = new Date(2026, 11, 6, 9).getTime();

test("owed rows: each unheard reply to his message is a row (agent, first line), sorted with the needs", () => {
  const at = new Date(2026, 11, 6, 3, 10).getTime();
  const items = [
    { sid: "hb", needs: true, keptNeeds: [{ turn: "t1", at, texts: ["", "Your swim is in.", "Log it as cardio?"], owed: true }, { turn: "t0", at: at - 1000, texts: ["Older kept reply."] }] },
    { sid: "op", needs: true, keptNeeds: [{ turn: "t2", at, texts: ["Deploy is ready."], owed: true }, { turn: "t3", at: at + 1, texts: ["And the docs."], owed: true }] },
    { sid: "vp", needs: true, kinds: ["verdict"] },
  ];
  const names = { hb: "FitBot", op: "Operator" };
  const owed = owedRows(items, { nameOf: (s) => names[s] });
  assert.deepEqual(owed.map((x) => [x.agent, x.id, x.line, x.kind, x.sid]), [
    ["FitBot", "answer:t1", "Your swim is in.", "answer", "hb"],
    ["Operator", "answer:t2", "Deploy is ready.", "answer", "op"],
    ["Operator", "answer:t3", "And the docs.", "answer", "op"],
  ], "only owed entries; a plain kept reply is not one");
  assert.equal(owed[0].since, "2026-12-06");
  assert.ok(owed.every((x) => x.owed), "owed rows carry the flag the row builder reads");
  assert.equal(estimateLabel(owed[0]), "", "an owed reply shows no Kind label");
  assert.equal(estimateLabel(r("A", "L-9", { kind: "answer" })), "answer", "a loop whose Kind line says answer is not owed");
  // Mixed with the loops: after overdue and dated loops, ahead of every other loop.
  const loops = [r("A", "L-1", { priority: "1", since: "2026-11-01" }), r("C", "L-3", { due: "2026-12-01", overdue: true }), r("B", "L-2")];
  assert.deepEqual(sortRows([...loops, ...owed], "priority", { now }).map((x) => x.id), ["L-3", "answer:t1", "answer:t2", "answer:t3", "L-1", "L-2"]);
  assert.deepEqual(owedRows([]), []);
});

test("priority: overdue, then due soonest, then priority, then oldest", () => {
  const rows = [r("A", "L-1"), r("B", "L-2", { due: "2026-12-09" }), r("C", "L-3", { due: "2026-12-01", overdue: true }), r("D", "L-4", { since: "2026-11-20" }), r("E", "L-5", { priority: "1" }), r("F", "L-6", { due: "2026-12-07" })];
  // Dec 10, 2026: L-4 (open since Nov 20, over 14 days) ranks one step up, level with L-5 (Priority 1),
  // and comes first as the older. Until Dec 10: L-5, L-4, L-1.
  assert.deepEqual(sortRows(rows, "priority", { now }).map((x) => x.id), ["L-3", "L-6", "L-2", "L-4", "L-5", "L-1"]);
  assert.equal(sortOf("nonsense"), DEFAULT_SORT);
});

test("agent: grouped, the agent with the most urgent item first", () => {
  const rows = [r("A", "L-1"), r("B", "L-2"), r("A", "L-3", { due: "2026-12-07" }), r("B", "L-4", { since: "2026-11-01" })];
  const out = sortRows(rows, "agent", { now });
  assert.deepEqual(out.map((x) => `${x.group}/${x.id}`), ["A/L-3", "A/L-1", "B/L-4", "B/L-2"]);
});

test("time: shortest estimate first; none last, answers before conversations", () => {
  const rows = [r("A", "L-1"), r("B", "L-2", { estimate_min: 30 }), r("C", "L-3", { estimate_min: 5 }), r("D", "L-4", { kind: "conversation" }), r("E", "L-5", { due: "2026-12-07" })];
  assert.deepEqual(sortRows(rows, "time", { now }).map((x) => x.id), ["L-3", "L-2", "L-5", "L-1", "L-4"]);
});

test("small labels: due, age, estimate (never made up)", () => {
  assert.equal(dueLabel(r("A", "1", { due: "2026-12-07" }), now), "due Dec 7");
  assert.equal(dueLabel(r("A", "1", { due: "2026-12-01" }), now), "overdue 5d");
  assert.equal(dueLabel(r("A", "1", { due: "2026-12-06" }), now), "due today");
  assert.equal(dueLabel(r("A", "1", { due: "2027-12-06" }), now), "due Dec 6, 2027");
  assert.equal(dueLabel(r("A", "1", { due: "soon-ish" }), now), "", "a date that cannot be read: none");
  assert.equal(dueLabel(r("A", "1"), now), "");
  assert.equal(ageLabel(r("A", "1", { since: "2026-12-01" }), now), "5d");
  assert.equal(ageLabel(r("A", "1", { since: "2026-12-06" }), now), "today");
  assert.equal(estimateLabel(r("A", "1", { estimate_min: 10 })), "about 10 min");
  assert.equal(estimateLabel(r("A", "1")), "");
  assert.equal(estimateLabel(r("A", "1", { kind: "conversation", estimate_min: 20 })), "conversation · about 20 min");
  assert.equal(estimateLabel(r("A", "1", { kind: "answer" })), "answer");
  assert.equal(estimateLabel(r("A", "1", { kind: "to-do" })), "");
});

test("time: at an equal estimate, answers before conversations (the Kind line)", () => {
  const rows = [r("A", "L-1", { estimate_min: 10, kind: "conversation", priority: "1" }), r("B", "L-2", { estimate_min: 10, kind: "answer" }), r("C", "L-3", { estimate_min: 10 })];
  assert.deepEqual(sortRows(rows, "time", { now }).map((x) => x.id), ["L-2", "L-3", "L-1"]);
});

test("rows from the bridge and from the feeds", () => {
  const lr = loopRows([{ agent: "DeskBot", id: "L-3", line: "Pick", sid: "s", due: "", since: "2026-12-01", estimate_min: 15, loop_kind: "conversation" }, { line: "no agent" }]);
  assert.equal(lr.length, 1);
  assert.equal(lr[0].estimate_min, 15);
  assert.equal(lr[0].kind, "conversation"); // the bridge's loop_kind reaches the row
  const fr = feedRows("todos", [{ id: "water", title: "Water the plants", line: "Water the plants, about 10 minutes. Do it now?", estimate_min: 10 }]);
  assert.equal(fr[0].line, "Water the plants");
  const mr = feedRows("messages", [{ id: "m1", line: "Alex, waiting 2 days." }]);
  assert.equal(mr[0].line, "Alex, waiting 2 days.");
});

test("Priority sort: no due date, then the loop's Priority line (number, P2 or a word), then oldest (Dec 6, 9:47 AM)", () => {
  const rows = [
    { agent: "A", id: "L-1", since: "2026-11-01" },
    { agent: "B", id: "L-2", since: "2026-12-01", priority: "low" },
    { agent: "C", id: "L-3", since: "2026-12-02", priority: "High" },
    { agent: "D", id: "L-4", since: "2026-12-03", priority: "P2" },
    { agent: "E", id: "L-5", due: "2026-12-09" },
  ];
  // Dec 10, 2026: a loop with no Priority line is normal (it came after every loop with one, low
  // included), and L-1 (open since Nov 1) ranks one step up, level with High, the older first. Until
  // Dec 10: L-5, L-3, L-4, L-2, L-1.
  assert.deepEqual(sortRows(rows, "priority", { now }).map((r) => r.id), ["L-5", "L-1", "L-3", "L-4", "L-2"]);
});

// Casey, Dec 6, about 10:20 AM: [the owner's words, omitted]
//
// 
test("a due date is urgent only as it approaches: tiers, a year out below an old loop with none, the window", () => {
  const rows = [
    r("Far", "L-1", { due: "2027-12-06", since: "2026-12-05" }),
    r("Old", "L-2", { since: "2026-10-01" }),
    r("Prio", "L-3", { due: "2026-12-20", priority: "1" }),
    r("Soon", "L-4", { due: "2026-12-10" }),
    r("Week", "L-5", { due: "2026-12-13" }),
    r("Tom", "L-6", { due: "2026-12-07" }),
    r("Today", "L-7", { due: "2026-12-06" }),
    r("Over2", "L-8", { due: "2026-12-04" }),
    r("Over5", "L-9", { due: "2026-12-01" }),
  ];
  // Dec 10, 2026: Old (open since Oct 1) ranks one step up, level with Prio (1), the older first.
  assert.deepEqual(sortRows(rows, "priority", { now }).map((x) => x.agent), ["Over5", "Over2", "Today", "Tom", "Soon", "Week", "Old", "Prio", "Far"]);
  assert.deepEqual(rows.map((x) => dueTier(x.due, { now }).name), ["later", "later", "later", "soon", "soon", "tomorrow", "today", "overdue", "overdue"]);
  // The style: urgent (overdue, today), soon (tomorrow, the window), plain for a far date or none.
  assert.deepEqual(rows.map((x) => dueStyle(x, now)), ["", "", "", "soon", "soon", "soon", "urgent", "urgent", "urgent"]);
  // The window is the setting dueSoonDays (default 7): at 2 days, Dec 10 is no longer soon.
  assert.equal(DUE_SOON_DAYS, 7);
  assert.equal(dueTier("2026-12-10", { now, soon: 2 }).name, "later");
  setDueSoonDays(() => 30);
  assert.equal(dueTier("2026-12-20", { now }).name, "soon", "read from the setting each time");
  setDueSoonDays(DUE_SOON_DAYS);
  assert.equal(dueTier("2026-12-20", { now }).name, "later");
  // A date that cannot be read counts as none.
  assert.deepEqual([dueTier("2026-02-31", { now }).name, dueTier("next week", { now }).days], ["later", null]);
});

test("the list's day flips at local midnight", () => {
  const late = new Date(2026, 11, 6, 23, 59, 59).getTime();
  const early = new Date(2026, 11, 7, 0, 0, 1).getTime();
  const x = r("A", "L-1", { due: "2026-12-07" });
  assert.deepEqual([dueLabel(x, late), dueStyle(x, late)], ["due Dec 7", "soon"]);
  assert.deepEqual([dueLabel(x, early), dueStyle(x, early)], ["due today", "urgent"]);
  assert.equal(dueLabel(x, new Date(2026, 11, 8, 0, 0, 1).getTime()), "overdue 1d");
});
