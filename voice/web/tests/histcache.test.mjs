// The phone's history cache (histcache.js): merge rules and caps. IndexedDB itself is covered by
// web/tests/histcache.check.mjs (a reload in Chrome).
//   node --test web/tests/histcache.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { HistoryCache, mergeHistory, lastStamp, historyKey, sameHistory } from "../histcache.js";

const u = (t, s) => ({ role: "user", text: t, ts: `2026-11-19T09:00:${String(s).padStart(2, "0")}.000Z` });
const a = (t, s) => ({ role: "assistant", text: t, ts: `2026-11-19T09:00:${String(s).padStart(2, "0")}.000Z` });

test("only what came after the newest kept item is added; a reply that grew replaces its copy", () => {
  const kept = [u("one", 1), a("reply so", 2)];
  assert.equal(lastStamp(kept), kept[1].ts);
  const got = [a("reply so far, and more", 2), u("two", 5), a("ok", 6)];
  const m = mergeHistory(kept, got);
  assert.ok(m.ok && m.changed);
  assert.deepEqual(m.items.map((x) => x.text), ["one", "reply so far, and more", "two", "ok"]);
  const same = mergeHistory(m.items, [m.items[3]]);
  assert.ok(same.ok && !same.changed);
});

test("a history that no longer ends the way the kept one does asks for all of it", () => {
  const kept = [u("one", 1), a("r", 2)];
  assert.equal(mergeHistory(kept, []).ok, false); // that item is gone (a rewind, an edit)
  assert.equal(mergeHistory(kept, [u("other", 3)]).ok, false); // starts elsewhere
  assert.equal(mergeHistory([], [u("x", 1)]).ok, false); // nothing kept: all of it
});

test("caps: the newest items per session; the least recently used session goes first", async () => {
  let t = 0;
  const c = new HistoryCache({ idb: null, now: () => ++t, maxItems: 3, maxSessions: 2 });
  await c.put("s1", [u("1", 1), u("2", 2), u("3", 3), u("4", 4)]);
  assert.deepEqual((await c.get("s1")).map((x) => x.text), ["2", "3", "4"]);
  await c.put("s2", [u("b", 1)]);
  await c.get("s1"); // reading does not refresh; a put does
  await c.put("s3", [u("c", 1)]);
  assert.equal(await c.get("s1"), null);
  assert.ok(await c.get("s2") && await c.get("s3"));
  const small = new HistoryCache({ idb: null, now: () => ++t, maxBytes: 150 });
  await small.put("x", [u("a".repeat(60), 1)]);
  await small.put("y", [u("b".repeat(60), 1)]);
  assert.equal(await small.get("x"), null); // over the byte cap: the older one went
  assert.ok(await small.get("y"));
});

test("a new session id (a /clear) never gets another one's history", async () => {
  const c = new HistoryCache({ idb: null });
  await c.put("old-id", [u("secret plans", 1)]);
  assert.equal(await c.get("new-id"), null);
});

test("an IndexedDB that fails or throws: the cache still works in memory", async () => {
  const broken = { open() { throw new Error("no IndexedDB here"); } };
  const c = new HistoryCache({ idb: broken });
  await c.put("s", [u("hi", 1)]);
  assert.deepEqual(await c.get("s"), [u("hi", 1)]);
  const failing = { open() { const r = {}; setTimeout(() => r.onerror?.()); return r; } };
  const d = new HistoryCache({ idb: failing });
  await d.put("s", [u("hi", 1)]);
  assert.deepEqual(await d.get("s"), [u("hi", 1)]);
});

test("keys and sameness", () => {
  assert.equal(historyKey(u("x", 1)), "user|2026-11-19T09:00:01.000Z");
  assert.ok(sameHistory([u("x", 1)], [u("x", 1)]));
  assert.ok(!sameHistory([u("x", 1)], [u("y", 1)]));
});
