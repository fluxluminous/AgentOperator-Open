// Run: node web/tests/rebind.test.mjs
import assert from "node:assert/strict";
import { isReplacedError, looksReplaced, friendlyError, migrateSidKeys, resolveSid, REBOUND_MESSAGE } from "../rebind.js";

let passed = 0;
const test = (name, fn) => (fn(), passed++, console.log(`ok - ${name}`));
const mem = () => { const m = {}; return { m, get: (k, d) => (k in m ? JSON.parse(m[k]) : d), set: (k, v) => (m[k] = JSON.stringify(v)) }; };

test("replaced errors are recognised", () => {
  assert.ok(isReplacedError({ status: 409, message: "POST api/sessions/x/send failed (409): cwd is a protected path" }));
  assert.ok(!isReplacedError({ status: 500, message: "protected path" }));
  assert.ok(looksReplaced("the terminal session is no longer running; refresh the roster"));
});
test("friendly only when a rebound is fresh", () => {
  const raw = "the terminal session is no longer running; refresh the roster";
  assert.equal(friendlyError(raw, { rebound: {}, sid: "a" }), raw);
  const rb = { a: { old: "a", nw: "b", at: 1000 } };
  assert.equal(friendlyError(raw, { rebound: rb, sid: "b", now: 2000 }), REBOUND_MESSAGE);
  assert.equal(friendlyError(raw, { rebound: rb, sid: "b", now: 100000 }), raw);
  assert.equal(friendlyError("disk full", { rebound: rb, sid: "b", now: 2000 }), "disk full");
});
test("migrate moves keys, never overwrites", () => {
  const s = mem();
  s.set("read.a", { baseline: 1, keys: ["h:1"] });
  s.set("readAll.a", false);
  s.set("scrollBy", { a: "bottom", z: 5 });
  s.set("read.b", { baseline: 9, keys: [] });
  migrateSidKeys(s, "a", "b");
  assert.deepEqual(s.get("read.b"), { baseline: 9, keys: [] });
  assert.equal(s.get("readAll.b"), false);
  assert.deepEqual(s.get("scrollBy"), { b: "bottom", z: 5 });
});
test("resolveSid follows chains", () => assert.equal(resolveSid({ a: "b", b: "c" }, "a"), "c"));
console.log(`${passed} passed`);
