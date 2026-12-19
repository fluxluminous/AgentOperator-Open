// phonestt.js: speech to text on the phone (iPhone app only), so only text goes to the Mac.
//
// Settings > Transcription: On the Mac / On this phone (Parakeet) / On this phone (Apple). A
// fresh install of the iPhone app starts on Parakeet and downloads it (the owner, 2026-12-05,
// firstrun.js); a device that ran the app before keeps its choice (the Mac when it never chose). The shell's AgentSTT plugin (NativeTranscriber.swift) transcribes
// the same 16 kHz clip the page would upload; the page then posts only the words to
// /api/stt (text + engine, no file), where the usual wake, near-wake and relay matching runs.
//
// Never loses words: the WAV still goes into the outbox first. A phone engine that is not
// ready (downloading, failed, unloaded after a memory warning, iOS too old) or that fails on
// a clip sends that clip the old way (audio to the Mac), and says so once. A bridge without
// the text path (older build) gets the audio too.
//
// Only on the phone (the owner, 2026-12-17)
// in the iPhone app (phoneOnly) no microphone audio goes to the Mac for transcription.
// No "On the Mac" choice (a stored "mac" counts as Parakeet), no fallback, no Mac check of short
// clips, no compare, kept clips off unless he turned them on. An engine still loading is waited
// for a moment; one that is not there fails the clip with PhoneSttError (status 425: not a
// network error), and the page says so plainly. Every place that used to upload audio goes
// through sttWakeAudio / sttAudio (below), which transcribe on the phone in the iPhone app.
//
// Shells without AgentSTT (the build on his phone before this, browsers, the Mac app): no
// setting, nothing changes.
import { api } from "./api.js";
import { wavBlob } from "./audio.js";
import { FRESH_AT_LOAD, firstRunMode } from "./firstrun.js";
import { KeepGate, KEEP_DELAY_MS } from "./keepgate.js";

export const STT_MODES = ["mac", "parakeet", "apple"];
export const STT_LABELS = { mac: "On the Mac", parakeet: "On this phone (Parakeet)", apple: "On this phone (Apple)" };
export const STT_HELP = {
  mac: "Audio goes to your Mac, which turns it into text.",
  parakeet: "The Mac's own model, on the phone. One 460 MB download (use Wi-Fi). Only text is sent.",
  apple: "Apple's built-in speech. No download. Only text is sent. Weaker on agent names.",
};
// Live partial text while he talks: the clip so far, every this often (the Mac path stays
// at 2.5 s; the phone has no upload and no queue behind other clips).
export const PHONE_PARTIAL_MS = 1200;
// A phone transcription slower than this goes to the Mac instead (the engine is stuck): 8 s,
// or 0.2 s per second of audio for a long clip. On his phone (Nov 11, 83 clips, Apple) a
// clip took up to 0.11 s per second of audio (7.8 s for 79.5 s); a fixed 8 s timed out a
// 63.9 s clip that was nearly done and sent it to the Mac after the wait.
const PHONE_TIMEOUT_MS = 8000;
export function phoneTimeoutMs(clipSec) {
  return Math.max(PHONE_TIMEOUT_MS, Math.round((clipSec || 0) * 200));
}
// Words Apple's recognizer should expect besides the session names (contextual strings). The fleet's
// own names (its Macs, agents and people) come at run time from the names list (extra), never here.
const VOCAB = ["Claude", "Fable", "Opus", "Sonnet", "Codex", "Copilot", "Xcode", "GitHub", "AirPods", "Tailscale",
  "Parakeet", "Kokoro", "AgentOperator"];

const KEY = "fleetvoice.sttMode";
const COMPARE_KEY = "fleetvoice.sttCompare";
const KEEP_KEY = "fleetvoice.sttKeep"; // "off": phone-transcribed clips are not kept on the Mac

let deps = { log: () => {}, flash: () => {}, names: () => [], extra: () => [], keepBusy: () => null, keepSounding: () => false };
let lastExtra = -1; // how many of the names list reached the transcriber, logged when it changes
const engines = { parakeet: { state: "absent", progress: 0 }, apple: { state: "absent", progress: 0 } };
let toldFallback = false; // "using the Mac" is said once until the engine is ready again
let textPathMissing = false; // the bridge refused text (an older build): audio for the rest of this page

function plugin() {
  return typeof window !== "undefined" ? window.Capacitor?.Plugins?.AgentSTT || null : null;
}

/** The shell can transcribe on the phone (fvNative.stt from NativeTranscriber.swift). */
export function phoneSttAvailable() {
  return Boolean(typeof window !== "undefined" && window.fvNative?.stt?.version >= 1 && plugin());
}

/** The iPhone app with the phone engines: transcription happens here only (2026-12-17). */
export function phoneOnly() {
  return phoneSttAvailable();
}

/** The phone modes Settings offers (no "On the Mac" in the iPhone app). */
export const PHONE_STT_MODES = ["parakeet", "apple"];

export function sttMode() {
  if (!phoneSttAvailable()) return "mac";
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || '"parakeet"');
    return PHONE_STT_MODES.includes(v) ? v : "parakeet"; // a stored "mac" counts as the phone
  } catch {
    return "parakeet";
  }
}

/** A clip the phone could not transcribe (its engine not there or failing). status 425: the
 *  page's network retry and replay never treat it as the Mac being away. */
export class PhoneSttError extends Error {
  constructor(why) {
    super(why === "loading" ? "voice to text is still loading on this phone" : "voice to text failed on this phone");
    this.name = "PhoneSttError";
    this.code = "EPHONESTT";
    this.why = why;
    this.status = 425;
  }
}
/** The line on his bubble for a recording the phone could not transcribe. Pure. */
export function phoneSttLine(why) {
  return why === "loading" ? "Not sent: voice to text is still loading on this phone. Say it again in a moment." : "Not sent: this phone couldn't turn it into text. Say it again or type it.";
}
/** Why the phone has no words right now: "failed" (the engine failed or cannot run here) or "loading". */
export function phoneSttWhy() {
  return ["failed", "unsupported"].includes(engines[sttMode()]?.state) ? "failed" : "loading";
}
const READY_WAIT_MS = 5000; // a model on the phone loads in about 0.5 s (Dec 17 log)

function saveMode(m) {
  try {
    localStorage.setItem(KEY, JSON.stringify(m));
  } catch {}
}

/** Debug: also send the audio to the Mac and log whether both texts match (no words). */
export function compareOn() {
  try {
    return localStorage.getItem(COMPARE_KEY) === "on" || localStorage.getItem(COMPARE_KEY) === '"on"';
  } catch {
    return false;
  }
}

/** Which engine transcribes the next clip: {engine} or {engine: null, why}. Pure. */
export function routeFor(mode, eng) {
  if (mode === "mac" || !STT_MODES.includes(mode)) return { engine: null, why: "mac" };
  const st = eng?.[mode]?.state || "absent";
  if (st === "ready") return { engine: mode };
  return { engine: null, why: st };
}

/** Plain words for an engine that is not ready, for the one-time note and Settings. */
export function notReadyText(engine, st) {
  const name = engine === "parakeet" ? "Parakeet" : "Apple speech";
  if (st === "downloading") return `${name} is still downloading on this phone.`;
  if (st === "loading" || st === "downloaded") return `${name} is loading on this phone.`;
  if (st === "unsupported") return `${name} doesn't work on this phone. Pick the other one in Settings.`;
  if (st === "failed") return `${name} isn't working. Tap Retry in Settings.`;
  return `${name} isn't downloaded yet. It is downloading now.`;
}

/** Float32 samples from a 16-bit PCM WAV Blob (what the outbox keeps). */
export async function pcmFromWav(wav) {
  const buf = new DataView(await wav.arrayBuffer());
  let off = 12;
  while (off + 8 <= buf.byteLength) {
    const id = String.fromCharCode(buf.getUint8(off), buf.getUint8(off + 1), buf.getUint8(off + 2), buf.getUint8(off + 3));
    const len = buf.getUint32(off + 4, true);
    if (id === "data") {
      const n = Math.floor(Math.min(len, buf.byteLength - off - 8) / 2);
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = buf.getInt16(off + 8 + 2 * i, true) / 32768;
      return out;
    }
    off += 8 + len + (len & 1);
  }
  return new Float32Array(0);
}

/** Float32 samples in [-1, 1] to base64 Int16 little endian (what AgentSTT takes). */
export function pcm16Base64(pcm) {
  const n = pcm.length;
  const bytes = new Uint8Array(n * 2);
  for (let i = 0; i < n; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    const v = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
    bytes[2 * i] = v & 255;
    bytes[2 * i + 1] = (v >> 8) & 255;
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(out);
}

/** The words two engines heard, compared the way the wake matcher squashes names. Pure. */
export function textsMatch(a, b) {
  const sq = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  const wa = String(a || "").toLowerCase().match(/[a-z0-9']+/g) || [];
  const wb = String(b || "").toLowerCase().match(/[a-z0-9']+/g) || [];
  const setB = new Set(wb);
  const common = wa.filter((w) => setB.has(w)).length;
  return { same: sq(a) === sq(b), words: [wa.length, wb.length], common };
}

/** Contextual strings: session names and his usual words, then the fleet's names list
 *  (extra, dictnames.js) after them, so it never displaces them; at most 100. Pure. */
export function contextWords(names, extra = []) {
  const out = [];
  const seen = new Set();
  for (const w of [...(names || []), ...VOCAB, ...(extra || [])]) {
    const s = String(w || "").trim();
    const k = s.toLowerCase();
    if (!s || s.length > 40 || seen.has(k)) continue;
    seen.add(k);
    out.push(s);
    if (out.length >= 100) break;
  }
  return out;
}

function onEngine(e) {
  if (!e?.engine || !engines[e.engine]) return;
  const was = engines[e.engine].state;
  Object.assign(engines[e.engine], { state: e.state, progress: e.progress ?? 0, error: e.error || null });
  if (e.state === "ready") toldFallback = false;
  if (was !== e.state) deps.log("stt-local-engine", { engine: e.engine, state: e.state, ...(e.error ? { error: String(e.error).slice(0, 80) } : {}) });
  renderSettings();
}

async function refresh() {
  const P = plugin();
  if (!P) return;
  try {
    const s = await P.status();
    for (const k of Object.keys(engines)) if (s?.engines?.[k]) Object.assign(engines[k], s.engines[k]);
  } catch {}
  renderSettings();
}

/** Get the chosen engine ready. download: only on his choice in Settings (or Retry). */
async function prepare(engine, download) {
  const P = plugin();
  if (!P || !engines[engine]) return;
  try {
    const s = await P.prepare({ engine, download });
    for (const k of Object.keys(engines)) if (s?.engines?.[k]) Object.assign(engines[k], s.engines[k]);
  } catch (err) {
    deps.log("stt-local-prepare-failed", { engine, err: String(err?.message || err).slice(0, 120) });
  }
  renderSettings();
}

let freshOverride = null;
const fresh = () => (freshOverride ?? FRESH_AT_LOAD);
/** Tests: treat this device as a fresh install (true), one that ran before (false), or as loaded (null). */
export function _setFresh(v) {
  freshOverride = v;
}

/** Once, at boot: listen to the shell and load the chosen engine (download only on a fresh
 *  install's first start, or his choice in Settings). */
export function initPhoneStt({ log, flash, names, extra, keepBusy, keepSounding } = {}) {
  deps = { log: log || deps.log, flash: flash || deps.flash, names: names || deps.names, extra: extra || deps.extra, keepBusy: keepBusy || deps.keepBusy, keepSounding: keepSounding || deps.keepSounding };
  if (!phoneSttAvailable()) return false;
  let stored = null;
  try {
    stored = localStorage.getItem(KEY);
  } catch {}
  // The phone's own Parakeet: the Mac's model, his pick since 2026-11-12 (V-019).
  const first = firstRunMode({ stored, fresh: fresh(), available: true, phone: "parakeet" });
  if (first.write) {
    saveMode(first.write);
    deps.log("stt-mode-default", { mode: first.write, fresh: fresh(), download: first.download });
  }
  const P = plugin();
  P.addListener?.("engine", onEngine);
  refresh().then(() => {
    const m = sttMode();
    if (m !== "mac") prepare(m, first.download); // a fresh install: download now, as if he chose it
  });
  renderSettings();
  return true;
}

async function setMode(m) {
  if (!STT_MODES.includes(m)) return;
  saveMode(m);
  toldFallback = false;
  deps.log("stt-mode", { mode: m });
  if (m !== "mac") await prepare(m, true); // his choice: download now if needed
  else plugin()?.unload?.({ why: "mode mac" }).catch?.(() => {});
  renderSettings();
}

/** A phone mode is chosen and its engine is ready now. */
export function phoneReady() {
  const m = sttMode();
  return m !== "mac" && Boolean(routeFor(m, engines).engine);
}

/** The clip's words from the phone engine, or null (then the Mac transcribes it as before).
 * partial: live text of the clip so far (skipped, null, while the engine is busy).
 * quiet: a wake check (no stt-local line per probe). */
export async function phoneText(pcm, { uid = null, partial = false, quiet = false } = {}) {
  const mode = sttMode();
  if (mode === "mac" || !pcm?.length) return null;
  let r = routeFor(mode, engines);
  if (!r.engine && !partial && phoneOnly() && ["downloaded", "loading", "absent"].includes(r.why)) {
    // The iPhone app has no Mac to fall back on: load (or fetch) it and wait a moment.
    if (r.why !== "loading") prepare(mode, r.why === "absent");
    const t0 = Date.now();
    while (Date.now() - t0 < READY_WAIT_MS && ["downloaded", "loading"].includes(engines[mode].state)) await new Promise((ok) => setTimeout(ok, 150));
    r = routeFor(mode, engines);
  }
  if (!r.engine) {
    if (!partial) {
      deps.log("stt-local-fallback", { uid, engine: mode, why: r.why });
      if (!toldFallback) {
        toldFallback = true;
        deps.flash(notReadyText(mode, r.why), 4000);
      }
      // Loaded again after a memory warning or a launch: the next clip can use it.
      if (r.why === "downloaded") prepare(mode, false);
    }
    return null;
  }
  const t0 = performance.now();
  let timer = null;
  const context = contextWords(deps.names(), deps.extra());
  const extraIn = context.length - contextWords(deps.names()).length;
  if (extraIn !== lastExtra) {
    lastExtra = extraIn;
    deps.log("stt-context", { words: context.length, names: extraIn }); // counts only, never the names
  }
  try {
    // A late answer after the timeout is dropped here: that clip has gone to the Mac.
    const res = await Promise.race([
      plugin().transcribe({ uid: uid || "", engine: r.engine, pcm: pcm16Base64(pcm), partial, context }),
      new Promise((_, bad) => (timer = setTimeout(() => bad(new Error("phone transcription timed out")), phoneTimeoutMs(pcm.length / 16000)))),
    ]);
    if (res?.skipped) return null;
    const out = { text: String(res?.text || "").trim(), engine: r.engine, ms: res?.ms ?? Math.round(performance.now() - t0), clipSec: Math.round((pcm.length / 16000) * 10) / 10 };
    if (!partial && !quiet) deps.log("stt-local", { uid, engine: out.engine, ms: out.ms, clipSec: out.clipSec, chars: out.text.length, rttMs: Math.round(performance.now() - t0) });
    return out;
  } catch (err) {
    if (partial) return null;
    const code = err?.code || "";
    deps.log("stt-local-failed", { uid, engine: r.engine, code, err: String(err?.message || err).slice(0, 120) });
    if (code === "ENOTREADY") engines[r.engine].state = "loading"; // it said so; events bring the real state
    if (!toldFallback) {
      toldFallback = true;
      deps.flash(phoneOnly() ? "Phone transcription failed." : "Phone transcription failed. Using the Mac.", 4000);
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** sttWake for a recording, on the phone in the iPhone app (never the audio to the Mac): its
 *  words from the phone engine, matched for wake phrases by the bridge on the text. Nothing
 *  heard: {text: ""}. Engine not there or failing: PhoneSttError. wav: a WAV Blob or Float32 PCM. */
export async function phoneSttWake(wav, { meta = null, purpose = null, wake = null, uid = null } = {}) {
  const pcm = wav instanceof Float32Array ? wav : await pcmFromWav(wav);
  const local = await phoneText(pcm, { uid, quiet: purpose === "wake" });
  if (!local) throw new PhoneSttError(phoneSttWhy());
  const none = { text: "", wake: null, near: null, relay: null };
  if (!local.text) return none;
  return (await matchText(local, { meta, purpose, wake })) || { ...none, text: local.text };
}

/** The one door for a recording's words with wake matching: the phone in the iPhone app, else the Mac. */
export function sttWakeAudio(wav, opts = {}) {
  return phoneOnly() ? phoneSttWake(wav, opts) : api.sttWake(wav, opts);
}
/** The same for plain words (api.stt). */
export function sttAudio(wav, signal, meta = null, purpose = null) {
  return phoneOnly() ? phoneSttWake(wav, { meta, purpose }).then((r) => r.text) : api.stt(wav, signal, meta, purpose);
}

/** api.sttWake's answer for words from the phone: the bridge matches wake phrases and relays
 * on the text. null when the bridge has no text path (older build): send the audio instead.
 * null for no words too: the phone heard nothing, so the Mac hears the audio (and an empty
 * text field reaches the bridge as missing, a 400 that used to turn the text path off). */
export async function matchText(local, { meta = null, purpose = null, wake = null } = {}) {
  if (textPathMissing || !String(local?.text || "").trim()) return null;
  try {
    return await api.sttText(local.text, { engine: local.engine, meta, purpose, wake });
  } catch (err) {
    if (err?.status === 400 || err?.status === 422) {
      textPathMissing = true;
      deps.log("stt-local-no-text-path", { status: err.status });
      return null;
    }
    throw err; // network errors: the caller retries as for audio
  }
}

/** Compare mode (localStorage fleetvoice.sttCompare = "on"): the audio goes to the Mac too, in
 * the background, and only whether the two texts match and both timings are logged. */
export function maybeCompare(uid, pcm, local) {
  if (!local || !compareOn() || phoneOnly()) return; // the iPhone app: no audio to the Mac (2026-12-17)
  const t0 = performance.now();
  api.stt(wavBlob(pcm, 16000))
    .then((mac) => {
      const m = textsMatch(local.text, mac);
      deps.log("stt-compare", { uid, engine: local.engine, phoneMs: local.ms, macMs: Math.round(performance.now() - t0), same: m.same, words: m.words, common: m.common, clipSec: local.clipSec });
    })
    .catch((err) => deps.log("stt-compare-failed", { uid, err: String(err?.message || err).slice(0, 80) }));
}

// ---------- Kept clips (2026-11-12) ----------
// A phone-transcribed clip used to leave no trace but its words, so a wrong one
// for "go ahead") could not be replayed. Now the last 20 are kept on the
// Mac (bridge sttdebug.py: owner-only files, rotated, never leave the Mac) with the phone's
// words; voice/scripts/stt-compare.sh runs them through the Mac's Parakeet. On by default
// for now; Settings > Transcription turns it off. Uploaded through keepgate.js (2026-12-09):
// never ahead of speech, one at a time.
export { KEEP_DELAY_MS };
// The app's speech state comes through deps at each look (initPhoneStt keepBusy, keepSounding).
export const keepGate = new KeepGate({ busy: () => deps.keepBusy(), sounding: () => deps.keepSounding(), log: (ev, d) => deps.log(ev, d) });

export function keepOn() {
  try {
    const v = localStorage.getItem(KEEP_KEY);
    // The iPhone app (2026-12-17): off unless he turned it on himself.
    if (phoneOnly()) return v === "on" || v === '"on"';
    return v !== "off" && v !== '"off"';
  } catch {
    return true;
  }
}

function setKeep(on) {
  try {
    localStorage.setItem(KEEP_KEY, on ? "on" : "off");
  } catch {}
  deps.log("stt-keep", { on });
}

/** In the background: the clip as the phone engine got it, with its words. */
export function keepPhoneClip(uid, wav, local, extra = {}) {
  if (!uid || !wav || !local?.text || !keepOn()) return;
  const meta = { engine: local.engine, phone_text: local.text, phone_ms: local.ms, clip_sec: local.clipSec, ...extra };
  if (meta.voicedSec != null) meta.voiced_sec = meta.voicedSec;
  if (meta.trimMs != null) meta.trim_ms = meta.trimMs;
  delete meta.voicedSec;
  delete meta.trimMs;
  const p = keepGate.add(uid, () => api.sttDebug(uid, wav, meta)); // waits its turn behind speech (keepgate.js)
  kept.set(uid, p);
  p.finally(() => setTimeout(() => kept.get(uid) === p && kept.delete(uid), 60000));
}
const kept = new Map(); // uid -> its upload, so the Mac's words follow the clip

/** The Mac's words for a kept clip (the guard asked the Mac too). */
export function keepMacText(uid, text, guard) {
  if (!uid || !keepOn()) return;
  Promise.resolve(kept.get(uid)).then(() => api.sttDebug(uid, null, { mac_text: String(text || ""), guard })).catch(() => {});
}

// ---------- Settings (iPhone app only) ----------
function stateLine(engine) {
  const e = engines[engine];
  const st = e.state;
  if (st === "ready") return engine === "parakeet" ? "Ready. Loaded on the phone." : "Ready.";
  if (st === "downloading") return `Downloading ${Math.round((e.progress || 0) * 100)}%. Keep the app open.`;
  if (st === "loading") return "Loading the model...";
  if (st === "downloaded") return "Downloaded. Loads when it is needed.";
  if (st === "unsupported") return e.error || (engine === "apple" ? "Needs iOS 26 or later." : "Not supported on this phone.");
  if (st === "failed") return e.error || "Something went wrong. Tap Retry.";
  return engine === "parakeet" ? "Not downloaded yet." : "Needs a one-time download from Apple.";
}

export function renderSettings() {
  if (typeof document === "undefined" || !phoneSttAvailable()) return;
  const card = document.querySelector("#settingsSheet .sheet-card");
  if (!card) return;
  let sec = document.getElementById("sttSection");
  if (!sec) {
    sec = document.createElement("section");
    sec.id = "sttSection";
    sec.innerHTML =
      "<h3>Transcription</h3>" +
      '<div class="voice-row"><label for="sttMode">Turn speech into text</label><select id="sttMode"></select></div>' +
      '<p class="hint" id="sttHelp"></p>' +
      '<p class="hint" id="sttState" role="status"></p>' +
      '<div class="toggles"><button id="sttAction" class="btn small" type="button" hidden></button> ' +
      '<button id="sttRemove" class="btn small ghost" type="button" hidden>Delete Parakeet (460 MB)</button></div>';
    // The clips for checking: in Settings > Advanced (settingsfold.js moves this section there).
    const keep = document.createElement("section");
    keep.id = "sttKeepSection";
    keep.hidden = true;
    keep.innerHTML =
      "<h3>Transcription clips</h3>" +
      '<label class="check" id="sttKeepRow" hidden><input type="checkbox" id="sttKeep"> Keep the last 20 clips on the Mac for checking</label>' +
      '<p class="hint" id="sttKeepHelp" hidden>The audio of what the phone transcribed, with its words. Stays on your Mac, only the newest 20.</p>';
    card.appendChild(keep);
    // Right after Listening, so it sits with the other speech settings.
    const listening = [...card.querySelectorAll("section")].find((s) => s.querySelector("h3")?.textContent === "Listening");
    if (listening) listening.after(sec);
    else card.appendChild(sec);
    const sel = sec.querySelector("#sttMode");
    for (const m of phoneOnly() ? PHONE_STT_MODES : STT_MODES) {
      const o = document.createElement("option");
      o.value = m;
      o.textContent = STT_LABELS[m];
      sel.appendChild(o);
    }
    sel.addEventListener("change", () => setMode(sel.value));
    keep.querySelector("#sttKeep").addEventListener("change", (e) => setKeep(e.target.checked));
    sec.querySelector("#sttAction").addEventListener("click", () => {
      const m = sttMode();
      if (m !== "mac") prepare(m, true);
    });
    sec.querySelector("#sttRemove").addEventListener("click", async () => {
      try {
        await plugin()?.remove?.();
      } catch {}
      deps.log("stt-local-removed", {});
      refresh();
    });
  }
  const m = sttMode();
  const sel = sec.querySelector("#sttMode");
  if (sel.value !== m) sel.value = m;
  sec.querySelector("#sttHelp").textContent = STT_HELP[m];
  const st = sec.querySelector("#sttState");
  const act = sec.querySelector("#sttAction");
  if (m === "mac") {
    st.textContent = "";
    st.hidden = true;
    act.hidden = true;
  } else {
    const s = engines[m].state;
    st.hidden = false;
    st.textContent = stateLine(m);
    act.hidden = !["absent", "failed"].includes(s);
    act.textContent = s === "failed" ? "Retry" : m === "parakeet" && engines[m].progress > 0 ? "Continue download" : "Download";
  }
  const keep = document.getElementById("sttKeepSection");
  if (keep) {
    keep.hidden = m === "mac";
    keep.querySelector("#sttKeepRow").hidden = m === "mac";
    keep.querySelector("#sttKeepHelp").hidden = m === "mac";
    keep.querySelector("#sttKeep").checked = keepOn();
  }
  const pk = engines.parakeet.state;
  sec.querySelector("#sttRemove").hidden = !(m !== "parakeet" && ["downloaded", "ready"].includes(pk));
}

/** Tests: the engine table as the page sees it. */
export function _engines() {
  return engines;
}
