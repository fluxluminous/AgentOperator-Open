// The thinking sound means one thing: the agent he is on is producing something for him now (Dec 17,
// 2026, 11:19:48 PM, The Surveyor, 02bc8a53: "perpetually hearing the thinking sound"). The wait in
// place (889b255, roundWaitHere) started it for any "wait-here" press, also when the stop there was live
// (the agent waiting on him, not preparing), and nothing but the opening or the 3 minute cap ended it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { waitHereThinks, waitHereOver } from "../roundcounts.js";
import { createLiveRound, READY_S } from "../liveround.js";

const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "..", "app.js"), "utf8");

test("a press that waits in place sounds only while the agent he is on prepares", () => {
  assert.equal(waitHereThinks({ press: "wait-here", preparing: true }), true);
  assert.equal(waitHereThinks({ press: "wait-here", preparing: false }), false); // its stop is live: it waits on him
  assert.equal(waitHereThinks({ press: "move", preparing: true }), false);
  assert.equal(waitHereThinks({ press: "end", preparing: true }), false);
});

test("the wait in place's sound ends at once: opening ready, prepare over, or he moved", () => {
  assert.equal(waitHereOver({ ours: true, sid: "a", here: "a", preparing: true }), "");
  assert.equal(waitHereOver({ ours: true, sid: "a", here: "a", preparing: false }), "not-preparing");
  assert.equal(waitHereOver({ ours: true, sid: "a", here: "b", preparing: true }), "moved");
  assert.equal(waitHereOver({ ours: false, sid: "a", here: "b", preparing: false }), ""); // a send's sound: not ours to stop
});

function bridge(agents) {
  const view = { ok: true, on: true, round: { id: "r1" }, ready_s: READY_S, agents };
  return async (path, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (path === "api/round/start") return { ok: true, status: 200, json: async () => ({ ...view, asked: (body.stops || []).map((x) => x.session_id) }) };
    return { ok: true, status: 200, json: async () => view };
  };
}

test("preparingNow: asked and in time; not once ready, past the round's wait, or for a stranger", async () => {
  let t = Date.parse("2026-12-17T23:00:00");
  const L = createLiveRound({ fetcher: bridge([{ session_id: "arch", status: "asked", asked_s: 0 }, { session_id: "biz", status: "ready", opening: "Q?", n: 1 }]), now: () => t });
  assert.equal(await L.begin([{ session_id: "arch" }, { session_id: "biz" }], "tap"), true);
  assert.equal(L.preparingNow("arch"), true);
  assert.equal(L.preparingNow("biz"), false); // its opening is ready: nothing to wait for
  assert.equal(L.preparingNow("nobody"), false);
  t += (READY_S + 1) * 1000;
  assert.equal(L.preparingNow("arch"), false); // the round's wait ran out: the sound ends
});

test("app.js: the wait in place starts the sound through waitHereThinks and the tick ends it", () => {
  const body = app.slice(app.indexOf("function roundWaitHere("), app.indexOf("function rapidPressWait("));
  assert.match(body, /waitHereThinks\(\{ press: reach\.press, preparing \}\)/);
  assert.match(body, /hereThink = \{ at: thinking\.since, sid: me \}/);
  assert.match(body, /stopThinking\(`round-wait-here-\$\{why\}`\)/);
  const tick = app.slice(app.indexOf("function rapidTick() {"), app.indexOf("function rapidTick() {") + 200);
  assert.match(tick, /waitHereTick\(\)/); // first, before any early return of the tick
});

test("app.js: nothing starts the thinking sound from a session's busy state (background helpers, shells)", () => {
  const starts = [...app.matchAll(/startThinking\(([^)]*\)?)[^;]*;/g)].map((m) => m[0]);
  // every caller: a delivered send of his, a live handoff's gap, the round's waits (no roster, no busy flag)
  for (const s of starts) assert.doesNotMatch(s, /busy|working|bgTasks|status/, s);
  assert.ok(starts.length >= 4 && starts.length <= 6, `startThinking callers: ${starts.length}`);
});
