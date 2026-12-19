// Run: node voice/web/tests/phonecancel.test.mjs
// Phone sentences nobody waits for are stopped (phonetts.js stoppableClip, phonecancel.js; 2026-12-12,
// S-061). Dec 12 around 2:48 AM, Lightning round: the phone's engine kept making prefetches of stops
// he had moved past, a reply his jump had cut, and sentences past the 12 s cap that the Mac made
// instead, so the sentence he waited for came late. A shell with cancel (fvNative.tts.cancel) stops
// them; an older shell is asked exactly as before. Times are scaled down (the cap is shortened).
import assert from "node:assert/strict";
import { clipWanted, unwantedClips } from "../phonecancel.js";

const store = new Map([["fleetvoice.ttsMode", '"phone"']]);
globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };

// A fake shell: each sentence takes shell.ms; cancel({id}) stops one in flight (ECANCELLED).
const shell = { ms: 50, made: [], args: [], cancels: [], jobs: new Map() };
const tts = { version: 1, cancel: true };
const P = {
  addListener: () => {},
  status: async () => ({ engine: { state: "ready", progress: 1 } }),
  configure: async () => ({}),
  prepare: async () => ({ engine: { state: "ready", progress: 1 } }),
  voices: async () => ({}),
  unload: async () => ({}),
  synthesize: (o) => {
    shell.args.push(o);
    return new Promise((res, rej) => {
      const t = setTimeout(() => {
        shell.jobs.delete(o.id);
        shell.made.push(o.text);
        res({ wav: btoa("RIFF" + o.text), ms: shell.ms });
      }, shell.ms);
      if (o.id) shell.jobs.set(o.id, { t, rej });
    });
  },
  cancel: async ({ id }) => {
    shell.cancels.push(id);
    const j = shell.jobs.get(id);
    if (!j) return { stopped: [] };
    clearTimeout(j.t);
    shell.jobs.delete(id);
    j.rej(Object.assign(new Error("cancelled"), { code: "ECANCELLED" }));
    return { stopped: [id] };
  },
};
globalThis.window = { fvNative: { tts }, Capacitor: { Plugins: { AgentTTS: P } } };
const { phoneOrMac, phoneCancel, initPhoneTts, _setPhoneTimeout, _setFresh } = await import("../phonetts.js");

const logs = [];
_setFresh(false);
initPhoneTts({ log: (ev, d) => logs.push({ ev, ...d }), flash: () => {}, voices: () => ["af_heart"] });
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
await tick(20);

let passed = 0;
async function test(name, fn) {
  Object.assign(shell, { ms: 50 });
  shell.made.length = shell.args.length = shell.cancels.length = 0;
  logs.length = 0;
  _setPhoneTimeout(null);
  tts.cancel = true;
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}
const O = { voice: "af_heart", speed: 1 };
const ev = (name) => logs.filter((l) => l.ev === name);

await test("a sentence nobody stops is made as before, with an id the shell can stop it by", async () => {
  const ctl = new AbortController();
  const b = await phoneOrMac("Plain sentence.", O, async () => "MAC", { signal: ctl.signal });
  assert.equal(b.type, "audio/wav");
  assert.ok(shell.args[0].id, "the request carries an id");
  assert.deepEqual(shell.cancels, []);
  assert.equal(ev("tts-local").length, 1);
});

await test("(a) past the cap: the phone stops making it and the clip fails as one phone failure, never the Mac (2026-12-17)", async () => {
  shell.ms = 300;
  _setPhoneTimeout(80);
  let mac = 0;
  await assert.rejects(phoneOrMac("Slow on the phone.", O, async () => (mac++, "MAC")), (e) => e.code === "EPHONEVOICE" && e.why === "failed");
  assert.equal(mac, 0);
  await tick(10);
  assert.deepEqual(shell.cancels, [shell.args[0].id], "the phone request was cancelled at the cap");
  assert.equal(ev("tts-local-failed").length, 1, "the timeout is logged as before");
  assert.equal(ev("tts-local-cancelled")[0]?.why, "cap");
  await tick(350);
  assert.deepEqual(shell.made, [], "the engine never finished it");
});

await test("(b, c) an ask given up (its signal aborted): stopped on the phone, no Mac, AbortError", async () => {
  shell.ms = 300;
  let mac = 0;
  const phone = [];
  const ctl = new AbortController();
  const p = phoneOrMac("Prefetch of a stop he left.", O, async () => (mac++, "MAC"), { signal: ctl.signal, onPhone: (on) => phone.push(on) });
  await tick(30);
  assert.deepEqual(phone, [true], "onPhone(true) as it goes to the engine");
  ctl.abort();
  await assert.rejects(p, { name: "AbortError" });
  assert.equal(mac, 0, "never sent to the Mac instead");
  assert.deepEqual(phone, [true, false], "onPhone(false) once its phone part ended");
  assert.deepEqual(shell.cancels, [shell.args[0].id]);
  await tick(10);
  assert.equal(ev("tts-local-cancelled")[0]?.why, "unwanted");
  assert.equal(ev("tts-local-failed").length, 0, "not a failure");
  await tick(320);
  assert.deepEqual(shell.made, []);
});

await test("an ask aborted before it starts never reaches the engine", async () => {
  const ctl = new AbortController();
  ctl.abort();
  await assert.rejects(phoneOrMac("Too late.", O, async () => "MAC", { signal: ctl.signal }), { name: "AbortError" });
  assert.equal(shell.args.length, 0);
});

await test("stopping one sentence leaves the next one alone", async () => {
  shell.ms = 120;
  const a = new AbortController();
  const p1 = phoneOrMac("Unwanted.", O, async () => "MAC", { signal: a.signal });
  const p2 = phoneOrMac("The one he waits for.", O, async () => "MAC", { signal: new AbortController().signal });
  p1.catch(() => {});
  await tick(20);
  a.abort();
  const b2 = await p2;
  assert.equal(b2.type, "audio/wav");
  assert.deepEqual(shell.made, ["The one he waits for."]);
  assert.equal(shell.cancels.length, 1);
});

await test("a joined second ask (the budget's) still gets the clip; stopping is per ask, not per words", async () => {
  shell.ms = 120;
  const first = phoneOrMac("Joined sentence.", O, async () => "MAC", { signal: new AbortController().signal });
  await tick(20);
  const second = phoneOrMac("Joined sentence.", O, async () => "MAC", { again: true, signal: new AbortController().signal });
  const [x, y] = await Promise.all([first, second]);
  assert.equal(x, y);
  assert.equal(shell.args.length, 1);
  assert.deepEqual(shell.cancels, []);
});

await test("old build (no fvNative.tts.cancel): no id, no cancel, an abort is ignored, the cap fails on the phone (never the Mac)", async () => {
  tts.cancel = undefined;
  assert.equal(phoneCancel(), false);
  shell.ms = 60;
  const ctl = new AbortController();
  let mac = 0;
  const p = phoneOrMac("Old shell sentence.", O, async () => (mac++, "MAC"), { signal: ctl.signal });
  await tick(10);
  ctl.abort();
  const b = await p;
  assert.equal(b.type, "audio/wav", "made to the end and returned, exactly as before");
  assert.equal(mac, 0);
  assert.equal(shell.args[0].id, undefined, "no id sent");
  assert.ok(!("id" in shell.args[0]), "the shell gets exactly the old arguments");
  shell.ms = 300;
  _setPhoneTimeout(80);
  await assert.rejects(phoneOrMac("Old shell slow.", O, async () => (mac++, "MAC")), (e) => e.code === "EPHONEVOICE");
  assert.equal(mac, 0);
  await tick(10);
  assert.deepEqual(shell.cancels, [], "cancel never called");
  assert.equal(ev("tts-local-cancelled").length, 0);
  await tick(320);
  assert.deepEqual(shell.made, ["Old shell sentence.", "Old shell slow."], "the old shell made it to the end, as today");
});

await test("a shell with the flag but no cancel method, or the method but no flag: treated as old", async () => {
  tts.cancel = true;
  const keep = P.cancel;
  delete P.cancel;
  assert.equal(phoneCancel(), false);
  P.cancel = keep;
  tts.cancel = undefined;
  assert.equal(phoneCancel(), false);
  tts.cancel = true;
  assert.equal(phoneCancel(), true);
});

await test("a stored Mac setting counts as the phone: made on the phone with its id (2026-12-17)", async () => {
  store.set("fleetvoice.ttsMode", '"mac"');
  shell.ms = 20;
  const ctl = new AbortController();
  const b = await phoneOrMac("Mac sentence.", O, async () => "MAC", { signal: ctl.signal });
  assert.equal(b.type, "audio/wav");
  assert.equal(shell.args.length, 1);
  store.set("fleetvoice.ttsMode", '"phone"');
});

// ---------- which clips app.js stops (phonecancel.js) ----------
const making = (o = {}) => ({ done: false, failed: false, phone: 1, waiters: 0, claimed: false, group: null, ...o });

await test("rule: only a clip being made on the phone that nothing wants is stopped", () => {
  const ctx = { queued: new Set(["q"]), active: "A", next: "B|k|" };
  assert.equal(clipWanted(making(), "x", ctx), false, "(c) a reply clip whose waiters all left (his jump or send cut it)");
  assert.equal(clipWanted(making({ group: { key: "C|k|", sid: "C" } }), "x", ctx), false, "(b) a prefetch of a stop he left or skipped, or that left the round");
  assert.equal(clipWanted(making({ group: { key: "B|k|", sid: "B" } }), "x", ctx), true, "the next stop's prefetch is kept");
  assert.equal(clipWanted(making({ group: { key: "A|old|", sid: "A" } }), "x", ctx), true, "the stop he is at keeps its clips");
  assert.equal(clipWanted(making(), "q", ctx), true, "in the queue (playing or about to): never stopped");
  assert.equal(clipWanted(making({ waiters: 1 }), "x", ctx), true, "a queue item waits for it");
  assert.equal(clipWanted(making({ claimed: true }), "x", ctx), true, "another caller asked for it");
  assert.equal(clipWanted(making({ phone: 0 }), "x", ctx), true, "on the Mac: left alone as before");
  assert.equal(clipWanted(making({ done: true }), "x", ctx), true, "already made: kept for a replay");
  assert.equal(clipWanted(making({ failed: true }), "x", ctx), true);
  const cache = new Map([["a", making()], ["q", making()], ["b", making({ claimed: true })], ["c", making({ group: { key: "Z", sid: "Z" } })]]);
  assert.deepEqual(unwantedClips(cache, ctx).map(([k]) => k), ["a", "c"]);
  assert.deepEqual(unwantedClips(new Map(), ctx), []);
});

console.log(`\n${passed} passed`);
