// After a bridge restart (Dec 12, 2026, about 6:32 PM, by voice: [the owner's words, omitted]
// ): the bridge said pending (no read yet) and the page took it as
// "no loops" for two minutes. Now a not loaded answer keeps the last count and list, a kept copy
// (stale) counts as known, and a read done but empty clears them at once. Neutral names only.
//   node --test voice/web/tests/countrestart_1212.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createLoopFeed, RETRY_MS } from "../loopfeed.js";
import { countReady } from "../rapidfire.js";

const here = dirname(fileURLToPath(import.meta.url));
const ITEM = { ref: "builder@mac1/L-4", id: "L-4", agent: "builder", machine: "mac1", sid: "s-b", line: "Print now?", source: "question", sig: "s4", due: "", since: "2026-12-08" };

function feedOf(answers, round = false) {
  let t = 1_000_000;
  const feed = createLoopFeed({ on: () => true, round: () => round, now: () => t, fetcher: async () => ({ ok: true, json: async () => answers.shift() }) });
  const n = () => feed.count({ activeId: "", here: true }).reduce((a, x) => a + x.n, 0);
  return { feed, n, later: (ms) => (t += ms) };
}

test("a not loaded answer keeps the last count and list, and is asked again soon", async () => {
  const { feed, n, later } = feedOf([{ on: true, items: [{ ...ITEM }] }, { on: true, items: [], at: 0, pending: true }, { on: true, items: [{ ...ITEM }] }]);
  await feed.tick(true);
  assert.equal(n(), 1);
  assert.ok(feed.loaded());
  await feed.tick(true); // the bridge restarted: no read yet
  assert.equal(n(), 1, "kept, never 0 for not loaded");
  assert.equal(feed.state.items.length, 1);
  later(RETRY_MS - 1);
  await feed.tick();
  assert.equal(feed.state.items.length, 1);
  later(1);
  await feed.tick(); // asked again after RETRY_MS, not after two minutes
  assert.equal(n(), 1);
});

test("a fresh page waits for the loops before its count; a kept copy counts as known", async () => {
  const { feed, n } = feedOf([{ on: true, items: [], pending: true }, { on: true, items: [{ ...ITEM }], stale: true }]);
  assert.ok(!feed.loaded());
  await feed.tick(true);
  assert.ok(!feed.loaded(), "pending: not loaded");
  assert.equal(countReady({ roster: true, receipts: true, attention: true, restored: true, loops: feed.loaded() }).ready, false);
  await feed.tick(true);
  assert.ok(feed.loaded());
  assert.equal(n(), 1);
  assert.equal(countReady({ roster: true, receipts: true, attention: true, restored: true, loops: feed.loaded() }).ready, true);
});

test("a loaded empty answer clears the count and list at once", async () => {
  const { feed, n } = feedOf([{ on: true, items: [{ ...ITEM }] }, { on: true, items: [], at: 5 }]);
  await feed.tick(true);
  assert.equal(n(), 1);
  await feed.tick(true);
  assert.equal(n(), 0);
  assert.equal(feed.state.items.length, 0);
});

test("in app.js: the bolt waits for the loops and the loops list keeps its rows while not loaded", () => {
  const app = readFileSync(join(here, "..", "app.js"), "utf8");
  assert.match(app, /rapidCountReady\(\{[^}]*loops: loops\(\)\.loaded\(\)/);
  assert.equal((app.match(/all\?\.pending && loopsList\.data\?\.items\?\.length \? loopsList\.data : all/g) || []).length, 2);
});
