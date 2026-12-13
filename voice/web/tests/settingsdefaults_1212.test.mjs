// The owner's name reaches the page as the bridge's userName default (settings.py OWNER_NAME). A
// page that starts before its first settings sync must still know it: app.js userName() falls back
// to "there" otherwise, and "there" as his name makes "Is there anything else?" read as a sentence
// about him (replykind.js aboutHim), so a question to him would not count as one (mirror scrub
// review, Dec 12, 2026).
import test from "node:test";
import assert from "node:assert/strict";
import { SettingsSync, DEFAULTS_KEY } from "../settings.js";
import { asksHim } from "../replykind.js";

function memory() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    key: (i) => [...m.keys()][i] ?? null,
    get length() { return m.size; },
  };
}

const bridge = { scopes: {}, schema: { userName: { scope: "global", type: "text", default: "Casey" } } };
const sync = (storage, get = async () => bridge) => new SettingsSync({ storage, get, put: async () => ({ values: {} }) });

test("the bridge's defaults are known on the next page load before any sync", async () => {
  const storage = memory();
  const first = sync(storage);
  assert.equal(first.defaultOf("userName"), undefined); // a brand new device: nothing known yet
  await first.sync();
  assert.equal(first.defaultOf("userName"), "Casey");
  const cold = sync(storage, async () => { throw new Error("bridge not reached yet"); });
  assert.equal(cold.defaultOf("userName"), "Casey");
  assert.equal(cold.defaultOf("nope"), undefined);
});

test("a newer answer from the bridge wins over the kept copy", async () => {
  const storage = memory();
  storage.setItem(DEFAULTS_KEY, JSON.stringify({ userName: "Old" }));
  const s = sync(storage);
  assert.equal(s.defaultOf("userName"), "Old");
  await s.sync();
  assert.equal(s.defaultOf("userName"), "Casey");
  assert.equal(JSON.parse(storage.getItem(DEFAULTS_KEY)).userName, "Casey");
});

test("a broken kept copy is ignored", () => {
  const storage = memory();
  storage.setItem(DEFAULTS_KEY, "{not json");
  assert.equal(sync(storage).defaultOf("userName"), undefined);
});

test("why it matters: the neutral fallback name misreads a question to him", () => {
  const q = ["Is there anything else you want changed?"];
  assert.equal(asksHim(q, "Casey"), true);
  assert.equal(asksHim(q, "there"), false);
});
