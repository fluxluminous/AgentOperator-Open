// Run: node web/tests/phonestt.test.mjs
// On-phone transcription (phonestt.js): the pure parts. The page with a fake shell is
// covered by phonestt.check.mjs.
import assert from "node:assert/strict";
import { encodeWav } from "../audio.js";
import { routeFor, notReadyText, pcm16Base64, textsMatch, contextWords, phoneTimeoutMs, sttMode, phoneSttAvailable, phoneReady, STT_MODES, STT_LABELS, STT_HELP } from "../phonestt.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

test("no shell: no setting, always the Mac", () => {
  assert.equal(phoneSttAvailable(), false);
  assert.equal(sttMode(), "mac");
  assert.equal(phoneReady(), false);
});

test("route: the Mac unless the chosen phone engine is ready", () => {
  const eng = (p, a) => ({ parakeet: { state: p }, apple: { state: a } });
  assert.deepEqual(routeFor("mac", eng("ready", "ready")), { engine: null, why: "mac" });
  assert.deepEqual(routeFor("parakeet", eng("ready", "absent")), { engine: "parakeet" });
  assert.deepEqual(routeFor("apple", eng("ready", "absent")), { engine: null, why: "absent" });
  assert.deepEqual(routeFor("apple", eng("absent", "ready")), { engine: "apple" });
  for (const st of ["downloading", "downloaded", "loading", "failed", "unsupported", "absent"]) {
    assert.equal(routeFor("parakeet", eng(st, "ready")).engine, null, st);
    assert.equal(routeFor("parakeet", eng(st, "ready")).why, st);
  }
  assert.equal(routeFor("whisper", eng("ready", "ready")).engine, null);
  assert.equal(routeFor("parakeet", {}).engine, null);
});

test("the not-ready note is plain and never offers the Mac (2026-12-17)", () => {
  for (const st of ["downloading", "loading", "downloaded", "unsupported", "failed", "absent"]) {
    for (const e of ["parakeet", "apple"]) {
      const t = notReadyText(e, st);
      assert.ok(!/Mac/.test(t), t);
      assert.ok(t.length < 80, t);
      assert.ok(!/\u2014/.test(t), "no em dash");
    }
  }
  assert.match(notReadyText("parakeet", "downloading"), /still downloading/);
});

test("settings text: three short labels, one help line each, no em dashes", () => {
  assert.deepEqual(STT_MODES, ["mac", "parakeet", "apple"]);
  assert.equal(STT_LABELS.mac, "On the Mac");
  assert.equal(STT_LABELS.parakeet, "On this phone (Parakeet)");
  assert.equal(STT_LABELS.apple, "On this phone (Apple)");
  for (const m of STT_MODES) {
    assert.ok(STT_HELP[m] && STT_HELP[m].length < 100, m);
    assert.ok(!/\u2014/.test(STT_HELP[m] + STT_LABELS[m]));
  }
});

test("pcm16Base64 matches the WAV body the Mac would get", () => {
  const n = 4000;
  const pcm = new Float32Array(n).map((_, i) => 0.9 * Math.sin(i / 7) + (i === 5 ? 3 : 0));
  pcm[6] = -1.5;
  const b = Buffer.from(pcm16Base64(pcm), "base64");
  const wav = Buffer.from(encodeWav(pcm, 16000)).subarray(44);
  assert.equal(b.length, n * 2);
  // Same samples as the WAV encoder (within one step of rounding).
  for (let i = 0; i < n; i++) assert.ok(Math.abs(b.readInt16LE(i * 2) - wav.readInt16LE(i * 2)) <= 1, `sample ${i}`);
  assert.equal(b.readInt16LE(10), 32767); // clipped
  assert.equal(b.readInt16LE(12), -32768);
  assert.equal(pcm16Base64(new Float32Array(0)), "");
});

test("pcm16Base64 handles a long clip (60 s) without a stack overflow", () => {
  const pcm = new Float32Array(16000 * 60).fill(0.1);
  assert.equal(Buffer.from(pcm16Base64(pcm), "base64").length, 16000 * 60 * 2);
});

test("textsMatch compares like the wake matcher (case, spaces, punctuation)", () => {
  assert.equal(textsMatch("Hey FitBot, log my walk.", "hey fit bot log my walk").same, true);
  const m = textsMatch("Hey Fit Bot, log my walk", "K FitBot log my walk");
  assert.equal(m.same, false);
  assert.deepEqual(m.words, [6, 5]);
  assert.equal(m.common, 3); // log, my, run
  assert.equal(textsMatch("", "").same, true);
});

test("phone timeout: 8 s, longer for long clips (0.2 s per second of audio)", () => {
  assert.equal(phoneTimeoutMs(0), 8000);
  assert.equal(phoneTimeoutMs(3), 8000);
  assert.equal(phoneTimeoutMs(40), 8000);
  assert.equal(phoneTimeoutMs(63.9), 12780); // Nov 11: timed out at 8 s
  assert.equal(phoneTimeoutMs(79.5), 15900); // took 7.8 s on his phone
  assert.equal(phoneTimeoutMs(undefined), 8000);
});

test("contextWords: session names first, his words, no repeats, at most 100", () => {
  const w = contextWords(["FitBot", "fitbot", "Operator", "", null, "x".repeat(50)]);
  assert.equal(w[0], "FitBot");
  assert.equal(w[1], "Operator");
  assert.equal(w.filter((x) => x.toLowerCase() === "fitbot").length, 1);
  assert.ok(w.includes("Tailscale") && w.includes("AgentOperator"));
  assert.ok(!w.some((x) => x.length > 40));
  assert.equal(contextWords(Array.from({ length: 300 }, (_, i) => "name" + i)).length, 100);
});

// ---------- the page's fallback contract, with a fake shell (async) ----------
// A failed, timed-out or empty phone transcription gives null or no words, so the caller
// sends the audio to the Mac; empty words never go to the bridge (a 400 there used to turn
// the text path off for the rest of the day, Nov 11).
async function atest(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}
{
  const { api } = await import("../api.js");
  const { initPhoneStt, phoneText, matchText, _engines } = await import("../phonestt.js");
  const store = new Map([["fleetvoice.sttMode", '"apple"']]);
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  const S = { answer: null };
  globalThis.window = {
    fvNative: { stt: { version: 1 } },
    Capacitor: { Plugins: { AgentSTT: {
      addListener: () => {}, status: async () => ({ engines: { apple: { state: "ready" }, parakeet: { state: "absent" } } }),
      prepare: async () => ({}), transcribe: () => S.answer(),
    } } },
  };
  const logs = [];
  initPhoneStt({ log: (ev, d) => logs.push({ ev, ...d }), flash: () => {}, names: () => [] });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(_engines().apple.state, "ready");
  const pcm = new Float32Array(16000).fill(0.1);

  await atest("phoneText: the engine fails (Apple's recognizer limit): null, logged, so the Mac gets the audio", async () => {
    S.answer = () => Promise.reject(Object.assign(new Error("Maximum number of recognizers reached"), { code: "EFAILED" }));
    assert.equal(await phoneText(pcm, { uid: "u1" }), null);
    assert.ok(logs.some((e) => e.ev === "stt-local-failed" && e.uid === "u1"));
  });

  await atest("phoneText: the shell plugin is gone mid-session: null, not a throw", async () => {
    const keep = window.Capacitor.Plugins.AgentSTT;
    window.Capacitor.Plugins.AgentSTT = { ...keep, transcribe: undefined };
    assert.equal(await phoneText(pcm, { uid: "u2" }), null);
    window.Capacitor.Plugins.AgentSTT = keep;
  });

  await atest("phoneText: heard nothing: no words (the caller sends the audio)", async () => {
    S.answer = async () => ({ text: "  ", engine: "apple", ms: 5 });
    const r = await phoneText(pcm, { uid: "u3" });
    assert.equal(r.text, "");
  });

  await atest("matchText: no words never reach the bridge and never turn the text path off", async () => {
    const calls = [];
    const keep = api.sttText;
    api.sttText = async (text) => (calls.push(text), { text, wake: null, near: null, relay: null });
    try {
      assert.equal(await matchText({ text: "", engine: "apple" }), null);
      assert.equal(await matchText({ text: "   ", engine: "apple" }), null);
      assert.equal(await matchText(null), null);
      assert.equal(calls.length, 0);
      const r = await matchText({ text: "words from the phone", engine: "apple" });
      assert.equal(r.text, "words from the phone");
      assert.deepEqual(calls, ["words from the phone"]);
    } finally {
      api.sttText = keep;
    }
  });

  await atest("matchText: an older bridge (422): null (audio) from then on; a network error is thrown for the retry", async () => {
    const keep = api.sttText;
    api.sttText = async () => { throw Object.assign(new Error("offline"), { status: 0 }); };
    await assert.rejects(matchText({ text: "words", engine: "apple" }), /offline/);
    api.sttText = async () => { throw Object.assign(new Error("old bridge"), { status: 422 }); };
    assert.equal(await matchText({ text: "words", engine: "apple" }), null);
    api.sttText = async () => ({ text: "words" });
    assert.equal(await matchText({ text: "words", engine: "apple" }), null); // remembered
    api.sttText = keep;
  });

  await atest("a fresh install starts on the phone's Parakeet and downloads it; so does a device that ran before", async () => {
    const { _setFresh, sttMode } = await import("../phonestt.js");
    const prepares = [];
    window.Capacitor.Plugins.AgentSTT.prepare = async (o) => (prepares.push(o), {});
    store.delete("fleetvoice.sttMode");
    _setFresh(true);
    const ev = [];
    initPhoneStt({ log: (e, d) => ev.push({ e, ...d }) });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sttMode(), "parakeet");
    assert.deepEqual(prepares, [{ engine: "parakeet", download: true }]);
    assert.ok(ev.some((x) => x.e === "stt-mode-default" && x.mode === "parakeet" && x.download === true));
    // A device that ran the app before, with nothing chosen or the Mac chosen: Parakeet on the
    // phone now, downloaded (2026-12-17: no Mac transcription in the iPhone app).
    for (const stored of [null, '"mac"']) {
      if (stored) store.set("fleetvoice.sttMode", stored);
      else store.delete("fleetvoice.sttMode");
      prepares.length = 0;
      _setFresh(false);
      initPhoneStt({});
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sttMode(), "parakeet");
      assert.equal(store.get("fleetvoice.sttMode"), '"parakeet"');
      assert.deepEqual(prepares, [{ engine: "parakeet", download: true }]);
    }
    prepares.length = 0;
    // A stored choice on a fresh install stays.
    store.set("fleetvoice.sttMode", '"apple"');
    _setFresh(true);
    initPhoneStt({});
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sttMode(), "apple");
    assert.deepEqual(prepares, [{ engine: "apple", download: false }]);
    _setFresh(null);
  });
}

console.log(`${passed} passed`);
