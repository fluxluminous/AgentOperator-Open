// cues.js: audio feedback: the short cues and the two loops.
//  - the short cues (2026-11-12: one sound per event, each sounding like what it does):
//    palette.js describes and makes every one (listen_start, listen_stop, sending, received,
//    shh, cancel, send_retry, send_failed, link_up, link_down, link_failed, btn_press,
//    btn_release, btn_nothing, wake, handsfree_on, handsfree_off, typed, needs, alert, pause,
//    resume); chime(name) plays one. Made in code, no files. "retry" and "back" (the old link
//    pulse and note) play link_down and link_up.
//    "sending" is scheduled by sendcues.js (once for a normal send, slowly repeated for a slow
//    one), link_down and link_up by linkcues.js, "needs" once per send that waits on him.
//    "wake" plays the moment a wake phrase matches (in Off while he is still talking, see
//    wakeprobe.js); the agent says its name only after a pause (app.js armNamePause).
//  - thinking loop (startAmbient): the chosen thinking sound, by default the listening pad
//    pulsing at 0.5 Hz, a little softer (the owner, 2026-11-11);
//    fades in over 1 s and stops when speech starts or the turn ends.
//  - listening loop (startListen): the low steady pad (sounds/ambient.wav) at the listening
//    level, while the app is taking his voice (a hold, a hands-free utterance, a "Hey X"
//    message).
//    Which loop plays (listening, sending, thinking) is statesound.js's.
//  - 2026-11-30: on a loudspeaker route (the phone's speaker, CarPlay, AirPlay) the listening
//    loop does not play, and on it or in driving mode the loops are louder (cueplan.js decides;
//    app.js passes it here with setLouder: a plain factor, peak capped).
//  - 2026-12-08: both loops have their own volume (setLoopVolume, Settings "Thinking and listening
//    sounds", 0 dB = the level above) and a rise in noisy places (setAmbientDb, loopvolume.js),
//    applied when a loop starts, never while it plays. Same samples, only the factor changes.
// Everything plays through <audio> elements, the same media path as the speech: iOS
// suspends Web Audio when the screen locks, but keeps media elements playing. iOS
// also ignores element.volume, so the level and the fade-in are baked into the
// samples (a WAV blob made in the page); the fade-out uses volume where the browser
// honours it and is a quick stop where it does not. The loops' pads are made by
// web/dev/make_sounds.py; the short cues by palette.js.
// A cue is never speech: it never asks the speech owner for the floor, never cuts a reply, and
// is shorter than the speech detector's shortest utterance (palette.js MAX_MS); the noise floor
// skips the frames it sounds in (fxEndsAt), and the voice processing keeps it out of his words.

import { encodeWav, wavBlob } from "./audio.js";
import { PALETTE, ALIASES, renderCue } from "./palette.js";
import { louderFactor } from "./cueplan.js";
import { clampLoopDb, loopVolumeFactor } from "./loopvolume.js";

const BASE = new URL("./sounds/", import.meta.url).href;
export const CHIME_BOOST_DB = 10; // chimes sit a little above the pad
/** No cue leaves here louder than this, whatever the cue volume (a click is never clipped). */
export const CUE_PEAK_MAX_DB = -3;
// Each cue's level against the others is its palette trimDb (palette.js: every cue is made at
// one loudness, the trim is the intended difference: the wake over his voice, the repeating
// sending and link sounds under). The listening pad is the loop's.
export const EXTRA_BOOST_DB = { listening: -10, ...Object.fromEntries(Object.entries(PALETTE).map(([n, c]) => [n, c.trimDb])) };
for (const [old, now] of Object.entries(ALIASES)) EXTRA_BOOST_DB[old] = EXTRA_BOOST_DB[now];
// The listening loop plays while the mic is live: the pad, steady, scaled to -20 dBFS peak before
// the cue level (so -44 dBFS at the default -24 dB: the listening level limit).
const LISTEN_PEAK_DB = -20;
const LISTEN_FILE = "ambient"; // sounds/ambient.wav, the low steady pad
// The thinking sound is the same pad, pulsing, a little softer: -21 dBFS peak before the level
// (-45 dBFS at -24 dB, 1 dB under the listening pad; its troughs make it softer still on average).
const THINK_PEAK_DB = -21;
export const THINK_PULSE_HZ = 0.5;
export const THINK_PULSE_FLOOR = 0.1; // trough -20 dB

const MAX_AMBIENT_MS = 10 * 60 * 1000; // never drone on forever
const AMBIENT_SECONDS = 192; // pad length baked into one blob (it loops after that): 8 x the 24 s pad, no seam
const FADE_IN_S = 1.0;

/** 16-bit PCM WAV -> {samples: Float32Array, rate} (the files we ship are mono). */
export function parseWav(buf) {
  const v = new DataView(buf);
  let off = 12;
  let rate = 16000;
  let channels = 1;
  while (off + 8 <= v.byteLength) {
    const id = String.fromCharCode(v.getUint8(off), v.getUint8(off + 1), v.getUint8(off + 2), v.getUint8(off + 3));
    const size = v.getUint32(off + 4, true);
    if (id === "fmt ") {
      channels = v.getUint16(off + 10, true);
      rate = v.getUint32(off + 12, true);
    } else if (id === "data") {
      const n = Math.floor(size / 2 / channels);
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = v.getInt16(off + 8 + i * 2 * channels, true) / 32768;
      return { samples: out, rate };
    }
    off += 8 + size + (size % 2);
  }
  throw new Error("no audio data in WAV");
}

/** Gain applied, optional fade-in at the start, the pad repeated to `seconds`. */
export function bake(samples, rate, gain, { seconds = 0, fadeIn = 0 } = {}) {
  const len = seconds ? Math.round(seconds * rate) : samples.length;
  const out = new Float32Array(len);
  const fadeN = Math.round(fadeIn * rate);
  for (let i = 0; i < len; i++) {
    let s = samples[i % samples.length] * gain;
    if (i < fadeN) s *= i / fadeN;
    out[i] = s;
  }
  return out;
}

/** A short cue by name (palette.js), at the common loudness before the cue volume. */
export const cueSound = (name, rate) => renderCue(name, rate);
/** The sending cue (the whoosh): the name the app's sound script and older code use. */
export const sendingChime = (rate) => renderCue("sending", rate);
/** The remote button sounds and the silent send's "shh" under the names the button code uses
 *  (button-press-sounds): the palette's designs. */
export const buttonPress = (rate) => renderCue("btn_press", rate);
export const buttonRelease = (rate) => renderCue("btn_release", rate);
export const buttonNothing = (rate) => renderCue("btn_nothing", rate);
export const shush = (rate) => renderCue("shh", rate);
/** The link sounds under their old names (button-press-sounds' tests and callers): ALIASES. */
export const retryPulse = (rate) => renderCue("retry", rate);
export const linkBack = (rate) => renderCue("back", rate);
/** The three remote button sounds, by the name the page and the app play them under. */
export const BUTTON_SOUNDS = { press: "btn_press", release: "btn_release", nothing: "btn_nothing" };
/** The thinking sound (the owner, 2026-11-11)
 *  the listening pad itself (same
 *  pitches and timbre, D2 to E4, 74 to 330 Hz), swelling at `hz` (0.5 Hz, the old thinking tone's
 *  rate) from `floor` (0.1, -20 dB) to full. The pad is 24 s, a whole number of pulses, so the
 *  loop stays seamless; it starts at a trough. Peak `peakDb` dBFS before the cue level. */
export function pulsedPad({ samples, rate }, { hz = THINK_PULSE_HZ, floor = THINK_PULSE_FLOOR, peakDb = THINK_PEAK_DB } = {}) {
  const out = new Float32Array(samples.length);
  for (let i = 0; i < out.length; i++) {
    const s = 0.5 - 0.5 * Math.cos((2 * Math.PI * hz * i) / rate); // 0 at the start
    out[i] = samples[i] * (floor + (1 - floor) * s);
  }
  return normalize({ samples: out, rate }, peakDb);
}
/** lockThinkingGainDb: plain gain on the pad handed to the shell (the in-app sound is untouched).
 *  Up to +33 dB: the pad's -45 dBFS peak at the default level reaches -12 dBFS, the ceiling. */
export const LOCK_THINK_GAIN_MAX_DB = 33;
export const LOCK_THINK_PEAK_MAX_DB = -12;
/** Scaled copy with its peak at `peakDb` dBFS. */
export function normalize({ samples, rate }, peakDb) {
  let peak = 0;
  for (const x of samples) peak = Math.max(peak, Math.abs(x));
  const g = Math.pow(10, peakDb / 20) / (peak || 1);
  return { samples: samples.map((x) => x * g), rate };
}
// Every short cue is made in code (palette.js), old names included.
const SYNTH = Object.fromEntries([...Object.keys(PALETTE), ...Object.keys(ALIASES)].map((n) => [n, () => renderCue(n)]));
/** Every short cue's name (the palette's; not the old aliases). */
export const CUE_NAMES = Object.keys(PALETTE);

// The thinking sounds to pick from. The steady low pad ("ambient") is the listening sound, so it
// is not one of them: a saved "ambient" falls back to "tone", the same pad pulsing.
export const THINKING_SOUNDS = {
  tone: "Soft pulsing pad",
  pulse: "Slow pulse",
  chimes: "Gentle chimes",
  air: "Airy noise bed",
};

export class Cues {
  // hushed(): muted, no sound effects at all (the owner, 2026-12-16): no chime, press sound, sound
  // effect or loop starts while it is true, whatever the caller (forced chimes too).
  constructor({ enabled = true, levelDb = -24, sound = "tone", loopDb = 0, createAudio = () => new Audio(), hushed = () => false } = {}) {
    this.hushed = hushed;
    this.createAudio = createAudio; // the iPhone app passes native-engine.js makeAudio (native playback)
    this.enabled = enabled;
    this.levelDb = levelDb;
    this.sound = THINKING_SOUNDS[sound] ? sound : "tone";
    this.raw = {}; // name -> {samples, rate}
    this.blobs = {}; // `${name}@${levelDb}` -> object URL
    this.loading = null;
    this.pad = null; // <audio> for the thinking loop (the chosen thinking sound)
    this.listen = null; // <audio> for the listening loop (the low pad)
    this.listenOn = false;
    this.fx = null; // <audio> for ticks and chimes
    this.playing = false;
    this.lastFxAt = 0; // when a chime last started (the noise floor skips its frames)
    this.fxEndsAt = 0; // and when it ends
    this.wantAmbient = false;
    this.louder = { thinking: 0, listening: 0 }; // dB on the loops (cueplan.js: route and driving)
    this.loopDb = clampLoopDb(loopDb); // the two loops' own volume (loopvolume.js; 0: as before)
    this.ambientDb = 0; // the rise in noisy places for the next loop start (loopvolume.js)
    this.timer = null;
    this.onState = null; // (playing) => void, for the lock-screen card
    this.onFail = null; // (error) => void: the pad was asked for but the browser refused it
  }

  _el(which) {
    if (!this[which]) {
      const a = this.createAudio();
      a.preload = "auto";
      a.setAttribute("playsinline", "");
      this[which] = a;
    }
    return this[which];
  }

  /** Call from a user gesture (mic press, send) so iOS lets these elements play later. */
  unlock() {
    for (const which of ["pad", "fx", "listen", "sfxEl"]) {
      const a = this._el(which);
      if (a._fvUnlocked) continue;
      const url = URL.createObjectURL(wavBlob(new Float32Array(160), 16000));
      a.src = url;
      a.unlockClip = true; // the iPhone app's player does not play it natively (native-engine.js)
      a.play()
        .then(() => (a._fvUnlocked = true))
        .catch(() => {})
        .finally(() => setTimeout(() => URL.revokeObjectURL(url), 1000));
    }
    this._load();
  }

  _load() {
    if (this.loading) return this.loading;
    this.loading = Promise.all(
      [this.sound, "listening", ...CUE_NAMES].map((name) => this._loadOne(name))
    ).catch((err) => {
      this.loading = null;
      console.warn("cues: could not load sounds", err);
    });
    return this.loading;
  }

  async _loadOne(name) {
    if (this.raw[name]) return;
    if (SYNTH[name]) {
      this.raw[name] = SYNTH[name]();
      return;
    }
    if (name === "listening" || name === "tone") {
      // both loops are the one pad: listening steady, thinking ("tone") pulsing
      this._pad ||= fetch(BASE + LISTEN_FILE + ".wav").then((res) => res.arrayBuffer()).then(parseWav);
      const pad = await this._pad.catch((err) => {
        this._pad = null;
        throw err;
      });
      this.raw[name] = name === "tone" ? pulsedPad(pad) : normalize(pad, LISTEN_PEAK_DB);
      return;
    }
    const res = await fetch(BASE + name + ".wav");
    this.raw[name] = parseWav(await res.arrayBuffer());
  }

  /** Pick the thinking sound (Settings); a pad that is playing switches over. */
  async setSound(name) {
    if (!THINKING_SOUNDS[name]) return;
    this.sound = name;
    await this._loadOne(name).catch(() => {});
    if (this.playing) {
      this.stopAmbient(0);
      this.startAmbient();
    }
  }

  gain(kind = "ambient", name = null) {
    return Math.pow(10, (this.levelDb + (kind === "ambient" ? 0 : CHIME_BOOST_DB + (EXTRA_BOOST_DB[name] || 0))) / 20);
  }

  /** A short cue's gain at the cue volume: its trim, its peak never over CUE_PEAK_MAX_DB. */
  cueGain(name, samples) {
    let peak = 0;
    for (const x of samples) peak = Math.max(peak, Math.abs(x));
    return Math.min(this.gain("chime", name), Math.pow(10, CUE_PEAK_MAX_DB / 20) / (peak || 1));
  }

  /** A loop's gain: its level, times the loops' own volume (loopVolumeFactor: 1 at 0 dB, 0 at
   *  the lowest step), with the route's louder dB and the noisy-place rise on top (cueplan.js
   *  louderFactor: never below that, the peak stays capped). */
  loopGain(name) {
    const think = Boolean(THINKING_SOUNDS[name]);
    const g = (think ? this.gain("ambient") : this.gain("chime", name)) * loopVolumeFactor(this.loopDb);
    const r = this.raw[name];
    if (!r || !g) return g;
    r.peak ??= r.samples.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
    return g * louderFactor(this.louder[think ? "thinking" : "listening"] + this.ambientDb, r.peak * g);
  }

  /** The loops' own volume in dB (Settings; loopvolume.js LOOP_VOLUME): from the next loop start,
   *  like setLevel. */
  setLoopVolume(db) {
    this.loopDb = clampLoopDb(db);
  }

  /** The noisy-place rise in dB (0 or more, whole dB) for the next loop start: a loop sounding
   *  now keeps its level (no jump mid-loop). Returns true on a change. */
  setAmbientDb(db) {
    const v = Math.max(0, Math.round(Number(db) || 0));
    if (v === this.ambientDb) return false;
    this.ambientDb = v;
    return true;
  }

  /** The route or driving mode changed a loop's loudness (cueplan.js): a loop sounding now starts
   *  again at the new level; otherwise the next start takes it. Returns true on a change. */
  setLouder(loop, db) {
    const v = Math.max(0, Number(db) || 0);
    if (!(loop in this.louder) || this.louder[loop] === v) return false;
    this.louder[loop] = v;
    if (loop === "thinking" && this.playing) {
      this.stopAmbient(0);
      this.startAmbient();
    } else if (loop === "listening" && this.listenOn) {
      this.stopListen(0);
      this.startListen();
    }
    return true;
  }

  _blob(name) {
    const loop = THINKING_SOUNDS[name] ? "thinking" : name === "listening" ? "listening" : null;
    const up = loop ? this.louder[loop] + this.ambientDb : 0;
    const key = `${name}@${this.levelDb}${loop && this.loopDb ? `~${this.loopDb}` : ""}${up ? `+${up}` : ""}`;
    if (!this.blobs[key]) {
      const r = this.raw[name];
      if (!r) return null;
      if (loop) this._dropLoopBlobs(name); // one 192 s copy per loop at a time (levels change now)
      const pcm = loop
        ? bake(r.samples, r.rate, this.loopGain(name), { seconds: AMBIENT_SECONDS, fadeIn: FADE_IN_S })
        : bake(r.samples, r.rate, this.cueGain(name, r.samples));
      this.blobs[key] = URL.createObjectURL(wavBlob(pcm, r.rate));
    }
    return this.blobs[key];
  }

  /** Let go of a loop's earlier baked copies, except one an element is playing. */
  _dropLoopBlobs(name) {
    const inUse = new Set([this.pad?.src, this.listen?.src].filter(Boolean));
    for (const k of Object.keys(this.blobs)) {
      if (!k.startsWith(`${name}@`) || inUse.has(this.blobs[k])) continue;
      try {
        URL.revokeObjectURL(this.blobs[k]);
      } catch {}
      delete this.blobs[k];
    }
  }

  /** The thinking loop for the shell while the page is away (bgvoice.js, BgVoice.swift): one
   * seamless period of the in-app loop's own samples at the current level as WAV base64, cached
   * (2026-11-18, the owner: the in-app sound is the one sound for thinking, in or out of the app; no
   * other version is handed over: tests/soundmeaning.test.mjs); null when wait sounds are off
   * or the sound is not loaded yet. Synchronous: it is read on the way to the background.
   * gainDb (lockThinkingGainDb, 2026-11-18): plain gain on top, nothing else (same samples, same
   * pitch), 0 to LOCK_THINK_GAIN_MAX_DB, and never past a peak of LOCK_THINK_PEAK_MAX_DB.
   * lastThinkWav says what went: {gainDb applied, peakDb}. */
  thinkingWavB64(gainDb = 0) {
    if (!this.enabled) return null;
    const r = this.raw[this.sound];
    if (!r) return null;
    const g = this.gain("ambient") * loopVolumeFactor(this.loopDb); // the loops' own volume too
    let peak = 0;
    for (const x of r.samples) peak = Math.max(peak, Math.abs(x));
    const unityDb = 20 * Math.log10(peak * g || 1e-9);
    const want = Math.max(0, Math.min(LOCK_THINK_GAIN_MAX_DB, Number(gainDb) || 0));
    const applied = Math.max(0, Math.min(want, LOCK_THINK_PEAK_MAX_DB - unityDb));
    const key = `${this.sound}@${this.levelDb}~${this.loopDb}+${applied}`;
    if (this._b64?.key !== key) {
      const wav = encodeWav(bake(r.samples, r.rate, g * Math.pow(10, applied / 20)), r.rate);
      const bytes = new Uint8Array(wav instanceof ArrayBuffer ? wav : wav.buffer || wav);
      let s = "";
      for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      this._b64 = { key, data: btoa(s) };
    }
    this.lastThinkWav = { gainDb: Math.round(applied * 10) / 10, peakDb: Math.round((unityDb + applied) * 10) / 10 };
    return this._b64.data;
  }

  setEnabled(on) {
    this.enabled = Boolean(on);
    if (!this.enabled) {
      this.stopAmbient(0);
      this.stopListen(0);
    }
  }

  setLevel(db) {
    this.levelDb = Number(db); // takes effect from the next sound
  }

  get ambientPlaying() {
    return this.playing;
  }

  /** Any loop of ours sounding (the thinking loop or the listening loop): the noise floor and
   * the dead-mic test skip those frames. */
  get loopPlaying() {
    return this.playing || this.listenOn;
  }

  /** force: play even with wait sounds off (the wake tone is part of talking, not waiting). */
  async chime(name, { force = false } = {}) {
    if ((!this.enabled && !force) || this.hushed()) return;
    if (!this.raw[name]) {
      if (SYNTH[name]) this.raw[name] = SYNTH[name](); // made in code: at once, no wait on the pads
      else await this._load();
    }
    const url = this._blob(name);
    if (!url) return;
    const a = this._el("fx");
    a.src = url;
    a.volume = 1;
    this.lastFxAt = Date.now();
    const r = this.raw[name];
    this.fxEndsAt = this.lastFxAt + Math.round((r.samples.length / r.rate) * 1000); // the noise floor skips until then
    a.play().catch(() => {});
  }

  /** A remote button sound (BUTTON_SOUNDS): made in code and baked on the spot, so it starts at
   * once (no file to load). Its own two elements, so it never cuts a chime or the other tap.
   * Not gated by the wait sounds switch: the caller has its own (pressSounds). Returns its
   * length in ms (0: not played). */
  tap(name) {
    if (!SYNTH[name] || this.hushed()) return 0;
    this.raw[name] ||= SYNTH[name]();
    const url = this._blob(name);
    if (!url) return 0;
    const a = this._el(this.tapTurn ? "tap1" : "tap0");
    this.tapTurn ^= 1;
    a.src = url;
    a.volume = 1;
    this.lastFxAt = Date.now(); // the noise floor skips the frames it sounds in
    a.play?.()?.catch?.(() => {});
    const r = this.raw[name];
    return Math.round((r.samples.length / r.rate) * 1000);
  }

  /** A short sound effect already in raw (the Lightning round switch, roundsound.js): started at
   * once on its own element, the way the press sounds start (tap): no file to load, never waits on
   * anything, mixes over a reply (in the iPhone app every element is its own native player), and
   * never cuts a chime or a press sound, nor is cut by one. Not gated by the wait sounds switch:
   * the caller has its own rules. Returns its length in ms (0: not played). */
  sfx(name) {
    if (!this.raw[name] || this.hushed()) return 0;
    const url = this._blob(name);
    if (!url) return 0;
    const a = this._el("sfxEl"); // not "sfx": that is this method
    a.src = url;
    a.volume = 1;
    this.lastFxAt = Date.now();
    const r = this.raw[name];
    const ms = Math.round((r.samples.length / r.rate) * 1000);
    this.fxEndsAt = Math.max(this.fxEndsAt || 0, this.lastFxAt + ms); // the noise floor skips until then
    // Refused (Dec 16: the round's start sound must be heard over everything): told (onSfxFail) and
    // tried once more on the chime player, forced, instead of nothing.
    a.play?.()?.catch?.((err) => {
      try { this.onSfxFail?.(name, String(err?.name || err || "")); } catch {}
      this.chime?.(name, { force: true })?.catch?.(() => {});
    });
    return ms;
  }

  /** Bake a sound in raw ahead (its playable copy at the current level), so its first play does
   * no work. True when ready. */
  prime(name) {
    return Boolean(this.raw[name] && this._blob(name));
  }

  async startAmbient() {
    this.wantAmbient = true;
    if (!this.enabled || this.playing || this.hushed()) return;
    if (!this.raw[this.sound]) {
      await this._load();
      await this._loadOne(this.sound).catch(() => {});
    }
    if (!this.wantAmbient || !this.enabled || this.playing) return; // stopped while loading
    // Let a chime that is sounding finish first (one media element at a time on
    // some iPhones).
    const fx = this.fx;
    if (fx && !fx.paused && !fx.ended) await new Promise((r) => setTimeout(r, 220));
    if (!this.wantAmbient || this.playing) return;
    const url = this._blob(this.sound);
    if (!url) return;
    const a = this._el("pad");
    clearInterval(a._fvFade);
    a.src = url;
    a.loop = true;
    a.volume = 1;
    this.playing = true;
    a.play().catch((err) => {
      this.playing = false;
      this.onFail?.(err);
    });
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.stopAmbient(), MAX_AMBIENT_MS);
    this.onState?.(true);
  }

  stopAmbient(fadeMs = 300) {
    this.wantAmbient = false;
    if (!this.playing) return;
    this.playing = false;
    clearTimeout(this.timer);
    if (this.pad) fadeOut(this.pad, fadeMs);
    this.onState?.(false);
  }

  /** The listening loop (statesound.js decides when). No wait for a chime: it must start the
   * moment capture is live; the pad fades in over its first second. */
  async startListen() {
    if (this.listenOn || this.hushed()) return;
    this.listenOn = true;
    if (!this.raw.listening) await this._loadOne("listening").catch(() => {});
    if (!this.listenOn) return; // stopped while loading
    const url = this._blob("listening");
    if (!url) return void (this.listenOn = false);
    const a = this._el("listen");
    clearInterval(a._fvFade);
    a.src = url;
    a.loop = true;
    a.volume = 1;
    a.play().catch((err) => {
      this.listenOn = false;
      this.onFail?.(err);
    });
  }

  stopListen(fadeMs = 80) {
    if (!this.listenOn) return;
    this.listenOn = false;
    if (this.listen) fadeOut(this.listen, fadeMs);
  }
}

/** Fade with volume where the browser honours it (not on iOS WebKit: a stop at once there). */
function fadeOut(a, fadeMs) {
  const stop = () => {
    clearInterval(a._fvFade);
    a.pause();
    a.volume = 1;
  };
  a.volume = 0.99;
  if (!fadeMs || a.volume !== 0.99) return stop();
  const steps = 10;
  let k = 0;
  clearInterval(a._fvFade);
  a._fvFade = setInterval(() => {
    k++;
    a.volume = Math.max(0, 1 - k / steps);
    if (k >= steps) stop();
  }, fadeMs / steps);
}
