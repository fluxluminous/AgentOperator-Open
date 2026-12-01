// Run: node web/tests/approvals.test.mjs
// Approval cards: countdown text, how a request ended, and keys that must never answer.
import assert from "node:assert/strict";
import { fmtLeft, endedText, isInertKey, ARM_MS } from "../approvals.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

test("countdown reads minutes:seconds, then seconds", () => {
  assert.equal(fmtLeft(300), "5:00 left");
  assert.equal(fmtLeft(292.2), "4:53 left");
  assert.equal(fmtLeft(61), "1:01 left");
  assert.equal(fmtLeft(59.1), "1:00 left");
  assert.equal(fmtLeft(12), "12 s left");
  assert.equal(fmtLeft(-3), "0 s left");
});

test("expiry and timeouts read as no answer, never as a denial", () => {
  for (const ev of [{ outcome: "no_answer", via: "expired" }, { outcome: "no_answer", via: "timeout" }, { via: "expired" }]) {
    const t = endedText(ev);
    assert.equal(t, "Expired, no answer.");
    assert.ok(!/denied/i.test(t));
  }
});

test("who answered: this device, another device, or the Mac's dialog", () => {
  assert.equal(endedText({ outcome: "allow", via: "app", device: { id: "me", name: "iPhone" } }, "me"), "Allowed from this device.");
  assert.equal(endedText({ outcome: "deny", via: "app", device: { id: "x", name: "Mac app" } }, "me"), "Denied in the app on Mac app.");
  assert.equal(endedText({ outcome: "allow", via: "dialog", machine: "studiomac" }), "Allowed on studiomac's screen.");
  assert.equal(endedText({ outcome: "deny", via: "dialog" }), "Denied on the Mac's screen.");
  assert.equal(endedText({ outcome: "error", via: "error" }), "Could not be asked.");
});

test("Enter and Space are inert keys; others are not", () => {
  assert.ok(isInertKey({ key: "Enter" }));
  assert.ok(isInertKey({ key: " " }));
  assert.ok(isInertKey({ code: "Space" }));
  assert.ok(!isInertKey({ key: "Escape" }));
  assert.ok(!isInertKey({ key: "a" }));
});

test("a tap right after a card appears is ignored for a moment", () => {
  assert.ok(ARM_MS >= 500 && ARM_MS <= 1500);
});

console.log(`${passed} passed`);
