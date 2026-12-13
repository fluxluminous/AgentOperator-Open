// Run: node web/tests/keepgate.test.mjs
// Kept clips never go up ahead of speech (keepgate.js, 2026-12-09). Casey, 7:04 AM: [the owner's words, omitted]
// : a 1.17 MB kept-clip upload held the first spoken clip's
// request for about 10 s on a slow link.
import assert from "node:assert/strict";
import { KeepGate, keepBusy, KEEP_DELAY_MS, KEEP_CAP_MS, KEEP_HARD_CAP_MS } from "../keepgate.js";

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

/** A fake clock: timers run only when the test moves time on. */
function clock() {
  let t = 0;
  let timers = [];
  const c = {
    now: () => t,
    setTimer: (f, ms) => {
      const h = { at: t + ms, f };
      timers.push(h);
      return h;
    },
    clearTimer: (h) => (timers = timers.filter((x) => x !== h)),
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const h = timers[0];
        if (!h || h.at > end) break;
        timers.shift();
        t = h.at;
        h.f();
        await flush();
      }
      t = end;
      await flush();
    },
  };
  return c;
}
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

/** A gate with a fake clock, a settable speech state, and uploads the test finishes by hand. */
function rig() {
  const c = clock();
  const S = { why: null, sounding: false };
  const logs = [];
  const sent = [];
  const gate = new KeepGate({ busy: () => S.why, sounding: () => S.sounding, log: (ev, d) => logs.push({ ev, ...d }), now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer });
  const upload = (uid) => () => new Promise((ok) => sent.push({ uid, at: c.now(), ok }));
  return { c, S, logs, sent, gate, upload };
}

await test("keepBusy: why a kept clip waits", () => {
  assert.equal(keepBusy({}), null); // idle
  assert.equal(keepBusy({ awaiting: true }), "reply-due"); // the reply is due, nothing in the queue
  assert.equal(keepBusy({ awaiting: true, active: true }), "audio-fetch"); // its first clip is being fetched
  assert.equal(keepBusy({ active: true }), "audio-fetch");
  assert.equal(keepBusy({ awaiting: true, active: true, audible: true }), null); // it sounds: go
  assert.equal(keepBusy({ active: true, paused: true }), null); // paused by him: nothing asked of the link
  assert.equal(keepBusy({ sending: true }), "sending");
  assert.equal(keepBusy({ sending: true, active: true, audible: true }), "sending");
});

await test("idle: goes after the usual short delay, nothing logged", async () => {
  const { c, logs, sent, gate, upload } = rig();
  gate.add("a", upload("a"));
  await c.advance(KEEP_DELAY_MS - 1);
  assert.equal(sent.length, 0);
  await c.advance(1);
  assert.deepEqual(sent.map((x) => x.uid), ["a"]);
  assert.equal(logs.length, 0);
});

await test("an upload asked for while a reply is awaited is held, and goes when its first audio sounds", async () => {
  const { c, S, logs, sent, gate, upload } = rig();
  S.why = "reply-due";
  gate.add("a", upload("a"));
  await c.advance(KEEP_DELAY_MS + 9000);
  assert.equal(sent.length, 0);
  assert.equal(logs.filter((l) => l.ev === "stt-keep-held").length, 1);
  assert.deepEqual({ uid: logs[0].uid, why: logs[0].why }, { uid: "a", why: "reply-due" });
  S.why = "audio-fetch"; // the first clip is being fetched: still held, one line for the new reason
  await c.advance(3000);
  assert.equal(sent.length, 0);
  assert.deepEqual(logs.filter((l) => l.ev === "stt-keep-held").map((l) => l.why), ["reply-due", "audio-fetch"]);
  S.why = null; // it sounds
  S.sounding = true;
  gate.nudge(); // app.js onPlay
  await flush();
  assert.deepEqual(sent.map((x) => x.uid), ["a"]);
  const rel = logs.find((l) => l.ev === "stt-keep-released");
  assert.equal(rel.why, "speaking");
  assert.equal(rel.waitedMs, 12000);
  assert.equal(rel.heldFor, "audio-fetch");
});

await test("held, then released when the phone goes idle (no audio at all: a muted reply)", async () => {
  const { c, S, logs, sent, gate, upload } = rig();
  S.why = "reply-due";
  gate.add("a", upload("a"));
  await c.advance(20000);
  assert.equal(sent.length, 0);
  S.why = null;
  await c.advance(1000); // the next look
  assert.deepEqual(sent.map((x) => x.uid), ["a"]);
  assert.equal(logs.find((l) => l.ev === "stt-keep-released").why, "idle");
});

await test("the cap: a reply still due after 2 minutes no longer holds it", async () => {
  const { c, S, logs, sent, gate, upload } = rig();
  S.why = "reply-due";
  gate.add("a", upload("a"));
  await c.advance(KEEP_DELAY_MS + KEEP_CAP_MS - 1000);
  assert.equal(sent.length, 0);
  await c.advance(1000);
  assert.deepEqual(sent.map((x) => x.uid), ["a"]);
  const rel = logs.find((l) => l.ev === "stt-keep-released");
  assert.equal(rel.why, "cap");
  assert.equal(rel.still, "reply-due");
});

await test("the cap never sends while a clip is being fetched; the hard cap does", async () => {
  const { c, S, logs, sent, gate, upload } = rig();
  S.why = "audio-fetch";
  gate.add("a", upload("a"));
  await c.advance(KEEP_DELAY_MS + KEEP_CAP_MS + 5000);
  assert.equal(sent.length, 0);
  await c.advance(KEEP_HARD_CAP_MS - KEEP_CAP_MS);
  assert.deepEqual(sent.map((x) => x.uid), ["a"]);
  assert.equal(logs.find((l) => l.ev === "stt-keep-released").why, "hard-cap");
});

await test("several: oldest first, one at a time, and none starts while speech is awaited", async () => {
  const { c, S, sent, gate, upload } = rig();
  S.why = "reply-due";
  const done = [gate.add("a", upload("a")), gate.add("b", upload("b")), gate.add("c", upload("c"))];
  await c.advance(5000);
  assert.equal(sent.length, 0);
  S.why = null;
  await c.advance(1000);
  assert.deepEqual(sent.map((x) => x.uid), ["a"]); // one at a time
  assert.ok(gate.inFlightMs() >= 0 && gate.sending);
  S.why = "audio-fetch"; // a new reply's first audio is being fetched while "a" is still going
  sent[0].ok(); // "a" ends: "b" must not start ahead of speech
  await flush();
  await c.advance(3000);
  assert.deepEqual(sent.map((x) => x.uid), ["a"]);
  S.why = null;
  await c.advance(1000);
  assert.deepEqual(sent.map((x) => x.uid), ["a", "b"]);
  sent[1].ok();
  await flush();
  assert.deepEqual(sent.map((x) => x.uid), ["a", "b", "c"]);
  sent[2].ok();
  await flush();
  await Promise.all(done); // each add() resolves once its upload is over
  assert.equal(gate.size, 0);
  assert.equal(gate.inFlightMs(), 0);
});

await test("a failed upload does not stop the next", async () => {
  const { c, sent, gate } = rig();
  gate.add("a", () => Promise.reject(new Error("offline")));
  gate.add("b", () => new Promise((ok) => sent.push({ uid: "b", ok })));
  await c.advance(KEEP_DELAY_MS);
  assert.deepEqual(sent.map((x) => x.uid), ["b"]);
});

await test("phonestt keepPhoneClip goes through the gate: held while the app says a reply is due", async () => {
  const { api } = await import("../api.js");
  const { initPhoneStt, keepPhoneClip, keepGate } = await import("../phonestt.js");
  const calls = [];
  const keep = api.sttDebug;
  api.sttDebug = async (uid, wav) => calls.push({ uid, wav: Boolean(wav) });
  let why = "reply-due";
  const logs = [];
  initPhoneStt({ log: (ev, d) => logs.push({ ev, ...d }), keepBusy: () => why, keepSounding: () => true });
  try {
    keepPhoneClip("u-held", new Blob(["x"]), { text: "hello there", engine: "parakeet", ms: 100, clipSec: 2 });
    await new Promise((r) => setTimeout(r, KEEP_DELAY_MS + 300));
    assert.equal(calls.length, 0);
    assert.ok(logs.some((l) => l.ev === "stt-keep-held" && l.uid === "u-held" && l.why === "reply-due"));
    why = null;
    keepGate.nudge();
    await flush();
    assert.deepEqual(calls, [{ uid: "u-held", wav: true }]);
    assert.ok(logs.some((l) => l.ev === "stt-keep-released" && l.uid === "u-held" && l.why === "speaking"));
  } finally {
    api.sttDebug = keep;
  }
});

console.log(`${passed} passed`);
process.exit(0); // phonestt's kept-clip cleanup timer (60 s) would hold node open
