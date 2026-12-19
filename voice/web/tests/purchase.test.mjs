// Run: node --test web/tests/purchase.test.mjs
// The free week and the one-time unlock (store copies only, 2026-12-19): which screen, when it
// may appear, the Settings line, the words after a tap, and that nothing runs outside a store copy.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { WORDS, QUIET_MS, AWAY_MS, outcomeLine, screenFor, mayShow, settingsView, screenView } from "../purchase.js";

const src = readFileSync(new URL("../purchase.js", import.meta.url), "utf8");

test("the state picks the screen; a usable state never shows one", () => {
  assert.equal(screenFor({ state: "before_trial", mayUse: false }), "welcome");
  assert.equal(screenFor({ state: "trial_over", mayUse: false }), "ended");
  for (const state of ["trial", "unlocked", "unreachable", "own"]) assert.equal(screenFor({ state, mayUse: true }), null, state);
  assert.equal(screenFor({ state: "trial_over", mayUse: true }), null, "the native side said usable (store out of reach)");
  assert.equal(screenFor(null), null);
});

test("never in the middle of a conversation or a round", () => {
  const now = 10_000_000;
  assert.equal(mayShow({ kind: "ended", now, opening: true, lastActivity: 0 }), true, "app opened, quiet");
  assert.equal(mayShow({ kind: "ended", now, opening: true, lastActivity: now - 1000 }), false, "a reload mid-round");
  assert.equal(mayShow({ kind: "ended", now, opening: true, talking: true }), false, "an agent is talking");
  assert.equal(mayShow({ kind: "ended", now, lastActivity: now - QUIET_MS - 1 }), false, "never on a timer");
  assert.equal(mayShow({ kind: "ended", now, awayMs: AWAY_MS }), true, "back after a while away");
  assert.equal(mayShow({ kind: "ended", now, awayMs: AWAY_MS - 1 }), false, "a quick glance at maps");
  assert.equal(mayShow({ kind: "ended", now, showing: true, lastActivity: now }), true, "an open screen stays");
  assert.equal(mayShow({ kind: "welcome", now, opening: true, lastActivity: now }), true, "the welcome at opening");
  assert.equal(mayShow({ kind: "welcome", now, lastActivity: now }), false, "the welcome later waits too");
});

test("the price is always StoreKit's text, never written in the page", () => {
  assert.equal(WORDS.unlock("$9.99"), "Unlock for good, $9.99");
  assert.equal(WORDS.unlock("9,99 €"), "Unlock for good, 9,99 €");
  assert.equal(WORDS.unlock(""), "Unlock for good");
  assert.doesNotMatch(src, /9\.99/);
  const v = screenView("ended", { state: "trial_over", price: "£9.99" });
  assert.equal(v.buttons[0].label, "Unlock for good, £9.99");
  assert.match(v.lines.join(" "), /£9\.99/);
});

test("the welcome says the length, what stops and the price before the trial (Apple 3.1.1)", () => {
  const v = screenView("welcome", { state: "before_trial", price: "$9.99" });
  const text = v.lines.join(" ");
  assert.match(text, /7 days/);
  assert.match(text, /locked/);
  assert.match(text, /\$9\.99/);
  assert.match(text, /No subscription/);
  assert.deepEqual(v.buttons.map((b) => b.id), ["trial", "restore", "connect"]);
  assert.equal(v.buttons[0].label, "Start your free week");
  assert.match(screenView("welcome", { state: "before_trial" }).lines[1], /one-time price shown by the App Store/);
});

test("pairing with the Mac is on every screen", () => {
  for (const k of ["welcome", "ended"]) assert.ok(screenView(k, {}).buttons.some((b) => b.id === "connect" && b.label === "Connect to your Mac"), k);
  const ended = screenView("ended", { price: "$9.99" });
  assert.deepEqual(ended.buttons.map((b) => b.id), ["unlock", "restore", "connect"]);
  assert.equal(screenView("other", {}), null);
});

test("Settings: a quiet line with the days left, unlock and restore", () => {
  assert.deepEqual(settingsView({ state: "trial", daysLeft: 3, price: "$9.99" }), {
    line: "Free week: 3 days left.",
    buttons: [{ id: "unlock", label: "Unlock for good, $9.99" }, { id: "restore", label: "Restore purchase" }],
  });
  assert.equal(settingsView({ state: "trial", daysLeft: 1 }).line, "Free week: last day.");
  assert.deepEqual(settingsView({ state: "unlocked" }), { line: "Unlocked for good. Thank you.", buttons: [] });
  assert.match(settingsView({ state: "unreachable" }).line, /works as usual/);
  assert.deepEqual(settingsView({ state: "unreachable" }).buttons.map((b) => b.id), ["restore"]);
  assert.deepEqual(settingsView({ state: "before_trial" }).buttons.map((b) => b.id), ["trial", "restore"]);
  assert.deepEqual(settingsView({ state: "trial_over" }).buttons.map((b) => b.id), ["unlock", "restore"]);
  assert.equal(settingsView({ state: "own" }), null);
  assert.equal(settingsView(null), null);
});

test("one plain line after a tap; nothing when it worked or he cancelled", () => {
  assert.equal(outcomeLine("done"), "");
  assert.equal(outcomeLine("cancelled"), "");
  assert.match(outcomeLine("pending"), /approval/);
  assert.match(outcomeLine("failed"), /try again/);
  assert.match(outcomeLine("unverified"), /try again/);
  assert.match(outcomeLine("unreachable"), /App Store/);
});

test("runs only in a store copy, and no technical words or em dashes", () => {
  assert.match(src, /window\.fvNative\?\.storeBuild\) start\(\)/);
  assert.doesNotMatch(src, /—/);
  const visible = JSON.stringify(Object.values(WORDS).map((w) => (typeof w === "function" ? w("$9.99") : w)));
  assert.doesNotMatch(visible, /StoreKit|transaction|tmux|Terminal|entitlement/i);
});
