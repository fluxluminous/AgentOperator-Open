// The re-ask gates' freshness on the page (Dec 12, 2026; bridge app/roundgates.py gate 1). Casey, about
// 7:05 PM: [the owner's words, omitted]
// ZestStuff's opening readied 2:39:44 PM was said at 3:19 PM after he had settled it with that agent live
// by 2:53 PM. A ready opening older than his message to that agent is stale here at once (liveround.js
// heard), is never a stop or a wait stop, and the bridge asks the agent again.
//   node --test voice/web/tests/reaskgates_1212.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createLiveRound, canWait, liveItems, waitReadyStop } from "../liveround.js";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const SID = "aa49a2fb-0000-c1f8-2ea4-b540fdb95d56";
const OPENING = "Have you made the Google sign-in client for zeststuff.com yet? If so, I'll open the two boxes for its I D and secret.";
const at = (h, m, s = 0) => new Date(2026, 11, 12, h, m, s).getTime();

function round(nowMs) {
  const logs = [];
  const clock = { t: nowMs };
  const lr = createLiveRound({ fetcher: async () => ({ ok: true, status: 200, json: async () => ({}) }), clog: (ev, f) => logs.push([ev, f]), now: () => clock.t });
  return { lr, logs, clock };
}

test("the 2:39 PM opening is stale after his 2:53 PM message: never a stop, never a wait stop", () => {
  const { lr, logs, clock } = round(at(14, 39, 44));
  lr.onEvent({ session_id: SID, status: "ready", opening: OPENING, n: 3, loop: "L-13", agent: "ZestStuff" });
  assert.equal(lr.agents()[SID].status, "ready");
  clock.t = at(14, 53, 50);
  assert.equal(lr.heard(SID, at(14, 53, 49)), true);
  const a = lr.agents()[SID];
  assert.equal(a.status, "stale");
  assert.deepEqual(logs.at(-1), ["round-live-stale", { sid: SID.slice(0, 8), n: 3, why: "older than his message" }]);
  assert.deepEqual(liveItems([{ ref: "zeststuff/L-13", id: "L-13", sid: SID, agent: "ZestStuff" }], { [SID]: a }, { rid: "" }), [], "not a stop");
  assert.equal(waitReadyStop({ sid: SID, agents: { [SID]: a }, items: [] }), null, "not said at a wait stop");
  assert.equal(canWait(a, { working: true }), false, "he is never taken there to wait for its new one");
  assert.equal(canWait(a, { working: null }), false);
});

test("an opening given after his message stays ready; an unknown or non-ready agent is left alone", () => {
  const { lr, clock } = round(at(17, 1));
  lr.onEvent({ session_id: SID, status: "ready", opening: OPENING, n: 4 });
  assert.equal(lr.heard(SID, at(17, 0)), false, "ready after his message: fresh");
  assert.equal(lr.agents()[SID].status, "ready");
  clock.t = at(17, 2);
  lr.onEvent({ session_id: SID, status: "asked", n: 4 });
  assert.equal(lr.heard(SID, at(17, 3)), false);
  assert.equal(lr.heard("nobody", at(17, 3)), false);
});

test("the bridge's stale status (its own gate) is kept: not a stop", () => {
  const a = { status: "stale", opening: OPENING, n: 3, round: "r1" };
  assert.deepEqual(liveItems([], { [SID]: a }, { rid: "r1" }), []);
});

test("app.js: every message he sends notes it for the round (postMessage, after the bridge took it)", () => {
  const fn = app.slice(app.indexOf("async function postMessage("), app.indexOf("function dupSend("));
  assert.match(fn, /const t0 = Date\.now\(\);/);
  assert.match(fn, /\.then\(\(r\) => \(roundHeard\(sid, t0\), r\)\)/);
  assert.match(app, /function roundHeard\(sid, atMs\) \{\n  try \{\n    liveRound\.heard\(sid, atMs\);/);
});
