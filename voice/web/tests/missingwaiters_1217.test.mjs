// missingwaiters_1217.test.mjs: agents the bridge says wait on him that the page's line lacks are logged
// (Dec 17, 4:28 PM, L-299): PromoBot waited 6 hours on and the phone's
// line never had it. The verdict that now carries it (bridge fleet_waits) reaches openItems.
//   node web/tests/missingwaiters_1217.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { poolDiffers } from "../nextline.js";
import { openItems } from "../rapidfire.js";

const T0 = 1_800_000_000_000;
const mb = { session_id: "mb", name: "PromoBot", state: "blocked", need: "May I go ahead with AudD?", verdict_at: (T0 - 60_000) / 1000, last_user_active: T0 - 600_000, fleet_waits: { since: (T0 - 60_000) / 1000, ask: "May I go ahead with AudD?" } };

test("a session the fleet says waits on him is an open verdict on the page, though a stop settled its reply", () => {
  const items = openItems({ rows: [mb], now: T0, settled: () => true, done: new Set(["reply:mb:ext-9f60a3e791"]) });
  assert.equal(items.length, 1);
  assert.equal(items[0].sid, "mb");
  assert.equal(items[0].kind, "verdict");
});

test("pool-differs names the agent the line lacks and why", () => {
  const rows = [mb, { session_id: "op", state: "blocked", need: "Yes to log it?" }, { session_id: "here", state: "needs_attention" }, { session_id: "idle", state: "idle" }, { session_id: "cl", state: "closed", fleet_waits: { ask: "x" } }];
  const got = poolDiffers(rows, [], { activeId: "here", out: (sid) => (sid === "op" ? "operator" : "") });
  assert.deepEqual(got, [{ sid: "mb", why: "page" }, { sid: "op", why: "operator" }]);
  assert.deepEqual(poolDiffers(rows, [{ sid: "mb" }, { sid: "op" }], { activeId: "here" }), []);
  assert.deepEqual(poolDiffers([mb], [], { canGo: () => false }), []);
  assert.deepEqual(poolDiffers([{ ...mb, need: "agent: CoinBot", fleet_waits: null }], []), []);
});
