// Run: node web/tests/updates.test.mjs
import assert from "node:assert/strict";
import { ago, updateLine } from "../updates.js";
import { otaAllowed, otaOrigin } from "../native-update.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}
const NOW = Date.parse("2026-11-11T14:00:00-08:00");
const min = (n) => new Date(NOW - n * 60000).toISOString();

test("ages in plain words", () => {
  assert.equal(ago(min(0), NOW), "just now");
  assert.equal(ago(min(5), NOW), "5 min ago");
  assert.equal(ago(min(180), NOW), "3 h ago");
  assert.equal(ago("2026-11-11T13:55:00-08:00", NOW), "5 min ago"); // the updater's own format
  assert.equal(ago("nonsense", NOW), "");
});

test("an updated Mac reads as one short line", () => {
  const l = updateLine({ machine: "bluemac", commit: "abc1234", ok: true, state: "updated", updated_at: min(5), checked_at: min(1) }, NOW);
  assert.deepEqual(l, { name: "bluemac", text: "up to date at abc1234, updated 5 min ago", level: "ok" });
});

test("display name wins; a current Mac without an update time", () => {
  const l = updateLine({ machine: "silvermac", display: "silverMac", commit: "abc1234", ok: true, state: "current", checked_at: min(1) }, NOW);
  assert.equal(l.name, "silverMac");
  assert.equal(l.text, "up to date at abc1234");
});

test("refused and rolled back say why, and are red", () => {
  let l = updateLine({ machine: "graymac", commit: "abc1234", ok: false, state: "refused", checked_at: min(1),
    message: "not updated: 1 file(s) changed locally (fleet/fleet.py); main is at def5678" }, NOW);
  assert.equal(l.level, "bad");
  assert.equal(l.text, "abc1234, not updated: 1 file(s) changed locally (fleet/fleet.py); main is at def5678");
  l = updateLine({ machine: "graymac", commit: "abc1234", ok: false, state: "rolled_back", checked_at: min(1),
    message: "def5678 failed its health check (the dashboard did not answer after the restart); rolled back to abc1234" }, NOW);
  assert.match(l.text, /rolled back to abc1234$/);
});

test("unreachable, never installed, and a stale updater", () => {
  assert.deepEqual(updateLine({ machine: "greenmac", unreachable: true }, NOW), { name: "greenmac", text: "can't reach it right now", level: "warn" });
  assert.equal(updateLine({ machine: "x" }, NOW).text, "no auto-update here yet");
  const l = updateLine({ machine: "bluemac", commit: "abc1234", ok: true, state: "current", checked_at: min(60) }, NOW);
  assert.equal(l.level, "warn");
  assert.equal(l.text, "up to date at abc1234 · last checked 1 h ago");
});

test("redmac's voice app part", () => {
  const base = { machine: "redmac", commit: "abc1234", ok: true, state: "current", checked_at: min(1) };
  assert.equal(updateLine({ ...base, voice: { state: "deployed", commit: "abc1234", message: "baseline" } }, NOW).text,
    "up to date at abc1234 · voice app abc1234 deployed");
  assert.equal(updateLine({ ...base, voice: { state: "deploying", commit: "abc1234" } }, NOW).text,
    "up to date at abc1234 · voice app abc1234: deploying (tests, then a quiet moment)");
  const f = updateLine({ ...base, voice: { state: "failed", commit: "abc1234", message: "voice deploy failed (exit 1): FAILED: web/tests/x.test.mjs" } }, NOW);
  assert.equal(f.level, "warn");
  assert.match(f.text, /voice app abc1234: voice deploy failed/);
  // Dec 9: a deploy hung in its tests for 49 min while this line kept saying "deploying".
  const s = updateLine({ ...base, voice: { state: "deploying", commit: "abc1234", stuck: true,
    message: "stuck: deploying for 80 min, longer than any deploy takes (at most 75 min); pid 42 may need stopping" } }, NOW);
  assert.equal(s.level, "warn");
  assert.match(s.text, /voice app abc1234: stuck: deploying for 80 min/);
});

console.log(`${passed} passed`);

// iPhone app updates need an https origin; a copy with no Mac address has none.
assert.equal(otaOrigin(undefined, "https://mac.example.ts.net:8444"), "https://mac.example.ts.net:8444");
assert.equal(otaOrigin("https://mac.example.ts.net:8444/x", "http://127.0.0.1:48010"), "https://mac.example.ts.net:8444");
assert.equal(otaOrigin(undefined, "http://127.0.0.1:48010"), null);
assert.equal(otaOrigin("", "capacitor://localhost"), null);
assert.equal(otaOrigin(undefined, undefined), null);
// A TestFlight or App Store copy never offers an install, even with an https address.
assert.equal(otaAllowed({ otaBase: "https://mac.example.ts.net:8444" }, "http://127.0.0.1:48010"), true);
assert.equal(otaAllowed({ storeBuild: true, otaBase: "https://mac.example.ts.net:8444" }, "https://mac.example.ts.net:8444"), false);
assert.equal(otaAllowed({ storeBuild: false }, "http://127.0.0.1:48010"), false);
assert.equal(otaAllowed(undefined, "https://mac.example.ts.net:8444"), false);
