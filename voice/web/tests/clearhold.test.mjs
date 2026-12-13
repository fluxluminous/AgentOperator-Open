// An approved clear that still waits, worded on its agent's row (clearhold.js; Casey, Dec 9, 2026).
import assert from "node:assert/strict";
import { clearingView, clock, TAG } from "../clearhold.js";

let n = 0;
const test = (name, fn) => (fn(), n++, console.log(`ok - ${name}`));

const at = (h, m) => new Date(2026, 11, 9, h, m, 0).getTime();

test("head says clearing soon, how long it has waited and when it gives up", () => {
  const v = clearingView({ since: at(6, 7), gives_up: at(7, 7), items: [] }, at(6, 16));
  assert.equal(v.head, "Clearing soon · waiting 9 minutes · gives up at 7:07 AM");
  assert.deepEqual(v.items, [{ text: "• waiting for it to be idle", done: false }]);
});

test("each thing it waits for is listed and ticked off as it ends", () => {
  const v = clearingView({ since: at(6, 7), gives_up: at(7, 7), items: [
    { what: "PromoBot is still finishing its reply", done: true },
    { what: "a download PromoBot started: Fetch full metadata for all channels", done: false },
  ] }, at(6, 8));
  assert.deepEqual(v.items.map((x) => [x.text, x.done]), [
    ["✓ PromoBot is still finishing its reply", true],
    ["• a download PromoBot started: Fetch full metadata for all channels", false],
  ]);
  assert.match(v.head, /waiting 1 minute /);
});

test("nothing to show without a clearing; odd input never throws", () => {
  assert.equal(clearingView(null), null);
  assert.equal(clearingView(undefined), null);
  assert.equal(clearingView({ items: "x" }).head, TAG);
  assert.equal(clearingView({ since: at(6, 7) }, at(6, 7)).head, `${TAG} · waiting under a minute`);
});

test("clock is 12-hour with AM and PM", () => {
  assert.equal(clock(at(0, 5)), "12:05 AM");
  assert.equal(clock(at(13, 30)), "1:30 PM");
});

console.log(`${n} passed`);
