// The round's refresh (H-039, Casey, Dec 7, 2026, about 4:30 PM: [the owner's words, omitted]
// ). Pure rules in
// loopround.js (refreshPick, orderItems, refreshHeld) and the page's feed (loopfeed.js refresh, a
// mid-round read bringing rewritten and closed loops).
import test from "node:test";
import assert from "node:assert/strict";
import { refreshPick, orderItems, refreshHeld, loopEntries, pendingAdd, BATCH, HOLD_MS } from "../loopround.js";
import { createLoopFeed } from "../loopfeed.js";

const NOW = new Date(2026, 11, 7, 16, 30).getTime();
const ASKED = NOW / 1000 - 60; // the refresh request, a minute ago (epoch seconds, as the fleet writes it)
const item = (agent, id, sid, extra = {}) => ({ ref: `${agent}@redmac/${id}`, id, agent, machine: "redmac", sid, line: `${agent} ${id}?`, source: "question", due: "", since: "2026-12-01", sig: `s-${agent}-${id}`, ...extra });

test("refreshPick: every due stop and the first batch without a due date, with a session, not answered", () => {
  const items = [
    item("A", "L-1", "a", { due: "2026-12-07" }),
    ...["B", "C", "D", "E", "F", "G", "H"].map((x, i) => item(x, `L-${i + 2}`, x.toLowerCase(), { since: `2026-11-0${i + 1}` })),
    item("Z", "L-9", null),
  ];
  const pending = pendingAdd({}, items[1].ref, items[1].sig, NOW - 1000);
  const got = refreshPick(items, { pending, now: NOW, canGo: (sid) => sid !== "h" });
  assert.equal(BATCH, 5);
  assert.deepEqual(got.map((it) => it.agent), ["A", "C", "D", "E", "F", "G"]); // B answered, H no session, Z none
});

test("a refreshed loop comes first within its due tier; the due tiers stay first", () => {
  const items = [
    item("A", "L-1", "a", { priority: "1" }),
    item("B", "L-2", "b", { refreshed: ASKED, refresh_asked: ASKED }),
    item("C", "L-3", "c", { due: "2026-12-07" }),
    item("D", "L-4", "d", { due: "2026-12-07", refreshed: ASKED, refresh_asked: ASKED }),
  ];
  assert.deepEqual(orderItems(items, NOW).map((it) => it.agent), ["D", "C", "B", "A"]);
  const { entries } = loopEntries(items, { now: NOW });
  assert.equal(entries.find((e) => e.sid === "b").loop.fresh, true);
  assert.equal(entries.find((e) => e.sid === "a").loop.fresh, undefined); // a stored question: read as today
});

test("a refresh's rewrite of a loop he answered after the request does not bring it back", () => {
  const it = item("A", "L-1", "a", { sig: "new", refreshed: ASKED, refresh_asked: ASKED });
  const after = pendingAdd({}, it.ref, "old", NOW - 1000); // answered after the request, with the old text
  assert.equal(refreshHeld(it, after, NOW), true);
  assert.deepEqual(loopEntries([it], { pending: after, now: NOW }).entries, []);
  const before = pendingAdd({}, it.ref, "old", ASKED * 1000 - 60000); // answered before it: the usual rule
  assert.equal(refreshHeld(it, before, NOW), false);
  assert.equal(refreshHeld({ ...it, refreshed: undefined }, after, NOW), false); // not the refresh's change
  assert.equal(refreshHeld(it, after, NOW + HOLD_MS), false);
});

function page(first) {
  const s = { items: first, posts: [], logs: [], t: NOW };
  const fetcher = async (url, opts = {}) => {
    if (opts.method === "POST") {
      s.posts.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, json: async () => ({ ok: true, agents: 2, skipped: {} }) };
    }
    return { ok: true, json: async () => ({ on: true, items: s.items, excluded: {}, at: 1 }) };
  };
  const store = new Map();
  const prefs = { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) };
  const feed = createLoopFeed({ on: () => true, round: () => true, clog: (ev, f) => s.logs.push([ev, f]), prefs, fetcher, now: () => s.t });
  return { s, feed };
}

test("round start: the stops' refs go to the bridge once, the operator filtered out, logged", async () => {
  const { s, feed } = page([item("A", "L-1", "a"), item("Op", "L-2", "op"), item("B", "L-3", "b")]);
  await feed.tick(true);
  const d = await feed.refresh("round-tap", { filter: (l) => l.filter((it) => it.sid !== "op") });
  assert.equal(d.agents, 2);
  assert.equal(s.posts.length, 1);
  assert.equal(s.posts[0].url, "api/loops/refresh");
  assert.deepEqual(s.posts[0].body, { refs: ["A@redmac/L-1", "B@redmac/L-3"], why: "round-tap" });
  assert.deepEqual(s.logs.find((x) => x[0] === "loop-refresh-asked")[1], { why: "round-tap", stops: 2, agents: 2, ids: ["A@redmac/L-1", "B@redmac/L-3"] });
  assert.ok(s.logs.some((x) => x[0] === "loop-refresh-sent"));
});

test("nothing to refresh: no request", async () => {
  const { s, feed } = page([]);
  await feed.tick(true);
  assert.deepEqual(await feed.refresh("round-tap"), { ok: true, agents: 0 });
  assert.equal(s.posts.length, 0);
});

test("mid-round: a refreshed stored line never becomes a stop; each stop is its agent's own opening (Dec 9, 7:05 PM)", async () => {
  // Until Dec 9, 7:05 PM a stop not reached yet took the refreshed stored line ("Fresh A?"). Casey: [the owner's words, omitted]
  // The refresh (H-039) is no longer called
  // by the round; its pure rules stay for the loops list.
  const { s, feed } = page([item("A", "L-1", "a"), item("B", "L-2", "b"), item("C", "L-3", "c")]);
  await feed.tick(true);
  const visit = { sid: "c", at: NOW };
  let q = feed.merge([], { activeId: "c", current: visit });
  assert.deepEqual(q, []); // nobody ready: no stop, never a stored line
  s.items = [
    item("A", "L-1", "a", { line: "Fresh A?", sig: "a2", refreshed: ASKED, refresh_asked: ASKED }),
    item("C", "L-3", "c", { line: "Fresh C?", sig: "c2", refreshed: ASKED, refresh_asked: ASKED }),
  ];
  s.t += 25000;
  await feed.tick();
  q = feed.merge([], { activeId: "c", current: visit });
  assert.deepEqual(q, []);
  assert.ok(!s.logs.some(([ev]) => ev === "loop-refresh-asked"));
});
