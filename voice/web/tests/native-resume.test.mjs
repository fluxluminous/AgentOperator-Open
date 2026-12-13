// Run: node web/tests/native-resume.test.mjs
// Native audio after a return from another app (web/native-engine.js with a fake AgentAudio
// plugin). The 2026-11-09 15:14 incident: Casey switched apps while the agent was thinking;
// in the background the mic start was refused twice ("app in background"), and on return
// the shell's audio never answered: play() pending for 135 s, the mic start timed out.
import assert from "node:assert/strict";

// ---------- fake shell ----------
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
globalThis.fetch = async () => ({ blob: async () => ({}) });
globalThis.FileReader = class {
  readAsDataURL() {
    setTimeout(() => {
      this.result = "data:audio/wav;base64,AAAA";
      this.onload?.();
    }, 0);
  }
};
const webkitPlays = [];
globalThis.Audio = class {
  constructor() {
    this.paused = true;
    this.currentTime = 0;
    this.duration = 1;
  }
  setAttribute() {}
  play() {
    webkitPlays.push(this.src);
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
};

const never = () => new Promise(() => {});
const fake = {
  listeners: {},
  calls: [],
  captureMode: "ok", // ok | background | wait | hang
  playMode: "ok", // ok | hang | hung
  resumeMode: "ok", // ok | hang | deferred
  waiters: [],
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
    if (this.captureMode === "background") return Promise.reject(Object.assign(new Error("app in background: the mic starts when it is open"), { code: "EBACKGROUND" }));
    if (this.captureMode === "hang") return never();
    if (this.captureMode === "wait") return new Promise((ok) => this.waiters.push(ok));
    return Promise.resolve({ sampleRate: 16000 });
  },
  captureStop() {
    this.calls.push("captureStop");
    return Promise.resolve();
  },
  engineRunning: false, // what status() says
  restartMode: "ok", // ok | wait
  restart() {
    this.calls.push("restart");
    if (this.restartMode === "wait") return new Promise((ok) => this.waiters.push(ok));
    return Promise.resolve({});
  },
  status() {
    this.calls.push("status");
    return Promise.resolve({ running: this.engineRunning });
  },
  resume() {
    this.calls.push("resume");
    if (this.resumeMode === "hang") return never();
    if (this.resumeMode === "deferred") return Promise.resolve({ deferred: true });
    this.playMode = "ok";
    return Promise.resolve({ rebuilt: ["session", "engine", "players"] });
  },
  setOwner({ native }) {
    this.calls.push("setOwner:" + native);
    return Promise.resolve({});
  },
  load() {
    return Promise.resolve({ duration: 1 });
  },
  play({ id, at }) {
    this.calls.push("play");
    this.lastAt = at;
    if (this.playMode === "hang") return never();
    if (this.playMode === "hung") return Promise.reject(Object.assign(new Error("native audio is not responding (setOwner)"), { code: "EHUNG" }));
    this.lastPlayId = id;
    return Promise.resolve({ duration: 1 });
  },
  pause: () => Promise.resolve({ time: 0 }),
  stop: () => Promise.resolve(),
  seek: () => Promise.resolve({}),
  setRate: () => Promise.resolve(),
  setVolume: () => Promise.resolve(),
};
const winListeners = {};
globalThis.window = {
  fvNative: { capture: { native: true } },
  Capacitor: { Plugins: { AgentAudio: fake } },
  addEventListener: (t, f) => (winListeners[t] ||= []).push(f),
};
// The shell's sceneDidBecomeActive: fvNative._emit("appActive").
const shellActive = () => (winListeners.fvnative || []).forEach((f) => f({ detail: { type: "appActive", reason: "app active" } }));

const logs = [];
const ne = await import("../native-engine.js");
ne.setNativeLog((ev, d) => logs.push({ ev, ...d }));
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const logged = (ev) => logs.filter((l) => l.ev === ev);

let passed = 0;
const tests = [];
const test = (n, f) => tests.push([n, f]);

test("setup: native audio starts in the foreground", async () => {
  assert.equal(ne.startNativeAudio(), true);
  await tick();
  assert.equal(fake.count("setOwner:true"), 1);
  await ne.nativeMic.acquire("vad");
  assert.equal(ne.nativeMic.running, true);
});

test("15:13-15:14 sequence: refused in the background, one start on return, mic back after audioResumed", async () => {
  // Background: the page hands audio to WebKit; the shell stops capture and refuses starts.
  setVisible(false);
  await tick();
  fake.fire("state", { type: "interrupted" });
  fake.fire("state", { type: "captureStopped", why: "background" });
  assert.equal(ne.nativeMic.running, false);
  const bgCalls = fake.count("captureStart");
  await assert.rejects(ne.nativeMic.acquire("vad"));
  await assert.rejects(ne.nativeMic.acquire("vad"));
  assert.equal(logged("native-capture-failed").length, 2);
  assert.equal(fake.count("captureStart"), bgCalls, "no native start while hidden");
  assert.match(ne.nativeMic.failed, /background/);
  // Return: the page is visible while the app is not active yet; the shell holds the start
  // until it is active (captureMode wait), then answers it.
  fake.captureMode = "wait";
  const before = fake.count("captureStart");
  const owners = fake.count("setOwner:true");
  setVisible(true);
  await tick(20);
  // Visible but not active yet: nothing native is touched (15:14, 15:48: the shell froze).
  assert.equal(fake.count("setOwner:true"), owners, "no owner switch before the app is active");
  assert.equal(fake.count("captureStart") - before, 0, "no start before the app is active");
  shellActive();
  await tick(5);
  assert.equal(fake.count("setOwner:true"), owners + 1);
  assert.equal(logged("native-app-active").length, 1);
  assert.equal(ne.nativeMic.failed, null, "a background refusal no longer counts once visible");
  assert.equal(fake.count("captureStart") - before, 1, "exactly one start on return");
  // A second foreground signal (Capacitor appStateChange, the shell's appActive) joins it.
  ne.nativeMic.foreground("app-active");
  ne.nativeMic.acquire("vad");
  assert.equal(fake.count("captureStart") - before, 1, "still one start");
  // App active: the shell resumes and answers the waiting start.
  fake.fire("state", { type: "audioResumed", reason: "scene active", rebuilt: ["session", "engine", "capture"], running: true, input: true, playing: 0 });
  fake.waiters.splice(0).forEach((ok) => ok({ sampleRate: 16000 }));
  await tick();
  assert.equal(ne.nativeMic.running, true);
  assert.equal(logged("native-audio-resumed").length, 1);
  assert.deepEqual(logged("native-audio-resumed")[0].rebuilt, ["session", "engine", "capture"]);
});

test("a start the shell never answers is dropped on the next foreground, and the next start is fresh", async () => {
  fake.fire("state", { type: "captureStopped", why: "background" });
  fake.captureMode = "hang";
  const before = fake.count("captureStart");
  const p = ne.nativeMic.acquire("vad");
  p.catch(() => {});
  await tick();
  assert.equal(fake.count("captureStart") - before, 1);
  clock += 3000; // 3 s: slow (a Bluetooth headset start takes about 4.2 s), not stuck
  fake.captureMode = "ok";
  ne.nativeMic.foreground("audio-resumed");
  assert.equal(logged("native-capture-unstuck").length, 0, "a slow start is not dropped");
  assert.equal(fake.count("captureStart") - before, 1, "and not started again");
  clock += 6000; // 9 s: stuck
  ne.nativeMic.foreground("audio-resumed");
  assert.equal(logged("native-capture-unstuck").length, 1);
  await tick();
  assert.equal(fake.count("captureStart") - before, 2, "replayed once with a fresh start");
  await tick();
  assert.equal(ne.nativeMic.running, true);
});

const made = [];
async function hybridPlay(src) {
  const a = ne.makeAudio();
  made.push(a);
  a.src = src;
  let ended = false;
  a.onended = () => (ended = true);
  const p = a.play();
  return { a, p, ended: () => ended };
}

test("play-stalled: kick asks the shell to resume and re-issues the clip natively", async () => {
  clock += 20000; // no page rebuild lately
  fake.playMode = "hang";
  const { a, p } = await hybridPlay("blob:one");
  let started = false;
  p.then(() => (started = true));
  await tick(5);
  assert.equal(started, false, "play() is hanging");
  const r = await ne.kickNativeAudio("play-stalled");
  assert.equal(r, "resumed");
  await tick(5);
  assert.equal(started, true, "the original play() resolves from the re-issue");
  assert.equal(fake.count("resume"), 1);
  // The re-issued clip ends natively: the queue sees ended.
  let ended = false;
  a.onended = () => (ended = true);
  fake.fire("player", { id: fake.lastPlayId, type: "ended" });
  assert.equal(ended, true);
});

test("play-stalled with a shell that does not answer: WebKit fallback plays the clip", async () => {
  fake.playMode = "hang";
  fake.resumeMode = "hang";
  const { p } = await hybridPlay("blob:two");
  let started = false;
  p.then(() => (started = true));
  await tick(5);
  const n = webkitPlays.length;
  clock += 20000;
  const r = await ne.kickNativeAudio("play-stalled");
  assert.equal(r, "fallback");
  await tick(5);
  assert.equal(started, true);
  assert.equal(webkitPlays.length, n + 1);
  assert.equal(webkitPlays.at(-1), "blob:two");
  assert.equal(logged("native-audio-fallback").at(-1).on, true);
  // The next clip goes straight to WebKit while the fallback holds.
  const plays = fake.count("play");
  const b = await hybridPlay("blob:three");
  await b.p;
  assert.equal(fake.count("play"), plays);
  assert.equal(webkitPlays.at(-1), "blob:three");
  ne.nativeFallback(false, "test reset");
  fake.resumeMode = "ok";
});

test("deferred resume (app not active yet) does not re-issue", async () => {
  fake.playMode = "hang";
  fake.resumeMode = "deferred";
  const { p } = await hybridPlay("blob:four");
  p.catch(() => {});
  await tick(5);
  const plays = fake.count("play");
  clock += 20000;
  assert.equal(await ne.kickNativeAudio("play-stalled"), "deferred");
  assert.equal(fake.count("play"), plays);
  fake.resumeMode = "ok";
  clock += 20000;
  assert.equal(await ne.kickNativeAudio("play-stalled"), "resumed");
  await p;
});

test("hung shell: slow, not failed; a play it refuses (EHUNG) goes to WebKit; unhung clears the fallback", async () => {
  fake.playMode = "hung";
  const { p } = await hybridPlay("blob:five");
  await p;
  assert.equal(webkitPlays.at(-1), "blob:five");
  ne.nativeFallback(false, "test reset");
  const running = ne.nativeMic.running;
  fake.fire("state", { type: "hung", op: "captureStart", ms: 4000 });
  assert.equal(logged("native-audio-hung").length, 1);
  // 2026-11-10: a 4.2 s Bluetooth start reported hung at 4 s set the mic failed and moved
  // playback to WebKit, which switched the session and made the shell rebuild again.
  assert.equal(ne.nativeMic.failed, null, "hung is not failed");
  assert.equal(ne.nativeMic.running, running, "hung does not stop the mic");
  assert.notEqual(logged("native-audio-fallback").at(-1)?.on, true, "no WebKit playback on hung alone");
  assert.equal(ne.nativeMic.rebuildVerdict(), "starting", "no rebuild while a native op is slow");
  const plays = fake.count("play");
  const b = await hybridPlay("blob:six"); // the shell refuses it while hung
  await b.p;
  assert.equal(webkitPlays.at(-1), "blob:six");
  assert.equal(fake.count("play"), plays + 1);
  fake.fire("state", { type: "unhung", op: "captureStart", ms: 9000 });
  assert.equal(logged("native-audio-fallback").at(-1).on, false);
  assert.equal(ne.nativeMic.hung, null);
  fake.playMode = "ok";
  const c = await hybridPlay("blob:seven");
  await c.p;
  assert.equal(fake.count("play"), plays + 2, "native again after unhung");
});

// ---------- the rebuild funnel (2026-11-10) ----------
const frame = (v = 0.1) => {
  // one 512-sample frame of Int16 PCM, base64 (v = 0: digital silence)
  const b = new Uint8Array(1024);
  const n = Math.round(v * 32767);
  for (let i = 0; i < 512; i++) {
    b[2 * i] = n & 0xff;
    b[2 * i + 1] = (n >> 8) & 0xff;
  }
  return Buffer.from(b).toString("base64");
};
let seq = 1e6;
const sendFrames = (v) => fake.fire("frames", { pcm: frame(v), seq: ++seq, t: Date.now() });

test("funnel: raw frames flowing means alive, whatever the detector says: no rebuild", async () => {
  clock += 60000;
  await ne.nativeMic.acquire("vad");
  sendFrames(0.1);
  const n = fake.count("restart");
  assert.equal(await ne.nativeMic.restart("no-frames"), "alive");
  assert.equal(fake.count("restart"), n);
});

test("funnel: two rebuild requests in a row produce one rebuild; a third right after is spaced", async () => {
  clock += 60000; // no frames for a minute: dead
  fake.restartMode = "wait";
  const n = fake.count("restart");
  const a = ne.nativeMic.restart("no-frames");
  const b = ne.nativeMic.restart("tap");
  await tick(5);
  assert.equal(fake.count("restart") - n, 1, "one rebuild in flight");
  fake.waiters.splice(0).forEach((ok) => ok({}));
  assert.equal(await a, "rebuild");
  assert.equal(await b, "join");
  fake.restartMode = "ok";
  clock += 11000; // dead again (no frames since), but a rebuild ran 11 s ago
  assert.equal(await ne.nativeMic.restart("auto"), "spaced");
  assert.equal(fake.count("restart") - n, 1);
  clock += 5000;
  assert.equal(await ne.nativeMic.restart("auto"), "rebuild", "after the spacing, a dead engine is rebuilt");
  assert.equal(fake.count("restart") - n, 2);
});

test("funnel: a tap during a start does not restart (a 4.2 s Bluetooth start is slow, not dead)", async () => {
  clock += 60000;
  fake.fire("state", { type: "captureStopped", why: "test" });
  fake.captureMode = "wait";
  const n = fake.count("restart");
  const starts = fake.count("captureStart");
  const p = ne.nativeMic.acquire("vad");
  await tick();
  assert.equal(fake.count("captureStart") - starts, 1);
  clock += 4200;
  assert.equal(ne.nativeMic.rebuildVerdict(), "starting");
  assert.equal(await ne.nativeMic.restart("tap"), "starting");
  ne.nativeMic.acquire("vad"); // a second tap joins the start
  assert.equal(fake.count("captureStart") - starts, 1, "no second start");
  assert.equal(fake.count("restart"), n, "no rebuild");
  fake.waiters.splice(0).forEach((ok) => ok({ sampleRate: 16000 }));
  await p;
  fake.captureMode = "ok";
  // The start just finished: frames get 10 s before the engine counts as dead.
  clock += 5000;
  assert.equal(ne.nativeMic.rebuildVerdict(), "alive");
});

test("funnel: a mic that is not capturing at all gets a start, not a rebuild", async () => {
  clock += 60000;
  fake.fire("state", { type: "captureStopped", why: "test" });
  const n = fake.count("restart");
  const starts = fake.count("captureStart");
  assert.equal(ne.nativeMic.rebuildVerdict(), "start");
  assert.equal(await ne.nativeMic.restart("no-frames"), "start");
  assert.equal(fake.count("restart"), n, "no rebuild");
  assert.equal(fake.count("captureStart") - starts, 1, "one start");
  assert.equal(ne.nativeMic.running, true);
});

test("funnel: frames that stay all zero for 10 s with nothing playing count as deaf", async () => {
  clock += 60000;
  made.forEach((a) => a.pause()); // echo cancellation zeroes the mic while we play: not deaf
  sendFrames(0.1);
  clock += 3000;
  sendFrames(0);
  assert.equal(ne.nativeMic.rebuildVerdict(), "alive");
  clock += 8000;
  sendFrames(0);
  assert.equal(ne.nativeMic.rebuildVerdict(), "rebuild");
});

test("funnel: the shell rebuilding by itself counts for the spacing", async () => {
  clock += 60000;
  fake.fire("state", { type: "engineRestarted", why: "config change", restarts: 9 });
  clock += 11000; // no frames since: dead, but the shell rebuilt 11 s ago
  assert.equal(ne.nativeMic.rebuildVerdict(), "spaced");
});

test("funnel: a playback kick with the engine running re-issues the clip and does not rebuild", async () => {
  clock += 60000;
  fake.engineRunning = true;
  fake.playMode = "hang";
  const { p } = await hybridPlay("blob:eight");
  let started = false;
  p.then(() => (started = true));
  await tick(5);
  const resumes = fake.count("resume");
  fake.playMode = "ok";
  assert.equal(await ne.kickNativeAudio("play-stalled"), "reissued");
  await tick(5);
  assert.equal(started, true);
  assert.equal(fake.count("resume"), resumes, "no resume (a forced rebuild) while the engine runs");
  fake.engineRunning = false;
});

test("funnel: a playback kick right after a mic rebuild waits (one funnel for both)", async () => {
  clock += 60000;
  assert.equal(await ne.nativeMic.restart("no-frames"), "rebuild");
  fake.playMode = "hang";
  const { p } = await hybridPlay("blob:nine");
  p.catch(() => {});
  await tick(5);
  const resumes = fake.count("resume");
  assert.equal(await ne.kickNativeAudio("play-stalled"), "spaced");
  assert.equal(fake.count("resume"), resumes);
  fake.playMode = "ok";
});

// 2026-11-10 23:31:50: a resume failed ("no microphone input available") while a clip
// played. The shell drops the engine before scheduling playing slots and sends no "ended":
// the clip said playing, nothing sounded, and the pill pulsed "speaking" until Casey tapped
// stop. HybridAudio.audible is what SpeechQueue.audible (the pill) reads.
test("a clip on a native engine that is down is not audible; back when an engine runs", async () => {
  clock += 60000;
  fake.playMode = "ok";
  fake.resumeMode = "ok";
  const { a, p } = await hybridPlay("blob:down");
  await p;
  assert.equal(a.paused, false);
  assert.equal(a.audible, true, "playing natively on a running engine");
  fake.fire("state", { type: "audioResumeFailed", reason: "app active", rebuilt: ["session", "engine", "capture", "players"], running: false, input: false, playing: 1, error: "no microphone input available" });
  assert.equal(a.paused, false, "the element still says playing (no ended came)");
  assert.equal(a.audible, false, "but it cannot be sounding");
  fake.fire("state", { type: "engineRestarted", why: "configuration change", restarts: 55, input: true });
  assert.equal(a.audible, true, "an engine runs again: the slot is scheduled again");
  fake.fire("state", { type: "interrupted" });
  assert.equal(a.audible, false, "an interruption stops the engine");
  fake.fire("state", { type: "audioResumed", reason: "interruption ended", rebuilt: ["session", "engine", "players"], running: true, input: false, playing: 1 });
  assert.equal(a.audible, true);
  fake.fire("state", { type: "interrupted" });
  fake.fire("player", { id: fake.lastPlayId, type: "started", duration: 1, deferred: false });
  assert.equal(a.audible, true, "a clip scheduled on a running engine clears it");
  fake.fire("player", { id: fake.lastPlayId, type: "ended" });
  assert.equal(a.audible, false, "ended");
  const b = await hybridPlay("blob:paused");
  await b.p;
  b.a.pause();
  assert.equal(b.a.audible, false, "paused");
});

test("a paused clip set back to 0 (the Maps pause's sentence rewind) resumes from its start, native and WebKit", async () => {
  clock += 60000;
  fake.playMode = "ok";
  fake.resumeMode = "ok";
  const { a, p } = await hybridPlay("blob:rewind-native");
  await p;
  clock += 2500; // 2.5 s into the sentence
  a.pause();
  a.currentTime = 0;
  await a.play();
  assert.equal(fake.lastAt, 0, "native: played again from 0");
  a.pause();
  ne.nativeFallback(true, "test");
  const b = await hybridPlay("blob:rewind-webkit");
  await b.p;
  b.a._el.currentTime = 2.5; // the element moved on while it played
  b.a.pause();
  b.a.currentTime = 0;
  await b.a.play();
  assert.equal(webkitPlays.at(-1), "blob:rewind-webkit");
  assert.equal(b.a._el.currentTime, 0, "WebKit: the element went back to 0 too");
  b.a.pause();
  ne.nativeFallback(false, "test reset");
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
