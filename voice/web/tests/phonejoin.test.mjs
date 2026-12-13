// Run: node voice/web/tests/phonejoin.test.mjs
// The budget's second ask joins a first ask still on the phone (phonetts.js firstAsks, 2026-12-12).
// Dec 12, 2:20 to 2:50 AM: audio.js CLIP_BUDGET asked again at 8 s for a sentence the phone was
// still making; the phone's engine makes one sentence at a time, so the second ask queued behind
// the first, made the same sentence again and hit the 12 s cap ("phone speech timed out") after
// the sentence had played or was about to. Now: one synthesis, one fallback to the Mac at the
// cap, never a second play. Times are scaled down (the cap is shortened for the test only).
import assert from "node:assert/strict";
import { SpeechQueue } from "../audio.js";

const store = new Map([["fleetvoice.ttsMode", '"phone"']]);
globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };

// A fake shell whose engine makes one sentence at a time, each taking shell.ms.
const shell = { ms: 50, made: [] };
let busyUntil = 0;
globalThis.window = {
  fvNative: { tts: { version: 1 } },
  Capacitor: { Plugins: { AgentTTS: {
    addListener: () => {},
    status: async () => ({ engine: { state: "ready", progress: 1 } }),
    configure: async () => ({}),
    prepare: async () => ({ engine: { state: "ready", progress: 1 } }),
    voices: async () => ({}),
    unload: async () => ({}),
    synthesize: (o) => {
      const start = Math.max(Date.now(), busyUntil);
      busyUntil = start + shell.ms;
      return new Promise((res) => setTimeout(() => (shell.made.push(o.text), res({ wav: btoa("RIFF" + o.text), ms: shell.ms })), busyUntil - Date.now()));
    },
  } } },
};
const { phoneOrMac, initPhoneTts, _setPhoneTimeout, _setFresh } = await import("../phonetts.js");

const logs = [];
_setFresh(false);
initPhoneTts({ log: (ev, d) => logs.push({ ev, ...d }), flash: () => {}, voices: () => ["af_heart"] });
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
await tick(20);

let passed = 0;
async function test(name, fn) {
  shell.made.length = 0;
  logs.length = 0;
  busyUntil = 0;
  _setPhoneTimeout(null);
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}
const O = { voice: "af_heart", speed: 1 };
const failed = () => logs.filter((l) => l.ev === "tts-local-failed");
const joined = () => logs.filter((l) => l.ev === "tts-local-joined");

await test("a second ask while the first is on the phone reuses it: one synthesis, the same clip", async () => {
  shell.ms = 120;
  let mac = 0;
  const first = phoneOrMac("A long sentence.", O, async () => (mac++, "MAC"));
  await tick(30);
  const second = phoneOrMac("A long sentence.", O, async () => (mac++, "MAC"), { again: true });
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a, b, "the same Blob, not a second one");
  assert.equal(a.type, "audio/wav");
  assert.deepEqual(shell.made, ["A long sentence."], "the engine made it once");
  assert.equal(mac, 0);
  assert.equal(joined().length, 1);
  assert.equal(failed().length, 0, "no false 'phone speech timed out'");
});

await test("the first ask passes the cap: the Mac is asked exactly once, both asks get its clip", async () => {
  shell.ms = 400;
  _setPhoneTimeout(150);
  let mac = 0;
  const macClip = async () => (mac++, await tick(20), "MAC");
  const first = phoneOrMac("Slow on the phone.", O, macClip);
  await tick(60);
  const second = phoneOrMac("Slow on the phone.", O, macClip, { again: true });
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a, "MAC");
  assert.equal(b, "MAC");
  assert.equal(mac, 1, "one fallback to the Mac");
  assert.equal(failed().length, 1, "one timeout logged (the first ask's), not two");
  await tick(450); // the engine finishes the first synthesis; no second one was queued
  assert.deepEqual(shell.made, ["Slow on the phone."]);
});

await test("a first ask stopped by its own caller: the second ask goes on by itself", async () => {
  shell.ms = 400;
  _setPhoneTimeout(150);
  let mac = 0;
  const aborted = () => Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
  const first = phoneOrMac("Cut first ask.", O, aborted);
  first.catch(() => {});
  await tick(60);
  const second = phoneOrMac("Cut first ask.", O, async () => (mac++, "MAC"), { again: true });
  await assert.rejects(first, { name: "AbortError" });
  assert.equal(await second, "MAC");
  assert.equal(mac, 1);
  await tick(450);
});

await test("no join without again, none once the first ask is over, none for another clip", async () => {
  shell.ms = 30;
  const one = await phoneOrMac("Done already.", O, async () => "MAC");
  const two = await phoneOrMac("Done already.", O, async () => "MAC", { again: true });
  assert.notEqual(one, two, "the first had settled: a fresh ask");
  const x = phoneOrMac("Same words.", O, async () => "MAC");
  const y = phoneOrMac("Same words.", { voice: "af_heart", speed: 1.5 }, async () => "MAC", { again: true });
  await Promise.all([x, y]);
  assert.equal(joined().length, 0);
  assert.equal(shell.made.length, 4);
});

await test("on the Mac (his setting): a second ask goes to the Mac as before (the bridge joins it)", async () => {
  store.set("fleetvoice.ttsMode", '"mac"');
  let mac = 0;
  const slowMac = async () => (mac++, await tick(80), "MAC");
  const a = phoneOrMac("Mac sentence.", O, slowMac);
  await tick(20);
  const b = phoneOrMac("Mac sentence.", O, slowMac, { again: true });
  await Promise.all([a, b]);
  assert.equal(mac, 2);
  assert.equal(joined().length, 0);
  assert.equal(shell.made.length, 0);
  store.set("fleetvoice.ttsMode", '"phone"');
});

class FakeAudio {
  static all = [];
  constructor() { FakeAudio.all.push(this); this.src = ""; }
  play() { this.playing = true; return Promise.resolve(); }
  pause() { this.playing = false; }
  removeAttribute() {}
  load() {}
  end() { this.playing = false; this.onended?.(); }
}

await test("through the queue's budget: a slow phone sentence is asked again, made once and played once", async () => {
  shell.ms = 250;
  let mac = 0;
  const played = [];
  const slow = [];
  const q = new SpeechQueue({
    budget: { slowMs: 40, retryMs: 100, skipMs: 2000 },
    tickMs: 5,
    createAudio: () => new FakeAudio(),
    fetchAudio: (text, opts, signal, how) => phoneOrMac(text, opts, async () => (mac++, "MAC"), { again: Boolean(how?.again) }),
    onSlow: (item, stage) => slow.push(stage),
    onPlay: (item) => {
      played.push(item.text);
      setTimeout(() => FakeAudio.all.at(-1).end(), 5);
    },
  });
  q.enqueue("Long reply sentence.", O);
  q.enqueue("Next one.", O);
  const t0 = Date.now();
  while (q.isActive && Date.now() - t0 < 5000) await tick(5);
  assert.deepEqual(played, ["Long reply sentence.", "Next one."], "each sentence once, in order");
  assert.ok(slow.includes("retry"), "the budget did ask again");
  assert.ok(joined().length >= 1, "the second ask joined (the next sentence, waiting behind it, may join too)");
  assert.deepEqual(shell.made, ["Long reply sentence.", "Next one."], "each made once on the phone");
  assert.equal(mac, 0);
  assert.equal(failed().length, 0);
});

console.log(`\n${passed} passed`);
