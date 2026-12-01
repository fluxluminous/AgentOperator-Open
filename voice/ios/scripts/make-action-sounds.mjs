// make-action-sounds.mjs: the page's sounds as WAV files for the app (the Action button path, the
// remote buttons and Push to Talk play them natively while the page is hidden or the phone
// locked; ActionTalk.swift ActionCues, ActionSounds). Made from the same code as the page:
//  - state_*: the three state sounds (web/cues.js), at the page's default cue level (-24 dB):
//    listening = the low steady pad (-44 dBFS peak), thinking = the same pad pulsing at 0.5 Hz
//    (-45 dBFS), sending = the palette's sending whoosh as the page plays it. One seamless 24 s
//    period per loop (sending is one cue; ActionSounds repeats it on the page's schedule).
//  - <cue>.wav: every short cue in web/palette.js (2026-11-12, one sound per event), exactly as
//    the page plays it at the default cue level: btn_press, btn_release, btn_nothing for the
//    remote buttons (ButtonLink.pressSound), shh, send_failed, link_* and the rest for any
//    native path that wants them.
//  - action_*: the Action button's cues, the palette's designs 4 dB over the palette's common
//    loudness (the owner must not miss them on AirPods or the speaker with the phone in a pocket, first
//    phone test 2026-11-11): start = listen_start (mic open), sent = sending (whoosh),
//    cancelled = cancel (crumple, falling), failed = send_failed (the final bwomp).
//  - ptt_listen: the listening cue of a talk a Bluetooth button began through Push to Talk with
//    the app away. 2026-11-18 (one sound per meaning, the in-app sound is the canonical one):
//    exactly the page's listen_start (the same samples, renderCue), after 130 ms of leading
//    silence (the call link wakes), at the peak cap (-3 dBFS: it plays inside the transmission,
//    where every quieter sound went unheard). The thirteenth build's own 560 to 1150 Hz, 290 ms
//    design is gone. The app plays it at full node volume through the engine that records
//    (PushToTalkLink.swift PTTCapture.playCue), then the listening loop (state_listening); only
//    its plain-player fallback is turned down (PTTCueLevel: the file is 9.6 dB over action_start,
//    the same design).
//  Every file's meaning and the page sound it must equal: NATIVE_SOUNDS (web/tests/soundmeaning.test.mjs).
//   node voice/ios/scripts/make-action-sounds.mjs        (writes voice/ios/www/cues/*.wav)
//   node voice/ios/scripts/make-action-sounds.mjs --check (levels, lengths, files up to date; writes nothing)
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseWav, normalize, pulsedPad, bake, EXTRA_BOOST_DB, CHIME_BOOST_DB, CUE_PEAK_MAX_DB } from "../../web/cues.js";
import { PALETTE, renderCue, RATE, MAX_MS, MAX_FINAL_MS } from "../../web/palette.js";
import { encodeWav } from "../../web/audio.js";

const here = dirname(fileURLToPath(import.meta.url));
const web = join(here, "../../web");
const out = join(here, "../www/cues");
const check = process.argv.includes("--check");
export const LEVEL_DB = -24; // the page's default cue level
export const ACTION_GAIN_DB = 4; // the Action button's cues: 4 dB over the common loudness
export const ACTION_CUES = { action_start: "listen_start", action_sent: "sending", action_cancelled: "cancel", action_failed: "send_failed" };
const db = (x) => Math.pow(10, x / 20);
const peakOf = (s) => s.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
const buf = readFileSync(join(web, "sounds/ambient.wav"));
const pad = parseWav(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));

/** A short cue as the page plays it at the default level (cues.js cueGain). */
export function pageCue(name) {
  const { samples } = renderCue(name, RATE);
  const g = Math.min(db(LEVEL_DB + CHIME_BOOST_DB + EXTRA_BOOST_DB[name]), db(CUE_PEAK_MAX_DB) / (peakOf(samples) || 1));
  return bake(samples, RATE, g);
}
/** An Action button cue: the palette's design, louder. */
export function actionCue(name) {
  const { samples } = renderCue(name, RATE);
  const g = Math.min(db(ACTION_GAIN_DB + PALETTE[name].trimDb), db(CUE_PEAK_MAX_DB) / (peakOf(samples) || 1));
  return bake(samples, RATE, g);
}

const files = {
  // gain("chime", "listening") on normalize(pad, -20), as the page's listening blob
  state_listening: [bake(normalize(pad, -20).samples, pad.rate, db(LEVEL_DB + CHIME_BOOST_DB + EXTRA_BOOST_DB.listening)), pad.rate, { peak: -44 }],
  // gain("ambient") on pulsedPad(pad), as the page's thinking blob
  state_thinking: [bake(pulsedPad(pad).samples, pad.rate, db(LEVEL_DB)), pad.rate, { peak: -45 }],
  state_sending: [pageCue("sending"), RATE, {}],
};
for (const name of Object.keys(PALETTE)) files[name] = [pageCue(name), RATE, {}];
for (const [file, name] of Object.entries(ACTION_CUES)) files[file] = [actionCue(name), RATE, {}];
/** The Push to Talk listening cue: the page's listen_start, unchanged, after 130 ms of silence
 *  (the call link wakes), at the peak cap. */
export const PTT_LISTEN = { leadMs: 130, bandHz: [300, 3400] };
export function pttListen(rate = RATE) {
  const { samples } = renderCue("listen_start", rate);
  const lead = Math.round((PTT_LISTEN.leadMs / 1000) * rate);
  const out = new Float32Array(lead + samples.length);
  out.set(samples, lead);
  return bake(out, rate, db(CUE_PEAK_MAX_DB) / (peakOf(out) || 1));
}
/** Share of the energy between lo and hi Hz (Goertzel at 10 Hz steps up to 5 kHz). */
export function bandShare(s, rate, lo, hi) {
  let inBand = 0, all = 0;
  for (let f = 50; f <= 5000; f += 10) {
    const w = (2 * Math.PI * f) / rate, c = 2 * Math.cos(w);
    let s1 = 0, s2 = 0;
    for (let i = 0; i < s.length; i++) { const s0 = s[i] + c * s1 - s2; s2 = s1; s1 = s0; }
    const p = s1 * s1 + s2 * s2 - c * s1 * s2;
    all += p;
    if (f >= lo && f <= hi) inBand += p;
  }
  return all > 0 ? inBand / all : 0;
}
files.ptt_listen = [pttListen(), RATE, { peak: CUE_PEAK_MAX_DB, maxMs: 450, minMs: 250, leadMs: PTT_LISTEN.leadMs, band: 0.95 }];

/** Every bundled sound the app plays, by the in-app sound it must be (one sound per meaning;
 *  web/tests/soundmeaning.test.mjs holds it, against the page's own render):
 *   page:  the palette cue, or the page's loop "listening" (steady pad) / "thinking" (pulsed pad)
 *   level: "page" the same samples as the page at the default cue level; "action" the Action
 *          button's cues, the same design at ACTION_GAIN_DB over the common loudness (pocket);
 *          "cap" the same design at the peak cap (ptt_listen, inside a transmission)
 *   leadMs: leading silence before the page's samples. */
export const NATIVE_SOUNDS = {
  state_listening: { page: "listening", level: "page" },
  state_thinking: { page: "thinking", level: "page" },
  state_sending: { page: "sending", level: "page" },
  ...Object.fromEntries(Object.keys(PALETTE).map((n) => [n, { page: n, level: "page" }])),
  ...Object.fromEntries(Object.entries(ACTION_CUES).map(([f, n]) => [f, { page: n, level: "action" }])),
  ptt_listen: { page: "listen_start", level: "cap", leadMs: PTT_LISTEN.leadMs },
};

if (import.meta.url === `file://${process.argv[1]}`) {
  let bad = 0;
  for (const [name, [s, rate, want]] of Object.entries(files)) {
    const pk = 20 * Math.log10(peakOf(s));
    const ms = Math.round((s.length / rate) * 1000);
    const cue = name.startsWith("state_l") || name.startsWith("state_t") ? null : ACTION_CUES[name] || (name === "state_sending" ? "sending" : name);
    const errs = [];
    if (want.peak != null && Math.abs(pk - want.peak) > 0.6) errs.push(`peak want ${want.peak}`);
    if (pk > CUE_PEAK_MAX_DB + 0.01) errs.push("over the peak cap");
    if (cue && ms > (want.maxMs ?? (cue === "send_failed" ? MAX_FINAL_MS : MAX_MS))) errs.push("too long");
    if (want.minMs && ms < want.minMs) errs.push(`shorter than ${want.minMs} ms`);
    let extra = "";
    if (want.leadMs) {
      const lead = s.findIndex((x) => Math.abs(x) > 1e-4);
      const leadMs = Math.round((lead / rate) * 1000);
      if (leadMs < 100 || leadMs > 150) errs.push(`leading silence ${leadMs} ms, want 100 to 150`);
      extra += `, lead ${leadMs} ms`;
    }
    if (want.band) {
      const share = bandShare(s, rate, PTT_LISTEN.bandHz[0], PTT_LISTEN.bandHz[1]);
      if (share < want.band) errs.push(`only ${(share * 100).toFixed(0)}% in ${PTT_LISTEN.bandHz.join("-")} Hz`);
      extra += `, ${(share * 100).toFixed(1)}% in ${PTT_LISTEN.bandHz.join("-")} Hz`;
    }
    const wav = Buffer.from(encodeWav(s, rate));
    const path = join(out, name + ".wav");
    if (check && (!existsSync(path) || !readFileSync(path).equals(wav))) errs.push("file out of date (run without --check)");
    if (errs.length) bad++;
    console.log(`${errs.length ? "FAIL" : "ok  "} ${name}: peak ${pk.toFixed(1)} dBFS, ${ms} ms${extra}${errs.length ? " (" + errs.join(", ") + ")" : ""}`);
    if (!check) writeFileSync(path, wav);
  }
  process.exit(bad ? 1 : 0);
}
