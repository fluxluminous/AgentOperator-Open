// render_cues.mjs: every palette cue to files for review without listening on this Mac:
// <out>/<cue>.wav (as the page plays it at the default cue volume, -24 dB), <out>/<cue>.png
// (waveform over spectrogram, 0 to 8 kHz), and <out>/cues.md (a table per cue: length, peak,
// RMS, loudness, contour, what the ear goes by; and the pairwise similarity check).
//   node voice/web/dev/render_cues.mjs <out-dir>
import { writeFileSync, mkdirSync } from "node:fs";
import { PALETTE, ORDER, RATE, renderCue, loudnessDb, peakDb } from "../palette.js";
import { EXTRA_BOOST_DB, CHIME_BOOST_DB, CUE_PEAK_MAX_DB, bake } from "../cues.js";
import { encodeWav } from "../audio.js";
import { similarity, features, differences, contourText, rmsDb, cuePicture } from "./cuestats.mjs";

const out = process.argv[2];
if (!out) throw new Error("usage: render_cues.mjs <out-dir>");
mkdirSync(out, { recursive: true });
const LEVEL = -24;
const played = {};
const lines = ["# Cue palette renders", "", `Each cue as the page plays it at the default cue volume (${LEVEL} dB), ${RATE} Hz mono.`, "",
  "| cue | sounds like | ms | peak dBFS | RMS dBFS | loudness | contour | hits | centroid Hz | noisiness |", "|---|---|---|---|---|---|---|---|---|---|"];
for (const n of ORDER) {
  const { samples } = renderCue(n);
  let pk = 0;
  for (const x of samples) pk = Math.max(pk, Math.abs(x));
  const g = Math.min(Math.pow(10, (LEVEL + CHIME_BOOST_DB + EXTRA_BOOST_DB[n]) / 20), Math.pow(10, CUE_PEAK_MAX_DB / 20) / pk);
  const s = bake(samples, RATE, g);
  played[n] = s;
  writeFileSync(`${out}/${n}.wav`, Buffer.from(encodeWav(s, RATE)));
  writeFileSync(`${out}/${n}.png`, cuePicture(s, RATE));
  const f = features(s, RATE);
  lines.push(`| ${n} | ${PALETTE[n].metaphor} | ${Math.round((s.length / RATE) * 1000)} | ${peakDb(s).toFixed(1)} | ${rmsDb(s).toFixed(1)} | ${loudnessDb(s).toFixed(1)} | ${contourText(s, RATE)} | ${f.hits} | ${f.centroid} | ${f.noisiness} |`);
}
// distinctness
const shift = (x, k) => {
  const o = new Float32Array(Math.floor(x.length / k));
  for (let i = 0; i < o.length; i++) {
    const p = i * k, j = Math.floor(p);
    o[i] = x[j] + (x[Math.min(j + 1, x.length - 1)] - x[j]) * (p - j);
  }
  return o;
};
const self = ORDER.map((n) => similarity(played[n], shift(played[n], 1.189), RATE)).sort((a, b) => a - b);
const pairs = [];
const F = Object.fromEntries(ORDER.map((n) => [n, features(played[n], RATE)]));
for (let i = 0; i < ORDER.length; i++) {
  for (let j = i + 1; j < ORDER.length; j++) {
    const a = ORDER[i], b = ORDER[j];
    pairs.push({ a, b, s: similarity(played[a], played[b], RATE), d: differences(F[a], F[b]) });
  }
}
pairs.sort((x, y) => y.s - x.s);
lines.push("", "## Distinctness", "",
  "Similarity: the best cosine, over time shifts up to 50 ms, of the two cues' loudness spectrograms (36 log bands, 80 Hz to 10 kHz) and level envelopes; 1 is the same sound.",
  `Reference: a cue against itself shifted up a minor third (pitch only) scores ${self[0].toFixed(2)} to ${self.at(-1).toFixed(2)} (median ${self[Math.floor(self.length / 2)].toFixed(2)}).`,
  `Every pair of different cues: ${pairs.at(-1).s.toFixed(2)} to ${pairs[0].s.toFixed(2)} (${pairs.length} pairs). The closest 15:`, "",
  "| cue | cue | similarity | they differ in |", "|---|---|---|---|");
for (const p of pairs.slice(0, 15)) lines.push(`| ${p.a} | ${p.b} | ${p.s.toFixed(2)} | ${p.d.join(", ")} |`);
writeFileSync(`${out}/cues.md`, lines.join("\n") + "\n");
console.log(lines.join("\n"));
