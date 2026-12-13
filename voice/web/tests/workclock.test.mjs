import test from "node:test";
import assert from "node:assert/strict";
import { elapsedText, pillText, SETTING } from "../workclock.js";
import { SYNCED } from "../settings.js";

// A17 (Dec 5, "Yes, please."): a running timer on a working agent and a clear stalled or
// Anthropic trouble sign, behind showWorkTimer (off by default: the wording waits for his yes).

const NOW = 1_800_000_000_000; // ms

test("the setting is shared through the bridge and the pill says nothing while it is off", () => {
  assert.equal(SYNCED[SETTING], "global");
  assert.equal(pillText({ since: NOW / 1000 - 75, quiet_s: 3 }, NOW, NOW, false), "");
});

test("elapsed time reads like a clock", () => {
  assert.equal(elapsedText(45), "45s");
  assert.equal(elapsedText(192), "3m 12s");
  assert.equal(elapsedText(3840), "1h 04m");
});

test("a working agent shows how long it has been at it", () => {
  assert.equal(pillText({ since: NOW / 1000 - 192, quiet_s: 3 }, NOW, NOW, true), "Thinking 3m 12s");
});

test("stalled says how long there has been no output, counted on from the roster read", () => {
  const ck = { since: NOW / 1000 - 400, quiet_s: 125, trouble: "stalled" };
  assert.equal(pillText(ck, NOW - 60_000, NOW, true), "Thinking 6m 40s · no output for 3m");
});

test("several agents stalled at once read as Anthropic trouble", () => {
  const ck = { since: NOW / 1000 - 400, quiet_s: 300, trouble: "anthropic", shared: 3 };
  assert.equal(pillText(ck, NOW, NOW, true), "Thinking 6m 40s · Anthropic may be having trouble");
});

test("no clock, or no start time and no trouble, leaves the pill as it is", () => {
  assert.equal(pillText(null, NOW, NOW, true), "");
  assert.equal(pillText({ quiet_s: 5 }, NOW, NOW, true), "");
});
