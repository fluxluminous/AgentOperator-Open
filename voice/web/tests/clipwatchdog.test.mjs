// Run: node web/tests/clipwatchdog.test.mjs
// The iPhone app's player (native-engine.js HybridAudio), 2026-11-12: a silent unlock clip is
// never played natively (never speech, never the floor, never "playing" in the shell), and a
// native clip stuck in the shell (render beats with frames not moving, or no end long after its
// length) is stopped, played once more if it never sounded, else settled. The shell bug it
// covers: a player's first clip that restarts the paused engine gets no node, renders 0 frames
// and never ends, and the silent-mic guard then never starts mic recovery (7th build).
import assert from "node:assert/strict";

globalThis.performance ||= { now: () => Date.now() };
globalThis.document = { visibilityState: "visible", addEventListener: () => {} };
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const calls = [];
let listener = null;
// What the fake shell does with each play, in order ("end" once they run out):
//  end: started, ended 50 ms later; frozen: started, beats every 100 ms with frames 0 and the
//  engine running, never ends; mute: started, nothing more; noend: beats with frames moving for
//  300 ms, then nothing; held: the headset rule holds it; deferred: started deferred, nothing more.
let script = [];
const beats = new Map(); // id -> interval
const fake = {
  addListener(name, fn) {
    if (name === "player") listener = fn;
  },
  load: () => Promise.resolve({ duration: 0.05 }),
  play(o) {
    calls.push(["play", o]);
    const how = script.shift() || "end";
    const send = (e) => listener?.({ id: o.id, ...e });
    setTimeout(() => {
      if (how === "held") return send({ type: "held", reason: "headset" });
      send({ type: "started", duration: 0.05, deferred: how === "deferred" });
      if (how === "end") setTimeout(() => send({ type: "ended" }), 50);
      if (how === "frozen") beats.set(o.id, setInterval(() => send({ type: "rendering", frames: 0, running: true }), 100));
      if (how === "stall") {
        let f = 0;
        beats.set(o.id, setInterval(() => send({ type: "rendering", frames: (f = Math.min(f + 400, 800)), running: true }), 100));
      }
      if (how === "noend") {
        let f = 0;
        const t = setInterval(() => send({ type: "rendering", frames: (f += 400), running: true }), 100);
        setTimeout(() => clearInterval(t), 300);
      }
    }, 0);
    return Promise.resolve({ duration: 0.05, ...(how === "held" ? { held: true } : {}) });
  },
  stop(o) {
    calls.push(["stop", o]);
    clearInterval(beats.get(o.id));
    return Promise.resolve();
  },
  pause(o) {
    calls.push(["pause", o]);
    clearInterval(beats.get(o.id));
    return Promise.resolve({ time: 0 });
  },
};
globalThis.window = {
  fvNative: { capture: { native: true, version: 3, background: true, core: true } },
  Capacitor: { Plugins: { AgentAudio: fake } },
  addEventListener: () => {},
};

const ne = await import("../native-engine.js");
const logs = [];
ne.setNativeLog((ev, d) => logs.push({ ev, ...d }));
ne.setClipWatchdog({ firstMs: 200, marginMs: 150, deferredMs: 600 });
let passed = 0;
const test = async (n, f) => {
  calls.length = 0;
  logs.length = 0;
  script = [];
  await f();
  for (const t of beats.values()) clearInterval(t);
  passed++;
  console.log("ok", n);
};
const events = (a) => {
  const seen = [];
  for (const t of ["ended", "error"]) a.addEventListener(t, () => seen.push(t));
  return seen;
};
const plays = () => calls.filter((c) => c[0] === "play").length;
const fired = () => logs.filter((l) => l.ev === "player-watchdog");

await test("an unlock clip is never played natively: no play, no grant, settled at once", async () => {
  const a = new ne.HybridAudio();
  a.speechGrant = () => 7; // the speech queue's player
  a.src = "blob:unlock";
  a.unlockClip = true;
  await a.play();
  assert.equal(plays(), 0, "nothing sent to the shell");
  assert.equal(a.paused, true);
  assert.equal(a.ended, true);
  assert.equal(a.audible, false);
});

await test("a new src clears the unlock mark: the next real clip plays natively with its grant", async () => {
  const a = new ne.HybridAudio();
  a.speechGrant = () => 7;
  a.src = "blob:unlock";
  a.unlockClip = true;
  await a.play();
  a.src = "blob:speech";
  assert.equal(a.unlockClip, false);
  await a.play();
  const p = calls.find((c) => c[0] === "play");
  assert.ok(p, "played natively");
  assert.equal(p[1].speech, true);
  assert.equal(p[1].grant, 7);
  await sleep(150);
  assert.equal(a.ended, true);
});

await test("a clip that ends normally: the watchdog never fires", async () => {
  const a = new ne.HybridAudio();
  const seen = events(a);
  a.src = "blob:ok";
  await a.play();
  await sleep(700);
  assert.deepEqual(seen, ["ended"]);
  assert.equal(fired().length, 0);
  assert.equal(calls.filter((c) => c[0] === "stop").length, 0);
});

await test("frozen at 0 frames (beats, engine running): stopped, played once more, then ends", async () => {
  script = ["frozen", "end"];
  const a = new ne.HybridAudio();
  const seen = events(a);
  a.src = "blob:frozen";
  await a.play();
  await sleep(1000);
  assert.equal(a.paused, false, "not before 1.5 s without movement");
  await sleep(1800); // looked at about 2.2 s after the start
  assert.equal(fired().length, 1);
  assert.equal(fired()[0].frozen, true);
  assert.equal(fired()[0].retry, true);
  assert.ok(calls.some((c) => c[0] === "stop" && c[1].id === a._id), "the shell's slot is stopped");
  assert.equal(plays(), 2, "played once more");
  assert.deepEqual(seen, ["ended"], "the second play sounded and ended");
});

await test("frozen while the page is hidden: left to keep-silent (no fast stop)", async () => {
  script = ["frozen"];
  const a = new ne.HybridAudio();
  const seen = events(a);
  a.src = "blob:hiddenfrozen";
  document.visibilityState = "hidden";
  ne.setClipWatchdog({ deferredMs: 5000 }); // the long wait out of the way: only the fast path is tested
  await a.play();
  await sleep(2600);
  assert.deepEqual(seen, []);
  assert.equal(fired().length, 0);
  a.pause();
  document.visibilityState = "visible";
  ne.setClipWatchdog({ deferredMs: 600 });
});

await test("frozen twice: settled as an error (a reply's sentence stays unheard)", async () => {
  script = ["frozen", "frozen"];
  const a = new ne.HybridAudio();
  const seen = events(a);
  a.src = "blob:frozen2";
  await a.play();
  await sleep(5200);
  assert.equal(plays(), 2, "one retry only");
  assert.deepEqual(seen, ["error"]);
  assert.equal(a.paused, true);
  assert.equal(fired().length, 2);
});

await test("sounded, then still with beats (a muted kept clip): left to the page, settled only after the long wait", async () => {
  script = ["stall"];
  const a = new ne.HybridAudio();
  const seen = events(a);
  a.src = "blob:stall";
  await a.play();
  await sleep(1800);
  assert.deepEqual(seen, [], "not the fast path: the page's keep-silent hands it over first");
  assert.equal(fired().length, 0);
  await sleep(1000); // its length, the margin and the longer wait (600 ms here)
  assert.deepEqual(seen, ["ended"]);
  assert.equal(plays(), 1, "no retry: it sounded");
});

await test("no beats and no end (a shell without beats): length plus the margin, then retried", async () => {
  script = ["mute", "end"];
  const a = new ne.HybridAudio();
  const seen = events(a);
  a.src = "blob:mute";
  await a.play();
  await sleep(120);
  assert.equal(fired().length, 0, "not before its length plus the margin");
  await sleep(400);
  assert.equal(fired().length, 1);
  assert.equal(fired()[0].frozen, false);
  await sleep(150);
  assert.deepEqual(seen, ["ended"]);
});

await test("it sounded, then nothing (beats stopped, no end): waits longer, then ended, no retry", async () => {
  script = ["noend"];
  const a = new ne.HybridAudio();
  const seen = events(a);
  a.src = "blob:noend";
  await a.play();
  await sleep(500);
  assert.deepEqual(seen, [], "the shell may still settle it");
  await sleep(2000); // its length, the margin and the longer wait, looked at every second
  assert.deepEqual(seen, ["ended"]);
  assert.equal(plays(), 1);
  assert.equal(fired()[0].rendered, true);
});

await test("a deferred start gets the longer wait; paused, held and looping clips have none", async () => {
  script = ["deferred"];
  const a = new ne.HybridAudio();
  a.src = "blob:deferred";
  await a.play();
  await sleep(500);
  assert.equal(fired().length, 0, "deferred: still waiting for its engine");
  await sleep(1200);
  assert.equal(fired().length, 1, "but not forever");

  const b = new ne.HybridAudio();
  script = ["frozen"];
  b.src = "blob:paused";
  await b.play();
  b.pause();
  const c = new ne.HybridAudio();
  script = ["held"];
  c.src = "blob:held";
  await c.play();
  const d = new ne.HybridAudio();
  d.loop = true;
  script = ["mute"];
  d.src = "blob:loop";
  await d.play();
  await sleep(2200);
  assert.equal(fired().filter((l) => [b._id, c._id, d._id].includes(l.id)).length, 0);
  assert.equal(d.paused, false);
  d.pause();
});

// 2026-12-16 (L-312): with a wired display the shell ran two pages and sent the "player" events
// to the other one; the page that played a reply saw no beat and failed it ("audio playback
// failed" at 19:16:22) while the shell played it. Both pages also named clips a1, a2...
await test("no beats reach this page but the shell says it plays: no failure, ended when it stops", async () => {
  script = ["mute"];
  let asks = 0;
  fake.position = () => Promise.resolve(++asks <= 2 ? { time: 0.02 * asks, playing: true } : { time: 0.05, playing: false });
  const a = new ne.HybridAudio();
  const seen = events(a);
  a.src = "blob:elsewhere";
  await a.play();
  await sleep(2600);
  delete fake.position;
  assert.equal(fired().length, 0, "never a watchdog failure");
  assert.equal(logs.filter((l) => l.ev === "player-beats-elsewhere").length, 1);
  assert.equal(plays(), 1, "never played twice");
  assert.deepEqual(seen, ["ended"]);
});

await test("no beats and the shell says it is not playing: retried as before", async () => {
  script = ["mute", "end"];
  fake.position = () => Promise.resolve({ time: 0, playing: false });
  const a = new ne.HybridAudio();
  const seen = events(a);
  a.src = "blob:mute2";
  await a.play();
  await sleep(700);
  delete fake.position;
  assert.equal(fired().length, 1);
  assert.equal(plays(), 2);
  assert.deepEqual(seen, ["ended"]);
});

await test("player ids carry a page tag, so two pages never share one", async () => {
  const a = new ne.HybridAudio();
  const b = new ne.HybridAudio();
  assert.match(a._id, /^a\d+-[a-z0-9]+$/);
  assert.notEqual(a._id, b._id);
});

console.log(`clipwatchdog: ${passed} passed`);
