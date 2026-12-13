// Run: node web/tests/dictnames.test.mjs
// The fleet's names list for the phone's transcriber (dictnames.js, Dec 8, 2026): it never
// blocks (no fetch at start, the list is answered at once from the kept copy), refreshes in the
// background, and phonestt's contextWords keeps the wake targets and usual words ahead of it.
// Fictional names only; the clock is a fake.
import assert from "node:assert/strict";
import { createDictNames, REFRESH_MS, RETRY_MS } from "../dictnames.js";
import { contextWords } from "../phonestt.js";

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

function memStore(init = {}) {
  const m = { ...init };
  return { getItem: (k) => (k in m ? m[k] : null), setItem: (k, v) => (m[k] = String(v)), m };
}

await test("no fetch until the transcriber asks; the first answer never waits", async () => {
  let calls = 0;
  let release;
  const d = createDictNames({ fetchNames: () => { calls++; return new Promise((r) => (release = r)); }, storage: memStore(), now: () => 1000 });
  assert.equal(calls, 0); // creating it does nothing (app start)
  assert.deepEqual(d.list(), []); // answered at once, the fetch still pending
  assert.equal(calls, 1);
  d.list();
  assert.equal(calls, 1); // one fetch in flight at most
  release({ names: ["Quillon", "ZephCo"] });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(d.list(), ["Quillon", "ZephCo"]);
});

await test("the kept copy is used at once; refreshed only when old, retried after a failure", async () => {
  let t = 10 * REFRESH_MS;
  let calls = 0;
  let fail = true;
  const store = memStore({ "fleetvoice.dictNames": JSON.stringify({ at: t - 1000, names: ["Kept"] }) });
  const logs = [];
  const d = createDictNames({ fetchNames: async () => { calls++; if (fail) throw new Error("down"); return { names: ["Fresh"] }; }, storage: store, now: () => t, log: (k, v) => logs.push([k, v]) });
  assert.deepEqual(d.list(), ["Kept"]);
  assert.equal(calls, 0); // copy is fresh
  t += REFRESH_MS;
  assert.deepEqual(d.list(), ["Kept"]);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls, 1);
  assert.deepEqual(d.list(), ["Kept"]); // failed: the old copy stays, no retry yet
  assert.equal(calls, 1);
  fail = false;
  t += RETRY_MS;
  d.list();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls, 2);
  assert.deepEqual(d.list(), ["Fresh"]);
  assert.equal(JSON.parse(store.m["fleetvoice.dictNames"]).names[0], "Fresh");
  assert.deepEqual(logs.map((l) => l[0]), ["dict-names-failed", "dict-names"]);
  assert.deepEqual(logs[1][1], { count: 1 }); // the count, never the names
});

await test("contextWords: wake targets and usual words first, the names list after, never displacing", () => {
  const wake = ["Hey Alpha", "Alpha", "Beta"];
  const w = contextWords(wake, ["Quillon", "alpha", "ZephCo"]);
  assert.deepEqual(w.slice(0, 3), wake);
  assert.ok(w.includes("Tailscale"));
  assert.ok(w.indexOf("Tailscale") < w.indexOf("Quillon"));
  assert.equal(w.filter((x) => x.toLowerCase() === "alpha").length, 1);
  assert.equal(w[w.length - 1], "ZephCo");
  const many = Array.from({ length: 95 }, (_, i) => "wake" + i);
  const full = contextWords(many, Array.from({ length: 50 }, (_, i) => "name" + i));
  assert.equal(full.length, 100);
  assert.deepEqual(full.slice(0, 95), many);
  assert.ok(!full.includes("name0")); // the usual words fill the rest before the list
  assert.deepEqual(contextWords(many), contextWords(many, [])); // no list: exactly as before
});

console.log(`${passed} passed`);
