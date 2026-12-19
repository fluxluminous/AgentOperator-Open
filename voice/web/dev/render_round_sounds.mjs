// render_round_sounds.mjs: the Lightning round complete candidates a to h (roundsound.js) to files,
// as the page plays them at the default cue volume (-24 dB): <out>/round-complete-<x>.wav and
// .png (waveform over spectrogram), and the reference "typed" (Done) cue beside them for loudness.
// Prints length, peak, RMS and ear-weighted loudness per sound (--env: a 50 ms text envelope too).
//   node voice/web/dev/render_round_sounds.mjs <out-dir> [--png] [--env]
import { writeFileSync, mkdirSync } from "node:fs";
import { RATE, renderCue, loudnessDb, peakDb } from "../palette.js";
import { CHIME_BOOST_DB, CUE_PEAK_MAX_DB, EXTRA_BOOST_DB, bake } from "../cues.js";
import { encodeWav } from "../audio.js";
import { ROUND_SOUNDS, renderRoundSound, TOGGLE_SOUNDS, renderToggleSound } from "../roundsound.js";
import { MESSAGE_SENT_SOUNDS, renderMessageSent } from "../eventsounds.js";
import { rmsDb, cuePicture } from "./cuestats.mjs";

const out = process.argv[2];
if (!out) throw new Error("usage: render_round_sounds.mjs <out-dir> [--png]");
const pics = process.argv.includes("--png");
const envs = process.argv.includes("--env");
/** RMS per 50 ms step in dB, as played: a text envelope. */
const steps = (s) => {
  const h = Math.round(0.05 * RATE), out = [];
  for (let i = 0; i < s.length; i += h) {
    let e = 0;
    const end = Math.min(s.length, i + h);
    for (let j = i; j < end; j++) e += s[j] * s[j];
    out.push(Math.max(-99, Math.round(10 * Math.log10(e / (end - i) + 1e-12))));
  }
  return out;
};
mkdirSync(out, { recursive: true });
const LEVEL = -24;
const asPlayed = (samples, trim = 0) => {
  let pk = 0;
  for (const x of samples) pk = Math.max(pk, Math.abs(x));
  return bake(samples, RATE, Math.min(Math.pow(10, (LEVEL + CHIME_BOOST_DB + trim) / 20), Math.pow(10, CUE_PEAK_MAX_DB / 20) / pk));
};
const row = (name, s) => console.log(`${name.padEnd(24)} ${String(Math.round((s.length / RATE) * 1000)).padStart(5)} ms  peak ${peakDb(s).toFixed(1)}  rms ${rmsDb(s).toFixed(1)}  loud ${loudnessDb(s).toFixed(1)} dB`);
for (const x of Object.keys(ROUND_SOUNDS)) {
  const s = asPlayed(renderRoundSound(x).samples);
  writeFileSync(`${out}/round-complete-${x}.wav`, Buffer.from(encodeWav(s, RATE)));
  if (pics) writeFileSync(`${out}/round-complete-${x}.png`, cuePicture(s, RATE));
  row(`${x}: ${ROUND_SOUNDS[x].label}`, s);
  if (envs) console.log(`  envelope, 50 ms steps, dB: ${steps(s).join(" ")}`);
}
// The round on or off sounds (roundToggleSound, e and i to p; m to p the Dec 16 thunder candidates):
// <out>/round-toggle-<x>.wav, as played.
for (const x of Object.keys(TOGGLE_SOUNDS)) {
  const s = asPlayed(renderToggleSound(x).samples);
  writeFileSync(`${out}/round-toggle-${x}.wav`, Buffer.from(encodeWav(s, RATE)));
  if (pics) writeFileSync(`${out}/round-toggle-${x}.png`, cuePicture(s, RATE));
  row(`toggle ${x}: ${TOGGLE_SOUNDS[x].label}`, s);
}
// An agent's event sound message_sent (eventsounds.js, play_sound; d is the default):
// <out>/message-sent-<x>.wav, as played.
for (const x of Object.keys(MESSAGE_SENT_SOUNDS)) {
  const s = asPlayed(renderMessageSent(x).samples);
  writeFileSync(`${out}/message-sent-${x}.wav`, Buffer.from(encodeWav(s, RATE)));
  if (pics) writeFileSync(`${out}/message-sent-${x}.png`, cuePicture(s, RATE));
  row(`message_sent ${x}: ${MESSAGE_SENT_SOUNDS[x].label}`, s);
}
const ref = asPlayed(renderCue("typed").samples, EXTRA_BOOST_DB.typed);
if (pics) writeFileSync(`${out}/reference-typed.png`, cuePicture(ref, RATE));
row("reference: typed (Done)", ref);
