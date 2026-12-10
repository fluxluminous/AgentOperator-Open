// Run: node web/tests/attachable.test.mjs
import assert from "node:assert/strict";
import { isAttachable, notAttachableText, notAddableText } from "../attachable.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}
// The row that broke MabelPantry: a local ghost of a relay into workmac.
const ghost = { session_id: "8b8e", name: "MabelPantry", attachable: false, owner: null, reason: "cwd missing", machine: "studiomac" };

test("attachable rows have no text", () => {
  assert.equal(isAttachable({ attachable: true }), true);
  assert.equal(notAttachableText({ attachable: true, reason: "x" }, "A"), "");
});
test("cwd missing is one plain sentence, not 'Name: Not attachable: cwd missing'", () => {
  const t = notAttachableText(ghost, "MabelPantry");
  assert.equal(t, "MabelPantry isn't on this Mac.");
});
test("no sentence looks like a URL (Name: at the start) or carries raw reason codes", () => {
  const rows = [
    ghost,
    { ...ghost, reason: "protected path" },
    { name: "Mabel Pantry", attachable: false, owner: "terminal", machine: "workmac", machine_display: "workmac",
      reason: "on workmac, open outside tmux; close it there to talk here" },
    { name: "Local", attachable: false, owner: "terminal", reason: "open in a terminal outside tmux (pid 3); close it there to attach" },
    { name: "Sdk", attachable: false, owner: "bridge-2" },
    { name: "Nowhere", attachable: false },
  ];
  for (const s of rows) {
    const t = notAttachableText(s, s.name);
    assert.ok(!/^[A-Za-z][\w+.-]*:/.test(t), t);
    assert.ok(!/Not attachable|cwd missing|%20/.test(t), t);
    assert.ok(t.startsWith(s.name + " ") && t.endsWith("."), t);
    assert.ok(!/tmux|terminal/i.test(t), t);
  }
});
test("a session open in another window on another Mac names that Mac, with no tmux words", () => {
  const s = { name: "Mabel Pantry", attachable: false, owner: "terminal", machine: "workmac", machine_emoji: "x",
              machine_display: "Work Mac", reason: "on workmac, open outside tmux; close it there to talk here" };
  assert.equal(notAttachableText(s, "Mabel Pantry"),
    "Mabel Pantry is open in a window on Work Mac that the app can't reach. Ask the operator to bring it in.");
});
test("roster subtitle reads as a sentence with 'It'", () => {
  assert.equal(notAttachableText(ghost, "It"), "It isn't on this Mac.");
});
test("an existing session open somewhere says where, in a sentence, with no terminal words", () => {
  assert.equal(notAddableText({ addable: true }), "");
  assert.equal(notAddableText({ addable: false, open: true, where: "desktop" }),
    "It is open in the Claude desktop app right now. Quit the Claude desktop app, then add it.");
  assert.match(notAddableText({ addable: false, open: true, where: "terminal" }), /^It is open in a terminal right now\./);
  assert.match(notAddableText({ addable: false, open: true, where: "program" }), /^Another program/);
  assert.equal(notAddableText({ addable: false, open: false, reason: "Its folder is no longer on this Mac." }), "Its folder is no longer on this Mac.");
  assert.equal(notAddableText({ addable: false }), "It can't be added right now.");
  for (const where of ["desktop", "terminal", "program"]) assert.doesNotMatch(notAddableText({ open: true, where }), /tmux|^\w+:/);
});
console.log(`${passed} passed`);
