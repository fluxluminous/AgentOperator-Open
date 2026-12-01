// Run: node web/tests/agentswitch.test.mjs
// An agent puts the user on the line (web/agentswitch.js): only the user's device page acts, once; it
// waits for a dictation or talk hold to end; it claims before switching; a frozen page that
// wakes asks for its command; the switch is a blind one with by "agent" that says the name and
// does not play the agent's waiting replies (blindname.js, app.js switchTo).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { verdict, mountAgentSwitch, TTL_MS } from "../agentswitch.js";
import { speaksName, arrivalPlaysHeld } from "../blindname.js";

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

const ev = (o = {}) => ({ type: "switch_session", id: "c1", session_id: "s-trail", name: "TrailBot", device: "dev-phone", by: "agent:operator", ttl_ms: 60000, ...o });

function rig({ busy = () => false, claim = true, pending = null } = {}) {
  let t = 0;
  const calls = { claim: [], apply: [], logs: [] };
  const sw = mountAgentSwitch(
    {
      deviceId: "dev-phone",
      busy,
      claim: async (id) => (calls.claim.push(id), typeof claim === "function" ? claim(id) : claim),
      pending: async () => pending,
      apply: async (e) => (calls.apply.push(e.session_id), "switched"),
      clog: (k, d) => calls.logs.push(d),
    },
    { now: () => t, sleep: async (ms) => { t += ms; } },
  );
  return { sw, calls, at: () => t };
}

await test("only the named device's page acts, and only once", async () => {
  assert.equal(verdict(ev(), { deviceId: "dev-ipad" }), "other-device");
  assert.equal(verdict(ev({ device: "" }), { deviceId: "dev-phone" }), "other-device");
  assert.equal(verdict(ev({ session_id: "" }), { deviceId: "dev-phone" }), "bad");
  const { sw, calls } = rig();
  assert.equal(await sw.onEvent(ev({ device: "dev-ipad" })), "other-device");
  assert.equal(await sw.onEvent(ev()), "switched");
  assert.equal(await sw.onEvent(ev()), "dup");
  assert.deepEqual(calls.apply, ["s-trail"]);
  assert.deepEqual(calls.claim, ["c1"]);
});

await test("waits while he is dictating or holding a button, then switches", async () => {
  let talking = 3;
  const { sw, calls, at } = rig({ busy: () => talking-- > 0 });
  assert.equal(await sw.onEvent(ev()), "switched");
  assert.ok(at() > 0, "it waited");
  assert.deepEqual(calls.apply, ["s-trail"]);
  assert.equal(calls.logs.at(-1).waited, true);
});

await test("still talking when the command runs out: no switch, nothing claimed", async () => {
  const { sw, calls } = rig({ busy: () => true });
  assert.equal(await sw.onEvent(ev({ ttl_ms: 1000 })), "expired");
  assert.deepEqual(calls.claim, []);
  assert.deepEqual(calls.apply, []);
});

await test("the bridge's claim is the gate: expired, replaced or applied elsewhere does nothing", async () => {
  const { sw, calls } = rig({ claim: false });
  assert.equal(await sw.onEvent(ev()), "taken");
  assert.deepEqual(calls.apply, []);
});

await test("a page that wakes asks for its pending command", async () => {
  const { sw, calls } = rig({ pending: ev({ id: "c9" }) });
  assert.equal(await sw.check(), "switched");
  assert.deepEqual(calls.claim, ["c9"]);
  assert.equal(await rig().sw.check(), "none");
  assert.equal(TTL_MS, 60000);
});

await test("by \"agent\" says the name and does not play waiting replies", () => {
  assert.equal(speaksName({ by: "agent" }), true);
  assert.equal(arrivalPlaysHeld("agent"), false);
});

await test("app.js applies it through switchTo with by \"agent\", gated on arrivalPlaysHeld", () => {
  const src = readFileSync(join(here, "..", "app.js"), "utf8");
  assert.match(src, /case "switch_session":[^\n]*\n\s*agentSwitch\?\.onEvent\(ev\)/);
  assert.match(src, /await switchTo\(s, "agent"(, \{ opening: [^}]+\})?\)/); // a live handoff's prepared opening skips the name
  assert.match(src, /const plays = arrivalPlaysHeld\(by\)/);
  assert.match(src, /if \(plays\) playSessionHeld\(s\.session_id\)/);
  // the busy test is the typing mic's: a hold, a dictation, a segment, Push to Talk, a mic start
  // (a live handoff's switch also waits for a gap in speech: livehandoff.js waitForGap)
  assert.match(src, /busy: \(ev, waited\) => Boolean\(state\.hold \|\| state\.dict \|\| state\.seg \|\| ptt\.recording \|\| state\.micStarting\) \|\| handoffGapWait\(ev, waited\),\n\s*claim:/);
});

await test("busy gets the command and how long it has waited", async () => {
  const seen = [];
  let t = 0;
  const sw = mountAgentSwitch({ deviceId: "dev-phone", busy: (ev, w) => (seen.push([ev.handoff, w]), w < 600),
    claim: async () => true, pending: async () => null, apply: async () => "switched" },
  { now: () => t, sleep: async (ms) => { t += ms; } });
  assert.equal(await sw.onEvent({ id: "c9", session_id: "s1", device: "dev-phone", handoff: "h1", ttl_ms: 60000 }), "switched");
  assert.deepEqual(seen[0], ["h1", 0]);
  assert.ok(seen.at(-1)[1] >= 600);
});

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
