// Run: node web/tests/recentagents.test.mjs
// The agents the owner has been talking to, for "Swap to the previous agent" (recentagents.js).
import assert from "node:assert/strict";
import { cleanRecent, touchRecent, sameRecent, swapTarget, swapRefusal, switchCue, switchEchoWake, SWITCH_ECHO_MS, RECENT_MAX } from "../recentagents.js";
import { nameLine } from "../blindname.js";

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

await test("toggle: two agents, each swap goes to the other", () => {
  // The owner talked to Dev Bot, then TrailBot (on screen now).
  let list = touchRecent([], "od", "Dev Bot");
  list = touchRecent(list, "trail", "TrailBot");
  let cur = "trail";
  const seen = [];
  for (let i = 0; i < 4; i++) {
    const t = swapTarget(list, cur);
    seen.push(t.sid);
    list = touchRecent(list, t.sid, t.name); // the swap is a choice: it goes first
    cur = t.sid;
  }
  assert.deepEqual(seen, ["od", "trail", "od", "trail"]);
});

await test("three agents: the swap goes to the one before the current, not the oldest", () => {
  let list = [];
  for (const [sid, name] of [["a", "A"], ["b", "B"], ["c", "C"]]) list = touchRecent(list, sid, name);
  assert.equal(swapTarget(list, "c").sid, "b");
  list = touchRecent(list, "b");
  assert.equal(swapTarget(list, "b").sid, "c", "and back");
  // On screen something the owner never talked to (the app reopened onto it): the newest one the owner did.
  assert.equal(swapTarget(list, "z").sid, "b");
});

await test("removed agent: said to be gone, nothing chosen; none at all: no previous agent", () => {
  const list = touchRecent(touchRecent([], "gone1", "AtlasBot"), "here");
  const t = swapTarget(list, "here", (sid) => sid !== "gone1");
  assert.deepEqual(t, { sid: "gone1", name: "AtlasBot", gone: true });
  assert.equal(swapRefusal(t), "AtlasBot is not here now.");
  assert.equal(swapRefusal({ sid: "x", name: "", gone: true }), "The previous agent is not here now.");
  assert.equal(swapTarget(touchRecent([], "here"), "here"), null);
  assert.equal(swapTarget([], null), null);
  assert.equal(swapRefusal(null), "No previous agent.");
});

await test("persistence: the stored list round trips, is cleaned, capped and never repeats", () => {
  let list = [];
  for (let i = 0; i < 12; i++) list = touchRecent(list, `s${i}`, `S${i}`);
  assert.equal(list.length, RECENT_MAX);
  assert.equal(list[0].sid, "s11");
  const stored = JSON.parse(JSON.stringify(list)); // as localStorage keeps it
  assert.deepEqual(cleanRecent(stored), list);
  assert.deepEqual(cleanRecent([{ sid: "a" }, "b", { sid: "a" }, { sid: "bad id!" }, null, 5]), [{ sid: "a", name: "" }, { sid: "b", name: "" }]);
  assert.deepEqual(cleanRecent("nonsense"), []);
  assert.ok(sameRecent(touchRecent(list, "s11", "S11"), list), "the same one again changes nothing (no save)");
  assert.equal(touchRecent(list, "s11", "Renamed")[0].name, "Renamed", "a new name is kept");
  assert.equal(touchRecent([{ sid: "a", name: "Alpha" }], "a")[0].name, "Alpha", "no name given: the old one stays");
});

await test("mute respected: muted, nothing spoken and a haptic; otherwise the name in its own voice", () => {
  assert.deepEqual(switchCue({ muted: true, name: "TrailBot" }), { speak: null, haptic: true });
  assert.deepEqual(switchCue({ muted: false, name: "TrailBot" }), { speak: nameLine("TrailBot"), haptic: false });
});

await test("announcement text: short, the display name", () => {
  assert.equal(switchCue({ name: "TrailBot" }).speak, "TrailBot.");
  assert.equal(switchCue({ name: " Dev Bot " }).speak, "Dev Bot.");
});

await test("a button switch's own name heard back is not a wake", () => {
  // The app said "DevBot" at 26.2 s; the Waiting for Hey mic matched it at 29.0 s.
  const last = { sid: "od", at: 26_209 };
  assert.equal(switchEchoWake(last, "od", 29_024), true, "the switched-to agent, just after: its name line");
  assert.equal(switchEchoWake(last, "trail", 29_024), false, "another agent: a real Hey X");
  assert.equal(switchEchoWake(last, "od", 26_209 + SWITCH_ECHO_MS), false, "later: his own Hey X");
  assert.equal(switchEchoWake(last, "od", 26_000), false, "before the switch");
  assert.equal(switchEchoWake(null, "od", 29_024), false, "no switch, no echo");
  assert.equal(switchEchoWake(last, "", 29_024), false);
});

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
