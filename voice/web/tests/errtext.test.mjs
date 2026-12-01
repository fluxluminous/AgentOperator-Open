// Run: node web/tests/errtext.test.mjs
import assert from "node:assert/strict";
import { isNetErr, plainReason, plainError } from "../errtext.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}
const http = (status, detail) => Object.assign(new Error(`GET api/x failed (${status}): ${detail}`), { status, detail });

test("network failures in every browser's words", () => {
  for (const m of ["Failed to fetch", "Load failed", "NetworkError when attempting to fetch resource.", "The network connection was lost.", "timed out"]) {
    assert.ok(isNetErr(new TypeError(m)), m);
  }
  assert.ok(!isNetErr(http(404, "not found")));
  assert.ok(!isNetErr(new Error("something else")));
});

test("never a status code, a path or a raw detail on screen", () => {
  assert.equal(plainReason(http(404, "not found")), "");
  assert.equal(plainReason(http(409, "session_id mismatch")), "");
  assert.equal(plainReason(http(400, '{"loc": ["body"]}')), "");
  assert.equal(plainReason(http(500, "Traceback")), "The Mac had a problem.");
  assert.equal(plainReason(new TypeError("Load failed")), "The Mac can't be reached.");
  assert.equal(plainReason(http(503, "draining")), "The Mac is busy restarting.");
});

test("a bridge detail that is already a sentence is kept", () => {
  assert.equal(plainReason(http(409, "The session is working; try again when it is idle")), "The session is working; try again when it is idle.");
});

test("lead plus reason", () => {
  assert.equal(plainError("Couldn't load the voices.", http(404, "not found")), "Couldn't load the voices.");
  assert.equal(plainError("Couldn't load the voices.", new TypeError("Failed to fetch")), "Couldn't load the voices. The Mac can't be reached.");
});

console.log(`${passed} passed`);
