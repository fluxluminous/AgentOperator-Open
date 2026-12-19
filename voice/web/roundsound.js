// roundsound.js: the sound that says Lightning round is complete (H-023).
//
//
// Eight candidates, made in code the same way as the palette's cues (palette.js tone and noise,
// set to the same ear-weighted loudness, the same peak cap), so he can pick one by ear with the
// synced setting roundCompleteSound: a to h | off (default off: the owner, Dec 6, about
// 3:00 AM, ; he stays on the
// session and nothing is spoken). Longer than a cue (0.5 to
// 1.4 s: a small "done" flourish, not a tick), so they live here, not in the palette (whose cues
// stay under the speech detector's 400 ms). Played through the cue player (cues.js chime), so it
// never asks the speech owner for the floor and never cuts a reply; the noise floor skips its
// frames (fxEndsAt). Silent when talk-back is muted, while he talks, or while speech plays.
//
// Dec 6, about 11 AM, on hearing a to d: "None of them sound like a lightning bolt." So e to h
// (0.6 to 1.4 s) are a real bolt made small and friendly: the strike (a fast bright crack of
// noise, a few ms of jagged flicker, a quick fall in a resonant band, 2 to 5 kHz tamed), the
// electricity (a short buzzing arc), the thunder (a soft short rumble, 60 to 450 Hz, nothing under
// 40 Hz, its weight at 150 to 400 Hz so a phone speaker still carries it). Same loudness as the
// cues; their peak held at most CREST_MAX_DB over that loudness (as loud as the loudest
// non-click cue) by a soft limiter.
//
// Pure apart from playRoundComplete (which is handed the cue player and the log); node tested
// (tests/roundsound.test.mjs). Review renders: dev/render_round_sounds.mjs.
//
// Since Dec 10 (about 1:00 PM) the round turning on or off has its own sound and setting
// (roundToggleSound, TOGGLE_SOUNDS below: thunder only, no bell); h stays the round-cleared sound.

import { tone, noise, loudnessDb, peakDb, RATE, LOUDNESS_DB, PEAK_CAP_DB } from "./palette.js";

export const SETTING = "roundCompleteSound";
export const DEFAULT = "off"; // no completion sound until one is chosen
export const CHOICES = ["a", "b", "c", "d", "e", "f", "g", "h", "off"];
export const MIN_MS = 500;
export const MAX_MS = 1400;
/** The lightning candidates (e to h): their own length limits and peak allowance. */
export const BOLTS = ["e", "f", "g", "h"];
export const BOLT_MIN_MS = 600;
export const BOLT_MAX_MS = 1400;
/** A bolt's peak over its loudness at most (dB): the loudest non-click cue (needs, brief) peaks
 *  about 14 dB over the common loudness; the button clicks reach 18. */
export const CREST_MAX_DB = 14;

// Pitches (equal temperament).
const C5 = 523.25, E5 = 659.25, G5 = 783.99, C6 = 1046.5, E6 = 1318.51, G6 = 1567.98, C7 = 2093.0;
const G4 = 392.0, D5 = 587.33, Fs5 = 739.99, A5 = 880.0, D6 = 1174.66;
const E7 = 2637.02, Gs6 = 1661.22, B6 = 1975.53, D7 = 2349.32, G7 = 3135.96;

// ---------- lightning pieces (e to h) ----------
//
// The palette's tone and noise have smooth envelopes; a bolt needs jagged ones, a buzz and a
// wandering rumble, so these few pieces are made here, sample by sample, with the same seeded
// noise and filter the palette uses (deterministic: the same render every time).

const TAU = 2 * Math.PI;
const rcos = (i, n) => (n <= 0 || i >= n ? 1 : 0.5 - 0.5 * Math.cos((Math.PI * i) / n));

/** Seeded white noise in -1..1 (the palette's LCG). */
function lcg(seed) {
  let s = seed >>> 0 || 1;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296) * 2 - 1;
}

/** A state-variable filter (Simper's trapezoidal SVF, as palette.js): (x, fc, q) -> {lp, bp, hp};
 *  bp is unity at its centre. */
function svf(rate) {
  let ic1 = 0, ic2 = 0;
  return (x, fc, q = 0.707) => {
    const g = Math.tan((Math.PI * Math.min(fc, rate * 0.45)) / rate);
    const k = 1 / q;
    const a1 = 1 / (1 + g * (g + k)), a2 = g * a1, a3 = g * a2;
    const v3 = x - ic2;
    const v1 = a1 * ic1 + a2 * v3;
    const v2 = ic2 + a2 * ic1 + a3 * v3;
    ic1 = 2 * v1 - ic1;
    ic2 = 2 * v2 - ic2;
    return { lp: v2, bp: k * v1, hp: x - k * v1 - v2 };
  };
}

/** The ear's touchy band (2 to 5 kHz) pulled down about 8 dB: x minus most of a wide band at 3.3 kHz. */
function tamer(rate) {
  const f = svf(rate);
  return (x) => x - 0.6 * f(x, 3300, 0.9).bp;
}

/** Random steps between lo and hi, a new one every `step` s (times 0.5 to 1.5), approached
 *  with a one-pole of `glide` s. Called once per sample, in order. */
function wobble(rate, rnd, { step, glide, lo, hi }) {
  const a = glide > 0 ? Math.exp(-1 / (glide * rate)) : 0;
  let left = 0, target = hi, v = hi;
  return () => {
    if (left-- <= 0) {
      left = Math.round(step * rate * (1 + rnd() * 0.5));
      target = lo + (hi - lo) * (0.5 + 0.5 * rnd());
    }
    v = a * v + (1 - a) * target;
    return v;
  };
}

/** The strike: a short broadband burst (300 Hz to 7.5 kHz, 2 to 5 kHz tamed) with a jagged
 *  flicker over its first `flicker` s, a resonant band falling from `from` to `to` Hz, and a
 *  small falling thwack in the low mids (the whip-crack body a phone speaker keeps). 1 ms rise. */
function crack(o, r, { at = 0, dur = 0.07, amp = 1, seed = 1, from = 3000, to = 700, q = 5, fall = 0.035, flicker = 0.016, tau = 0.014, body = 0.45 }) {
  const i0 = Math.round(at * r);
  const n = Math.min(Math.round(dur * r), o.length - i0);
  const rnd = lcg(seed);
  const hp = svf(r), lp = svf(r), band = svf(r), tame = tamer(r);
  const flick = wobble(r, lcg(seed + 1000), { step: 0.0016, glide: 0.0002, lo: 0.12, hi: 1 });
  const na = Math.round(0.001 * r), nr = Math.round(0.006 * r);
  let ph = 0;
  for (let k = 0; k < n; k++) {
    const t = k / r;
    const x = rnd();
    const wide = tame(lp(hp(x, 300).hp, 7500).lp);
    const fc = from * Math.pow(to / from, Math.min(1, t / fall));
    const ring = band(x, fc, q).bp * 1.6;
    const fb = 1100 * Math.pow(220 / 1100, Math.min(1, t / 0.03));
    ph += (TAU * fb) / r;
    const thwack = body * Math.sin(ph) * Math.exp(-t / 0.012);
    const jag = t < flicker ? flick() : 1;
    const env = rcos(k, na) * Math.exp(-t / tau) * rcos(n - 1 - k, nr);
    o[i0 + k] += amp * env * (jag * (0.7 * wide + ring) + thwack);
  }
}

/** The electricity: a buzzing arc ("bzzt"): noise from 1.2 to 7 kHz (2 to 5 kHz tamed) pulsed
 *  hz times a second (gliding hz0 -> hz1, a little jitter), with a thin bright saw at the same
 *  rate under it, crackling. */
function arc(o, r, { at = 0, dur = 0.25, amp = 1, seed = 1, hz0 = 100, hz1 = hz0, attack = 0.004, tau = Infinity, release = 0.04, saw = 0.35 }) {
  const i0 = Math.round(at * r);
  const n = Math.min(Math.round(dur * r), o.length - i0);
  const rnd = lcg(seed);
  const hp = svf(r), lp = svf(r), tame = tamer(r), sawHp = svf(r);
  const jit = wobble(r, lcg(seed + 2000), { step: 0.012, glide: 0.006, lo: 0.92, hi: 1.08 });
  const crackle = wobble(r, lcg(seed + 3000), { step: 0.004, glide: 0.0005, lo: 0.55, hi: 1 });
  const na = Math.round(attack * r), nr = Math.round(release * r);
  let ph = 0;
  for (let k = 0; k < n; k++) {
    const t = k / r;
    const hz = hz0 * Math.pow(hz1 / hz0, t / (n / r)) * jit();
    ph += (TAU * hz) / r;
    const pulse = Math.pow(0.5 + 0.5 * Math.sin(ph), 6);
    const fizz = tame(lp(hp(rnd(), 1200).hp, 7000).lp) * (0.15 + 0.85 * pulse);
    let s = 0;
    for (let m = 1; m * hz < 4500; m++) s += Math.sin(ph * m) / m;
    const thin = sawHp(s, 400).hp * (0.4 + 0.6 * pulse);
    const env = rcos(k, na) * Math.exp(-t / tau) * rcos(n - 1 - k, nr);
    o[i0 + k] += amp * env * crackle() * (fizz + saw * 0.5 * thin);
  }
}

/** The thunder: a soft rumble, noise low-passed (from -> to Hz as it rolls away) and high-passed
 *  at 60 Hz (nothing under 40), its amplitude wandering slowly and unevenly. */
function rumble(o, r, { at = 0, dur = 0.7, amp = 1, seed = 1, from = 450, to = 220, attack = 0.05, tau = 0.3, release = 0.1 }) {
  const i0 = Math.round(at * r);
  const n = Math.min(Math.round(dur * r), o.length - i0);
  const rnd = lcg(seed);
  const lp1 = svf(r), lp2 = svf(r), hp1 = svf(r), hp2 = svf(r);
  const roll = wobble(r, lcg(seed + 4000), { step: 0.07, glide: 0.025, lo: 0.3, hi: 1 });
  const na = Math.round(attack * r), nr = Math.round(release * r);
  for (let k = 0; k < n; k++) {
    const t = k / r;
    const fc = from * Math.pow(to / from, t / (n / r));
    let x = lp2(lp1(rnd(), fc).lp, fc).lp;
    x = hp2(hp1(x, 60).hp, 60).hp;
    const env = rcos(k, na) * Math.exp(-Math.max(0, t - attack) / tau) * rcos(n - 1 - k, nr);
    o[i0 + k] += amp * 3 * env * roll() * x;
  }
}

/** The boom under a close strike (Dec 16, his ask for
 *  a sine falling f0 -> f1 Hz with a quick attack and an exponential fall, a little second
 *  harmonic so a phone speaker still hints at it. */
function thump(o, r, { at = 0, dur = 0.6, amp = 1, f0 = 90, f1 = 50, attack = 0.006, tau = 0.18 }) {
  const i0 = Math.round(at * r);
  const n = Math.min(Math.round(dur * r), o.length - i0);
  const na = Math.round(attack * r), nr = Math.round(0.05 * r);
  let ph = 0;
  for (let k = 0; k < n; k++) {
    const t = k / r;
    const f = f0 * Math.pow(f1 / f0, t / (n / r));
    ph += (TAU * f) / r;
    const env = rcos(k, na) * Math.exp(-Math.max(0, t - attack) / tau) * rcos(n - 1 - k, nr);
    o[i0 + k] += amp * env * (Math.sin(ph) + 0.3 * Math.sin(2 * ph));
  }
}

/** Nothing under about 40 Hz in the whole sound (two 45 Hz high-passes), in place. */
function lowCut(o, r) {
  const a = svf(r), b = svf(r);
  for (let i = 0; i < o.length; i++) o[i] = b(a(o[i], 45).hp, 45).hp;
}

/** Each candidate: label, metaphor (what it sounds like), ms and build(out, rate). */
export const ROUND_SOUNDS = {
  a: {
    label: "Sparkle to bell",
    metaphor: "a quick rising sparkle of tiny bright pips, a breath of static lifting with it, landing on a soft bell",
    ms: 950,
    build(o, r) {
      // the sparkle: four tiny pips up a C major arpeggio, 32 ms apart
      [C6, E6, G6, C7].forEach((f, i) => tone(o, r, { at: 0.032 * i, dur: 0.07, f0: f, attack: 0.002, tau: 0.02, release: 0.015, amp: 0.32 + 0.04 * i }));
      // the little electric lift under it: a thin band of air rising
      noise(o, r, { at: 0, dur: 0.16, attack: 0.05, tau: 0.05, release: 0.03, amp: 0.18, seed: 201, filters: [{ type: "bp", f0: 2500, f1: 7500, q: 4 }] });
      // the landing: a soft bell (C6 with bell partials) over a quiet C major under it
      tone(o, r, { at: 0.13, dur: 0.82, f0: C6, attack: 0.003, tau: 0.26, release: 0.12, amp: 0.8, harm: [[2.76, 0.22], [5.4, 0.07]] });
      for (const f of [C5, E5, G5]) tone(o, r, { at: 0.135, dur: 0.8, f0: f, attack: 0.012, tau: 0.3, release: 0.12, amp: 0.16 });
    },
  },
  b: {
    label: "Crackle and resolve",
    metaphor: "a tiny dry crackle of static, then a warm two-note vibraphone resolve, low to home",
    ms: 900,
    build(o, r) {
      // the spark: a few tiny high crackles, uneven, light
      [[0, 0.8], [0.009, 0.5], [0.021, 0.9], [0.03, 0.45], [0.044, 0.7], [0.058, 0.4], [0.07, 0.3]].forEach(([at, a], i) =>
        noise(o, r, { at, dur: 0.006, attack: 0.0004, tau: 0.0018, release: 0.002, amp: 0.9 * a, seed: 211 + i, filters: [{ type: "bp", f0: 4200 + 900 * ((i * 5) % 3), q: 1.8 }] }));
      // the resolve: G4 then C5, warm and round, the second held and gently shimmering
      const warm = [[2, 0.18], [3, 0.06], [4, 0.1]];
      tone(o, r, { at: 0.09, dur: 0.2, f0: G4, attack: 0.004, tau: 0.09, release: 0.05, amp: 0.75, harm: warm });
      tone(o, r, { at: 0.23, dur: 0.67, f0: C5, attack: 0.004, tau: 0.28, release: 0.14, amp: 0.9, harm: warm, flutter: { hz: 5.5, depth: 0.18 } });
      tone(o, r, { at: 0.235, dur: 0.66, f0: E5, attack: 0.01, tau: 0.25, release: 0.14, amp: 0.22 });
    },
  },
  c: {
    label: "Zing with shimmer",
    metaphor: "a zippy little zing that dips then flies up, leaving a soft twinkling shimmer",
    ms: 1050,
    build(o, r) {
      // the zing: a bright sine diving, then springing up past where it started
      tone(o, r, { at: 0, dur: 0.075, f0: 1700, f1: 760, glide: 0.07, attack: 0.014, release: 0.012, amp: 0.36, harm: [[2, 0.15]] });
      tone(o, r, { at: 0.065, dur: 0.16, f0: 760, f1: 2400, glide: 0.13, attack: 0.008, tau: 0.12, release: 0.04, amp: 0.55, harm: [[2, 0.15]] });
      // a whisper of air riding the zing up
      noise(o, r, { at: 0.06, dur: 0.15, attack: 0.04, tau: 0.05, release: 0.03, amp: 0.12, seed: 221, filters: [{ type: "bp", f0: 2000, f1: 6500, q: 5 }] });
      // the shimmer tail: an E major sparkle, twinkling (fast soft tremolo), fading out
      [E6, Gs6, B6, E7].forEach((f, i) => tone(o, r, { at: 0.2 + 0.018 * i, dur: 0.85 - 0.018 * i, f0: f, attack: 0.01, tau: 0.3, release: 0.15, amp: 0.26 - 0.03 * i, flutter: { hz: 11 + 2 * i, depth: 0.35 } }));
    },
  },
  d: {
    label: "Glitter and chord",
    metaphor: "three fast glittering ticks stepping up, then a gentle strummed major chord",
    ms: 1100,
    build(o, r) {
      // the glitter: three quick bright ticks, each a tiny spark and a high ping, stepping up
      [D7, E7, G7].forEach((f, i) => {
        const at = 0.068 * i;
        noise(o, r, { at, dur: 0.006, attack: 0.0004, tau: 0.0015, release: 0.002, amp: 0.5, seed: 231 + i, filters: [{ type: "bp", f0: 5500, q: 1.5 }] });
        tone(o, r, { at, dur: 0.06, f0: f, attack: 0.001, tau: 0.016, release: 0.012, amp: 0.35 });
      });
      // the chord: D major, softly strummed upward, gentle attack, a long kind decay
      [D5, Fs5, A5, D6].forEach((f, i) => tone(o, r, { at: 0.21 + 0.014 * i, dur: 0.89 - 0.014 * i, f0: f, attack: 0.018, tau: 0.32, release: 0.16, amp: 0.42, harm: [[2, 0.08], [3, 0.03]] }));
      tone(o, r, { at: 0.21, dur: 0.89, f0: D5 / 2, attack: 0.025, tau: 0.3, release: 0.16, amp: 0.18 });
    },
  },
  // e to h: a lightning bolt, small and friendly (Dec 6, about 11 AM: "None of them sound like a
  // lightning bolt.").
  e: {
    label: "Crack and rumble",
    metaphor: "one crisp little crack of a bolt with a few sparks after it, then a short soft roll of toy thunder",
    ms: 1150,
    bolt: true,
    build(o, r) {
      crack(o, r, { at: 0, dur: 0.08, amp: 1, seed: 301, from: 3000, to: 650, flicker: 0.018, tau: 0.016 });
      // a few after-sparks, small and quick
      [[0.032, 0.3], [0.055, 0.22], [0.083, 0.16]].forEach(([at, a], i) =>
        crack(o, r, { at, dur: 0.014, amp: a, seed: 311 + i, from: 5000, to: 2500, flicker: 0.006, tau: 0.004, body: 0 }));
      rumble(o, r, { at: 0.03, dur: 1.1, amp: 0.4, seed: 321, from: 480, to: 200, attack: 0.07, tau: 0.32, release: 0.15 });
      lowCut(o, r);
    },
  },
  f: {
    label: "Bzzt and grumble",
    metaphor: "a quick zap that buzzes and sizzles (bzzt), sinking a little, then a tiny grumble of thunder",
    ms: 950,
    bolt: true,
    build(o, r) {
      crack(o, r, { at: 0, dur: 0.035, amp: 0.75, seed: 401, from: 4000, to: 1500, fall: 0.02, flicker: 0.01, tau: 0.008, body: 0.25 });
      arc(o, r, { at: 0.004, dur: 0.24, amp: 0.55, seed: 411, hz0: 110, hz1: 80, attack: 0.003, tau: 0.2, release: 0.05 });
      rumble(o, r, { at: 0.17, dur: 0.78, amp: 0.45, seed: 421, from: 420, to: 200, attack: 0.08, tau: 0.25, release: 0.15 });
      lowCut(o, r);
    },
  },
  g: {
    label: "Double crack and flick",
    metaphor: "a cartoon double crack (ka-crack), a little rumble, and a quick upward flick at the end, like done",
    ms: 700,
    bolt: true,
    build(o, r) {
      crack(o, r, { at: 0, dur: 0.05, amp: 0.7, seed: 501, from: 2600, to: 800, flicker: 0.012, tau: 0.01 });
      crack(o, r, { at: 0.085, dur: 0.07, amp: 1, seed: 502, from: 3400, to: 750, flicker: 0.016, tau: 0.014 });
      rumble(o, r, { at: 0.11, dur: 0.5, amp: 0.6, seed: 521, from: 450, to: 230, attack: 0.05, tau: 0.18, release: 0.1 });
      // the flick: a quick bright swoop up with a whisper of air riding it
      tone(o, r, { at: 0.47, dur: 0.17, f0: 620, f1: 1760, glide: 0.07, attack: 0.004, tau: 0.07, release: 0.04, amp: 0.13, harm: [[2, 0.12]] });
      noise(o, r, { at: 0.47, dur: 0.09, attack: 0.01, tau: 0.03, release: 0.02, amp: 0.1, seed: 531, filters: [{ type: "bp", f0: 2500, f1: 7000, q: 4 }] });
      lowCut(o, r);
    },
  },
  h: {
    label: "Crack, rumble, ping",
    metaphor: "a crack of a bolt and a soft roll of thunder, then one gentle bell ping on top as a friendly full stop",
    ms: 1350,
    bolt: true,
    build(o, r) {
      crack(o, r, { at: 0, dur: 0.08, amp: 1, seed: 601, from: 3200, to: 700, flicker: 0.017, tau: 0.015 });
      crack(o, r, { at: 0.04, dur: 0.014, amp: 0.22, seed: 611, from: 5000, to: 2500, flicker: 0.006, tau: 0.004, body: 0 });
      rumble(o, r, { at: 0.03, dur: 0.85, amp: 0.4, seed: 621, from: 460, to: 210, attack: 0.07, tau: 0.28, release: 0.15 });
      // the full stop: a soft bell (C6 with quiet bell partials) and its octave below, warm
      tone(o, r, { at: 0.42, dur: 0.93, f0: C6, attack: 0.004, tau: 0.28, release: 0.15, amp: 0.1, harm: [[2.76, 0.12], [5.4, 0.03]] });
      tone(o, r, { at: 0.422, dur: 0.9, f0: C5, attack: 0.01, tau: 0.3, release: 0.15, amp: 0.035 });
      lowCut(o, r);
    },
  },
};

/** Set to the common loudness of the cues (palette.js level: the loudest 50 ms, ear-weighted),
 *  the peak held under the cap; a short fade at the very end so it never clicks. */
function level(samples, rate) {
  let g = Math.pow(10, (LOUDNESS_DB - loudnessDb(samples, rate)) / 20);
  const pk = Math.pow(10, peakDb(samples) / 20) * g;
  const cap = Math.pow(10, PEAK_CAP_DB / 20);
  if (pk > cap) g *= cap / pk;
  const fade = Math.round(0.02 * rate);
  for (let i = 0; i < samples.length; i++) {
    const left = samples.length - 1 - i;
    samples[i] *= g * (left < fade ? left / fade : 1);
  }
  return samples;
}

/** A bolt set to the same loudness, its peak held at most CREST_MAX_DB over it (and under the
 *  cap) by a soft limiter (a tanh knee from 60 % of the ceiling), a 1 ms rise at the start and
 *  the same 20 ms fade at the end. */
function levelBolt(samples, rate) {
  const ceil = Math.min(Math.pow(10, (LOUDNESS_DB + CREST_MAX_DB) / 20), Math.pow(10, PEAK_CAP_DB / 20));
  const knee = 0.6 * ceil;
  const scale = (g) => { for (let i = 0; i < samples.length; i++) samples[i] *= g; };
  for (let pass = 0; pass < 6; pass++) {
    scale(Math.pow(10, (LOUDNESS_DB - loudnessDb(samples, rate)) / 20));
    if (Math.pow(10, peakDb(samples) / 20) <= ceil) break;
    for (let i = 0; i < samples.length; i++) {
      const a = Math.abs(samples[i]);
      if (a > knee) samples[i] = Math.sign(samples[i]) * (knee + (ceil - knee) * Math.tanh((a - knee) / (ceil - knee)));
    }
  }
  const pk = Math.pow(10, peakDb(samples) / 20);
  if (pk > ceil) scale(ceil / pk);
  const rise = Math.round(0.001 * rate), fade = Math.round(0.02 * rate);
  for (let i = 0; i < samples.length; i++) {
    const left = samples.length - 1 - i;
    samples[i] *= (i < rise ? i / rise : 1) * (left < fade ? left / fade : 1);
  }
  return samples;
}

const cache = new Map();

/** One candidate rendered: {samples: Float32Array, rate}, at the cues' common loudness (before
 *  the cue volume). Cached; callers get their own copy. */
export function renderRoundSound(which, rate = RATE) {
  const c = ROUND_SOUNDS[which];
  if (!c) throw new Error(`no round sound ${which}`);
  const key = `${which}@${rate}`;
  if (!cache.has(key)) {
    const out = new Float32Array(Math.round((c.ms / 1000) * rate));
    c.build(out, rate);
    cache.set(key, c.bolt ? levelBolt(out, rate) : level(out, rate));
  }
  return { samples: Float32Array.from(cache.get(key)), rate };
}

/** The setting's value read safely: a to h or off; anything else is the default. */
export function choiceOf(v) {
  return CHOICES.includes(v) ? v : DEFAULT;
}

/** Whether the round-complete sound plays now, and which: {play, which, why}. Muted talk-back is
 *  silent (talkback.js: muted means silent); never into his own talk or over speech (a cue never
 *  cuts or covers a reply); off is off. */
export function roundCompletePlan({ choice, muted = false, talking = false, speaking = false } = {}) {
  const which = choiceOf(choice);
  if (which === "off") return { play: false, which, why: "off" };
  if (muted) return { play: false, which, why: "muted" };
  if (talking) return { play: false, which, why: "talking" };
  if (speaking) return { play: false, which, why: "speaking" };
  return { play: true, which, why: "" };
}

/** The name the cue player keeps a candidate under. */
export const cueName = (which) => `round_complete_${which}`;

/** How long the sound may wait for a gap (his talk, speech playing) before it gives up, and how
 *  often it looks. He stays where he is at the end of a round (Dec 6, about 3:00 AM), so a reply
 *  there may still be playing at that moment: the sound waits for it to end, never covers it. */
export const WAIT_MS = 20000;
export const RETRY_MS = 250;

/** The round is complete (app.js rapidComplete): the chosen sound through the cue player instead
 *  of the old spoken line. cues: the page's Cues (chime(name, {force}) and its raw store);
 *  facts(): {muted, talking, speaking, stale} now (stale: a new item came, or the mode went off:
 *  this completion is over); log: clog. Muted or off: silent at once. Talking or speaking: it
 *  waits for the gap (RETRY_MS) up to WAIT_MS. Logs round-complete-sound {which, played, why,
 *  waitedMs} once. Returns the first look's plan. */
export function playRoundComplete({ cues, choice, facts = () => ({}), log = () => {}, wait = WAIT_MS, timer = setTimeout, now = Date.now } = {}) {
  const t0 = now();
  let first = null;
  const attempt = () => {
    const f = facts() || {};
    let plan = roundCompletePlan({ choice, ...f });
    if (f.stale && plan.which !== "off") plan = { play: false, which: plan.which, why: "stale" };
    first ||= plan;
    const waitedMs = now() - t0;
    if (!plan.play && (plan.why === "talking" || plan.why === "speaking") && waitedMs < wait) return void timer(attempt, RETRY_MS);
    if (plan.play && cues) {
      const name = cueName(plan.which);
      cues.raw ||= {};
      cues.raw[name] ||= renderRoundSound(plan.which);
      // force: it replaces a spoken line, so the wait-sounds switch does not silence it (mute does)
      cues.chime(name, { force: true })?.catch?.(() => {});
    }
    log("round-complete-sound", { which: plan.which, played: plan.play, why: plan.why, waitedMs });
  };
  attempt();
  return first;
}

// ---------- the round turned on or off (the owner, Dec 10, 2026) ----------
//
//
// So the switch has its own sound and its own setting, roundToggleSound: a bolt or a clap of thunder
// with no bell, chime or note of any kind (h, crack, rumble and a bell ping, stays the round-cleared
// sound, roundCompleteSound, unchanged). The options are made with the same crack and rumble as e to
// h, at the same loudness and peak allowance (levelBolt), each at most TOGGLE_MAX_MS so it never
// delays the first stop. It plays through the cue player's own sound-effect element (cues.js sfx:
// started at once like the press sounds, never asks the speech owner for the floor, never cuts a
// reply), past the wait-sounds switch, silent when talk-back is muted. One sound per event: when
// the round for one agent ends and turns the mode off, the round-complete sound plays at that
// moment, so this one does not.
//
// Until then it waited for a gap when a reply was playing or he was talking (1.3 to
// 7.3 s in the client log that day, played only when his next press paused the reply). Now it
// starts at the switch and mixes over a reply; on entering, the first stop's words wait for it to
// end (roundSoundGapMs), never longer than the sound.

export const TOGGLE_SETTING = "roundToggleSound";
/** j: the crack and thunder of his round-cleared sound h with the bell taken off, so the two read as
 *  one family (the bell alone says "cleared"). The closest to "just the thunder clap". */
export const TOGGLE_DEFAULT = "j";
export const TOGGLE_CHOICES = ["e", "i", "j", "k", "l", "m", "n", "o", "p", "off"];
/** Each one short: never more than this (the lower exit variant included). */
export const TOGGLE_MAX_MS = 1200;

/** The switch options: label, metaphor, ms and build(out, rate). e is the round-complete candidate
 *  e itself (a crack and a soft rumble, no bell); i to l are new. Thunder and crack only. */
export const TOGGLE_SOUNDS = {
  e: ROUND_SOUNDS.e,
  i: {
    label: "Clap",
    metaphor: "one sharp close crack of a bolt and nothing after it, a dry snap",
    ms: 380,
    bolt: true,
    build(o, r) {
      crack(o, r, { at: 0, dur: 0.11, amp: 1, seed: 701, from: 3400, to: 600, flicker: 0.02, tau: 0.02, body: 0.6 });
      // the snap's short low body: the air slapping back, 60 ms, no roll
      rumble(o, r, { at: 0.012, dur: 0.3, amp: 0.3, seed: 711, from: 600, to: 300, attack: 0.01, tau: 0.06, release: 0.08 });
      lowCut(o, r);
    },
  },
  j: {
    label: "Crack and roll",
    metaphor: "the crack and thunder of the round-cleared sound with the bell taken off: a bolt and a short roll",
    ms: 950,
    bolt: true,
    build(o, r) {
      // h's crack, after-spark and rumble, the same seeds and shape (no bell)
      crack(o, r, { at: 0, dur: 0.08, amp: 1, seed: 601, from: 3200, to: 700, flicker: 0.017, tau: 0.015 });
      crack(o, r, { at: 0.04, dur: 0.014, amp: 0.22, seed: 611, from: 5000, to: 2500, flicker: 0.006, tau: 0.004, body: 0 });
      rumble(o, r, { at: 0.03, dur: 0.85, amp: 0.4, seed: 621, from: 460, to: 210, attack: 0.07, tau: 0.28, release: 0.15 });
      lowCut(o, r);
    },
  },
  k: {
    label: "Distant roll",
    metaphor: "thunder far off: no crack, a low roll that swells in and rumbles away",
    ms: 1100,
    bolt: true,
    // A held roll at the cues' loudness (their loudest 50 ms) sits 5 dB over the others' rumble for
    // half a second, so it is set this much under: as soft as far thunder should be.
    trimDb: -6,
    build(o, r) {
      // a soft far crack under the swell, only its low end (the strike heard from miles off)
      crack(o, r, { at: 0, dur: 0.05, amp: 0.25, seed: 801, from: 900, to: 300, flicker: 0.01, tau: 0.02, body: 0.5 });
      rumble(o, r, { at: 0, dur: 1.08, amp: 0.7, seed: 821, from: 380, to: 160, attack: 0.18, tau: 0.4, release: 0.2 });
      rumble(o, r, { at: 0.25, dur: 0.8, amp: 0.35, seed: 831, from: 300, to: 150, attack: 0.1, tau: 0.25, release: 0.2 });
      lowCut(o, r);
    },
  },
  l: {
    label: "Double crack",
    metaphor: "a quick ka-crack, two snaps close together, and a short low grumble",
    ms: 600,
    bolt: true,
    build(o, r) {
      crack(o, r, { at: 0, dur: 0.05, amp: 0.7, seed: 501, from: 2600, to: 800, flicker: 0.012, tau: 0.01 });
      crack(o, r, { at: 0.085, dur: 0.07, amp: 1, seed: 502, from: 3400, to: 750, flicker: 0.016, tau: 0.014 });
      rumble(o, r, { at: 0.11, dur: 0.48, amp: 0.55, seed: 521, from: 450, to: 230, attack: 0.05, tau: 0.16, release: 0.12 });
      lowCut(o, r);
    },
  },
  // m to p (Dec 16, candidates for him to hear;
  // Each one strike: a sharp crack, then a short bass rumble with
  // a falling boom under it, from restrained (m) to heavy (p), each at most TOGGLE_MAX_MS.
  m: {
    label: "Strike, low roll",
    metaphor: "one sharp crack and a short low roll after it, restrained",
    ms: 900,
    bolt: true,
    build(o, r) {
      crack(o, r, { at: 0, dur: 0.07, amp: 1, seed: 901, from: 3000, to: 650, flicker: 0.015, tau: 0.013 });
      rumble(o, r, { at: 0.03, dur: 0.85, amp: 0.45, seed: 911, from: 320, to: 140, attack: 0.05, tau: 0.25, release: 0.15 });
      thump(o, r, { at: 0.01, dur: 0.5, amp: 0.12, f0: 95, f1: 60, tau: 0.12 });
      lowCut(o, r);
    },
  },
  n: {
    label: "Strike and boom",
    metaphor: "a crack with a round bass boom right under it, then a short rumble",
    ms: 1050,
    bolt: true,
    build(o, r) {
      crack(o, r, { at: 0, dur: 0.08, amp: 1, seed: 1001, from: 3200, to: 600, flicker: 0.017, tau: 0.015, body: 0.55 });
      thump(o, r, { at: 0.012, dur: 0.7, amp: 0.25, f0: 88, f1: 52, tau: 0.2 });
      rumble(o, r, { at: 0.04, dur: 1.0, amp: 0.5, seed: 1011, from: 280, to: 120, attack: 0.06, tau: 0.3, release: 0.18 });
      lowCut(o, r);
    },
  },
  o: {
    label: "Close strike",
    metaphor: "a bolt close by: a loud crack, a spark, a deep boom and a rolling rumble",
    ms: 1150,
    bolt: true,
    build(o, r) {
      crack(o, r, { at: 0, dur: 0.1, amp: 1, seed: 1101, from: 3400, to: 550, flicker: 0.02, tau: 0.02, body: 0.7 });
      crack(o, r, { at: 0.05, dur: 0.016, amp: 0.25, seed: 1111, from: 5000, to: 2500, flicker: 0.006, tau: 0.004, body: 0 });
      thump(o, r, { at: 0.01, dur: 0.8, amp: 0.35, f0: 82, f1: 48, tau: 0.25 });
      rumble(o, r, { at: 0.05, dur: 1.1, amp: 0.6, seed: 1121, from: 260, to: 100, attack: 0.05, tau: 0.35, release: 0.2 });
      lowCut(o, r);
    },
  },
  p: {
    label: "Heavy strike",
    metaphor: "the heaviest: a hard crack straight into a big low boom that shakes and rolls away",
    ms: 1200,
    bolt: true,
    build(o, r) {
      crack(o, r, { at: 0, dur: 0.11, amp: 1, seed: 1201, from: 3200, to: 500, flicker: 0.022, tau: 0.022, body: 0.8 });
      thump(o, r, { at: 0.008, dur: 0.95, amp: 0.5, f0: 75, f1: 44, tau: 0.32 });
      rumble(o, r, { at: 0.03, dur: 1.15, amp: 0.7, seed: 1221, from: 240, to: 90, attack: 0.04, tau: 0.42, release: 0.22 });
      rumble(o, r, { at: 0.3, dur: 0.85, amp: 0.3, seed: 1231, from: 200, to: 90, attack: 0.1, tau: 0.3, release: 0.2 });
      lowCut(o, r);
    },
  },
};

/** The exit variant (not asked for; off by default): same plays the chosen sound both ways; lower
 *  plays it on exit about three semitones lower (slowed), cut to TOGGLE_MAX_MS. */
export const EXIT_SETTING = "roundToggleExit";
export const EXIT_DEFAULT = "same";
export const EXIT_CHOICES = ["same", "lower"];
export const LOWER_RATIO = Math.pow(2, 3 / 12);

const toggleCache = new Map();

/** One switch option rendered: {samples, rate}, at the bolts' loudness and peak allowance; lower:
 *  the exit variant. Cached; callers get their own copy. */
export function renderToggleSound(which, { lower = false, rate = RATE } = {}) {
  const c = TOGGLE_SOUNDS[which];
  if (!c) throw new Error(`no round toggle sound ${which}`);
  const key = `${which}@${rate}${lower ? ":lower" : ""}`;
  if (!toggleCache.has(key)) {
    let out = new Float32Array(Math.round((c.ms / 1000) * rate));
    c.build(out, rate);
    if (lower) {
      // slowed by LOWER_RATIO (linear interpolation), then cut to the cap with a fade
      const n = Math.min(Math.round(out.length * LOWER_RATIO), Math.round((TOGGLE_MAX_MS / 1000) * rate));
      const src = out;
      out = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const p = i / LOWER_RATIO, k = Math.floor(p), f = p - k;
        out[i] = (src[k] || 0) * (1 - f) + (src[k + 1] || 0) * f;
      }
      const fade = Math.round(0.06 * rate);
      for (let i = 0; i < fade && i < n; i++) out[n - 1 - i] *= i / fade;
    }
    levelBolt(out, rate);
    if (c.trimDb) for (let i = 0; i < out.length; i++) out[i] *= Math.pow(10, c.trimDb / 20);
    toggleCache.set(key, out);
  }
  return { samples: Float32Array.from(toggleCache.get(key)), rate };
}

/** The setting's value read safely: an option or off; anything else is the default. */
export const toggleChoice = (choice) => (TOGGLE_CHOICES.includes(choice) ? choice : TOGGLE_DEFAULT);
/** The exit variant read safely. */
export const exitChoice = (v) => (EXIT_CHOICES.includes(v) ? v : EXIT_DEFAULT);
/** The name the cue player keeps a switch option under (lower: the exit variant). */
export const toggleCueName = (which, lower = false) => `round_toggle_${which}${lower ? "_lower" : ""}`;

/** Whether the switch sound plays: {play, which, why}. how: why the mode changed (app.js
 *  rapidSet: tap, button, button-triple, list, synced, round-end, init). choice: roundToggleSound;
 *  complete: roundCompleteSound (the round for one agent ending plays that one instead, when on).
 *  here: this device is the one he is using (a switch made elsewhere or by an agent arrives
 *  "synced" on every device; only his plays it). His talk or a reply playing never holds it
 *  (Dec 10, 4:35 PM): a short sound effect, it plays at the switch over whatever sounds. */
export function roundTogglePlan({ how = "", choice, complete, muted = false, here = true } = {}) {
  const which = toggleChoice(choice);
  if (how === "init") return { play: false, which, why: "reload" };
  if (how === "round-end" && choiceOf(complete) !== "off") return { play: false, which, why: "complete-sound" };
  if (which === "off") return { play: false, which, why: "off" };
  if (how === "synced" && !here) return { play: false, which, why: "elsewhere" };
  if (muted) return { play: false, which, why: "muted" };
  return { play: true, which, why: "" };
}

/** Render the sound ahead and bake its playable copy (cues.prime), so a switch does no work before
 *  it sounds. exit: the exit variant setting (its lower render too). Returns the cue names made
 *  ready. */
export function warmRoundToggle(cues, choice, exit = EXIT_DEFAULT) {
  if (!cues) return [];
  const which = toggleChoice(choice);
  if (which === "off") return [];
  cues.raw ||= {};
  const names = [toggleCueName(which)];
  cues.raw[names[0]] ||= renderToggleSound(which);
  if (exitChoice(exit) === "lower") {
    names.push(toggleCueName(which, true));
    cues.raw[names[1]] ||= renderToggleSound(which, { lower: true });
  }
  for (const n of names) cues.prime?.(n);
  return names;
}

/** How long a clip about to sound waits so the agent's first words never land on the entering
 *  sound (app.js speechGate): only a clip queued at or after the switch (the first stop's words),
 *  only when no reply was already playing at the switch (that one goes on underneath), only on
 *  entering, and never longer than the sound itself (at most TOGGLE_MAX_MS). sound: {at, endsAt,
 *  on, overSpeech} from the switch; queuedAt: when the clip was queued. 0: play now. */
export function roundSoundGapMs(sound, queuedAt, now = Date.now()) {
  if (!sound || !sound.on || sound.overSpeech || !sound.endsAt) return 0;
  if (!(queuedAt >= sound.at)) return 0;
  return Math.max(0, Math.min(sound.endsAt - now, TOGGLE_MAX_MS));
}

/** Play one switch option now, for his audition (Settings > Sounds, Play): through the cue player,
 *  forced like the real one. lower: the exit variant. Returns the cue name. */
export function auditionToggle(cues, which, { lower = false } = {}) {
  if (!cues || !TOGGLE_SOUNDS[which]) return "";
  const name = toggleCueName(which, lower);
  cues.raw ||= {};
  cues.raw[name] ||= renderToggleSound(which, { lower });
  cues.chime(name, { force: true })?.catch?.(() => {});
  return name;
}

/** The mode switched (app.js rapidSet): the sound starts now, synchronously, on the cue player's
 *  own sound-effect element (cues.sfx; a page without it: chime, forced), whatever is sounding:
 *  never a wait for his talk, a reply, a network call or the next action. choice:
 *  roundToggleSound; complete: roundCompleteSound; exit: roundToggleExit (lower plays the exit
 *  lower). facts(): {muted, here, talking, speaking} now (talking and speaking are only logged, as
 *  over). Logs round-toggle-sound {on, how, which, lower, played, why, over, waitedMs: 0} once.
 *  Returns the plan with ms, the sound's length when it played (0 otherwise), and at, when. */
export function playRoundToggle({ cues, on = false, how = "", choice, complete, exit, facts = () => ({}), log = () => {}, now = Date.now } = {}) {
  const at = now();
  const lower = !on && exitChoice(exit) === "lower";
  const f = facts() || {};
  const plan = roundTogglePlan({ how, choice, complete, ...f });
  let ms = 0;
  if (plan.play) {
    const name = toggleCueName(plan.which, lower);
    const raw = cues ? ((cues.raw ||= {}), (cues.raw[name] ||= renderToggleSound(plan.which, { lower }))) : renderToggleSound(plan.which, { lower });
    ms = Math.round((raw.samples.length / raw.rate) * 1000);
    if (cues?.sfx) cues.sfx(name);
    else if (cues) cues.chime(name, { force: true })?.catch?.(() => {});
  }
  const over = plan.play ? (f.speaking ? "speech" : f.talking ? "talk" : undefined) : undefined;
  log("round-toggle-sound", { on, how, which: plan.which, lower: lower || undefined, played: plan.play, why: plan.why || undefined, over, waitedMs: 0 });
  return { ...plan, ms, at };
}
