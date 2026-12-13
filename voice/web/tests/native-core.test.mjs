// Run: node web/tests/native-core.test.mjs
// VoiceCore switches (web/native-engine.js, 2026-11-11): the page reads its localStorage
// switches once and passes them to shells that have AgentAudio.configure (fvNative.capture.core),
// before any other engine call; older shells get no configure call at all.
import assert from "node:assert/strict";

const store = new Map();
globalThis.performance ||= { now: () => Date.now() };
globalThis.document = { visibilityState: "visible", addEventListener: () => {} };
globalThis.location = { search: "" };
globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null) };

const calls = [];
const fake = {
  addListener() {},
  configure(o) {
    calls.push(["configure", o]);
    return Promise.resolve({ core: o.core || "voicecore", idle: o.idle || "pause", headset: o.headset || "hfp", headsetActive: "hfp", echoCancelAvailable: false });
  },
  setOwner(o) {
    calls.push(["setOwner", o.native]);
    return Promise.resolve({});
  },
  captureStart() {
    calls.push(["captureStart"]);
    return Promise.resolve({});
  },
  captureStop() {
    calls.push(["captureStop"]);
    return Promise.resolve();
  },
  status: () => Promise.resolve({ running: true }),
};
globalThis.window = {
  fvNative: { capture: { native: true, version: 3, background: true, core: true } },
  Capacitor: { Plugins: { AgentAudio: fake } },
  addEventListener: () => {},
};

const ne = await import("../native-engine.js");
const logs = [];
ne.setNativeLog((ev, d) => logs.push({ ev, ...d }));
let passed = 0;
const test = async (n, f) => {
  await f();
  passed++;
  console.log("ok", n);
};

await test("settings: nothing set sends nothing (the shell keeps what it has)", () => {
  assert.deepEqual(ne.voiceCoreSettings(() => null, ""), {});
});

await test("settings: the master switch, idle policy and headset mode", () => {
  const m = { "fleetvoice.voiceCore": "off", "fleetvoice.micIdle": "stop", "fleetvoice.headsetMode": "echo" };
  assert.deepEqual(ne.voiceCoreSettings((k) => m[k] ?? null, ""), { core: "legacy", idle: "stop", headset: "echo" });
  assert.deepEqual(ne.voiceCoreSettings(() => null, "?voicecore=0"), { core: "legacy" });
  assert.deepEqual(ne.voiceCoreSettings((k) => ({ "fleetvoice.voiceCore": "on" })[k] ?? null, ""), { core: "voicecore" });
});

await test("settings: headset hold minutes, off, always; route guard", () => {
  const m = { "fleetvoice.headsetHold": "5", "fleetvoice.routeGuard": "off" };
  assert.deepEqual(ne.voiceCoreSettings((k) => m[k] ?? null, ""), { hold: 5, guard: false });
  assert.deepEqual(ne.voiceCoreSettings((k) => ({ "fleetvoice.headsetHold": "off" })[k] ?? null, ""), { hold: 0 });
  assert.deepEqual(ne.voiceCoreSettings((k) => ({ "fleetvoice.headsetHold": "always", "fleetvoice.routeGuard": "on" })[k] ?? null, ""), { hold: -1, guard: true });
  assert.deepEqual(ne.voiceCoreSettings((k) => ({ "fleetvoice.headsetHold": "-3" })[k] ?? null, ""), {});
});

await test("settings: conversation live minutes", () => {
  assert.deepEqual(ne.voiceCoreSettings((k) => ({ "fleetvoice.liveMinutes": "15" })[k] ?? null, ""), { live: 15 });
  assert.deepEqual(ne.voiceCoreSettings((k) => ({ "fleetvoice.liveMinutes": "off" })[k] ?? null, ""), { live: 0 });
  assert.deepEqual(ne.voiceCoreSettings((k) => ({ "fleetvoice.typingMic": "nohold" })[k] ?? null, ""), { typing: "nohold" });
  assert.deepEqual(ne.voiceCoreSettings((k) => ({ "fleetvoice.typingMic": "off" })[k] ?? null, ""), { typing: "off" });
  assert.deepEqual(ne.voiceCoreSettings((k) => ({ "fleetvoice.typingMic": "maybe" })[k] ?? null, ""), {});
});

await test("settings: unknown values are ignored, a throwing storage is survived", () => {
  const m = { "fleetvoice.micIdle": "sleep", "fleetvoice.headsetMode": "airpods" };
  assert.deepEqual(ne.voiceCoreSettings((k) => m[k] ?? null, ""), {});
  assert.deepEqual(ne.voiceCoreSettings(() => { throw new Error("blocked"); }, ""), {});
});

await test("configure goes first, once, with the stored switches", async () => {
  store.set("fleetvoice.voiceCore", "off");
  store.set("fleetvoice.micIdle", "release");
  assert.equal(ne.startNativeAudio(), true);
  await ne.nativeMic.acquire("vad");
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(calls[0], ["configure", { core: "legacy", idle: "release" }]);
  assert.equal(calls.filter((c) => c[0] === "configure").length, 1);
  assert.ok(calls.findIndex((c) => c[0] === "captureStart") > 0);
  const l = logs.find((x) => x.ev === "native-core");
  assert.equal(l.core, "legacy");
  // Legacy: a capture stop still rebuilds there, so the page keeps waiting for a reply to end.
  assert.equal(ne.nativeCaptureStopIsCheap(), false);
  assert.equal(ne.nativeCore().idle, "release");
});

await test("audible follows the render heartbeat (VoiceCore shells), not just play()", async () => {
  let t = 1000;
  const realNow = performance.now;
  performance.now = () => t;
  const a = new ne.HybridAudio();
  a._backend = "native";
  a.paused = false;
  a._renderAt = 0;
  assert.equal(a.audible, true, "no heartbeat yet (older shells never send one): as before");
  a._nativeEvent({ type: "rendering", frames: 100 });
  t += 1000;
  assert.equal(a.audible, true);
  a._nativeEvent({ type: "rendering", frames: 100 }); // not advancing
  t += 1000;
  assert.equal(a.audible, false, "frames stopped advancing 2 s ago");
  a._nativeEvent({ type: "rendering", frames: 9000 });
  assert.equal(a.audible, true);
  performance.now = realNow;
});

await test("a press tells the shell a turn started (at most every 5 s); Mic off ends it", async () => {
  const seen = [];
  fake.conversation = (o) => (seen.push(o), Promise.resolve({ live: o.live }));
  await ne.nativeMic.acquire("hold");
  await ne.nativeMic.acquire("hold");
  assert.deepEqual(seen, [{ live: true, why: "press" }]);
  ne.nativeConversationEnd("mic off");
  assert.deepEqual(seen.at(-1), { live: false, why: "mic off" });
  await ne.nativeMic.acquire("hold"); // after an end the next press is said at once
  assert.deepEqual(seen.at(-1), { live: true, why: "press" });
});

await test("older shell (no core flag): no configure call, stop is not cheap", async () => {
  window.fvNative.capture = { native: true, version: 2, background: true };
  assert.equal(ne.nativeCoreCapable(), false);
  assert.equal(ne.nativeCaptureStopIsCheap(), false);
});

console.log(`native-core: ${passed} passed`);
