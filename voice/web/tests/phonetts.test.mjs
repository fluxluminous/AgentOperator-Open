// Run: node web/tests/phonetts.test.mjs
// On-phone speech (phonetts.js): the pure parts and the provider with a faked shell. The page
// with a fake shell (queue, cache, scrub) is covered by phonetts.check.mjs.
import assert from "node:assert/strict";

const store = new Map();
globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
const { routeFor, voiceKind, fallbackText, clampSpeed, wavBlobFromBase64, ttsMode, phoneTtsAvailable, phoneClip, phoneOrMac, initPhoneTts, britishOnMac,
  TTS_MODES, TTS_LABELS, TTS_HELP, _engine, _reset, _setFresh, notePhonemes, phonemesFor, effectiveMode, crashHeld } = await import("../phonetts.js");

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

await test("route: the phone only when chosen, ready and a voice it makes", () => {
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

await test("the fallback line is plain, short, and names the Mac", () => {
  for (const why of ["blend", "language", "british", "downloading", "loading", "downloaded", "unsupported", "failed", "error", "absent"]) {
    const t = fallbackText(why);
    assert.match(t, /Mac/, why);
    assert.ok(t.length < 70, t);
    assert.ok(!t.includes(String.fromCharCode(8212)), "no long dash");
  }
  assert.match(fallbackText("blend"), /Blended voices/);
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
  assert.equal(TTS_LABELS.mac, "On the Mac");
  assert.equal(TTS_LABELS.phone, "On this phone");
  assert.match(TTS_HELP.phone, /download/);
  assert.match(TTS_HELP.phone, /Blended voices still come from the Mac/);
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

await test("with the shell, a device that ran the app before: stays the Mac (written down); nothing is synthesized or prepared", async () => {
  assert.equal(phoneTtsAvailable(), true);
  assert.equal(ttsMode(), "mac");
  _setFresh(false);
  initPhoneTts({ log: (ev, d) => logs.push({ ev, ...d }), flash: (t) => flashes.push(t), voices: () => ["af_heart", "bm_daniel", "my:warm-mix", "jf_alpha", "af_heart"] });
  await settle();
  assert.equal(await phoneOrMac("Hello.", { voice: "af_heart", speed: 1 }, async () => "MAC"), "MAC");
  assert.equal(synths().length, 0);
  assert.equal(calls.filter((c) => c.op === "prepare").length, 0);
  assert.deepEqual(calls.find((c) => c.op === "configure"), { op: "configure", mode: "mac", british: "phone" });
  assert.equal(_engine().caution, true);
  assert.equal(store.get("fleetvoice.ttsMode"), '"mac"', "an existing device keeps the Mac it used");
});

await test("a fresh install of the iPhone app starts on the phone and downloads the voice (Casey, 2026-12-05)", async () => {
  // "both voice to text and text to voice should default to being local on the phone when first installed"
  _reset();
  store.delete("fleetvoice.ttsMode");
  _setFresh(true);
  const before = calls.length;
  const ev = [];
  initPhoneTts({ log: (e, d) => ev.push({ e, ...d }) });
  await settle();
  assert.equal(ttsMode(), "phone");
  assert.equal(calls.slice(before).find((c) => c.op === "prepare")?.download, true);
  assert.ok(ev.some((x) => x.e === "tts-mode-default" && x.mode === "phone" && x.fresh === true && x.download === true));
  // His choice stays: a stored Mac on a fresh install is kept, and nothing downloads.
  _reset();
  store.set("fleetvoice.ttsMode", '"mac"');
  const n = calls.length;
  initPhoneTts({ log: (e, d) => logs.push({ ev: e, ...d }), flash: (t) => flashes.push(t) }); // the shared loggers again
  await settle();
  assert.equal(ttsMode(), "mac");
  assert.equal(calls.slice(n).filter((c) => c.op === "prepare").length, 0);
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

await test("a blended voice goes to the Mac and says so once", async () => {
  const n = synths().length;
  for (let i = 0; i < 3; i++) assert.equal(await phoneOrMac(`Blend ${i}.`, { voice: "my:warm-mix", speed: 1 }, async () => "MAC"), "MAC");
  assert.equal(await phoneOrMac("Inline.", { voice: "mix:af_heart=0.6,am_michael=0.4", speed: 1 }, async () => "MAC"), "MAC");
  assert.equal(synths().length, n);
  assert.deepEqual(flashes, ["Blended voices still come from the Mac."]);
  assert.equal(logs.filter((l) => l.ev === "tts-local-fallback" && l.why === "blend").length, 4);
  assert.ok(logs.filter((l) => l.ev === "tts-local" && l.where === "mac").every((l) => l.voice !== "my:warm-mix"), "blend names are not logged");
  // A plain voice right after still comes from the phone.
  assert.equal((await phoneOrMac("Plain again.", { voice: "af_heart", speed: 1 }, async () => "MAC")).type, "audio/wav");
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
  // A blend the page has no recipe for, or with a foreign part: the Mac, each said once.
  assert.equal(await phoneOrMac("Gone.", { voice: "my:gone", speed: 1 }, async () => "MAC"), "MAC");
  assert.equal(await phoneOrMac("Tokyo.", { voice: "my:tokyo", speed: 1 }, async () => "MAC"), "MAC");
  assert.ok(logs.some((l) => l.ev === "tts-local-fallback" && l.why === "blend" && l.voice === "blend"));
  assert.ok(logs.some((l) => l.ev === "tts-local-fallback" && l.why === "language" && l.voice === "blend"));
  // The shell cannot make it now (its parts not from the Mac): the Mac, one line.
  shell.fail = "EBLEND";
  flashes.length = 0;
  assert.equal(await phoneOrMac("Not yet.", { voice: "my:sketch-maker", speed: 1 }, async () => "MAC"), "MAC");
  assert.deepEqual(flashes, [], "said as a blend reason (already said once this launch), never 'isn't working'");
  assert.equal(fallbackText("blend"), "This blended voice comes from the Mac for now.");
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
  window.fvNative.tts.blends = false;
  assert.equal(phoneCanCover("my:sketch-maker", { state: "downloaded" }), false, "an older shell: a blend is the Mac's");
  initPhoneTts({ log: (ev, d) => logs.push({ ev, ...d }), flash: (t) => flashes.push(t), voices: () => ["af_heart", "bm_daniel", "my:warm-mix", "jf_alpha", "af_heart"] });
  await settle();
  flashes.length = 0;
});

await test("engine not ready: the Mac, one plain line, and it loads when it is on disk", async () => {
  flashes.length = 0;
  listeners.engine({ state: "downloading", progress: 0.4 });
  for (let i = 0; i < 3; i++) assert.equal(await phoneOrMac(`Wait ${i}.`, { voice: "af_heart", speed: 1 }, async () => "MAC"), "MAC");
  assert.deepEqual(flashes, ["The phone voice is still downloading. Using the Mac for now."]);
  listeners.engine({ state: "downloaded", progress: 1 });
  const p = calls.filter((c) => c.op === "prepare").length;
  assert.equal(await phoneOrMac("Wait more.", { voice: "af_heart", speed: 1 }, async () => "MAC"), "MAC");
  assert.equal(calls.filter((c) => c.op === "prepare").length, p + 1);
  assert.equal(calls.filter((c) => c.op === "prepare").at(-1).download, false, "never downloads by itself");
  assert.deepEqual(calls.filter((c) => c.op === "prepare").at(-1).voices, ["af_heart", "bm_daniel"], "only plain English voices are preloaded");
  listeners.engine({ state: "ready", progress: 1 });
  assert.equal((await phoneOrMac("Ready now.", { voice: "af_heart", speed: 1 }, async () => "MAC")).type, "audio/wav");
  // Ready again: a later outage is said again.
  listeners.engine({ state: "downloading", progress: 0.1 });
  await phoneOrMac("Again.", { voice: "af_heart", speed: 1 }, async () => "MAC");
  assert.equal(flashes.length, 3);
  listeners.engine({ state: "ready", progress: 1 });
});

await test("the phone engine fails on a sentence: the Mac makes it, said once", async () => {
  flashes.length = 0;
  shell.fail = "EFAILED";
  assert.equal(await phoneOrMac("Fails.", { voice: "af_heart", speed: 1 }, async () => "MAC"), "MAC");
  assert.equal(await phoneOrMac("Fails twice.", { voice: "af_heart", speed: 1 }, async () => "MAC"), "MAC");
  assert.deepEqual(flashes, ["The phone voice isn't working. Using the Mac."]);
  assert.equal(logs.filter((l) => l.ev === "tts-local-failed" && l.code === "EFAILED").length, 2);
  shell.fail = null;
});

await test("the British switch sends British voices to the Mac", async () => {
  assert.equal(britishOnMac(), false);
  assert.equal((await phoneOrMac("Cheers.", { voice: "bm_daniel", speed: 1 }, async () => "MAC")).type, "audio/wav");
  store.set("fleetvoice.ttsBritish", "mac");
  assert.equal(britishOnMac(), true);
  assert.equal(await phoneOrMac("Cheers again.", { voice: "bm_daniel", speed: 1 }, async () => "MAC"), "MAC");
  store.delete("fleetvoice.ttsBritish");
});

await test("a crash last time (older shell): the Mac speaks this launch, his setting is never rewritten (2026-11-19)", async () => {
  _reset();
  flashes.length = 0;
  store.set("fleetvoice.ttsMode", '"phone"');
  shell.crashed = true;
  initPhoneTts({});
  await settle();
  assert.equal(ttsMode(), "phone", "his setting stays On this phone");
  assert.equal(store.get("fleetvoice.ttsMode"), '"phone"', "the stored choice is untouched");
  assert.equal(effectiveMode(), "mac");
  assert.equal(crashHeld(), true);
  assert.equal(flashes.length, 1);
  assert.match(flashes[0], /setting is kept/);
  assert.ok(logs.some((l) => l.ev === "tts-local-crashed" && l.held === true && l.kept === "phone"));
  const n = synths().length;
  assert.equal(await phoneOrMac("Held.", { voice: "af_heart", speed: 1 }, async () => "MAC"), "MAC", "held: the Mac makes it");
  assert.equal(synths().length, n, "nothing made on the phone while held");
  const conf = calls.filter((c) => c.op === "configure").at(-1);
  assert.equal(conf.mode, "mac", "an older shell keeps the Mac for this launch");
  // The next launch tries the phone again.
  _reset();
  shell.crashed = false;
  initPhoneTts({});
  await settle();
  assert.equal(effectiveMode(), "phone");
  assert.equal(crashHeld(), false);
  assert.equal(calls.filter((c) => c.op === "configure").at(-1).mode, "phone");
});

await test("a crash last time (new shell that holds by itself): his setting goes to the shell unchanged", async () => {
  _reset();
  flashes.length = 0;
  store.set("fleetvoice.ttsMode", '"phone"');
  shell.crashed = true;
  shell.extra = { hold: true, held: true, signal: 11 };
  initPhoneTts({});
  await settle();
  assert.equal(effectiveMode(), "mac");
  assert.equal(calls.filter((c) => c.op === "configure").at(-1).mode, "phone", "the shell's copy of his setting stays phone");
  assert.equal(store.get("fleetvoice.ttsMode"), '"phone"');
  assert.equal(flashes.length, 1);
  shell.crashed = false;
  shell.extra = {};
});

await test("iOS ended the app mid-sentence (no crash): not counted, the phone speaks, nothing flashed", async () => {
  _reset();
  flashes.length = 0;
  logs.length = 0;
  store.set("fleetvoice.ttsMode", '"phone"');
  shell.extra = { hold: true, ended: true };
  initPhoneTts({});
  await settle();
  assert.equal(effectiveMode(), "phone");
  assert.equal(crashHeld(), false);
  assert.equal(flashes.length, 0);
  assert.ok(logs.some((l) => l.ev === "tts-local-ended"));
  assert.ok(!logs.some((l) => l.ev === "tts-local-crashed"));
  shell.extra = {};
  store.set("fleetvoice.ttsMode", '"mac"');
  _reset();
});

await test("no service (2026-11-13): set to the Mac, the phone voice on disk makes what already arrived; back online it unloads", async () => {
  const { phoneCanCover, networkFailure, offlineOver } = await import("../phonetts.js");
  store.set("fleetvoice.ttsMode", '"mac"');
  listeners.engine({ state: "downloaded", progress: 1 });
  assert.equal(phoneCanCover("af_heart"), true);
  assert.equal(phoneCanCover("my:warm-mix"), false, "a blend is the Mac's");
  assert.equal(phoneCanCover("af_heart", { state: "absent" }), false, "never downloaded: nothing to cover with");
  // Online, set to the Mac: the Mac, nothing loaded.
  const p0 = calls.filter((c) => c.op === "prepare").length;
  assert.equal(await phoneOrMac("Online.", { voice: "af_heart", speed: 1 }, async () => "MAC", { offline: () => false }), "MAC");
  assert.equal(calls.filter((c) => c.op === "prepare").length, p0);
  // Offline: loaded (never downloaded), then made on the phone; the Mac is not asked.
  let mac = 0;
  setTimeout(() => listeners.engine({ state: "ready", progress: 1 }), 300);
  const b = await phoneOrMac("Cut by the drop.", { voice: "af_heart", speed: 1 }, async () => (mac++, "MAC"), { offline: () => true });
  assert.equal(b.type, "audio/wav");
  assert.equal(mac, 0);
  assert.equal(calls.filter((c) => c.op === "prepare").at(-1).download, false);
  assert.equal(logs.filter((l) => l.ev === "tts-local" && l.why === "offline").length, 1);
  // The link not known down yet, but the Mac request fails on the network: the phone after all.
  const c = await phoneOrMac("Mac unreachable.", { voice: "af_heart", speed: 1 }, async () => { throw new TypeError("Load failed"); });
  assert.equal(c.type, "audio/wav");
  // A refusal is not a network failure: thrown as before.
  await assert.rejects(phoneOrMac("Refused.", { voice: "af_heart", speed: 1 }, async () => { throw Object.assign(new Error("bad"), { status: 400 }); }));
  assert.equal(networkFailure(Object.assign(new Error("x"), { name: "AbortError" })), false);
  assert.equal(networkFailure({ code: "ESLOW", status: undefined }), true);
  // Back online: unloaded again (he chose the Mac).
  let unloaded = 0;
  window.Capacitor.Plugins.AgentTTS.unload = async () => (unloaded++, {});
  offlineOver();
  assert.equal(unloaded, 1);
  offlineOver();
  assert.equal(unloaded, 1, "once");
});

console.log(`\n${passed} passed`);
