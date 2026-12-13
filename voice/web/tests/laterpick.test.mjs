// The Later picker's choices (laterpick.js), ported from an earlier Later picker.
import test from "node:test";
import assert from "node:assert/strict";
import { blocks, whenLabel, fmtIn, ceil15, stepAt, farOff } from "../laterpick.js";

const at = (y, m, d, h, min = 0) => new Date(y, m - 1, d, h, min);
const keys = (now) => blocks(now).map((b) => b.key);
const def = (now, key) => {
  const b = blocks(now).find((x) => x.key === key);
  return b.steps[b.def];
};

test("Sunday Dec 6, 10:50 PM (when he asked): no Later today, no weekend; tonight, tomorrow, next week", () => {
  const now = at(2026, 12, 6, 22, 50);
  assert.deepEqual(keys(now), ["tonight", "tomorrow", "nextweek"]);
  assert.equal(whenLabel(def(now, "tomorrow"), now), "tomorrow 12:00 PM");
  assert.equal(whenLabel(def(now, "nextweek"), now), "tomorrow 12:00 PM"); // on a Sunday, next week starts tomorrow (as before)
  // nothing sooner than 15 minutes out
  for (const b of blocks(now)) assert.ok(b.steps[0] - now >= 15 * 60000, b.key);
});

test("a weekday afternoon: all five, with the usual defaults", () => {
  const now = at(2026, 12, 8, 14, 7); // Tue
  assert.deepEqual(keys(now), ["later", "tonight", "tomorrow", "weekend", "nextweek"]);
  assert.equal(whenLabel(def(now, "later"), now), "today 3:15 PM"); // about an hour, on a quarter
  assert.equal(whenLabel(def(now, "tonight"), now), "today 7:00 PM");
  assert.equal(whenLabel(def(now, "weekend"), now), "Sat 12:00 PM");
  assert.equal(blocks(now)[0].label(def(now, "later")), "in 1 h 8 min, 3:15 PM");
});

test("hidden when they make no sense: Later today from 9 PM, Tonight from 11 PM, the weekend from Sunday 6 PM", () => {
  assert.ok(!keys(at(2026, 12, 8, 21, 0)).includes("later"));
  assert.ok(keys(at(2026, 12, 8, 22, 59)).includes("tonight"));
  assert.ok(!keys(at(2026, 12, 8, 23, 0)).includes("tonight"));
  assert.ok(keys(at(2026, 12, 6, 17, 59)).includes("weekend"));
  assert.ok(!keys(at(2026, 12, 6, 18, 0)).includes("weekend"));
  // Saturday after noon: Sunday noon
  assert.equal(whenLabel(def(at(2026, 12, 12, 13, 0), "weekend"), at(2026, 12, 12, 13, 0)), "tomorrow 12:00 PM");
});

test("wording and helpers", () => {
  const now = at(2026, 12, 6, 22, 50);
  assert.equal(whenLabel(at(2026, 12, 9, 16, 0), now), "Wed 4:00 PM");
  assert.equal(whenLabel(at(2026, 12, 20, 9, 0), now), "Sun Dec 20, 9:00 AM");
  assert.equal(fmtIn(75 * 60000), "in 1 h 15 min");
  assert.equal(fmtIn(20 * 60000), "in 20 min");
  assert.equal(ceil15(at(2026, 12, 6, 10, 1)).getMinutes(), 15);
  assert.equal(stepAt(50, 0, 100, 5), 2);
  assert.equal(stepAt(-20, 0, 100, 5), 0);
  const rc = { top: 100, bottom: 140, left: 0, right: 300, height: 40 };
  assert.ok(!farOff(rc, 150, 200)); // a little below: still picking
  assert.ok(farOff(rc, 150, 400)); // well below: release to cancel
  assert.ok(farOff(rc, 450, 120));
});
