// Run: node web/tests/oneowner.test.mjs
// One audio owner (iPhone build 18, native-engine.js): with a shell that says
// fvNative.capture.oneOwner, the page never hands its playback to WebKit, neither when hidden nor
// when the shell is slow (EHUNG): no <audio> element is ever made and the shell is never told to
// let go (setOwner native false). The audio lock goes to the shell only when it says audioLock.
// Older shells keep the old behavior (checked here too, with the same fake).
import assert from "node:assert/strict";

globalThis.performance ||= { now: () => Date.now() };
const docListeners = {};
globalThis.document = { visibilityState: "visible", addEventListener: (t, f) => ((docListeners[t] ||= []).push(f)) };
globalThis.location = { search: "" };
globalThis.localStorage = { getItem: () => null };
globalThis.fetch = async () => ({ blob: async () => new Blob([new Uint8Array(4)]) });
globalThis.FileReader = class {
  readAsDataURL() {
    setTimeout(() => {
      this.result = "data:audio/wav;base64,AAAA";
      this.onload?.();
    }, 0);
  }
};
let audioMade = 0;
globalThis.Audio = class {
  constructor() {
    audioMade++;
    this.paused = true;
  }
  setAttribute() {}
  play() {
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const calls = [];
let hung = false;
const fake = {
  addListener: () => {},
  load: () => Promise.resolve({ duration: 0.05 }),
  configure: () => Promise.resolve({ core: "voicecore" }),
  status: () => Promise.resolve({ running: true, live: false }),
  conversation: () => Promise.resolve({ live: false }),
  alwaysOn: (o) => (calls.push(["alwaysOn", o]), Promise.resolve({ phase: "live", lock: o.lock || "call" })),
  setOwner: (o) => (calls.push(["setOwner", o]), Promise.resolve()),
  play: (o) => {
    calls.push(["play", o]);
    if (hung) return Promise.reject(Object.assign(new Error("native audio is not responding (play)"), { code: "EHUNG" }));
    return Promise.resolve({ duration: 0.05 });
  },
  stop: () => Promise.resolve(),
  pause: () => Promise.resolve({ time: 0 }),
  captureStop: () => Promise.resolve(),
  background: () => Promise.resolve({}),
};
globalThis.window = {
  fvNative: { capture: { native: true, version: 3, background: true, core: true, oneOwner: true, audioLock: true } },
  Capacitor: { Plugins: { AgentAudio: fake } },
  addEventListener: () => {},
};

const ne = await import("../native-engine.js");
const logs = [];
ne.setNativeLog((ev, d) => logs.push({ ev, ...d }));
let passed = 0;
const test = async (n, f) => {
  calls.length = 0;
  logs.length = 0;
  await f();
  passed++;
  console.log("ok", n);
};
const hide = async (hidden) => {
  document.visibilityState = hidden ? "hidden" : "visible";
  for (const f of docListeners.visibilitychange || []) f();
  await sleep(20);
};

await test("the shell's flags are read", async () => {
  assert.equal(ne.nativeOneOwner(), true);
  assert.equal(ne.nativeAudioLockCapable(), true);
  assert.deepEqual(ne.AUDIO_LOCKS, ["call", "callPlain", "callSolo"]);
});

ne.startNativeAudio();
await sleep(30);

await test("hidden: playback stays native, the shell is never told to let go, no <audio>", async () => {
  await hide(true);
  await hide(false);
  await hide(true);
  assert.equal(calls.filter((c) => c[0] === "setOwner" && c[1].native === false).length, 0, "never setOwner native false");
  const a = new ne.HybridAudio();
  a.src = "blob:reply";
  await a.play();
  assert.ok(calls.some((c) => c[0] === "play"), "the hidden page's clip went to the shell");
  assert.equal(audioMade, 0, "no WebKit <audio>");
  assert.ok(logs.some((l) => l.ev === "native-audio-owner" && l.oneOwner === true), "logged once");
  await hide(false);
});

await test("the shell slow (EHUNG): no WebKit fallback, the clip fails, the refusal is logged", async () => {
  hung = true;
  const a = new ne.HybridAudio();
  a.src = "blob:hung";
  let err = null;
  await a.play().catch((e) => (err = e));
  hung = false;
  assert.ok(err, "the play failed");
  assert.equal(audioMade, 0, "no WebKit <audio>");
  assert.ok(logs.some((l) => l.ev === "native-audio-fallback-refused"));
  ne.nativeFallback(true, "test");
  const b = new ne.HybridAudio();
  b.src = "blob:after";
  await b.play();
  assert.equal(audioMade, 0, "a forced fallback is refused too");
});

await test("the audio lock goes to the shell; an unknown or removed one (music) is not sent", async () => {
  await ne.nativeAlwaysOn({ lock: "callPlain", why: "t" });
  await ne.nativeAlwaysOn({ lock: "music", why: "t" });
  await ne.nativeAlwaysOn({ lock: "loud", why: "t" });
  const sent = calls.filter((c) => c[0] === "alwaysOn").map((c) => c[1].lock);
  assert.deepEqual(sent, ["callPlain", undefined, undefined]);
});

await test("an older shell (no oneOwner, no audioLock): hidden hands playback to WebKit as before; no lock sent", async () => {
  window.fvNative.capture.oneOwner = false;
  window.fvNative.capture.audioLock = false;
  await hide(true);
  await sleep(30);
  assert.ok(calls.some((c) => c[0] === "setOwner" && c[1].native === false), "the old hand-off");
  await ne.nativeAlwaysOn({ lock: "callSolo", why: "t" });
  assert.equal(calls.filter((c) => c[0] === "alwaysOn").at(-1)[1].lock, undefined);
  await hide(false);
});

console.log(`PASS ${passed}`);
process.exit(0);
