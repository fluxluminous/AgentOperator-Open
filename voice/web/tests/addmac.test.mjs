// Run: node web/tests/addmac.test.mjs
// Add a Mac sheet: the name the owner types, why Add waits, the one-line summary of where it stands.
import assert from "node:assert/strict";
import { tidyMacName, problem, summary, NAME_RE, DOT } from "../addmac.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

test("a typed name becomes a valid Mac name", () => {
  assert.equal(tidyMacName("Studio Mac"), "studio-mac");
  assert.equal(tidyMacName("  kitchen!!"), "kitchen");
  assert.equal(tidyMacName("-x"), "x");
  assert.equal(tidyMacName("a".repeat(50)).length, 31);
  for (const n of ["studio", "kitchen-2", "a"]) assert.ok(NAME_RE.test(tidyMacName(n)));
});

test("Add waits for a name and a way to reach it, and says why", () => {
  assert.equal(problem({}), "Give the Mac a name.");
  assert.match(problem({ name: "studio" }), /how this Mac reaches it/);
  assert.equal(problem({ name: "studio", target: "studio@studiomac" }), "");
  assert.equal(problem({ name: "studio", target: "studiomac.tail.ts.net" }), "");
  assert.match(problem({ name: "studio", target: "-oProxyCommand=x" }), /not a Mac name/);
  assert.match(problem({ name: "studio", target: "a b" }), /not a Mac name/);
});

test("one plain line says where the add stands", () => {
  const steps = [{ id: "check", label: "Check the name", state: "ok" }, { id: "reach", label: "Reach the Mac", state: "needs" }];
  assert.equal(summary({ state: "needs", steps }), "Waiting for you.");
  assert.equal(summary({ state: "failed", steps: [{ label: "Look at the Mac", state: "failed" }] }), "Stopped at: Look at the Mac.");
  assert.equal(summary({ state: "done", name: "studio", steps: [] }), "studio is in the fleet.");
  assert.equal(summary({ state: "done", dry_run: true, steps: [] }), "Dry run done. Nothing was changed.");
  assert.equal(summary({ state: "running", steps: [{ label: "Install the fleet", state: "running" }] }), "Install the fleet...");
  assert.equal(summary(null), "");
  assert.deepEqual(Object.keys(DOT).sort(), ["failed", "needs", "ok", "pending", "running"]);
});

console.log(`${passed} passed`);
