// phonetts.js: text to speech on the phone (iPhone app only), so only text comes from the Mac.
//
// Settings > Voice: On the Mac / On this phone. A fresh install of the iPhone app starts On this
// phone and downloads the voice (the owner, 2026-12-05, firstrun.js); a device that ran the app
// before keeps its choice (the Mac when it never chose). The shell's AgentTTS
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
// In the iPhone app no clip is ever made on the
// Mac: there is no "On the Mac" choice (a stored "mac" counts as the phone), no fallback, no
// crash hold to the Mac. A voice the phone cannot make (another language, a blend on a shell
// without blends) is said in the nearest phone voice (phoneVoiceFor). A clip the phone cannot
// make (the voice still loading, a failure, the 12 s cap) fails with PhoneVoiceError at once:
// the page shows the reply as text with a small mark and a Retry on the phone (app.js
// markPhoneVoice). Never Apple's system voice. Browsers and the Mac app: unchanged.
//
// Blends on the phone (2026-12-06). Dec 5,
// Dec 6, 2:45
// A shell
// that says so (fvNative.tts.blends) mixes the blend's voices itself, as the bridge does
// (NativeSpeaker.swift); the page passes each blend's recipe (from api/voices, voices.json
// "blends") with the clip and in syncPhoneVoices. An older shell keeps sending blends to the Mac.
//
// Shells without AgentTTS (older builds, browsers, the Mac app): no setting, nothing changes.

import { FRESH_AT_LOAD, firstRunMode } from "./firstrun.js";

export const TTS_MODES = ["mac", "phone"]; // "mac" only where there is no phone engine (browsers, the Mac app)
export const TTS_LABELS = { mac: "On the Mac", phone: "On this phone" };
export const TTS_SIZE_MB = 90; // the Kokoro Core ML chain, its word-to-sound model and dictionary (measured on disk 2026-11-12: 90 MB, 93 with the voices)
export const TTS_HELP = {
  mac: "Your Mac makes the speech and sends the audio.",
  phone: `The same Kokoro voices, made on the phone. One ${TTS_SIZE_MB} MB download (use Wi-Fi). Only text comes from the Mac. A blended voice this phone cannot mix yet is said in its main voice.`,
};
/** The help line for a shell that makes blends itself (2026-12-06). */
export const TTS_HELP_PHONE_BLENDS = `The same Kokoro voices, blends included, made on the phone. One ${TTS_SIZE_MB} MB download (use Wi-Fi). Only text comes from the Mac.`;
// A sentence the phone has not finished after this long is given up (marked, Retry on the phone).
const PHONE_TIMEOUT_MS = 12000;
// The model on the phone but not in memory yet (a launch, a return, a memory warning): a clip
// waits this long for it to load (about 0.5 s measured Dec 17) before it is marked "loading".
const READY_WAIT_MS = 5000;

/** A clip the phone could not make. why: "loading" (the voice is not ready yet) or "failed". */
export class PhoneVoiceError extends Error {
  constructor(why, detail = "") {
    super(detail || (why === "loading" ? "phone voice not ready" : "phone voice failed"));
    this.name = "PhoneVoiceError";
    this.code = "EPHONEVOICE";
    this.why = why;
  }
}

/** The small plain mark under a reply the phone could not say. Pure. */
export function voiceMarkText(why) {
  return why === "loading" ? "Voice is loading" : "Couldn't speak this";
}
let phoneTimeoutMs = PHONE_TIMEOUT_MS; // tests shorten it (_setPhoneTimeout); the app never changes it

const KEY = "fleetvoice.ttsMode";
const BRITISH_KEY = "fleetvoice.ttsBritish"; // "mac": British voices (bf_, bm_) stay on the Mac

let deps = { log: () => {}, flash: () => {}, voices: () => [], blends: () => [] };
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

/** Why a clip is being asked of the Mac (api/tts) from the iPhone app, which should never
 *  happen since 2026-12-17; null outside the iPhone app (the Mac app and browsers use the Mac by
 *  design). Dec 16 had 5 such sentences with no cause in the log: app.js ttsWithRetry logs this
 *  (tts-mac-ask) and sends it as the clip's path, so the bridge's spoken log keeps it too. */
export function macAskCause() {
  if (typeof window === "undefined") return null;
  const cap = window.Capacitor;
  const app = Boolean(window.fvNative) || Boolean(cap?.isNativePlatform?.());
  if (!app) return null;
  if (!window.fvNative?.tts) return "app-no-tts-shell";
  if (!plugin()) return "app-no-plugin";
  return `app-engine-${engine.state || "unknown"}`;
}

/** The shell mixes blended voices itself (NativeSpeaker.swift, 2026-12-06); older shells do not. */
export function phoneBlends() {
  return phoneTtsAvailable() && window.fvNative.tts.blends === true;
}

/** The shell can stop a sentence it is making (NativeSpeaker.swift cancel, 2026-12-12): synthesize
 *  takes an id, cancel({id}) stops it. An older shell has neither: the page asks exactly as before. */
export function phoneCancel() {
  return phoneTtsAvailable() && window.fvNative.tts.cancel === true && typeof plugin().cancel === "function";
}

/** A blend's recipe, [[voice, weight]] as voices.json keeps it: a saved blend ("my:slug") from
 *  the page's voice list (deps.blends), an inline "mix:a=0.6,b=0.4" from its own spec. Pure on
 *  the list. null: not a blend, or not known. */
export function blendRecipe(voice, list = null) {
  const v = String(voice || "");
  if (v.startsWith("mix:")) {
    const parts = v.slice(4).split(",").map((s) => {
      const [name, w] = s.split("=");
      return [String(name || "").trim(), w === undefined || w === "" ? 1 : Number(w)];
    });
    return parts.length && parts.every(([n, w]) => n && Number.isFinite(w)) ? parts : null;
  }
  if (!v.startsWith("my:")) return null;
  let all = list;
  try {
    all ??= deps.blends() || [];
  } catch {
    all = [];
  }
  const b = all.find((x) => x?.id === v);
  return Array.isArray(b?.parts) && b.parts.length ? b.parts.map((p) => (Array.isArray(p) ? [p[0], p[1]] : [p?.voice, p?.weight])) : null;
}

/** The voice to name in the log: a blend is logged as "blend" (its id goes in `blend`). */
const logVoice = (voice) => (voiceKind(voice) === "blend" ? "blend" : voice);

/** Where speech is made: always "phone" in the iPhone app (a stored "mac" counts as the phone,
 *  2026-12-17); "mac" only where the shell has no phone engine. */
export function ttsMode() {
  return phoneTtsAvailable() ? "phone" : "mac";
}

/** The voice the phone says a clip in: the voice itself when the phone makes it; a blend on a
 *  shell without blends (or with an unknown recipe): its heaviest English part; another
 *  language: the default phone voice. Pure on the list. {voice, swapped}. */
export function phoneVoiceFor(voice, { blends = false, recipe = null } = {}) {
  const v = voice || "af_heart";
  const k = voiceKind(v);
  if (k === "american" || k === "british") return { voice: v, swapped: false };
  if (k === "blend") {
    const english = (Array.isArray(recipe) ? recipe : []).filter(([p]) => ["american", "british"].includes(voiceKind(p)));
    if (blends && english.length && english.length === recipe.length) return { voice: v, swapped: false };
    let lead = "af_heart";
    let lw = -1;
    for (const [p, w] of english) if (Number(w) > lw) [lead, lw] = [p, Number(w)];
    return { voice: lead, swapped: true };
  }
  return { voice: "af_heart", swapped: true };
}

// The crash guard (2026-11-19). At 11:48 PM Nov 18 it rewrote his "On this phone" to "On the
// Mac" after iOS ended the app in the background mid-sentence. Now his setting is never
// rewritten: a crash of the speech model holds speech on the Mac for this launch only (the next
// launch tries the phone again), with a note in Settings and a flash; choosing "On this phone"
// again ends the hold. A new shell tells a crash (a fault signal it wrote down) from an end by
// iOS (nothing written: not counted). An older shell cannot tell them apart and reports both as
// crashed: the hold is still for one launch only, and his setting stays.
let crashHold = false;
let shellHolds = false; // the shell keeps his setting itself (status hold: true)

/** Where speech is made now. Since 2026-12-17 a crash no longer moves speech to the Mac. */
export function effectiveMode() {
  return ttsMode();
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
 * why: mac (his setting), the engine's state when it is not ready, blend, language, british.
 * blends: the shell makes blends; recipe: the blend's [[voice, weight]] (blendRecipe). A blend
 * goes to the phone when both are there and every part is an English voice; its heaviest part
 * (the bridge's language rule) decides the British switch. (NativeSpeakerPure.route, the same.) */
export function routeFor(mode, eng, voice, { britishMac = false, blends = false, recipe = null } = {}) {
  if (mode !== "phone") return { where: "mac", why: "mac" };
  const kind = voiceKind(voice);
  if (kind === "blend") {
    if (!blends || !Array.isArray(recipe) || !recipe.length) return { where: "mac", why: "blend" };
    if (!recipe.every(([v]) => ["american", "british"].includes(voiceKind(v)))) return { where: "mac", why: "language" };
    let lead = recipe[0][0];
    let lw = -1;
    for (const [v, w] of recipe) if (Number(w) > lw) [lead, lw] = [v, Number(w)];
    if (britishMac && voiceKind(lead) === "british") return { where: "mac", why: "british" };
    const st = eng?.state || "absent";
    return st === "ready" ? { where: "phone" } : { where: "mac", why: st };
  }
  if (kind === "other") return { where: "mac", why: "language" };
  if (kind === "british" && britishMac) return { where: "mac", why: "british" };
  const st = eng?.state || "absent";
  if (st !== "ready") return { where: "mac", why: st };
  return { where: "phone" };
}

/** Plain words for a clip that went to the Mac (browsers and the Mac app never get here;
 *  kept for older tests and logs). */
export function fallbackText(why) {
  if (why === "blend") return phoneBlends() ? "This blended voice comes from the Mac for now." : "Blended voices still come from the Mac.";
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

// ---------- the Mac's word-to-sound step (2026-11-18) ----------
// Each live sentence event carries "ph", the phonemes the Mac's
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

/** What the shell's synthesize gets: the text, the Mac's phonemes when known, and a saved
 *  blend's recipe (parts) when the shell makes blends. */
function synthArgs(text, voice, speed) {
  const p = phonemesFor(text);
  const a = p ? { text, voice, speed, ph: p.ph, lead: p.lead } : { text, voice, speed };
  if (String(voice || "").startsWith("my:") && phoneBlends()) {
    const parts = blendRecipe(voice);
    if (parts) a.parts = parts;
  }
  return a;
}

/** routeFor's blend options for this shell and voice. */
const blendOpts = (voice) => ({ blends: phoneBlends(), recipe: voiceKind(voice) === "blend" ? blendRecipe(voice) : null });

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
 * their small voice files ahead of time; with a shell that makes blends, the blends in use too
 * (it makes them now, so the first sentence does not wait). */
function wantedVoices() {
  const out = new Set();
  const blends = phoneBlends();
  try {
    for (const v of deps.voices() || []) {
      const k = voiceKind(v);
      if (k === "american" || k === "british" || (k === "blend" && blends && blendRecipe(v))) out.add(v);
    }
  } catch {}
  return [...out].slice(0, 40);
}

/** The saved blends' recipes for the shell ([{id, parts}]), so it can make them with the page away. */
function blendList() {
  try {
    return (deps.blends() || []).filter((b) => b?.id && Array.isArray(b.parts)).slice(0, 40).map((b) => ({ id: b.id, parts: b.parts }));
  } catch {
    return [];
  }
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

/** Get the engine ready. download: only on his choice in Settings (or Retry). why: what asked
 *  ("boot", "settings", "retry", "first-sentence", "offline"), logged by the shell with the load. */
async function prepare(download, why = download ? "settings" : "page") {
  const P = plugin();
  if (!P) return;
  try {
    const s = await P.prepare({ download, voices: wantedVoices(), why });
    if (s?.engine) onEngine(s.engine);
  } catch (err) {
    deps.log("tts-local-prepare-failed", { err: String(err?.message || err).slice(0, 120) });
  }
  renderSettings();
}

function configure() {
  // His setting goes to a shell that holds by itself; an older shell keeps the Mac for this launch
  // (it rewrote its own copy at the crash, and the next launch sends his setting again).
  const mode = shellHolds ? ttsMode() : effectiveMode();
  plugin()?.configure?.({ mode, british: britishOnMac() ? "mac" : "phone" })?.catch?.(() => {});
}

/** Once, at boot: listen to the shell and load (never download) the engine if he chose it. */
export function initPhoneTts({ log, flash, voices, blends } = {}) {
  deps = { log: log || deps.log, flash: flash || deps.flash, voices: voices || deps.voices, blends: blends || deps.blends };
  if (!phoneTtsAvailable()) return false;
  let stored = null;
  try {
    stored = localStorage.getItem(KEY);
  } catch {}
  const first = firstRunMode({ stored, fresh: fresh(), available: true, phone: "phone" }); // a stored "mac" becomes the phone
  if (first.write) {
    saveMode(first.write);
    deps.log("tts-mode-default", { mode: first.write, fresh: fresh(), download: first.download });
  }
  plugin().addListener?.("engine", onEngine);
  refresh().then((s) => {
    shellHolds = s?.hold === true;
    // The speech model crashed the app last time: the Mac speaks for this launch; his setting stays.
    if (s?.crashed && ttsMode() === "phone") {
      // Logged only: speech stays on the phone (2026-12-17), never held on the Mac.
      deps.log("tts-local-crashed", { held: false, kept: "phone", signal: s.signal ?? null, shellTells: shellHolds });
    } else if (s?.ended && ttsMode() === "phone") {
      deps.log("tts-local-ended", { counted: false }); // iOS ended it mid-sentence: not a crash
    }
    configure();
    if (effectiveMode() === "phone") prepare(first.download, "boot"); // a fresh install: download now, as if he chose it
    renderSettings();
  });
  renderSettings();
  return true;
}

/** After the sessions are known (and whenever the voice list is loaded again): the shell
 *  fetches the voice files it lacks (about 3 MB each) and, when it makes blends, gets every
 *  saved blend's recipe and makes the blends in use (their parts from the Mac). */
export function syncPhoneVoices() {
  if (effectiveMode() !== "phone" || !["ready", "loading", "downloaded"].includes(engine.state)) return;
  const v = wantedVoices();
  const blends = phoneBlends() ? blendList() : [];
  if (v.length || blends.length) plugin()?.voices?.(blends.length ? { voices: v, blends } : { voices: v })?.catch?.(() => {});
}

async function setMode(m) {
  if (!TTS_MODES.includes(m)) return;
  saveMode(m);
  told.clear();
  const resumed = crashHold;
  crashHold = false; // his choice now ends a hold after a crash
  deps.log("tts-mode", { mode: m, resumed: resumed || undefined });
  configure();
  if (resumed) plugin()?.configure?.({ mode: m, resume: true })?.catch?.(() => {});
  if (m === "phone") await prepare(true, "settings"); // his choice: download now if needed
  else plugin()?.unload?.({ why: "mode mac" })?.catch?.(() => {});
  renderSettings();
}

// Sentences nobody waits for are stopped on the phone (2026-12-12). The phone's engine makes the
// sentences it is asked for side by side, sharing it, at about real time, and an older shell
// cannot stop one: a sentence past the 12 s cap that the Mac made instead, and clips the page had
// given up on, went on taking their share, and the sentence he waited for came later (Dec 12,
// 2:48 AM, Lightning round). With a shell that can (phoneCancel), each phone ask has an id: at the
// cap it is stopped as the Mac is asked, and when its ask is aborted (signal: app.js newClip, a
// clip given up or no longer wanted) it is stopped and the ask ends as aborted (never the Mac).
let askSeq = 0;
function stopOnPhone(id, why, t0, chars) {
  const P = plugin();
  P.cancel({ id })?.then?.(
    (r) => deps.log("tts-local-cancelled", { why, chars, ms: Math.round(performance.now() - t0), stopped: Array.isArray(r?.stopped) ? r.stopped.length : null }),
    () => {},
  );
}

/** One sentence made on the phone: an audio Blob, or null (then the Mac makes it, as before).
 *  onPhone(): called (at once, before any wait) when the sentence goes to the phone's engine.
 *  signal: its ask was given up (a shell with cancel only): stopped on the phone, AbortError thrown. */
export async function phoneClip(text, opts, { onPhone = null, signal = null } = {}) {
  const mode = effectiveMode();
  if (mode !== "phone" || !text) return null;
  const asked = opts?.voice || "af_heart";
  const sub = phoneVoiceFor(asked, blendOpts(asked));
  const voice = sub.voice;
  if (sub.swapped) deps.log("tts-local-swap", { asked: logVoice(asked), voice: logVoice(voice) });
  let r = routeFor(mode, engine, voice, blendOpts(voice));
  if (r.where !== "phone" && ["downloaded", "loading"].includes(r.why)) {
    // On disk but not in memory (a launch, a return, a memory warning): load it and wait a moment.
    if (r.why === "downloaded") prepare(false, "first-sentence");
    if (await readyWithin(READY_WAIT_MS, false)) r = routeFor(mode, engine, voice, blendOpts(voice));
  }
  if (r.where !== "phone") {
    deps.log("tts-local-not-ready", { why: r.why, voice: logVoice(voice) });
    if (["absent", "failed"].includes(r.why) && !told.has("prepare")) {
      told.add("prepare"); // never downloaded (or failed): fetch it now, once until it is ready
      prepare(true, "retry");
    }
    throw new PhoneVoiceError("loading", `phone voice ${r.why}`);
  }
  opts = { ...opts, voice };
  const blend = voiceKind(voice) === "blend" ? { blend: voice } : {};
  const t0 = performance.now();
  if (phoneCancel()) {
    if (signal?.aborted) throw new DOMException("aborted", "AbortError");
    return stoppableClip(text, voice, opts, blend, t0, onPhone, signal);
  }
  onPhone?.();
  try {
    const args = synthArgs(text, voice, clampSpeed(opts?.speed));
    const res = await Promise.race([
      plugin().synthesize(args),
      new Promise((_, bad) => setTimeout(() => bad(new Error("phone speech timed out")), phoneTimeoutMs)),
    ]);
    if (!res?.wav) throw new Error("no audio");
    const blob = wavBlobFromBase64(res.wav);
    // g2p: whose word-to-sound step the shell used ("mac": the event's phonemes; an older shell
    // answers nothing: "phone"). ph: the page had the Mac's phonemes to pass.
    deps.log("tts-local", { ms: res.ms ?? Math.round(performance.now() - t0), chars: text.length, voice: logVoice(voice), ...blend, cached: false, where: "phone",
      sec: res.sec ?? null, rttMs: Math.round(performance.now() - t0), g2p: res.g2p || "phone", ph: Boolean(args.ph) });
    return blob;
  } catch (err) {
    const code = err?.code || "";
    deps.log("tts-local-failed", { code, voice: logVoice(voice), ...blend, chars: text.length, err: String(err?.message || err).slice(0, 120) });
    if (code === "ENOTREADY") engine.state = "loading"; // events bring the real state
    throw new PhoneVoiceError(code === "ENOTREADY" ? "loading" : "failed", String(err?.message || err).slice(0, 120));
  }
}

/** phoneClip on a shell with cancel: the same ask, the same cap, the same logs and fallbacks, plus
 *  the request's id so it is stopped at the cap or when the ask is aborted. */
async function stoppableClip(text, voice, opts, blend, t0, onPhone, signal) {
  const id = `s${++askSeq}.${Math.round(t0)}`;
  let timer = 0;
  let onAbort = null;
  let ended = false;
  let capped = false;
  onPhone?.();
  try {
    const args = { ...synthArgs(text, voice, clampSpeed(opts?.speed)), id };
    const res = await Promise.race([
      plugin().synthesize(args),
      new Promise((_, bad) => {
        timer = setTimeout(() => {
          capped = true;
          bad(new Error("phone speech timed out"));
          if (!ended) stopOnPhone(id, "cap", t0, text.length); // given up: the phone stops it too
        }, phoneTimeoutMs);
      }),
      new Promise((_, bad) => {
        if (!signal) return;
        onAbort = () => {
          bad(new DOMException("aborted", "AbortError"));
          if (!ended) stopOnPhone(id, "unwanted", t0, text.length);
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
    ended = true;
    if (!res?.wav) throw new Error("no audio");
    const blob = wavBlobFromBase64(res.wav);
    deps.log("tts-local", { ms: res.ms ?? Math.round(performance.now() - t0), chars: text.length, voice: logVoice(voice), ...blend, cached: false, where: "phone",
      sec: res.sec ?? null, rttMs: Math.round(performance.now() - t0), g2p: res.g2p || "phone", ph: Boolean(args.ph) });
    return blob;
  } catch (err) {
    ended = true;
    // Given up by the page (its ask aborted): no failure, no Mac; the caller drops it.
    if (!capped && (err?.name === "AbortError" || err?.code === "ECANCELLED")) throw err?.name === "AbortError" ? err : new DOMException("aborted", "AbortError");
    if (capped) err = new Error("phone speech timed out");
    const code = err?.code || "";
    deps.log("tts-local-failed", { code, voice: logVoice(voice), ...blend, chars: text.length, err: String(err?.message || err).slice(0, 120) });
    if (code === "ENOTREADY") engine.state = "loading"; // events bring the real state
    throw new PhoneVoiceError(code === "ENOTREADY" ? "loading" : "failed", String(err?.message || err).slice(0, 120));
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

// ---------- no service: the phone speaks what already arrived (2026-11-13) ----------
// Out of cell service mid-reply, the text of the next sentences is on the phone but their audio
// is on the Mac. With the phone voice downloaded (Settings > Voice, even when set to "On the
// Mac"), those sentences are made here instead of waiting for the Mac. Same Kokoro model, same
// voice ids and speed, so the voice does not change. Loaded only for this (memory), and
// unloaded again when the link is back if he chose the Mac (offlineOver).
const LOAD_WAIT_MS = 15000; // a model on disk loads in a few seconds (measured 2026-11-12)
let offlineLoaded = false;

/** The phone can make this voice without the Mac: the model is on the phone (loaded or not)
 * and the voice is a plain English one. Pure on the engine state. */
export function phoneCanCover(voice, eng = engine) {
  if (!phoneTtsAvailable()) return false;
  const v = voice || "af_heart";
  const k = voiceKind(v);
  if (k === "blend") {
    // A blend the shell makes, of English voices, with its recipe known (its parts may still need the Mac).
    const parts = phoneBlends() ? blendRecipe(v) : null;
    if (!parts || !parts.every(([p]) => ["american", "british"].includes(voiceKind(p)))) return false;
  } else if (!["american", "british"].includes(k)) return false;
  return ["ready", "downloaded", "loading"].includes(eng?.state);
}

/** A network failure (not a refusal): worth trying the phone instead. */
export function networkFailure(err) {
  if (!err || err.name === "AbortError") return false;
  const s = err.status;
  return s === undefined || s === null || s === 0 || err.code === "ESLOW" || err.name === "TypeError";
}

async function readyWithin(ms, offline = true) {
  if (engine.state === "ready") return true;
  if (!["downloaded", "loading"].includes(engine.state)) return false;
  if (offline && engine.state === "downloaded") {
    offlineLoaded = true;
    deps.log("tts-local-offline-load", {});
    prepare(false, "offline");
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
    deps.log("tts-local", { ms: res.ms ?? Math.round(performance.now() - t0), chars: text.length, voice: logVoice(voice), cached: false, where: "phone", why, rttMs: Math.round(performance.now() - t0), g2p: res.g2p || "phone" });
    return wavBlobFromBase64(res.wav);
  } catch (err) {
    deps.log("tts-local-failed", { code: err?.code || "", voice: logVoice(voice), chars: text.length, why, err: String(err?.message || err).slice(0, 120) });
    return null;
  }
}

/** The link is back: a model loaded only for the outage goes again if he chose the Mac. */
export function offlineOver() {
  if (!offlineLoaded) return;
  offlineLoaded = false;
  if (ttsMode() === "mac") plugin()?.unload?.({ why: "back online" })?.catch?.(() => {});
}

// The budget's second ask joins the first (2026-12-12). audio.js CLIP_BUDGET asks once more for a
// clip still missing at 8 s. On the Mac the bridge joins that ask to the synthesis already
// running; the phone's engine has no join and makes one sentence at a time, so the second ask
// queued behind the first, made the same sentence again (keeping the engine from the next one)
// and hit the 12 s cap, logged as "phone speech timed out" although the first ask's clip had
// played or was about to (Dec 12, 2:20 to 2:50 AM: 4 of 27 timeouts). Now a second ask for a
// clip whose first ask went to the phone and is still running gets that first ask's result: its
// phone clip, or at the cap its one fallback to the Mac. Nothing is asked twice, nothing plays twice.
const firstAsks = new Map(); // clip key -> {promise, t0}: an ask that went to the phone, until it settles

/** The provider: the clip for (text, voice, speed) from the phone, else from mac() (the
 * bridge request, with its retries). What app.js's ttsCached calls for a clip it does not have.
 * offline(): the Mac cannot be reached right now: the phone makes it if it can (offlineClip),
 * and a Mac request that fails on the network falls back to the phone too.
 * again: the budget's second ask for this clip (ttsCached {again: true}): see firstAsks. */
export function phoneOrMac(text, opts, mac, { offline = () => false, again = false, signal = null, onPhone = null } = {}) {
  const key = clipKey(text, opts);
  const first = again ? firstAsks.get(key) : null;
  if (first) {
    deps.log("tts-local-joined", { chars: String(text).length, voice: logVoice(opts?.voice), ms: Math.round(performance.now() - first.t0) });
    // The first ask was stopped by its own caller (not this one): this ask goes on by itself
    // (on the phone in the iPhone app, never the Mac there).
    return first.promise.catch((err) => (err?.name !== "AbortError" ? Promise.reject(err) : phoneTtsAvailable() ? clipFrom(text, opts, mac, offline, () => {}, signal) : mac()));
  }
  const own = { t0: performance.now(), promise: null };
  // onPhone(true): this ask is on the phone's engine now; onPhone(false): its phone part ended
  // (made, failed to the Mac, or stopped). app.js newClip counts them (only those can be stopped).
  own.promise = clipFrom(text, opts, mac, offline, () => (firstAsks.set(key, own), onPhone?.(true)), signal, () => onPhone?.(false));
  const clear = () => {
    if (firstAsks.get(key) === own) firstAsks.delete(key);
  };
  own.promise.then(clear, clear);
  return own.promise;
}

async function clipFrom(text, opts, mac, offline, onPhone, signal = null, phoneEnded = null) {
  const t0 = performance.now();
  let on = false;
  let local;
  try {
    local = await phoneClip(text, opts, { onPhone: () => ((on = true), onPhone()), signal });
  } finally {
    if (on) phoneEnded?.();
  }
  if (local) {
    noteMade(text, opts, "phone", t0);
    return local;
  }
  // The iPhone app: phoneClip made it or threw; nothing reaches the Mac (2026-12-17).
  if (phoneTtsAvailable()) throw new PhoneVoiceError("failed", "no phone clip");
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
    voice: voiceKind(opts?.voice) === "blend" ? "blend" : opts?.voice, where: m?.where || (made ? "mac" : "cache"), cached: !made });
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
      // No "On the Mac" choice in the iPhone app (2026-12-17): speech is made here, always.
      '<p class="hint" id="ttsWhere">Replies are spoken by this phone.</p>' +
      '<p class="hint" id="ttsHelp"></p>' +
      '<p class="hint" id="ttsCaution" hidden></p>' +
      '<p class="hint" id="ttsState" role="status"></p>' +
      '<div class="toggles"><button id="ttsAction" class="btn small" type="button" hidden></button> ' +
      '<button id="ttsRemove" class="btn small ghost" type="button" hidden></button></div>';
    // Next to Transcription (after it), else after Listening.
    const after = document.getElementById("sttSection") || [...card.querySelectorAll("section")].find((s) => s.querySelector("h3")?.textContent === "Listening");
    if (after) after.after(sec);
    else card.appendChild(sec);
    sec.querySelector("#ttsAction").addEventListener("click", () => prepare(true, "retry"));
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
  if (stt && stt.parentNode === sec.parentNode && stt.nextElementSibling !== sec) stt.after(sec); // only within one Settings section (settingsfold.js puts Voice in Hearing replies)
  const m = ttsMode();
  sec.querySelector("#ttsHelp").textContent = m === "phone" && phoneBlends() ? TTS_HELP_PHONE_BLENDS : TTS_HELP[m];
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
  cau.textContent = "Known problem on this iOS version: the speech model can stop the app after long use. If that happens, the voice loads again when the app restarts.";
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
let freshOverride = null;
const fresh = () => (freshOverride ?? FRESH_AT_LOAD);
/** Tests: treat this device as a fresh install (true), one that ran before (false), or as loaded (null). */
export function _setFresh(v) {
  freshOverride = v;
}
/** Tests: the phone's time cap (PHONE_TIMEOUT_MS), shortened; null puts it back. */
export function _setPhoneTimeout(ms) {
  phoneTimeoutMs = ms ?? PHONE_TIMEOUT_MS;
}
export function _reset() {
  crashHold = false;
  shellHolds = false;
  told.clear();
  madeBy.clear();
  firstAsks.clear();
  phonemeMap.clear();
  Object.assign(engine, { state: "absent", progress: 0, error: null, caution: false });
}
