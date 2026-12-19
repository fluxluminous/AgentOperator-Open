// Run: node web/tests/phoneonly.test.mjs
// Speech and dictation only on the phone in the iPhone app (2026-12-17).
// With a faked AgentSTT shell: no microphone
// audio is ever posted to the Mac (api/stt with a file, api/stt-debug), a stored "mac" counts
// as Parakeet, and the mark under a reply the phone could not say has a Retry.
import assert from "node:assert/strict";
import { encodeWav } from "../audio.js";

const store = new Map([["fleetvoice.sttMode", '"mac"']]);
globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
const posts = [];
globalThis.fetch = async (path, init) => {
  const fields = init?.body && typeof init.body.keys === "function" ? [...init.body.keys()] : [];
  posts.push({ path, fields });
  return new Response(JSON.stringify({ text: init?.body?.get?.("text") || "", wake: null }), { status: 200, headers: { "content-type": "application/json" } });
};
const shell = { state: "ready", text: "hello there", fail: null };
globalThis.window = {
  fvNative: { stt: { version: 1 } },
  Capacitor: { Plugins: { AgentSTT: {
    addListener: () => {},
    status: async () => ({ engines: { parakeet: { state: shell.state, progress: 1 }, apple: { state: "absent", progress: 0 } } }),
    prepare: async () => ({ engines: { parakeet: { state: shell.state, progress: 1 } } }),
    unload: async () => ({}),
    transcribe: async () => {
      if (shell.fail) throw Object.assign(new Error("boom"), { code: shell.fail });
      return { text: shell.text, ms: 40 };
    },
  } } },
};
const stt = await import("../phonestt.js");
const { voiceMarkText, macAskCause } = await import("../phonetts.js");
const { markPhoneVoice } = await import("../phonevoicemark.js");

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}
const audioPosts = () => posts.filter((p) => p.fields.includes("file"));
const wav = (sec = 1) => new Blob([encodeWav(new Float32Array(16000 * sec).map((_, i) => 0.3 * Math.sin(i / 9)), 16000)], { type: "audio/wav" });

await test("a stored 'mac' counts as Parakeet; Settings offers only the phone engines", async () => {
  assert.equal(stt.phoneOnly(), true);
  assert.equal(stt.sttMode(), "parakeet");
  assert.deepEqual(stt.PHONE_STT_MODES, ["parakeet", "apple"]);
  stt.initPhoneStt({ log: () => {}, flash: () => {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(store.get("fleetvoice.sttMode"), '"parakeet"', "written as the phone");
  assert.equal(stt.phoneReady(), true);
});

await test("pcmFromWav reads back what the outbox keeps", async () => {
  const pcm = new Float32Array(1600).map((_, i) => 0.5 * Math.sin(i / 5));
  const back = await stt.pcmFromWav(new Blob([encodeWav(pcm, 16000)], { type: "audio/wav" }));
  assert.equal(back.length, pcm.length);
  for (let i = 0; i < pcm.length; i += 97) assert.ok(Math.abs(back[i] - pcm[i]) < 1e-3);
});

await test("a recording's words: transcribed on the phone, only text goes up (outbox replay, cuts, name test)", async () => {
  posts.length = 0;
  const r = await stt.sttWakeAudio(new Blob([wav()], { type: "audio/wav" }), { wake: [{ id: "a", names: ["Fable"] }] });
  assert.equal(r.text, "hello there");
  const t = await stt.sttAudio(new Blob([wav()], { type: "audio/wav" }), undefined, { uid: "u1" });
  assert.equal(t, "hello there");
  assert.equal(audioPosts().length, 0, "no audio to the Mac");
  assert.ok(posts.every((p) => p.fields.includes("text")));
  // Nothing heard on the phone: nothing heard, and nothing posted.
  shell.text = "";
  posts.length = 0;
  assert.deepEqual(await stt.sttWakeAudio(wav()), { text: "", wake: null, near: null, relay: null });
  assert.equal(posts.length, 0);
  shell.text = "hello there";
});

await test("the phone engine fails: PhoneSttError (not a network error), never the Mac", async () => {
  posts.length = 0;
  shell.fail = "EFAILED";
  await assert.rejects(stt.sttWakeAudio(wav()), (e) => e.code === "EPHONESTT" && e.status === 425);
  shell.fail = null;
  assert.equal(audioPosts().length, 0);
  assert.match(stt.phoneSttLine("loading"), /still loading on this phone/);
  assert.match(stt.phoneSttLine("failed"), /couldn't turn it into text/);
  assert.ok(!/Mac/.test(stt.phoneSttLine("loading") + stt.phoneSttLine("failed")));
});

await test("compare and kept clips: no audio leaves the phone unless he turned keeping on", async () => {
  posts.length = 0;
  store.set("fleetvoice.sttCompare", "on");
  stt.maybeCompare("u2", new Float32Array(16000), { text: "x", engine: "parakeet", ms: 1, clipSec: 1 });
  store.delete("fleetvoice.sttCompare");
  assert.equal(stt.keepOn(), false, "off by default in the iPhone app");
  stt.keepPhoneClip("u3", new Blob([wav()]), { text: "x", engine: "parakeet" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(audioPosts().length, 0);
  store.set("fleetvoice.sttKeep", "on");
  assert.equal(stt.keepOn(), true, "his own choice stays");
  store.delete("fleetvoice.sttKeep");
});

// ---- the mark under a reply (phonevoicemark.js), with a tiny fake DOM ----
function el(tag) {
  const e = {
    tag, children: [], dataset: {}, attrs: {}, listeners: {}, textContent: "", className: "", parent: null,
    ownerDocument: null,
    appendChild(c) { c.parent = e; e.children.push(c); return c; },
    append(...cs) { for (const c of cs) if (typeof c !== "string") e.appendChild(c); },
    remove() { if (e.parent) e.parent.children = e.parent.children.filter((x) => x !== e); e.parent = null; },
    setAttribute(k, v) { e.attrs[k] = v; },
    addEventListener(n, f) { e.listeners[n] = f; },
    querySelector(sel) {
      const cls = sel.replace(":scope > ", "").replace(".", "");
      const direct = sel.startsWith(":scope");
      const walk = (n) => { for (const c of n.children) { if (c.className === cls) return c; if (!direct) { const f = walk(c); if (f) return f; } } return null; };
      return walk(e);
    },
  };
  e.ownerDocument = { createElement: (t) => el(t) };
  return e;
}

await test("a reply the phone could not say: one mark with Retry; 'couldn't speak' wins; Retry says it again", async () => {
  const bubble = el("div");
  const retried = [];
  markPhoneVoice(bubble, "loading", { retry: (b) => retried.push(b) });
  markPhoneVoice(bubble, "loading", { retry: (b) => retried.push(b) });
  assert.equal(bubble.children.length, 1, "one mark per bubble");
  const mark = bubble.children[0];
  assert.equal(mark.querySelector(".voice-mark-text").textContent, voiceMarkText("loading"));
  markPhoneVoice(bubble, "failed", {});
  assert.equal(mark.querySelector(".voice-mark-text").textContent, "Couldn't speak this");
  markPhoneVoice(bubble, "loading", {});
  assert.equal(mark.querySelector(".voice-mark-text").textContent, "Couldn't speak this", "not downgraded");
  mark.querySelector(".voice-mark-retry").listeners.click({ stopPropagation() {} });
  assert.deepEqual(retried, [bubble]);
  assert.equal(bubble.children.length, 0, "the mark goes on Retry");
  const said = [];
  assert.equal(markPhoneVoice(null, "loading", { fallback: (t) => said.push(t) }), null);
  assert.deepEqual(said, ["Voice is loading"], "no bubble (an app line): said in the status line");
});

await test("a Mac ask from the iPhone app carries its cause; none outside the app", async () => {
  assert.equal(macAskCause(), "app-no-tts-shell"); // this fake shell has fvNative.stt but no tts
  const saved = globalThis.window;
  globalThis.window = {};
  assert.equal(macAskCause(), null);
  globalThis.window = saved;
});

console.log(`\n${passed} passed`);
