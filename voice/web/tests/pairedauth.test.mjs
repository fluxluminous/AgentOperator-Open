// L-203 step 2 (Dec 12, 2026): the page names its paired device on the requests that record his
// words (api.js pairedAuth); an unpaired page sends exactly as before.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DEVICE_TOKEN_KEY, pairedAuth, withPairedAuth } from "../api.js";

const store = (v) => ({ getItem: (k) => (k === DEVICE_TOKEN_KEY ? v : null) });

test("the key is the one approvals.js keeps the token under", () => {
  const src = readFileSync(new URL("../approvals.js", import.meta.url), "utf8");
  assert.equal(src.match(/const TOKEN_KEY = "([^"]+)"/)[1], DEVICE_TOKEN_KEY);
});

test("a paired page sends its token in the Authorization header only", () => {
  assert.deepEqual(pairedAuth(store("tok123")), { Authorization: "Device tok123" });
});

test("an unpaired page, or no storage, adds nothing", () => {
  assert.deepEqual(pairedAuth(store("")), {});
  assert.deepEqual(pairedAuth(store(null)), {});
  assert.deepEqual(pairedAuth(undefined), {});
  assert.deepEqual(pairedAuth({ getItem() { throw new Error("blocked"); } }), {});
  assert.deepEqual(withPairedAuth({ method: "POST" }, store("")), { method: "POST", headers: {} });
});

test("withPairedAuth keeps the caller's init and its own headers", () => {
  const init = { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" };
  assert.deepEqual(withPairedAuth(init, store("t")), {
    method: "POST", body: "{}", headers: { Authorization: "Device t", "Content-Type": "application/json" },
  });
  assert.deepEqual(withPairedAuth(undefined, store("t")), { headers: { Authorization: "Device t" } });
  assert.equal(withPairedAuth({ headers: { Authorization: "Button k" } }, store("t")).headers.Authorization, "Button k");
});
