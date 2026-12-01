// phonetts.js: text to speech on the phone (iPhone app only), so only text comes from the Mac.
//
// Voice output can be local too, so only text ever goes over the internet.
// Settings > Voice: On the Mac (default, as before) / On this phone. The shell's AgentTTS
// plugin (NativeSpeaker.swift) runs Kokoro-82M in Core ML (FluidAudio), the model the Mac runs,
// with the same voice ids and the same speed handling (the speed is part of the synthesis,
// as on the bridge; the live speed control stays a playback rate on the clip).
//
// One playback path: app.js still asks for one clip per (sentence, voice, speed) through
// ttsCached. This file only decides where that clip is made (routeFor) and returns the same
// kind of thing the bridge does, an audio Blob (WAV instead of mp3). The queue, the clip
// cache, pause, scrub, previous and next, the highlight, the speaking indicator, the route
// hold, Talk-back mute and confirm-only never see the difference.
//
// A clip the phone cannot make goes to the Mac, said once per reason: the model is not on
// the phone or not loaded yet, it failed or timed out, the voice is a blend (blends stay on
// the Mac: losing blends on the phone is acceptable), or the voice is
// not an English one. Never Apple's system voice.
//
// Shells without AgentTTS (older builds, browsers, the Mac app): no setting, nothing changes.

export const TTS_MODES = ["mac", "phone"];
export const TTS_LABELS = { mac: "On the Mac", phone: "On this phone" };
export const TTS_SIZE_MB = 90; // the Kokoro Core ML chain, its word-to-sound model and dictionary (measured on disk: 90 MB, 93 with the voices)
export const TTS_HELP = {
  mac: "Your Mac makes the speech and sends the audio.",
  phone: `The same Kokoro voices, made on the phone. One ${TTS_SIZE_MB} MB download (use Wi-Fi). Only text comes from the Mac. Blended voices still come from the Mac.`,
};
// A sentence the phone has not finished after this long goes to the Mac instead.
const PHONE_TIMEOUT_MS = 12000;

const KEY = "fleetvoice.ttsMode";
const BRITISH_KEY = "fleetvoice.ttsBritish"; // "mac": British voices (bf_, bm_) stay on the Mac

let deps = { log: () => {}, flash: () => {}, voices: () => [] };
const engine = { state: "absent", progress: 0, error: null, sizeMB: TTS_SIZE_MB, caution: false };
const told = new Set(); // reasons already said ("using the Mac"), until the engine is ready again
const madeBy = new Map(); // clip key -> "phone" | "mac" (for the first-audio line), newest last

function plugin() {
  return typeof window !== "undefined" ? window.Capacitor?.Plugins?.AgentTTS || null : null;
}

/** The shell can speak on the phone (fvNative.tts from NativeSpeaker.swift). */
export function phoneTtsAvailable() {
  return Boolean(typeof window !== "undefined" && window.fvNative?.tts?.version >= 1 && plugin());
}

export function ttsMode() {
  if (!phoneTtsAvailable()) return "mac";
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || '"mac"');
    return TTS_MODES.includes(v) ? v : "mac";
  } catch {
    return "mac";
  }
}

// The crash guard. It once rewrote the user's "On this phone" to "On the
// Mac" after iOS ended the app in the background mid-sentence. Now the setting is never
// rewritten: a crash of the speech model holds speech on the Mac for this launch only (the next
// launch tries the phone again), with a note in Settings and a flash; choosing "On this phone"
// again ends the hold. A new shell tells a crash (a fault signal it wrote down) from an end by
// iOS (nothing written: not counted). An older shell cannot tell them apart and reports both as
// crashed: the hold is still for one launch only, and the setting stays.
let crashHold = false;
let shellHolds = false; // the shell keeps the owner's setting itself (status hold: true)

/** Where speech is made now: the owner's setting, or the Mac while held after a crash. */
export function effectiveMode() {
  return crashHold ? "mac" : ttsMode();
}
export function crashHeld() {
  return crashHold;
}
/** The line Settings shows while held. */
export const CRASH_HOLD_TEXT = "Paused after the phone voice crashed the app: the Mac speaks until the app restarts. Tap Try the phone again to use it now.";
export const CRASH_FLASH_TEXT = "The phone voice crashed the app last time. The Mac speaks for now; your setting is kept.";

function saveMode(m) {
  try {
    localStorage.setItem(KEY, JSON.stringify(m));
  } catch {}
}

/** British voices on the phone are read with the American pronunciation dictionary (the
 * phone build has no British one). Switch: localStorage fleetvoice.ttsBritish = "mac". */
export function britishOnMac(get = (k) => localStorage.getItem(k)) {
  try {
    const v = get(BRITISH_KEY);
    return v === "mac" || v === '"mac"';
  } catch {
    return false;
  }
}

/** What kind of voice id this is. Pure. (NativeSpeakerPure.swift voiceKind is the same rule.) */
export function voiceKind(voice) {
  const v = String(voice || "");
  if (v.startsWith("my:") || v.startsWith("mix:")) return "blend";
  if (/^a[fm]_[a-z0-9]+$/.test(v)) return "american";
  if (/^b[fm]_[a-z0-9]+$/.test(v)) return "british";
  return "other";
}

/** Where the next clip is made: {where: "phone"} or {where: "mac", why}. Pure.
 * why: mac (the owner's setting), the engine's state when it is not ready, blend, language, british. */
export function routeFor(mode, eng, voice, { britishMac = false } = {}) {
  if (mode !== "phone") return { where: "mac", why: "mac" };
  const kind = voiceKind(voice);
  if (kind === "blend") return { where: "mac", why: "blend" };
  if (kind === "other") return { where: "mac", why: "language" };
  if (kind === "british" && britishMac) return { where: "mac", why: "british" };
  const st = eng?.state || "absent";
  if (st !== "ready") return { where: "mac", why: st };
  return { where: "phone" };
}

/** Plain words, said once, for a clip that goes to the Mac although the owner chose the phone. */
export function fallbackText(why) {
  if (why === "blend") return "Blended voices still come from the Mac.";
  if (why === "language" || why === "british") return "This voice still comes from the Mac.";
  if (why === "downloading") return "The phone voice is still downloading. Using the Mac for now.";
  if (why === "loading" || why === "downloaded") return "The phone voice is loading. Using the Mac for now.";
  if (why === "unsupported") return "The phone voice doesn't work on this phone. Using the Mac.";
  if (why === "failed" || why === "error") return "The phone voice isn't working. Using the Mac.";
  return "The phone voice isn't downloaded yet. Using the Mac.";
}

/** The bridge's synthesis speed rule (voices.py clamp_synth_speed): 0.5 to 2, three decimals.
 *  Pure. A faster saved speed (up to 4) reaches this as voicespeed.js synthSpeed + playbackRate. */
export function clampSpeed(speed) {
  const s = Number(speed);
  return Math.round(Math.min(2, Math.max(0.5, Number.isFinite(s) ? s : 1)) * 1000) / 1000;
}

/** base64 WAV from the shell to a Blob the queue plays like the bridge's mp3. */
export function wavBlobFromBase64(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: "audio/wav" });
}

// ---------- the Mac's word-to-sound step ----------
// The Mac's word-to-sound step is reused, with no duplicate code doing the same thing, and the
// audio itself stays on the phone. Each live sentence event carries "ph", the phonemes the Mac's
// misaki made for it (bridge phonemes.py), inside the message that already brings the text: no
// new request. They are kept here by the sentence's text, and a phone clip of that text passes
// them to the shell, which speaks them as they are (NativeSpeaker.swift, synthesizeFromPhonemes).
// A clip with none (a replay of older text, the bridge's worker not ready, an older bridge) is
// read by the phone's own step from the spelled text, as before. Shells that do not know "ph"
// (build 2611181450) ignore it and read the text.
const PH_MAX = 400;
const phonemeMap = new Map(); // sentence text -> ["phonemes", ...] (one a 510-phoneme pass), newest last

/** A sentence event's phonemes (ev.text, ev.ph), kept for the clip of that text. */
export function notePhonemes(text, ph) {
  if (!text || !Array.isArray(ph) || !ph.length || !ph.every((p) => typeof p === "string" && p && p.length <= 510)) return;
  const k = String(text);
  phonemeMap.delete(k);
  phonemeMap.set(k, ph);
  while (phonemeMap.size > PH_MAX) phonemeMap.delete(phonemeMap.keys().next().value);
}

/** The Mac's phonemes for a clip's text: {ph, lead} or null. A clip that starts with a short
 * preface ("From earlier:", "Fable.") before a known sentence gets that sentence's
 * phonemes and the preface as lead (the shell reads the lead itself). Pure on the map. */
export function phonemesFor(text) {
  const t = String(text || "");
  const ph = phonemeMap.get(t);
  if (ph) return { ph, lead: "" };
  for (let i = t.indexOf(" "); i > 0 && i <= 60; i = t.indexOf(" ", i + 1)) {
    const rest = phonemeMap.get(t.slice(i + 1));
    if (rest) return { ph: rest, lead: t.slice(0, i) };
  }
  return null;
}

/** What the shell's synthesize gets: the text, and the Mac's phonemes when known. */
function synthArgs(text, voice, speed) {
  const p = phonemesFor(text);
  return p ? { text, voice, speed, ph: p.ph, lead: p.lead } : { text, voice, speed };
}

const clipKey = (text, opts) => `${opts?.voice}|${opts?.speed}|${text}`;
function noteMade(text, opts, where, t0) {
  const k = clipKey(text, opts);
  madeBy.delete(k);
  madeBy.set(k, { where, t0 });
  while (madeBy.size > 120) madeBy.delete(madeBy.keys().next().value);
}

function tell(why) {
  if (told.has(why)) return;
  told.add(why);
  deps.flash(fallbackText(why), 4000);
}

function onEngine(e) {
  if (!e) return;
  const was = engine.state;
  Object.assign(engine, { state: e.state || engine.state, progress: e.progress ?? 0, error: e.error || null });
  if (e.sizeMB) engine.sizeMB = e.sizeMB;
  if (e.caution != null) engine.caution = Boolean(e.caution);
  if (engine.state === "ready") for (const w of [...told]) if (!["blend", "language", "british"].includes(w)) told.delete(w);
  if (was !== engine.state) deps.log("tts-local-engine", { state: engine.state, ...(e.error ? { error: String(e.error).slice(0, 80) } : {}) });
  renderSettings();
}

/** The plain English voices in use (sessions, the system voice), for the shell to fetch
 * their small voice files ahead of time. */
function wantedVoices() {
  const out = new Set();
  try {
    for (const v of deps.voices() || []) if (["american", "british"].includes(voiceKind(v))) out.add(v);
  } catch {}
  return [...out].slice(0, 40);
}

async function refresh() {
  const P = plugin();
  if (!P) return null;
  try {
    const s = await P.status();
    if (s?.engine) onEngine(s.engine);
    return s;
  } catch {
    return null;
  }
}

/** Get the engine ready. download: only on the owner's choice in Settings (or Retry). */
async function prepare(download) {
  const P = plugin();
  if (!P) return;
  try {
    const s = await P.prepare({ download, voices: wantedVoices() });
    if (s?.engine) onEngine(s.engine);
  } catch (err) {
    deps.log("tts-local-prepare-failed", { err: String(err?.message || err).slice(0, 120) });
  }
  renderSettings();
}

function configure() {
  // The owner's setting goes to a shell that holds by itself; an older shell keeps the Mac for this launch
  // (it rewrote its own copy at the crash, and the next launch sends the owner's setting again).
  const mode = shellHolds ? ttsMode() : effectiveMode();
  plugin()?.configure?.({ mode, british: britishOnMac() ? "mac" : "phone" })?.catch?.(() => {});
}

/** Once, at boot: listen to the shell and load (never download) the engine if the owner chose it. */
export function initPhoneTts({ log, flash, voices } = {}) {
  deps = { log: log || deps.log, flash: flash || deps.flash, voices: voices || deps.voices };
  if (!phoneTtsAvailable()) return false;
  plugin().addListener?.("engine", onEngine);
  refresh().then((s) => {
    shellHolds = s?.hold === true;
    // The speech model crashed the app last time: the Mac speaks for this launch; the owner's setting stays.
    if (s?.crashed && ttsMode() === "phone") {
      crashHold = true;
      deps.log("tts-local-crashed", { held: true, kept: "phone", signal: s.signal ?? null, shellTells: shellHolds });
      deps.flash(CRASH_FLASH_TEXT, 6000);
    } else if (s?.ended && ttsMode() === "phone") {
      deps.log("tts-local-ended", { counted: false }); // iOS ended it mid-sentence: not a crash
    }
    configure();
    if (effectiveMode() === "phone") prepare(false);
    renderSettings();
  });
  renderSettings();
  return true;
}

/** After the sessions are known: the shell fetches the voice files it lacks (about 3 MB each). */
export function syncPhoneVoices() {
  if (effectiveMode() !== "phone" || !["ready", "loading"].includes(engine.state)) return;
  const v = wantedVoices();
  if (v.length) plugin()?.voices?.({ voices: v })?.catch?.(() => {});
}

async function setMode(m) {
  if (!TTS_MODES.includes(m)) return;
  saveMode(m);
  told.clear();
  const resumed = crashHold;
  crashHold = false; // the owner's choice now ends a hold after a crash
  deps.log("tts-mode", { mode: m, resumed: resumed || undefined });
  configure();
  if (resumed) plugin()?.configure?.({ mode: m, resume: true })?.catch?.(() => {});
  if (m === "phone") await prepare(true); // the owner's choice: download now if needed
  else plugin()?.unload?.({ why: "mode mac" })?.catch?.(() => {});
  renderSettings();
}

/** One sentence made on the phone: an audio Blob, or null (then the Mac makes it, as before). */
export async function phoneClip(text, opts) {
  const mode = effectiveMode();
  if (mode !== "phone" || !text) return null;
  const voice = opts?.voice || "af_heart";
  const r = routeFor(mode, engine, voice, { britishMac: britishOnMac() });
  if (r.where !== "phone") {
    deps.log("tts-local-fallback", { why: r.why, voice: voiceKind(voice) === "blend" ? "blend" : voice });
    tell(r.why);
    // On disk but not in memory (a launch, a memory warning): load it for the next sentence.
    if (r.why === "downloaded") prepare(false);
    return null;
  }
  const t0 = performance.now();
  try {
    const args = synthArgs(text, voice, clampSpeed(opts?.speed));
    const res = await Promise.race([
      plugin().synthesize(args),
      new Promise((_, bad) => setTimeout(() => bad(new Error("phone speech timed out")), PHONE_TIMEOUT_MS)),
    ]);
    if (!res?.wav) throw new Error("no audio");
    const blob = wavBlobFromBase64(res.wav);
    // g2p: whose word-to-sound step the shell used ("mac": the event's phonemes; an older shell
    // answers nothing: "phone"). ph: the page had the Mac's phonemes to pass.
    deps.log("tts-local", { ms: res.ms ?? Math.round(performance.now() - t0), chars: text.length, voice, cached: false, where: "phone",
      sec: res.sec ?? null, rttMs: Math.round(performance.now() - t0), g2p: res.g2p || "phone", ph: Boolean(args.ph) });
    return blob;
  } catch (err) {
    const code = err?.code || "";
    deps.log("tts-local-failed", { code, voice, chars: text.length, err: String(err?.message || err).slice(0, 120) });
    if (code === "ENOTREADY") engine.state = "loading"; // events bring the real state
    tell(code === "ENOTREADY" ? "loading" : "error");
    return null;
  }
}

// ---------- no service: the phone speaks what already arrived ----------
// Out of cell service mid-reply, the text of the next sentences is on the phone but their audio
// is on the Mac. With the phone voice downloaded (Settings > Voice, even when set to "On the
// Mac"), those sentences are made here instead of waiting for the Mac. Same Kokoro model, same
// voice ids and speed, so the voice does not change. Loaded only for this (memory), and
// unloaded again when the link is back if the owner chose the Mac (offlineOver).
const LOAD_WAIT_MS = 15000; // a model on disk loads in a few seconds (measured)
let offlineLoaded = false;

/** The phone can make this voice without the Mac: the model is on the phone (loaded or not)
 * and the voice is a plain English one. Pure on the engine state. */
export function phoneCanCover(voice, eng = engine) {
  if (!phoneTtsAvailable()) return false;
  if (!["american", "british"].includes(voiceKind(voice || "af_heart"))) return false;
  return ["ready", "downloaded", "loading"].includes(eng?.state);
}

/** A network failure (not a refusal): worth trying the phone instead. */
export function networkFailure(err) {
  if (!err || err.name === "AbortError") return false;
  const s = err.status;
  return s === undefined || s === null || s === 0 || err.code === "ESLOW" || err.name === "TypeError";
}

async function readyWithin(ms) {
  if (engine.state === "ready") return true;
  if (!["downloaded", "loading"].includes(engine.state)) return false;
  if (engine.state === "downloaded") {
    offlineLoaded = true;
    deps.log("tts-local-offline-load", {});
    prepare(false);
  }
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    await new Promise((r) => setTimeout(r, 200));
    if (engine.state === "ready") return true;
    if (!["downloaded", "loading"].includes(engine.state)) return false;
  }
  return false;
}

/** One sentence made on the phone because the Mac cannot be reached: a Blob, or null. */
export async function offlineClip(text, opts, why = "offline") {
  const voice = opts?.voice || "af_heart";
  if (!text || !phoneCanCover(voice)) return null;
  const t0 = performance.now();
  try {
    if (!(await readyWithin(LOAD_WAIT_MS))) return null;
    const res = await Promise.race([
      plugin().synthesize(synthArgs(text, voice, clampSpeed(opts?.speed))),
      new Promise((_, bad) => setTimeout(() => bad(new Error("phone speech timed out")), PHONE_TIMEOUT_MS)),
    ]);
    if (!res?.wav) throw new Error("no audio");
    deps.log("tts-local", { ms: res.ms ?? Math.round(performance.now() - t0), chars: text.length, voice, cached: false, where: "phone", why, rttMs: Math.round(performance.now() - t0), g2p: res.g2p || "phone" });
    return wavBlobFromBase64(res.wav);
  } catch (err) {
    deps.log("tts-local-failed", { code: err?.code || "", voice, chars: text.length, why, err: String(err?.message || err).slice(0, 120) });
    return null;
  }
}

/** The link is back: a model loaded only for the outage goes again if the owner chose the Mac. */
export function offlineOver() {
  if (!offlineLoaded) return;
  offlineLoaded = false;
  if (ttsMode() === "mac") plugin()?.unload?.({ why: "back online" })?.catch?.(() => {});
}

/** The provider: the clip for (text, voice, speed) from the phone, else from mac() (the
 * bridge request, with its retries). What app.js's ttsCached calls for a clip it does not have.
 * offline(): the Mac cannot be reached right now: the phone makes it if it can (offlineClip),
 * and a Mac request that fails on the network falls back to the phone too. */
export async function phoneOrMac(text, opts, mac, { offline = () => false } = {}) {
  const t0 = performance.now();
  const local = await phoneClip(text, opts);
  if (local) {
    noteMade(text, opts, "phone", t0);
    return local;
  }
  if (offline() && phoneCanCover(opts?.voice)) {
    const blob = await offlineClip(text, opts);
    if (blob) {
      noteMade(text, opts, "phone", t0);
      return blob;
    }
  }
  let blob;
  try {
    blob = await mac();
  } catch (err) {
    if (!networkFailure(err) || !phoneCanCover(opts?.voice)) throw err;
    const b = await offlineClip(text, opts, "mac-failed");
    if (!b) throw err;
    noteMade(text, opts, "phone", t0);
    return b;
  }
  if (phoneTtsAvailable()) {
    // The same numbers for the Mac, so the two can be compared from the log.
    deps.log("tts-local", { ms: Math.round(performance.now() - t0), chars: String(text).length,
      voice: voiceKind(opts?.voice) === "blend" ? "blend" : opts?.voice, cached: false, where: "mac" });
    noteMade(text, opts, "mac", t0);
  }
  return blob;
}

/** A clip of a fresh run starts sounding (the queue was not yet playing): how long from asking
 * for it to audio. cold: it was the first clip of the run (audio.js item.cold). */
export function clipSounded(text, opts, { cold = false, askedAt = 0 } = {}) {
  if (!phoneTtsAvailable() || !cold) return;
  const m = madeBy.get(clipKey(text, opts));
  const now = performance.now();
  const made = m && askedAt && m.t0 >= askedAt - 5;
  deps.log("tts-first-audio", { ms: Math.round(now - (askedAt || m?.t0 || now)), chars: String(text).length,
    voice: voiceKind(opts?.voice) === "blend" ? "blend" : opts?.voice, where: m?.where || "mac", cached: !made });
}

// ---------- Settings (iPhone app only) ----------
function stateLine() {
  const st = engine.state;
  if (st === "ready") return "Ready. Loaded on the phone.";
  if (st === "downloading") return `Downloading ${Math.round((engine.progress || 0) * 100)}%. Keep the app open.`;
  if (st === "loading") return "Loading the voice...";
  if (st === "downloaded") return "Downloaded. Loads when it is needed.";
  if (st === "unsupported") return engine.error || "Not supported on this phone.";
  if (st === "failed") return engine.error || "Something went wrong. Tap Retry.";
  return "Not downloaded yet.";
}

export function renderSettings() {
  if (typeof document === "undefined" || !phoneTtsAvailable()) return;
  const card = document.querySelector("#settingsSheet .sheet-card");
  if (!card) return;
  let sec = document.getElementById("ttsSection");
  if (!sec) {
    sec = document.createElement("section");
    sec.id = "ttsSection";
    sec.innerHTML =
      "<h3>Voice</h3>" +
      '<div class="voice-row"><label for="ttsMode">Turn text into speech</label><select id="ttsMode"></select></div>' +
      '<p class="hint" id="ttsHelp"></p>' +
      '<p class="hint" id="ttsCaution" hidden></p>' +
      '<p class="hint" id="ttsState" role="status"></p>' +
      '<div class="toggles"><button id="ttsAction" class="btn small" type="button" hidden></button> ' +
      '<button id="ttsRemove" class="btn small ghost" type="button" hidden></button></div>';
    // Next to Transcription (after it), else after Listening.
    const after = document.getElementById("sttSection") || [...card.querySelectorAll("section")].find((s) => s.querySelector("h3")?.textContent === "Listening");
    if (after) after.after(sec);
    else card.appendChild(sec);
    const sel = sec.querySelector("#ttsMode");
    for (const m of TTS_MODES) {
      const o = document.createElement("option");
      o.value = m;
      o.textContent = TTS_LABELS[m];
      sel.appendChild(o);
    }
    sel.addEventListener("change", () => setMode(sel.value));
    sec.querySelector("#ttsAction").addEventListener("click", () => (crashHold ? setMode("phone") : ttsMode() === "phone" && prepare(true)));
    sec.querySelector("#ttsRemove").addEventListener("click", async () => {
      try {
        await plugin()?.remove?.();
      } catch {}
      deps.log("tts-local-removed", {});
      refresh();
    });
  }
  // Transcription's section is made by its own module, possibly after this one: keep the order.
  const stt = document.getElementById("sttSection");
  if (stt && stt.nextElementSibling !== sec) stt.after(sec);
  const m = ttsMode();
  const sel = sec.querySelector("#ttsMode");
  if (sel.value !== m) sel.value = m;
  sec.querySelector("#ttsHelp").textContent = TTS_HELP[m];
  const st = sec.querySelector("#ttsState");
  const act = sec.querySelector("#ttsAction");
  const cau = sec.querySelector("#ttsCaution");
  if (m === "phone" && crashHold) {
    st.hidden = false;
    st.textContent = CRASH_HOLD_TEXT;
    act.hidden = false;
    act.textContent = "Try the phone again";
    cau.hidden = true;
    sec.querySelector("#ttsRemove").hidden = true;
    return;
  }
  cau.hidden = !(m === "phone" && engine.caution);
  cau.textContent = "Known problem on this iOS version: the speech model can stop the app after long use. If that happens, the Mac speaks until the app restarts; your setting is kept.";
  if (m === "mac") {
    st.textContent = "";
    st.hidden = true;
    act.hidden = true;
  } else {
    const s = engine.state;
    st.hidden = false;
    st.textContent = stateLine();
    act.hidden = !["absent", "failed"].includes(s);
    act.textContent = s === "failed" ? "Retry" : engine.progress > 0 ? "Continue download" : "Download";
  }
  const rm = sec.querySelector("#ttsRemove");
  rm.hidden = !(m === "mac" && ["downloaded", "ready"].includes(engine.state));
  rm.textContent = `Delete the phone voice (${engine.sizeMB || TTS_SIZE_MB} MB)`;
}

/** Tests: the engine as the page sees it. */
export function _engine() {
  return engine;
}
export function _reset() {
  crashHold = false;
  shellHolds = false;
  told.clear();
  madeBy.clear();
  phonemeMap.clear();
  Object.assign(engine, { state: "absent", progress: 0, error: null, caution: false });
}
