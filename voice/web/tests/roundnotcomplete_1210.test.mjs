// A send mid-round never plays a round sound (Dec 10, 2026).
// The log (voice/bridge/logs/client.log, his iPhone): 12:13:37.573 rapid-sent at DemoBot (5cf21aea),
// 12:13:37.587 rapid-complete and round-complete-sound h. The round's queue was empty (nothing ready),
// nobody preparing (live-rounds.jsonl: every agent "nothing" since 12:13:17), but the bolt still
// counted 3 stops (OperatorLab's loops L-208, L-210, L-247); at 12:14:02 the refill asked DemoBot again,
// at 12:14:13 he was moved to its next opening. No switch sound fired (no rapidSet in that window).
//   node --test web/tests/roundnotcomplete_1210.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as LR from "../liveround.js";
import { decide, roundComplete } from "../rapidfire.js";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const body = (fn) => app.slice(app.indexOf(fn), app.indexOf("\n}\n", app.indexOf(fn)));
const NOW = new Date(2026, 11, 10, 12, 13, 37).getTime();
const DEMO = "5cf21aea", DEV = "4931ef6d", NEXT = "b7db408e";

// His send at DemoBot's stop, committed: the facts rapidFacts gave at 12:13:37.
const sent = { on: true, visible: true, here: true, committed: true, queue: [], preparing: 0, visit: { sid: DEMO, by: "rapid", sentAt: NOW }, now: NOW };

test("the 12:13:37 send: nothing ready, nobody preparing, 3 stops still counted: not complete (was complete)", () => {
  assert.equal(roundComplete({ ...sent, left: 3 }, true), false);
  assert.equal(roundComplete({ ...sent, left: 0 }, true), true, "truly nothing left: complete, as before");
  assert.equal(roundComplete(sent, true), true, "left unknown (count not read yet): as before");
});

test("send mid-round with the next agent ready: he moves, never complete", () => {
  const f = { ...sent, queue: [{ sid: NEXT, kind: "loop", key: "live:b7db408e" }], left: 2, settled: true };
  assert.equal(roundComplete(f, true), false);
  assert.deepEqual(decide(f), { act: "move", to: NEXT });
});

test("send with the next agent still preparing: he waits (thinking sound), never complete", () => {
  assert.equal(roundComplete({ ...sent, preparing: 1, left: 1 }, true), false);
  assert.equal(roundComplete({ ...sent, preparing: 1, left: 0 }, true), false, "preparing alone keeps it open");
});

test("refill of the round: forced at his send past the 15 s spacing; a refill never switches the round", async () => {
  let t = NOW;
  const calls = [];
  const view = { ok: true, on: true, round: { id: "aaed59bb" }, ready_s: 75, agents: [{ session_id: DEV, agent: "OperatorLab", status: "nothing", n: 1, round: "aaed59bb" }] };
  const fetcher = async (path, opts = {}) => {
    calls.push({ path, body: opts.body ? JSON.parse(opts.body) : null });
    return { ok: true, status: 200, json: async () => (path === "api/round/start" ? { ...view, asked: [] } : view) };
  };
  const L = LR.createLiveRound({ fetcher, now: () => t });
  await L.begin([{ session_id: DEV }], "tap");
  const stops = [{ session_id: DEV, asks: [] }, { session_id: DEMO, asks: [] }];
  assert.equal(await L.refill(stops, 0), true);
  t += 2000;
  assert.equal(await L.refill(stops, 0), false, "the tick's refill: at most every REFILL_MS");
  assert.equal(await L.refill(stops, 0, { force: true }), true, "his send with stops left: now");
  const last = calls.filter((c) => c.path === "api/round/start").pop().body;
  assert.equal(last.fresh, false, "the same round, never a new one");
  assert.equal(last.why, "refill");
  // The live round module never touches the mode or its sounds.
  const lr = readFileSync(new URL("../liveround.js", import.meta.url), "utf8");
  assert.doesNotMatch(lr, /rapidSet|playRoundToggle|playRoundComplete|rapidComplete/);
});

test("app.js: rapidTick passes the bolt's count as left, and asks again once per send when stops are left", () => {
  const f = body("function rapidTick(");
  assert.match(f, /left: rapidRoundCounts\((?:r\.countAll \|\| )?r\.countItems \|\| \[\]\)\.stops/);
  assert.match(f, /if \(rapidRoundComplete\(cf, true\)\) \{[\s\S]*?return void rapidComplete\(\);/);
  assert.match(f, /clog\("rapid-not-complete"[\s\S]*?liveRound\.refill\(liveStopsNow\(\), 0, \{ force: true \}\)/);
  assert.ok(f.indexOf("renderRapidCount(q0)") < f.indexOf("rapidRoundCounts(r.count"), "the count is fresh for this tick");
  assert.match(body("function rapidCommitted("), /r\.notCompleteLogged = "";/);
  // The switch sound comes only from rapidSet, and rapidSet only from his own switches or an explicit command.
  const callers = [...app.matchAll(/^.*\brapidSet\((?!on, why).*$/gm)].map((m) => m[0]);
  for (const c of callers) assert.match(c, /"(synced|button|button-triple|list|round-end|tap|init|idle|resume|side-step)"|how === "list"/, c); // resume and side-step: his taps to and from One (Dec 16)
  assert.equal((app.match(/playRoundToggle\(\{/g) || []).length, 1, "one call site: rapidSet");
});
