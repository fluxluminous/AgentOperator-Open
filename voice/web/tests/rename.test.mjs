// Run: node web/tests/rename.test.mjs
// Rename in Claude from the session menu: what the field accepts (the bridge's own rule),
// the note under it, the "waiting for idle" sentence in 12-hour time, and a refusal in plain words.
import assert from "node:assert/strict";
import { renameState, renameNote, renameWaitText, renameError, renameFailedText, clock12, MAX_NAME } from "../names.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

test("the field takes what the bridge takes", () => {
  const row = { session_id: "a", name: "Higher NORA", name_source: "default" };
  assert.deepEqual(renameState("  Hire   Nora ", row), { name: "Hire Nora", error: null, canSave: true });
  assert.equal(renameState("", row).canSave, false);
  assert.equal(renameState("   ", row).canSave, false);
  assert.equal(renameState("/exit", row).error, "A name cannot start with / or !.");
  assert.equal(renameState("!rm", row).canSave, false);
  assert.equal(renameState("a\nb", row).error, "A name is one line of plain text.");
  assert.equal(renameState("zero​width", row).canSave, false);
  assert.equal(renameState("n".repeat(MAX_NAME), row).canSave, true);
  assert.equal(renameState("n".repeat(MAX_NAME + 1), row).error, "A name can be at most 60 characters.");
});

test("the same name is only a change when Claude does not have it yet", () => {
  assert.equal(renameState("DeskBot", { name: "DeskBot", name_source: "claude" }).canSave, false);
  assert.equal(renameState("FitBot", { name: "FitBot", name_source: "persona" }).canSave, true); // sets it in Claude
});

test("a live session is told it is renamed in Claude too", () => {
  assert.match(renameNote({ live: true }), /^Renames it in Claude too\./);
  assert.match(renameNote({ live: true }), /when it is idle and nobody is typing/);
  assert.equal(renameNote({ live: false }), "Renames it in Claude too.");
});

test("a waiting rename reads as a sentence with a 12-hour time", () => {
  const at = new Date(2026, 10, 11, 19, 42).getTime();
  assert.equal(clock12(at), "7:42 PM");
  assert.equal(clock12(new Date(2026, 10, 11, 0, 5).getTime()), "12:05 AM");
  assert.equal(renameWaitText({ name: "Hire Nora", reason: "it is working", until: at }),
    'Waiting to rename it to "Hire Nora": it is working. Gives up at 7:42 PM.');
  assert.equal(renameWaitText(null), "");
});

test("a refusal is the bridge's plain reason, and waiting is offered only when it helps", () => {
  assert.deepEqual(renameError({ status: 409, body: { detail: "DeskBot cannot be renamed right now: it is working.", code: "busy", can_wait: true } }),
    { text: "DeskBot cannot be renamed right now: it is working.", canWait: true });
  assert.deepEqual(renameError({ status: 409, body: { detail: "It is open in two places at once.", code: "two_owners", can_wait: false } }),
    { text: "It is open in two places at once.", canWait: false });
  assert.deepEqual(renameError({ status: 405, detail: "Method Not Allowed", body: null }), { text: "This bridge can't rename yet. It needs an update.", canWait: false });
  assert.deepEqual(renameError({ status: 404, body: { detail: "Not Found" } }), { text: "This bridge can't rename yet. It needs an update.", canWait: false });
  assert.equal(renameError({ status: 404, body: { detail: "Unknown session x.", code: "unknown_session" } }).text, "Unknown session x.");
  assert.equal(renameError(new Error("network")).text, "Couldn't rename it.");
});

test("a rename that did not happen out of sight is one plain line", () => {
  assert.equal(renameFailedText("Operator Lab", "OperatorLab cannot be renamed right now: it is working."),
    'Not renamed to "Operator Lab". OperatorLab cannot be renamed right now: it is working.');
  assert.equal(renameFailedText("Hire Nora", "never idle in 15 minutes: it is working"),
    'Not renamed to "Hire Nora". Never idle in 15 minutes: it is working.');
  assert.equal(renameFailedText("X", ""), 'Not renamed to "X".');
});

console.log(`\n${passed} passed`);
