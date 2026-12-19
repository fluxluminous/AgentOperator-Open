// Run: node web/tests/phonetts.test.mjs
// On-phone speech (phonetts.js): the pure parts and the provider with a faked shell. The page
// with a fake shell (queue, cache, scrub) is covered by phonetts.check.mjs.
import assert from "node:assert/strict";

const store = new Map();
globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
const { routeFor, voiceKind, fallbackText, clampSpeed, wavBlobFromBase64, ttsMode, phoneTtsAvailable, phoneClip, phoneOrMac, initPhoneTts, britishOnMac,
  TTS_MODES, TTS_LABELS, TTS_HELP, _engine, _reset, _setFresh, notePhonemes, phonemesFor, effectiveMode, crashHeld, voiceMarkText, PhoneVoiceError, phoneVoiceFor } = await import("../phonetts.js");

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

await test("no shell: no setting, always the Mac, the provider just calls the bridge", async () => {
  assert.equal(phoneTtsAvailable(), false);
  assert.equal(ttsMode(), "mac");
  assert.equal(await phoneClip("Hello.", { voice: "af_heart", speed: 1 }), null);
  assert.equal(await phoneOrMac("Hello.", { voice: "af_heart", speed: 1 }, async () => "MAC"), "MAC");
});

await test("voice kinds: plain English voices, blends, other languages", () => {
  for (const v of ["af_heart", "am_liam", "af_bella", "af_aoede", "af_sky"]) assert.equal(voiceKind(v), "american", v);
  for (const v of ["bm_daniel", "bm_lewis", "bf_emma"]) assert.equal(voiceKind(v), "british", v);
  for (const v of ["my:warm-mix", "mix:af_heart=0.6,am_michael=0.4"]) assert.equal(voiceKind(v), "blend", v);
  for (const v of ["jf_alpha", "zf_xiaobei", "ef_dora", "", null, undefined, "heart", "AF_HEART", "af-heart"]) assert.equal(voiceKind(v), "other", String(v));
});

await test("route (pure, shared with the shell): the phone only when ready and a voice it makes", () => {
  const ready = { state: "ready" };
  assert.deepEqual(routeFor("mac", ready, "af_heart"), { where: "mac", why: "mac" });
  assert.deepEqual(routeFor("phone", ready, "af_heart"), { where: "phone" });
  assert.deepEqual(routeFor("phone", ready, "bm_daniel"), { where: "phone" });
  assert.deepEqual(routeFor("phone", ready, "bm_daniel", { britishMac: true }), { where: "mac", why: "british" });
  assert.deepEqual(routeFor("phone", ready, "af_heart", { britishMac: true }), { where: "phone" });
  assert.deepEqual(routeFor("phone", ready, "my:warm-mix"), { where: "mac", why: "blend" });
  assert.deepEqual(routeFor("phone", ready, "mix:af_heart=0.6,am_michael=0.4"), { where: "mac", why: "blend" });
  assert.deepEqual(routeFor("phone", ready, "jf_alpha"), { where: "mac", why: "language" });
  for (const st of ["absent", "downloading", "downloaded", "loading", "failed", "unsupported"]) {
    assert.deepEqual(routeFor("phone", { state: st }, "af_heart"), { where: "mac", why: st });
  }
  assert.deepEqual(routeFor("phone", {}, "af_heart"), { where: "mac", why: "absent" });
  assert.deepEqual(routeFor("apple", ready, "af_heart"), { where: "mac", why: "mac" });
});

await test("the mark under a reply the phone could not say is plain and short (2026-12-17)", () => {
  assert.equal(voiceMarkText("loading"), "Voice is loading");
  assert.equal(voiceMarkText("failed"), "Couldn't speak this");
  const e = new PhoneVoiceError("loading");
  assert.equal(e.code, "EPHONEVOICE");
  assert.equal(e.why, "loading");
  for (const t of [voiceMarkText("loading"), voiceMarkText("failed")]) assert.ok(!t.includes(String.fromCharCode(8212)) && !/Mac/.test(t));
});

await test("phoneVoiceFor: the phone's own voice for any voice id (a stand-in, never the Mac)", () => {
  const vm = [["am_michael", 0.5], ["am_fenrir", 0.3], ["bm_george", 0.2]];
  assert.deepEqual(phoneVoiceFor("af_heart"), { voice: "af_heart", swapped: false });
  assert.deepEqual(phoneVoiceFor("bm_daniel"), { voice: "bm_daniel", swapped: false });
  assert.deepEqual(phoneVoiceFor("my:x", { blends: true, recipe: vm }), { voice: "my:x", swapped: false });
  assert.deepEqual(phoneVoiceFor("my:x", { blends: false, recipe: vm }), { voice: "am_michael", swapped: true }, "an older shell: the blend's main voice");
  assert.deepEqual(phoneVoiceFor("my:gone", { blends: true, recipe: null }), { voice: "af_heart", swapped: true });
  assert.deepEqual(phoneVoiceFor("my:tokyo", { blends: true, recipe: [["af_heart", 0.4], ["jf_alpha", 0.6]] }), { voice: "af_heart", swapped: true });
  assert.deepEqual(phoneVoiceFor("jf_alpha"), { voice: "af_heart", swapped: true });
  assert.deepEqual(phoneVoiceFor(""), { voice: "af_heart", swapped: false });
});

await test("speed: the bridge's clamp", () => {
  assert.equal(clampSpeed(1), 1);
  assert.equal(clampSpeed(undefined), 1);
  assert.equal(clampSpeed("x"), 1);
  assert.equal(clampSpeed(0.1), 0.5);
  assert.equal(clampSpeed(9), 2);
  assert.equal(clampSpeed(1.23456), 1.235);
});

await test("labels and help", () => {
  assert.deepEqual(TTS_MODES, ["mac", "phone"]);
  assert.equal(TTS_LABELS.phone, "On this phone");
  assert.match(TTS_HELP.phone, /download/);
  assert.ok(!/still come from the Mac/.test(TTS_HELP.phone));
});

await test("wav from base64 is an audio/wav Blob with the same bytes", async () => {
  const b = wavBlobFromBase64(btoa("RIFF\x00\x01\x02\xff"));
  assert.equal(b.type, "audio/wav");
  assert.deepEqual([...new Uint8Array(await b.arrayBuffer())], [82, 73, 70, 70, 0, 1, 2, 255]);
});

// ---- a faked shell ----
const calls = [];
const logs = [];
const flashes = [];
const listeners = {};
const shell = { state: "ready", fail: null, delay: 0, crashed: false, extra: {} };
globalThis.window = {
  fvNative: { tts: { version: 1 } },
  Capacitor: { Plugins: { AgentTTS: {
    addListener: (n, f) => (listeners[n] = f),
    status: async () => ({ engine: { state: shell.state, progress: 0, sizeMB: 108, caution: true }, crashed: shell.crashed, ...shell.extra }),
    configure: async (o) => (calls.push({ op: "configure", ...o }), {}),
    prepare: async (o) => (calls.push({ op: "prepare", ...o }), { engine: { state: shell.state, progress: 0 } }),
    voices: async (o) => (calls.push({ op: "voices", ...o }), {}),
    unload: async () => ({}),
    synthesize: async (o) => {
      calls.push({ op: "synthesize", ...o });
      if (shell.delay) await new Promise((r) => setTimeout(r, shell.delay));
      if (shell.fail) throw Object.assign(new Error("boom"), { code: shell.fail });
      return { wav: btoa("RIFFphone"), ms: 42, sec: 1.5, voice: o.voice };
    },
  } } },
};
const settle = () => new Promise((r) => setTimeout(r, 5));
const synths = () => calls.filter((c) => c.op === "synthesize");

await test("with the shell, a device that ran the app before with the Mac chosen: now the phone, and the voice downloads (2026-12-17)", async () => {
  assert.equal(phoneTtsAvailable(), true);
  assert.equal(ttsMode(), "phone", "the iPhone app has no Mac mode");
  store.set("fleetvoice.ttsMode", '"mac"');
  _setFresh(false);
  const ev = [];
  initPhoneTts({ log: (e, d) => (logs.push({ ev: e, ...d }), ev.push({ e, ...d })), flash: (t) => flashes.push(t), voices: () => ["af_heart", "bm_daniel", "my:warm-mix", "jf_alpha", "af_heart"] });
  await settle();
  assert.equal(store.get("fleetvoice.ttsMode"), '"phone"', "a stored Mac is written as the phone");
  assert.equal(calls.find((c) => c.op === "prepare")?.download, true);
  assert.deepEqual(calls.find((c) => c.op === "configure"), { op: "configure", mode: "phone", british: "phone" });
  assert.ok(ev.some((x) => x.e === "tts-mode-default" && x.mode === "phone" && x.download === true));
  let mac = 0;
  assert.equal((await phoneOrMac("Hello.", { voice: "af_heart", speed: 1 }, async () => (mac++, "MAC"))).type, "audio/wav");
  assert.equal(mac, 0);
  assert.equal(_engine().caution, true);
  _setFresh(null);
});

await test("a fresh install starts on the phone and downloads the voice; an unset choice too", async () => {
  for (const fresh of [true, false]) {
    _reset();
    store.delete("fleetvoice.ttsMode");
    _setFresh(fresh);
    const before = calls.length;
    initPhoneTts({ log: (e, d) => logs.push({ ev: e, ...d }), flash: (t) => flashes.push(t) });
    await settle();
    assert.equal(ttsMode(), "phone");
    assert.equal(store.get("fleetvoice.ttsMode"), '"phone"');
    assert.equal(calls.slice(before).find((c) => c.op === "prepare")?.download, true, `fresh ${fresh}`);
  }
  _setFresh(null);
});

await test("phone mode, ready: the clip comes from the phone with the page's voice and clamped speed; tts-local has no words", async () => {
  store.set("fleetvoice.ttsMode", '"phone"');
  let mac = 0;
  const blob = await phoneOrMac("A secret sentence.", { voice: "am_liam", speed: 1.23456 }, async () => (mac++, "MAC"));
  assert.equal(blob.type, "audio/wav");
  assert.equal(mac, 0);
  assert.deepEqual(synths().at(-1), { op: "synthesize", text: "A secret sentence.", voice: "am_liam", speed: 1.235 });
  const t = logs.filter((l) => l.ev === "tts-local").at(-1);
  assert.equal(t.where, "phone");
  assert.equal(t.ms, 42);
  assert.equal(t.chars, 18);
  assert.equal(t.voice, "am_liam");
  assert.equal(t.cached, false);
  assert.ok(!JSON.stringify(logs).includes("secret"), "no words in telemetry");
  assert.equal(flashes.length, 0);
});

await test("the Mac's phonemes (a sentence event's ph) go to the shell with that text, a preface as lead", async () => {
  notePhonemes("Ship macOS 15.8.3.", ["ʃˈɪp mˌækˌOˈɛs."]);
  notePhonemes("Bad one.", ["x".repeat(511)]); // over Kokoro's 510 a pass: not kept
  notePhonemes("Nothing.", undefined);
  assert.deepEqual(phonemesFor("Ship macOS 15.8.3."), { ph: ["ʃˈɪp mˌækˌOˈɛs."], lead: "" });
  assert.deepEqual(phonemesFor("From earlier: Ship macOS 15.8.3."), { ph: ["ʃˈɪp mˌækˌOˈɛs."], lead: "From earlier:" });
  assert.equal(phonemesFor("Bad one."), null);
  assert.equal(phonemesFor("Nothing."), null);
  assert.equal(phonemesFor("Ship macOS"), null);
  await phoneOrMac("Ship macOS 15.8.3.", { voice: "af_heart", speed: 1 }, async () => "MAC");
  assert.deepEqual(synths().at(-1), { op: "synthesize", text: "Ship macOS 15.8.3.", voice: "af_heart", speed: 1, ph: ["ʃˈɪp mˌækˌOˈɛs."], lead: "" });
  await phoneOrMac("Fable. Ship macOS 15.8.3.", { voice: "af_heart", speed: 1 }, async () => "MAC");
  assert.equal(synths().at(-1).lead, "Fable.");
  await phoneOrMac("Not from a live event.", { voice: "af_heart", speed: 1 }, async () => "MAC");
  // no phonemes: the phone reads the text, as before
  assert.deepEqual(synths().at(-1), { op: "synthesize", text: "Not from a live event.", voice: "af_heart", speed: 1 });
  const t = logs.filter((l) => l.ev === "tts-local").at(-1);
  assert.equal(t.ph, false);
  assert.equal(t.g2p, "phone"); // this fake shell, like build 2611181450, answers no g2p
});

await test("a blended voice on a shell without blends: said on the phone in its main voice, never the Mac", async () => {
  const n = synths().length;
  let mac = 0;
  for (let i = 0; i < 2; i++) assert.equal((await phoneOrMac(`Blend ${i}.`, { voice: "my:warm-mix", speed: 1 }, async () => (mac++, "MAC"))).type, "audio/wav");
  assert.equal((await phoneOrMac("Inline.", { voice: "mix:af_heart=0.6,am_michael=0.4", speed: 1 }, async () => (mac++, "MAC"))).type, "audio/wav");
  assert.equal(mac, 0);
  assert.equal(synths().length, n + 3);
  assert.equal(synths().at(-1).voice, "af_heart", "the inline mix's heaviest part");
  assert.ok(logs.some((l) => l.ev === "tts-local-swap" && l.asked === "blend"));
  assert.deepEqual(flashes, []);
});

await test("a shell that makes blends (2026-12-06): a known blend is made on the phone with its recipe; others still go to the Mac", async () => {
  const { syncPhoneVoices, phoneCanCover, blendRecipe, phoneBlends } = await import("../phonetts.js");
  const vm = [["am_michael", 0.5], ["am_fenrir", 0.3], ["bm_george", 0.2]];
  const list = [{ id: "my:sketch-maker", custom: true, parts: vm }, { id: "my:tokyo", custom: true, parts: [["af_heart", 0.5], ["jf_alpha", 0.5]] }];
  // Pure: routing with and without the shell's blends.
  const ready = { state: "ready" };
  assert.deepEqual(routeFor("phone", ready, "my:sketch-maker", { blends: false, recipe: vm }), { where: "mac", why: "blend" }, "an older shell: the Mac");
  assert.deepEqual(routeFor("phone", ready, "my:sketch-maker", { blends: true, recipe: null }), { where: "mac", why: "blend" }, "recipe unknown: the Mac");
  assert.deepEqual(routeFor("phone", ready, "my:sketch-maker", { blends: true, recipe: vm }), { where: "phone" });
  assert.deepEqual(routeFor("phone", { state: "loading" }, "my:sketch-maker", { blends: true, recipe: vm }), { where: "mac", why: "loading" });
  assert.deepEqual(routeFor("phone", ready, "my:tokyo", { blends: true, recipe: list[1].parts }), { where: "mac", why: "language" });
  assert.deepEqual(routeFor("phone", ready, "my:sketch-maker", { blends: true, recipe: vm, britishMac: true }), { where: "phone" }, "American-led: the British switch leaves it");
  assert.deepEqual(routeFor("phone", ready, "my:b", { blends: true, recipe: [["bm_george", 0.6], ["am_puck", 0.4]], britishMac: true }), { where: "mac", why: "british" });
  assert.deepEqual(blendRecipe("mix:af_heart=0.6,am_michael"), [["af_heart", 0.6], ["am_michael", 1]]);
  assert.deepEqual(blendRecipe("my:sketch-maker", list), vm);
  assert.equal(blendRecipe("my:nope", list), null);
  assert.equal(blendRecipe("af_heart", list), null);

  window.fvNative.tts.blends = true;
  assert.equal(phoneBlends(), true);
  flashes.length = 0;
  initPhoneTts({ log: (ev, d) => logs.push({ ev, ...d }), flash: (t) => flashes.push(t), voices: () => ["af_heart", "my:sketch-maker", "my:gone", "jf_alpha"], blends: () => list });
  await settle();
  listeners.engine({ state: "ready", progress: 1 });
  const blob = await phoneOrMac("Made on the phone.", { voice: "my:sketch-maker", speed: 1 }, async () => "MAC");
  assert.equal(blob.type, "audio/wav");
  assert.deepEqual(synths().at(-1), { op: "synthesize", text: "Made on the phone.", voice: "my:sketch-maker", speed: 1, parts: vm });
  const t = logs.filter((l) => l.ev === "tts-local").at(-1);
  assert.equal(t.where, "phone");
  assert.equal(t.voice, "blend");
  assert.equal(t.blend, "my:sketch-maker");
  // An inline mix carries its own recipe: no parts sent.
  await phoneOrMac("Inline.", { voice: "mix:af_heart=0.6,am_michael=0.4", speed: 1 }, async () => "MAC");
  assert.deepEqual(synths().at(-1), { op: "synthesize", text: "Inline.", voice: "mix:af_heart=0.6,am_michael=0.4", speed: 1 });
  // A blend the page has no recipe for, or with a foreign part: a phone stand-in voice, never the Mac.
  let mac = 0;
  assert.equal((await phoneOrMac("Gone.", { voice: "my:gone", speed: 1 }, async () => (mac++, "MAC"))).type, "audio/wav");
  assert.equal(synths().at(-1).voice, "af_heart");
  assert.equal((await phoneOrMac("Tokyo.", { voice: "my:tokyo", speed: 1 }, async () => (mac++, "MAC"))).type, "audio/wav");
  assert.equal(synths().at(-1).voice, "af_heart");
  // The shell cannot make it now (its parts not fetched yet): marked, never the Mac.
  shell.fail = "EBLEND";
  await assert.rejects(phoneOrMac("Not yet.", { voice: "my:sketch-maker", speed: 1 }, async () => (mac++, "MAC")), (e) => e.code === "EPHONEVOICE" && e.why === "failed");
  assert.equal(mac, 0);
  assert.equal(logs.filter((l) => l.ev === "tts-local-failed").at(-1).code, "EBLEND");
  shell.fail = null;
  // Plain voices are untouched by all of it.
  assert.equal((await phoneOrMac("Plain.", { voice: "af_heart", speed: 1 }, async () => "MAC")).type, "audio/wav");
  // The shell gets the blends in use and every saved recipe (it makes them ahead, and BgVoice can).
  syncPhoneVoices();
  const sync = calls.filter((c) => c.op === "voices").at(-1);
  assert.deepEqual(sync.voices, ["af_heart", "my:sketch-maker"]);
  assert.deepEqual(sync.blends, list.map((b) => ({ id: b.id, parts: b.parts })));
  assert.equal(phoneCanCover("my:sketch-maker", { state: "downloaded" }), true);
  assert.equal(phoneCanCover("my:tokyo", { state: "downloaded" }), false);
  // Back to an older shell for the tests below.
  // Back to an older shell for the tests below.
  window.fvNative.tts.blends = false;
  initPhoneTts({ log: (ev, d) => logs.push({ ev, ...d }), flash: (t) => flashes.push(t), voices: () => ["af_heart", "bm_daniel", "my:warm-mix", "jf_alpha", "af_heart"] });
  await settle();
  flashes.length = 0;
});

await test("engine not ready: never the Mac; a loading voice is waited for a moment, else the clip fails as 'loading'", async () => {
  flashes.length = 0;
  let mac = 0;
  const m = async () => (mac++, "MAC");
  listeners.engine({ state: "downloading", progress: 0.4 });
  await assert.rejects(phoneOrMac("Wait.", { voice: "af_heart", speed: 1 }, m), (e) => e.code === "EPHONEVOICE" && e.why === "loading");
  // On disk: loaded (never downloaded by itself) and the clip waits for it.
  listeners.engine({ state: "downloaded", progress: 1 });
  const p = calls.filter((c) => c.op === "prepare").length;
  setTimeout(() => listeners.engine({ state: "ready", progress: 1 }), 200);
  assert.equal((await phoneOrMac("Loads now.", { voice: "af_heart", speed: 1 }, m)).type, "audio/wav");
  assert.equal(calls.filter((c) => c.op === "prepare").length, p + 1);
  assert.equal(calls.filter((c) => c.op === "prepare").at(-1).download, false, "a model on disk is loaded, not downloaded");
  // Never downloaded: the download starts (once), the clip is marked.
  shell.state = "absent"; // the fake shell's prepare answers this state
  listeners.engine({ state: "absent", progress: 0 });
  await assert.rejects(phoneOrMac("None.", { voice: "af_heart", speed: 1 }, m), (e) => e.why === "loading");
  await assert.rejects(phoneOrMac("None again.", { voice: "af_heart", speed: 1 }, m));
  assert.equal(calls.filter((c) => c.op === "prepare" && c.download === true && c.why === "retry").length, 1);
  assert.equal(mac, 0);
  assert.deepEqual(flashes, []);
  assert.ok(logs.some((l) => l.ev === "tts-local-not-ready" && l.why === "absent"));
  shell.state = "ready";
  listeners.engine({ state: "ready", progress: 1 });
});

await test("the phone engine fails on a sentence: marked 'failed', never the Mac", async () => {
  shell.fail = "EFAILED";
  let mac = 0;
  await assert.rejects(phoneOrMac("Fails.", { voice: "af_heart", speed: 1 }, async () => (mac++, "MAC")), (e) => e.code === "EPHONEVOICE" && e.why === "failed");
  shell.fail = "ENOTREADY";
  await assert.rejects(phoneOrMac("Not ready.", { voice: "af_heart", speed: 1 }, async () => (mac++, "MAC")), (e) => e.why === "loading");
  assert.equal(mac, 0);
  assert.equal(logs.filter((l) => l.ev === "tts-local-failed" && l.code === "EFAILED").length, 1);
  shell.fail = null;
  listeners.engine({ state: "ready", progress: 1 });
});

await test("the British switch no longer sends British voices to the Mac", async () => {
  store.set("fleetvoice.ttsBritish", "mac");
  assert.equal(britishOnMac(), true);
  assert.equal((await phoneOrMac("Cheers again.", { voice: "bm_daniel", speed: 1 }, async () => "MAC")).type, "audio/wav");
  store.delete("fleetvoice.ttsBritish");
});

await test("a crash last time: logged, speech stays on the phone (2026-12-17), nothing held on the Mac", async () => {
  _reset();
  flashes.length = 0;
  shell.crashed = true;
  initPhoneTts({});
  await settle();
  assert.equal(effectiveMode(), "phone");
  assert.equal(crashHeld(), false);
  assert.equal(flashes.length, 0);
  assert.ok(logs.some((l) => l.ev === "tts-local-crashed" && l.held === false && l.kept === "phone"));
  assert.equal(calls.filter((c) => c.op === "configure").at(-1).mode, "phone");
  listeners.engine({ state: "ready", progress: 1 });
  assert.equal((await phoneOrMac("After a crash.", { voice: "af_heart", speed: 1 }, async () => "MAC")).type, "audio/wav");
  shell.crashed = false;
});

await test("iOS ended the app mid-sentence (no crash): not counted, the phone speaks, nothing flashed", async () => {
  _reset();
  flashes.length = 0;
  logs.length = 0;
  shell.extra = { hold: true, ended: true };
  initPhoneTts({});
  await settle();
  assert.equal(effectiveMode(), "phone");
  assert.equal(flashes.length, 0);
  assert.ok(logs.some((l) => l.ev === "tts-local-ended"));
  shell.extra = {};
  _reset();
});

await test("the iPhone app never calls the Mac provider, even with the link down or a joined second ask", async () => {
  listeners.engine({ state: "ready", progress: 1 });
  let mac = 0;
  const m = async () => (mac++, "MAC");
  assert.equal((await phoneOrMac("Offline.", { voice: "af_heart", speed: 1 }, m, { offline: () => true })).type, "audio/wav");
  shell.fail = "EFAILED";
  await assert.rejects(phoneOrMac("Offline fail.", { voice: "af_heart", speed: 1 }, m, { offline: () => true }));
  shell.fail = null;
  assert.equal(mac, 0);
});

console.log(`\n${passed} passed`);
