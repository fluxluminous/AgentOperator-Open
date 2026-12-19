import test from "node:test";
import assert from "node:assert/strict";
import { dueTier } from "../loopslist.js";
import { isDue, loopEntries, withLoops, answerText, pendingHas, pendingAdd, armFor, armTakes, armStale, loopKey, logFields, orderItems, loopAgents, batchPick, HOLD_MS, ARM_MS, RANK, BATCH, FETCH_MS, FETCH_OFF_MS } from "../loopround.js";
import { createLoopFeed, loopsOn, DEFAULT_MODE } from "../loopfeed.js";
import { arrivalReply, arrivalSpeech, agentCount, decide, rotate, roundComplete } from "../rapidfire.js";
import { liveOf } from "./liveview.mjs"; // the live round's view: every agent ready with its own opening (Dec 9, 7:05 PM)

const DEC6 = new Date(2026, 11, 6, 9).getTime();
const item = (agent, id, sid, extra = {}) => ({ ref: `${agent}@redmac/${id}`, id, agent, machine: "redmac", sid, line: `${agent} ${id} line.`, source: "title", due: "", since: "2026-12-01", sig: `s-${agent}-${id}`, ...extra });

test("a dated loop joins after everything that needs him and before news; one with no due date after news", () => {
  const queue = [
    { sid: "p", kind: "prompt", needs: true },
    { sid: "r", kind: "reply", needs: true },
    { sid: "n", kind: "unseen", needs: false },
  ];
  const { entries } = loopEntries([item("DeskBot", "L-3", "b", { due: "2026-12-07" }), item("Zest", "L-1", "f")]);
  const q = withLoops(queue, entries);
  assert.deepEqual(q.map((c) => c.sid), ["p", "r", "b", "n", "f"]);
  assert.equal(q[2].kind, "loop");
  assert.equal(q[2].needs, false);
  assert.equal(q[2].rank, RANK);
  assert.equal(q[2].text, "DeskBot L-3 line.");
  assert.deepEqual(q[2].texts, []);
  assert.equal(withLoops(queue, []), queue);
});

test("one item per agent; the bridge's order (due first, then oldest) is kept", () => {
  const items = [item("A", "L-9", "a", { due: "2026-12-07" }), item("A", "L-2", "a"), item("B", "L-1", "b")];
  const { entries, excluded } = loopEntries(items);
  assert.deepEqual(entries.map((e) => e.loop.id), ["L-9", "L-1"]);
  assert.equal(excluded["same-agent"], 1);
});

test("exclusions: no session, he is on it, the agent is already in the round, answered", () => {
  const now = 5e12;
  const items = [item("A", "L-1", null), item("B", "L-1", "b"), item("C", "L-1", "c"), item("D", "L-1", "d"), item("E", "L-1", "e"), item("F", "L-1", "f")];
  const pending = pendingAdd({}, items[4].ref, items[4].sig, now - 1000);
  // "He is on it" is the loop stop he is on (current). Since Dec 9 the agent's other loops are not
  // left out: they are asked in place (Casey, 12:36 PM)
  const { entries, excluded } = loopEntries(items, { activeId: "b", current: items[1].ref, queue: [{ sid: "c", needs: true }], canGo: (sid) => sid !== "d", pending, now });
  assert.deepEqual(entries.map((e) => e.sid), ["f"]);
  assert.deepEqual(excluded, { "no-session": 2, here: 1, "in-round": 1, "answered-pending": 1 });
  // At B, not at a loop stop: B's loop is a stop like any other.
  const here = loopEntries(items, { activeId: "b", queue: [{ sid: "c", needs: true }], canGo: (sid) => sid !== "d", pending, now });
  assert.deepEqual(here.entries.map((e) => e.sid), ["b", "f"]);
  assert.equal(here.excluded.here, undefined);
});

test("an agent with news only is in the round already: its loop waits (one item per agent)", () => {
  const { excluded } = loopEntries([item("A", "L-1", "a")], { queue: [{ sid: "a", kind: "unseen", needs: false }] });
  assert.equal(excluded["in-round"], 1);
});

test("the 24 hour rule: answered stays out a day, back after 24 h, back at once when its text changes", () => {
  const now = 1e12;
  const p = pendingAdd({}, "A@m/L-1", "sig1", now);
  assert.equal(pendingHas(p, "A@m/L-1", "sig1", now + HOLD_MS - 1), true);
  assert.equal(pendingHas(p, "A@m/L-1", "sig1", now + HOLD_MS), false);
  assert.equal(pendingHas(p, "A@m/L-1", "sig2", now + 1), false); // the agent rewrote the loop
  const q = pendingAdd(p, "B@m/L-2", "x", now + HOLD_MS + 1); // old rows are dropped
  assert.deepEqual(Object.keys(q), ["B@m/L-2"]);
  assert.notEqual(loopKey({ ref: "r", sig: "1" }), loopKey({ ref: "r", sig: "2" }));
});

test("the answer prefix, once", () => {
  assert.equal(answerText("ship it now", "L-12"), "[loop L-12] ship it now");
  assert.equal(answerText("[loop L-12] ship it", "L-12"), "[loop L-12] ship it");
  assert.equal(answerText("  yes", "L-3"), "[loop L-3] yes");
  assert.equal(answerText("yes", ""), "yes");
});

test("which send is the answer: on the visit, or just after his committed send moved him on", () => {
  const visit = { sid: "a" };
  const c = { sid: "a", kind: "loop", loop: { ref: "A@m/L-1", id: "L-1", sig: "s", source: "title" } };
  assert.equal(armFor({ ...c, kind: "reply" }, visit), null);
  const arm = armFor(c, visit, 1000);
  assert.equal(armTakes(arm, "a", visit, 2000), true);
  assert.equal(armTakes(arm, "b", visit, 2000), false); // another agent
  assert.equal(armTakes(arm, "a", { sid: "b" }, 2000), false); // left without sending
  assert.equal(armStale(arm, { sid: "b" }, 2000), true);
  visit.sentAt = 3000; // his send committed, then moved on
  assert.equal(armTakes(arm, "a", { sid: "b" }, 3000 + ARM_MS - 1), true); // the late transcript
  assert.equal(armStale(arm, { sid: "b" }, 3000 + ARM_MS - 1), false);
  assert.equal(armTakes(arm, "a", { sid: "b" }, 3000 + ARM_MS), false);
  assert.equal(armStale(arm, { sid: "b" }, 3000 + ARM_MS), true);
});

test("a loop arrival says its own line, never the agent's last reply", () => {
  const c = { sid: "a", kind: "loop", turn: null, texts: [], text: "Ship the boards now or wait" };
  assert.deepEqual(arrivalReply(c, { turn_id: "t9", texts: ["An old reply."], t0: 9e12 }, null, 0), { turn: null, texts: [] });
  assert.deepEqual(arrivalSpeech(c), { how: "text", text: "Ship the boards now or wait." });
});

test("logFields counts per agent and by reason, ids only", () => {
  const items = [item("A", "L-1", "a"), item("A", "L-2", "a"), item("B", "L-1", null)];
  const { entries, excluded } = loopEntries(items);
  const f = logFields(items, entries, { "to-do": 32, deferred: 2 }, excluded);
  assert.deepEqual(f.per_agent, { A: 1 });
  assert.deepEqual(f.waiting_by_agent, { A: 2, B: 1 });
  assert.deepEqual(f.excluded, { "to-do": 32, deferred: 2, "same-agent": 1, "no-session": 1 });
  assert.deepEqual(f.ids, ["A@redmac/L-1"]);
  assert.ok(!JSON.stringify(f).includes("line"));
});

test("the feed: off does nothing; on, it merges, arms on arrival, prefixes once, records the answer", async () => {
  let on = false;
  const logs = [];
  const calls = [];
  const store = {};
  const prefs = { get: (k, d) => (k in store ? store[k] : d), set: (k, v) => (store[k] = v) };
  let t = DEC6; // local Dec 6, 2026, 9 AM: the tests' "2026-12-07" is tomorrow (a due date counts only as it approaches)
  const fetcher = async (url, opts) => {
    calls.push([url, opts?.method || "GET", opts?.body]);
    return { ok: true, json: async () => ({ on: true, items: [item("A", "L-4", "a", { due: "2026-12-07" })], excluded: { "to-do": 3 } }) };
  };
  let live = null;
  const feed = createLoopFeed({ on: () => on, clog: (e, f) => logs.push([e, f]), prefs, fetcher, now: () => t, live: () => live });
  await feed.tick();
  assert.equal(calls.length, 0); // off: the bridge is never asked
  assert.deepEqual(feed.merge([{ sid: "x", needs: true }]), [{ sid: "x", needs: true }]);
  on = true;
  await feed.tick();
  await feed.tick(); // within FETCH_MS: not asked again
  assert.equal(calls.length, 1);
  // Its agent not ready (no live view): no stop. Until Dec 9, 7:05 PM the stored line "A L-4 line."
  // was the stop, and his answer went as "[loop L-4] ..." with the line as its app note (H-040).
  assert.deepEqual(feed.merge([{ sid: "x", needs: true }], { activeId: "x" }), [{ sid: "x", needs: true }]);
  live = { agents: { a: { status: "ready", opening: "A here. Ship it?", n: 1, loop: "L-4" } }, here: "" };
  const q = feed.merge([{ sid: "x", needs: true }], { activeId: "x" });
  assert.deepEqual(q.map((c) => c.kind || "x"), ["loop", "x"]); // the agent's own opening first (L-240)
  assert.ok(logs.some(([e, f]) => e === "loop-items" && f.offered === 1 && f.excluded["to-do"] === 3));
  const visit = { sid: "a" };
  assert.equal(feed.arrived(q[0], visit), true);
  assert.equal(visit.loop.id, "L-4");
  assert.equal(feed.answer("b", "hi", visit), "hi"); // another agent: untouched
  assert.equal(feed.answer("a", "yes, ship it", visit, { name: "Casey" }), 'yes, ship it\n(App note: Casey is answering the opening you gave for Lightning round (L-4): "A here. Ship it?". He moves on to the next agent as soon as he has sent this, so keep your reply short: it waits in this chat. Then, in this same turn, call round_ready with your next opening (anything more you need from him on this, or the most important other loop that still needs him), or round_ready(nothing=true) if nothing does; he gets it on a later pass. If he asked you something, your answer and the question still open are one piece: put the answer in that next opening, a sentence or two, then only the open question in a few words (for example \"Still open: now, or wait?\"), write no separate reply to it, and never say your last opening again.)');
  assert.equal(feed.answer("a", "and one more thing", visit), "and one more thing"); // only the first send
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(!calls.some(([u]) => u === "api/loops/answered")); // the agent updates its own loop
  assert.ok(!logs.some(([, f]) => JSON.stringify(f).includes("ship")));
});

test("the setting: all (the default since Dec 6, 9:47 AM) and due are on, off is off; a stored boolean still works", () => {
  assert.equal(DEFAULT_MODE, "all");
  assert.equal(loopsOn(undefined), true); // nothing stored: all
  assert.equal(loopsOn("due"), true);
  assert.equal(loopsOn("all"), true);
  assert.equal(loopsOn("off"), false);
  assert.equal(loopsOn(true), true);
  assert.equal(loopsOn(false), false);
});

// ---- Dec 6, 9:47 AM: every loop counts, the bolt with the round off, order, one agent together, the batch guard.

test("order: overdue, due soonest, the loop's priority where it has one, oldest; each agent's loops together", () => {
  const items = [
    item("A", "L-1", "a", { since: "2026-11-01" }),
    item("B", "L-2", "b", { since: "2026-12-01", priority: "1" }),
    item("C", "L-3", "c", { due: "2026-12-09" }),
    item("D", "L-4", "d", { due: "2026-12-01", overdue: true }),
    item("A", "L-5", "a", { due: "2026-12-12" }),
    item("E", "L-6", "e", { since: "2026-11-20", priority: "P2" }),
  ];
  // Dec 10, 2026 (old things get wrapped up): E L-6 (P2, open since Nov 20) ranks one step up, level
  // with B L-2 (Priority 1), and comes first as the older. Until Dec 10: B L-2, then E L-6.
  assert.deepEqual(orderItems(items).map((it) => `${it.agent} ${it.id}`), ["D L-4", "C L-3", "A L-5", "A L-1", "E L-6", "B L-2"]);
  const { entries } = loopEntries(items);
  assert.deepEqual(entries.map((e) => e.loop.id), ["L-4", "L-3", "L-5", "L-6", "L-2"]); // one per agent, A by its dated loop
});

test("the bolt: every agent with a loop on him counts, loops with no due date too, by agent, never capped", () => {
  const items = [item("A", "L-1", "a"), item("A", "L-2", "a", { due: "2026-12-07" }), item("B", "L-1", "b"), item("C", "L-1", null), ...Array.from({ length: 12 }, (_, i) => item(`X${i}`, "L-1", `x${i}`))];
  const now = 5e12;
  const got = loopAgents(items, { activeId: "b", now, pending: pendingAdd({}, items[0].ref, items[0].sig, now) });
  // A counts once (its other loop), B is where he is, 12 more. C has no session he can be put in: the
  // round cannot ask it, so since Dec 9 it is not counted (it was, by name, until then).
  assert.equal(got.length, 13);
  assert.ok(!got.some((c) => c.who === "c@redmac"));
  const rows = [{ session_id: "a", persona: "A", machine: "redmac" }, { session_id: "a2", persona: "A", machine: "redmac" }];
  // Two sessions of one agent, a reply and a loop: one agent.
  assert.equal(agentCount([{ sid: "a2", kind: "reply" }, ...got], rows), 13);
  assert.equal(agentCount([{ who: "c@redmac" }], []), 1);
});

test("the feed with Lightning round off: still read (every 2 minutes), counted on the bolt, never in the queue", async () => {
  let t = DEC6; // local Dec 6, 2026, 9 AM: the tests' "2026-12-07" is tomorrow (a due date counts only as it approaches)
  const calls = [];
  const fetcher = async (url) => {
    calls.push(url);
    return { ok: true, json: async () => ({ on: true, items: [item("A", "L-1", "a"), item("B", "L-2", "b", { due: "2026-12-07" })] }) };
  };
  let round = false;
  let feed = null;
  const live = liveOf(() => feed);
  feed = createLoopFeed({ on: () => true, round: () => round, fetcher, now: () => t, live: () => (round ? live() : null) });
  await feed.tick();
  assert.equal(calls.length, 1, "off: the bridge is asked all the same");
  t += FETCH_MS;
  await feed.tick();
  assert.equal(calls.length, 1, "off: not every 20 s");
  t += FETCH_OFF_MS;
  await feed.tick();
  assert.equal(calls.length, 2);
  assert.deepEqual(feed.count({ activeId: "z" }).map((c) => c.sid), ["a", "b"], "a loop with no due date counts");
  const q = [{ sid: "r", needs: true }];
  assert.equal(feed.merge(q, { activeId: "z" }), q, "off: no loop joins the queue");
  round = true;
  // On: every ready agent's own opening, the dated one first; no batch (until Dec 9, 7:05 PM the batch
  // held the undated stored line back).
  assert.deepEqual(feed.merge([], { activeId: "z" }).map((c) => c.sid), ["b", "a"], "on: the dated loop first, the other after it");
  assert.deepEqual(feed.merge(q, { activeId: "z", always: true }).map((c) => c.sid), ["b", "a", "r"]);
  round = false;
  assert.deepEqual(feed.merge(q, { activeId: "z", always: true }), q, "off, the next-agent button: no stored line");
  const offFeed = createLoopFeed({ on: () => false, fetcher, now: () => t });
  assert.deepEqual(offFeed.count(), [], "the setting off: nothing counted");
});

test("no batch guard in the live round: every ready opening comes; batchPick alone still holds while something needs him", () => {
  // Until Dec 9, 7:05 PM the stored lines without a due date came 5 at a time, after everything else
  // (the batch guard). The live round has one opening per agent, prepared for this round: no batch.
  const items = [item("D", "L-9", "d", { due: "2026-12-07" }), ...Array.from({ length: 8 }, (_, i) => item(`N${i}`, `L-${i + 1}`, `n${i}`, { since: `2026-11-${String(10 + i).padStart(2, "0")}` }))];
  const logs = [];
  const t = DEC6;
  let feed = null;
  const live = liveOf(() => feed, { now: t });
  feed = createLoopFeed({ on: () => true, round: () => true, clog: (e, f) => logs.push([e, f]), now: () => t, live });
  feed.state.items = items;
  const q = feed.merge([{ sid: "r", needs: true }], { activeId: "z" });
  assert.equal(q.length, 10);
  assert.equal(q[9].sid, "r");
  assert.ok(!logs.some(([e]) => e === "rapid-loops-batch"));
  assert.equal(feed.count({ activeId: "z" }).length, 9);
  assert.equal(BATCH, 5);
  assert.equal(batchPick(items, null, { others: true }).batch, null);
  const two = [item("A", "L-1", "a", { since: "2026-12-05" }), item("B", "L-2", "b", { since: "2026-11-01" })];
  assert.deepEqual(batchPick(two, null, { activeId: "a" }).batch.refs, [two[1].ref]);
});

test("one opening per agent: after his answer there its next stored loop never follows; the agent's next opening is its own", () => {
  // Until Dec 9, 7:05 PM the agent's next stored loop followed at once, in place. Now the agent may
  // call round_ready again after their talk (n + 1); that opening comes on a later pass.
  const items = [item("A", "L-1", "a", { due: "2026-12-07" }), item("A", "L-2", "a", { due: "2026-12-08" }), item("B", "L-3", "b", { due: "2026-12-07" })];
  const t = DEC6;
  let agents = { a: { status: "ready", opening: "A here. L-1?", n: 1, loop: "L-1" }, b: { status: "ready", opening: "B here. L-3?", n: 1, loop: "L-3" } };
  let here = "";
  const feed = createLoopFeed({ on: () => true, round: () => true, now: () => t, fetcher: async () => ({ ok: true, json: async () => ({}) }), live: () => ({ agents, here }) });
  feed.state.items = items;
  let q = feed.merge([], { activeId: "z" });
  assert.deepEqual(q.map((c) => `${c.sid} ${c.loop.id}`), ["a L-1", "b L-3"]);
  const visit = { sid: "a" };
  feed.arrived(q[0], visit);
  agents = { ...agents, a: { ...agents.a, status: "used" } };
  here = "a";
  visit.sentAt = t;
  assert.equal(feed.answer("a", "yes", visit).split("\n")[0], "yes");
  q = feed.merge([], { activeId: "a", current: visit });
  assert.deepEqual(q.map((c) => `${c.sid} ${c.loop.id}`), ["b L-3"]); // never "a L-2" (a stored line)
  assert.equal(q.some((c) => c.follow), false);
  // Its next opening (n 2), once he has left A: a stop again, the agent's own words.
  agents = { ...agents, a: { status: "ready", opening: "A again. L-2?", n: 2, loop: "L-2" } };
  here = "";
  q = feed.merge([], { activeId: "z" });
  assert.deepEqual(q.map((c) => [c.sid, c.text]), [["b", "B here. L-3?"], ["a", "A again. L-2?"]]); // by its loop's due date
  // His send at A moves him to another agent at once, his words to A still on their way (Dec 9, 9:05
  // PM: the "loop-answer" hold is gone; until then he stayed for A's next loop).
  const f = { on: true, visible: true, here: true, committed: true, sending: true, loopWait: true, activeId: "a", queue: q, visit: { by: "rapid", sid: "a" } };
  assert.deepEqual(decide(f), { act: "move", to: "b" });
  assert.equal(roundComplete({ ...f, queue: [] }, true), false);
  assert.deepEqual(rotate(q, [], 1, ["b"]).map((c) => c.sid), ["a", "b"]);
});

// A due date means urgency only as it approaches (loopslist.js dueTier, dueSoonDays 7).
test("a due date counts only as it approaches: a year out sorts below an old loop with none and waits in the batches", () => {
  const items = [
    item("Far", "L-1", "far", { due: "2027-12-06", since: "2026-12-05" }),
    item("Old", "L-2", "old", { since: "2026-10-01" }),
    item("Week", "L-3", "wk", { due: "2026-12-13" }),
    item("Late", "L-4", "late", { due: "2026-12-14" }),
    item("Today", "L-5", "td", { due: "2026-12-06" }),
    item("Over", "L-6", "ov", { due: "2026-12-03" }),
    item("Tom", "L-7", "tm", { due: "2026-12-07" }),
  ];
  assert.deepEqual(orderItems(items, DEC6).map((it) => it.agent), ["Over", "Today", "Tom", "Week", "Old", "Late", "Far"]);
  assert.deepEqual(items.map((it) => isDue(it, DEC6)), [false, false, true, false, true, true, true]);
  // The round: only due ones come before news; the far date waits with the no-date loops.
  const { entries } = loopEntries(items, { now: DEC6, noDue: new Set() });
  assert.deepEqual(withLoops([{ sid: "n", needs: false }], entries).map((c) => c.sid), ["ov", "td", "tm", "wk", "n"]);
  // The batch: the far date rides with the no-date loops, by age.
  assert.deepEqual(batchPick(items, null, { now: DEC6 }).batch.refs.map((r) => r.split("/")[0]), ["Old@redmac", "Late@redmac", "Far@redmac"]);
});

test("today flips at local midnight", () => {
  const it = item("A", "L-1", "a", { due: "2026-12-07" });
  const before = new Date(2026, 11, 6, 23, 59, 59).getTime();
  const after = new Date(2026, 11, 7, 0, 0, 1).getTime();
  assert.deepEqual([dueTier(it.due, { now: before }).name, dueTier(it.due, { now: after }).name], ["tomorrow", "today"]);
  assert.equal(dueTier(it.due, { now: new Date(2026, 11, 8, 0, 0, 1).getTime() }).name, "overdue");
  // A far one (Dec 15) stays below an old loop with none until it comes within the window.
  const far = item("B", "L-2", "b", { due: "2026-12-15", since: "2026-11-01" });
  const none = item("C", "L-3", "c", { since: "2026-10-01" });
  assert.deepEqual(orderItems([far, none, it], before).map((x) => x.agent), ["A", "C", "B"]);
  assert.deepEqual(orderItems([far, none, it], new Date(2026, 11, 8, 0, 0, 1).getTime()).map((x) => x.agent), ["A", "B", "C"], "Dec 15 is within 7 days of Dec 8");
});

// ---- Dec 15, 2026, 10:16 AM, The Courier: its next opening on the same loop (n 8 after his answer to n 7,
// "A short decline is up next") sat ready for 90 s, left out "here", and he heard nothing at that stop.
test("a live loop's next opening on the loop he is at is a new stop, asked in place, not 'here'", () => {
  const it = item("A", "L-78", "a", { live: true, live_n: 8, line: "A short decline is drafted. Shall it go?" });
  const cur = { activeId: "a", current: it.ref };
  assert.deepEqual(loopEntries([it], { ...cur, currentN: 8 }).excluded, { here: 1 }); // the opening he is at
  assert.deepEqual(loopEntries([it], { ...cur, currentN: 0 }).excluded, { here: 1 }); // a stored stop: as before
  const { entries, excluded } = loopEntries([it], { ...cur, currentN: 7 });
  assert.deepEqual(excluded, {});
  assert.equal(entries.length, 1);
  assert.equal(entries[0].loop.n, 8);
});

test("the feed: at the agent's live stop n 1, its opening n 2 on the same loop joins the round (Dec 15)", async () => {
  const prefs = { store: {}, get(k, d) { return k in this.store ? this.store[k] : d; }, set(k, v) { this.store[k] = v; } };
  const fetcher = async () => ({ ok: true, json: async () => ({ on: true, items: [item("A", "L-4", "a", { due: "2026-12-07" })] }) });
  let live = { agents: { a: { status: "ready", opening: "A here. Ship it?", n: 1, loop: "L-4" } }, here: "" };
  const feed = createLoopFeed({ on: () => true, clog: () => {}, prefs, fetcher, now: () => DEC6, live: () => live });
  await feed.tick();
  const q = feed.merge([], { activeId: "x" });
  const visit = { sid: "a" };
  assert.equal(feed.arrived(q[0], visit), true);
  assert.equal(visit.loop.n, 1);
  live = { agents: { a: { status: "ready", opening: "A again. Draft the reply?", n: 2, loop: "L-4" } }, here: "a", hereN: 1 };
  const q2 = feed.merge([], { activeId: "a", current: visit });
  assert.deepEqual(q2.map((c) => [c.sid, c.loop?.n]), [["a", 2]]);
});
