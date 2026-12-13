// Run: node web/tests/native-background.test.mjs
// A live native mic kept through the background (web/native-engine.js with a fake AgentAudio
// plugin). 2026-11-10 21:40: hands-free, mid-sentence, Casey switched apps; the page handed
// the audio to WebKit, the shell tore the engine down, 8 s of words were never recorded.
// Shells with fvNative.capture.background keep capturing; the page drains what it missed.
// Older shells (no flag) must get exactly the old hand-off.
import assert from "node:assert/strict";

let clock = 1000;
const realPerf = globalThis.performance;
Object.defineProperty(globalThis, "performance", { value: { now: () => clock }, configurable: true, writable: true });
const docListeners = {};
globalThis.document = {
  visibilityState: "visible",
  addEventListener: (t, f) => (docListeners[t] ||= []).push(f),
};
const setVisible = (v) => {
  document.visibilityState = v ? "visible" : "hidden";
  for (const f of docListeners.visibilitychange || []) f();
};
globalThis.location = { search: "" };
globalThis.localStorage = { getItem: () => null };
globalThis.Audio = class {
  constructor() {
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

/** A frame event whose first sample carries its seq (to check order at the consumer). */
const frame = (seq, t = Date.now()) => {
  const b = Buffer.alloc(1024);
  b.writeInt16LE(seq, 0);
  b.writeInt16LE(1000, 2); // not silent
  return { seq, t, n: 512, pcm: b.toString("base64") };
};

const fake = {
  listeners: {},
  calls: [],
  backlogFrames: [], // what the shell kept while the page was frozen
  backlogWait: null,
  addListener(n, f) {
    (this.listeners[n] ||= []).push(f);
  },
  fire(n, d) {
    for (const f of this.listeners[n] || []) f(d);
  },
  count(m) {
    return this.calls.filter((c) => c === m).length;
  },
  captureStart() {
    this.calls.push("captureStart");
    return Promise.resolve({ sampleRate: 16000 });
  },
  captureStop() {
    this.calls.push("captureStop");
    return Promise.resolve();
  },
  setOwner({ native }) {
    this.calls.push("setOwner:" + native);
    return Promise.resolve({});
  },
  background({ keep }) {
    this.calls.push("background:" + keep);
    return Promise.resolve({ keep });
  },
  async backlog({ after }) {
    this.calls.push("backlog");
    if (this.backlogWait) await this.backlogWait;
    const all = this.backlogFrames.filter((f) => f.seq > after);
    const page = all.slice(0, 50); // pages, as the shell does (about 30 s each there)
    return { frames: page, more: all.length > page.length, dropped: 0 };
  },
  status: () => Promise.resolve({ running: true }),
  restart: () => Promise.resolve({}),
  resume: () => Promise.resolve({}),
};
const winListeners = {};
globalThis.window = {
  fvNative: { capture: { native: true, version: 2, background: true } },
  Capacitor: { Plugins: { AgentAudio: fake } },
  addEventListener: (t, f) => (winListeners[t] ||= []).push(f),
};

// The shell's sceneDidBecomeActive: fvNative._emit("appActive").
const shellActive = () => (winListeners.fvnative || []).forEach((f) => f({ detail: { type: "appActive", reason: "app active" } }));
const show = () => {
  setVisible(true);
  shellActive();
};

const logs = [];
const ne = await import("../native-engine.js");
ne.setNativeLog((ev, d) => logs.push({ ev, ...d }));
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const logged = (ev) => logs.filter((l) => l.ev === ev);
let live = false; // app.js's "something is live" (hands-free, an utterance, a message)
ne.setNativeKeepCaptureWhen(() => live);
const got = []; // seqs the consumer (the detector) received, in order
ne.nativeMic.onFrames((f) => got.push(Math.round(f[0] * 32768)));
const contiguous = (a) => a.every((s, i) => i === 0 || s === a[i - 1] + 1);

let passed = 0;
const tests = [];
const test = (n, f) => tests.push([n, f]);

test("setup: native audio in the foreground, mic held and running", async () => {
  assert.equal(ne.startNativeAudio(), true);
  await tick();
  await ne.nativeMic.acquire("vad");
  for (let s = 1; s <= 5; s++) fake.fire("frames", frame(s));
  assert.deepEqual(got, [1, 2, 3, 4, 5]);
});

test("old shell (no background flag): hidden hands audio to WebKit as before, even with the mic live", async () => {
  window.fvNative.capture = { native: true, version: 1 };
  live = true;
  fake.calls = [];
  setVisible(false);
  await tick(5);
  assert.equal(fake.count("setOwner:false"), 1);
  assert.equal(fake.count("background:true"), 0);
  assert.equal(ne.nativeKeepsCapture(), false);
  show();
  await tick(5);
  assert.equal(fake.count("setOwner:true"), 1);
  window.fvNative.capture = { native: true, version: 2, background: true };
});

test("new shell, nothing live: hidden hands off as before (no mic in the background)", async () => {
  live = false;
  fake.calls = [];
  setVisible(false);
  await tick(5);
  assert.equal(fake.count("setOwner:false"), 1);
  assert.equal(fake.count("background:true"), 0);
  show();
  await tick(5);
});

test("new shell, mic live: kept; frozen page drains the backlog in order, live frames after, no duplicates", async () => {
  live = true;
  got.length = 0;
  fake.fire("frames", frame(6));
  fake.calls = [];
  setVisible(false);
  assert.equal(ne.nativeKeepsCapture(), true, "decided synchronously (cutCapture runs right after)");
  await tick(5);
  assert.equal(fake.count("background:true"), 1);
  assert.equal(fake.count("setOwner:false"), 0, "no hand-off to WebKit");
  assert.ok(logged("native-bg-keep").some((l) => l.on === true));
  // The page runs a little while hidden (frames 7 to 9), then freezes; the shell keeps 7 to 120.
  for (let s = 7; s <= 9; s++) fake.fire("frames", frame(s));
  fake.backlogFrames = [];
  for (let s = 7; s <= 120; s++) fake.backlogFrames.push(frame(s, Date.now() - 60000));
  let release;
  fake.backlogWait = new Promise((r) => (release = r));
  show();
  await tick(5);
  assert.equal(ne.nativeMic.keptThroughBackground(), true, "resume code must leave the capture alone");
  // Live frames arrive while the drain is in flight, plus a late duplicate.
  fake.fire("frames", frame(121));
  fake.fire("frames", frame(122));
  assert.ok(ne.nativeMic.catchingUp(), "the detector takes every frame while draining");
  release();
  fake.backlogWait = null;
  await tick(20);
  fake.fire("frames", frame(100)); // stale, already drained
  fake.fire("frames", frame(123));
  assert.deepEqual(got[0], 6);
  assert.equal(got.at(-1), 123);
  assert.ok(contiguous(got), "every frame once, in order: " + got.join(","));
  assert.equal(got.length, 123 - 6 + 1);
  assert.ok(fake.count("backlog") >= 3, "paged");
  assert.equal(fake.count("background:false"), 1);
  assert.equal(fake.count("setOwner:true"), 1, "owner asserted (no-op if it already is)");
  const r = logged("native-bg-return").at(-1);
  assert.equal(r.survived, true);
  assert.equal(r.drained, 111);
  assert.equal(ne.nativeKeepsCapture(), false);
});

test("capture stopped while kept (a call, or the shell's 10 min limit): not 'kept' any more", async () => {
  live = true;
  setVisible(false);
  await tick(5);
  assert.equal(ne.nativeKeepsCapture(), true);
  fake.fire("state", { type: "interrupted" });
  assert.equal(ne.nativeKeepsCapture(), false);
  assert.equal(ne.nativeMic.keptThroughBackground(), false);
  fake.backlogFrames = [];
  show();
  await tick(10);
  assert.equal(logged("native-bg-return").at(-1).survived, false);
  fake.fire("state", { type: "captureStarted", why: "resume" });
});

test("nothing live any more while hidden: the next tick hands off to WebKit (mic released)", async () => {
  live = true;
  fake.calls = [];
  setVisible(false);
  await tick(5);
  assert.equal(fake.count("background:true"), 1);
  live = false; // the utterance was sent, listening went off
  await tick(3200);
  assert.equal(fake.count("background:false"), 1);
  assert.equal(fake.count("setOwner:false"), 1, "the ordinary hand-off");
  assert.equal(fake.count("background:true"), 1, "not kept again");
  show();
  await tick(5);
});

test("a shell refusing the keep (old method missing, EHUNG): hand-off as before", async () => {
  live = true;
  fake.calls = [];
  const bg = fake.background;
  fake.background = ({ keep }) => {
    fake.calls.push("background:" + keep);
    return Promise.reject(Object.assign(new Error("not implemented"), { code: "UNIMPLEMENTED" }));
  };
  setVisible(false);
  await tick(10);
  assert.equal(fake.count("setOwner:false"), 1);
  assert.equal(ne.nativeKeepsCapture(), false);
  fake.background = bg;
  show();
  await tick(5);
});

test("off switch (localStorage fleetvoice.bgKeep=off): hand-off as before, no app update needed", async () => {
  live = true;
  fake.calls = [];
  globalThis.localStorage = { getItem: (k) => (k === "fleetvoice.bgKeep" ? "off" : null) };
  setVisible(false);
  await tick(5);
  assert.equal(fake.count("background:true"), 0);
  assert.equal(fake.count("setOwner:false"), 1);
  globalThis.localStorage = { getItem: () => null };
  show();
  await tick(5);
});

test("slow, not hung: a shell's 4 s 'hung' with slow: true is logged as native-audio-slow", async () => {
  fake.fire("state", { type: "hung", op: "captureStart", ms: 4100, slow: true });
  assert.equal(logged("native-audio-slow").length, 1);
  assert.equal(logged("native-audio-hung").length, 0);
  fake.fire("state", { type: "unhung", op: "captureStart", ms: 4300 });
  fake.fire("state", { type: "hung", op: "captureStart", ms: 4000 }); // an older shell
  assert.equal(logged("native-audio-hung").length, 1);
  fake.fire("state", { type: "unhung", op: "captureStart", ms: 4300 });
});

for (const [name, fn] of tests) {
  try {
    await fn();
    passed++;
  } catch (err) {
    console.error("FAIL", name, "\n ", err.message);
    process.exitCode = 1;
  }
}
Object.defineProperty(globalThis, "performance", { value: realPerf, configurable: true, writable: true });
console.log(`${passed}/${tests.length} passed`);
process.exit(process.exitCode || 0);
