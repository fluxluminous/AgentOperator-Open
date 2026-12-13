// Run: node web/tests/barewake_locked.test.mjs
// A bare "Hey <agent>" or "Go to <agent>" on a press the phone sent itself, locked or in the
// background (Casey, 2026-12-09: [the owner's words, omitted]
// ). The bridge sends nothing and queues a switch with wake "phone"
// (bridge proxy.ptt_bare_wake); this page applies it when it is back, also after more than 60 s,
// as his own wake switch (by "wake"), and forgets the app's sent record of the phrase.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mountAgentSwitch, phoneWake, wakeCueFresh, WAKE_CUE_MS } from "../agentswitch.js";
import { itemAction, isWakeTurn } from "../locktalk.js";

const here = dirname(fileURLToPath(import.meta.url));
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log("ok  ", name);
  } catch (e) {
    failed++;
    console.log("FAIL", name, "\n   ", e?.message || e);
  }
}

const NOW = 1_800_000_000_000;
const wakeEv = (o = {}) => ({ type: "switch_session", id: "w1", session_id: "hb", name: "FitBot", device: "dev-phone", by: "wake",
  wake: "phone", from: "s1", said_at: NOW - 3_600_000, ttl_ms: 82_800_000, ...o });

await test("a phone wake is told apart from an agent's switch", () => {
  assert.equal(phoneWake(wakeEv()), true);
  assert.equal(phoneWake({ id: "c1", session_id: "s", by: "agent:operator" }), false);
  assert.equal(phoneWake({ id: "c1", session_id: "s", by: "wake" }), false, "only the bridge's wake field counts");
});

await test("the switch sound only while it is fresh", () => {
  assert.equal(wakeCueFresh(wakeEv({ said_at: NOW - 2000 }), NOW), true);
  assert.equal(wakeCueFresh(wakeEv({ said_at: NOW - WAKE_CUE_MS - 1 }), NOW), false);
  assert.equal(wakeCueFresh(wakeEv(), NOW), false, "an hour later: silent");
  assert.equal(wakeCueFresh(wakeEv({ said_at: undefined }), NOW), false);
});

await test("a page back after an hour claims and applies it (the 60 s agent limit does not apply)", async () => {
  let t = 0;
  const calls = { claim: [], apply: [] };
  const sw = mountAgentSwitch({
    deviceId: "dev-phone",
    busy: () => false,
    claim: async (id) => (calls.claim.push(id), true),
    pending: async () => wakeEv(),
    apply: async (ev) => (calls.apply.push(ev), "switched"),
  }, { now: () => t, sleep: async (ms) => { t += ms; } });
  assert.equal(await sw.check(), "switched");
  assert.deepEqual(calls.claim, ["w1"]);
  assert.equal(calls.apply[0].wake, "phone");
});

await test("the app's sent record of the bare wake is forgotten, never shown or posted again", () => {
  assert.equal(isWakeTurn("wake-0a1b2c3d4e5f"), true);
  assert.equal(isWakeTurn("t-123"), false);
  assert.equal(isWakeTurn(undefined), false);
  assert.equal(itemAction({ uid: "u1", sid: "s1", state: "sent", text: "Hey FitBot", turnId: "wake-0a1b2c3d4e5f" }, { activeId: "s1" }), "done");
  // An ordinary message the app sent is still shown.
  assert.equal(itemAction({ uid: "u2", sid: "s1", state: "sent", text: "log two eggs", turnId: "t-9" }, { activeId: "s1" }), "show-sent");
});

await test("app.js applies it as his own wake switch, not as an agent's", () => {
  const src = readFileSync(join(here, "..", "app.js"), "utf8");
  const start = src.indexOf("async function applyPhoneWake(");
  assert.ok(start > 0, "applyPhoneWake exists");
  const body = src.slice(start, src.indexOf("\n}\n", start));
  assert.match(body, /selectSession\(s\.session_id, \{ by: "wake", announce: false \}\)/);
  assert.match(body, /if \(fresh\) cues\.chime\("wake"/);
  assert.doesNotMatch(body, /switchTo\(/, "no blind switch: no name said, no held replies played");
  const apply = src.slice(src.indexOf("async function applyAgentSwitch("), start);
  assert.match(apply, /if \(phoneWake\(ev\)\) return applyPhoneWake\(ev\);/);
});

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("all passed");
