// palette.js: every short cue the app plays, as one description (2026-11-12).
//
// The owner, 2026-11-12: [the owner's words, omitted]
//
//
// (onomatopoeia: each sound is its action).
//
// Each cue is made in code here (sines with pitch glides and harmonics, filtered noise, short
// envelopes), the same code for the page (cues.js plays it), the app's bundled WAVs
// (ios/scripts/make-action-sounds.mjs renders them from this file) and the review renders
// (dev/render_cues.mjs). No recorded or downloaded audio.
//
// The rules every cue keeps (tests/palette.test.mjs holds them):
//  - short: under 350 ms (the final failure under 400), so never as long as the speech
//    detector's shortest utterance (400 ms): a cue can never start one or a barge-in;
//  - silent ends (no click), one deterministic render (noise has a fixed seed);
//  - one loudness: every render is set to the same ear-weighted loudness (LOUDNESS_DB); the
//    intended differences are each cue's trimDb, applied at play time with the cue volume;
//  - told apart by contour, timbre and rhythm, not only pitch (dev/render_cues.mjs checks
//    every pair).
//
// Pure: no DOM, no audio API; node tested.

export const RATE = 22050;
/** Ear-weighted loudness every render is set to (the loudest 50 ms, after a low cut). */
export const LOUDNESS_DB = -24;
/** No render peaks above this (a click is held here, a little under the common loudness). */
export const PEAK_CAP_DB = -3;
/** The longest a cue may be: under the speech detector's 400 ms minimum utterance. */
export const MAX_MS = 350;
export const MAX_FINAL_MS = 400; // the send that failed for good may ring a little longer

// ---------- building blocks ----------

const TAU = 2 * Math.PI;

/** Raised-cosine 0..1 over `n` samples. */
const rc = (i, n) => (n <= 0 || i >= n ? 1 : 0.5 - 0.5 * Math.cos((Math.PI * i) / n));

/** A tone added into `out`: a sine at f0 gliding (exponentially) to f1 over `glide` seconds,
 *  with harmonics [[multiple, amp]], a raised-cosine attack, an exponential decay (tau s), a
 *  raised-cosine release at its end, optional amplitude flutter {hz, depth}. Harmonics over
 *  the Nyquist are left out (no aliasing). */
export function tone(out, rate, { at = 0, dur, f0, f1 = f0, glide = dur, attack = 0.004, tau = Infinity, release = 0.012, amp = 1, harm = [], flutter = null }) {
  const i0 = Math.round(at * rate);
  const n = Math.min(Math.round(dur * rate), out.length - i0);
  const na = Math.round(attack * rate);
  const nr = Math.round(release * rate);
  const parts = [[1, 1], ...harm];
  let ph = 0;
  for (let k = 0; k < n; k++) {
    const t = k / rate;
    const f = f0 * Math.pow(f1 / f0, Math.min(1, glide > 0 ? t / glide : 1));
    ph += (TAU * f) / rate;
    let s = 0;
    for (const [m, a] of parts) if (f * m < rate * 0.45) s += a * Math.sin(ph * m);
    let env = rc(k, na) * Math.exp(-Math.max(0, t - attack) / tau) * rc(n - 1 - k, nr);
    if (flutter) env *= 1 - flutter.depth * (0.5 - 0.5 * Math.cos(TAU * flutter.hz * t));
    out[i0 + k] += amp * env * s;
  }
}

/** A seeded white-noise source (LCG): the same render every time. */
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296) * 2 - 1;
}

/** A state-variable filter (Simper's trapezoidal SVF) whose cutoff may move per sample. */
function svf() {
  let ic1 = 0;
  let ic2 = 0;
  return (x, fc, q, rate) => {
    const g = Math.tan((Math.PI * Math.min(fc, rate * 0.45)) / rate);
    const k = 1 / q;
    const a1 = 1 / (1 + g * (g + k));
    const a2 = g * a1;
    const a3 = g * a2;
    const v3 = x - ic2;
    const v1 = a1 * ic1 + a2 * v3;
    const v2 = ic2 + a2 * ic1 + a3 * v3;
    ic1 = 2 * v1 - ic1;
    ic2 = 2 * v2 - ic2;
    return { lp: v2, bp: v1, hp: x - k * v1 - v2 };
  };
}

/** Filtered noise added into `out`. filters: [{type: "bp"|"lp"|"hp", f0, f1 = f0, q}], in
 *  series; a moving cutoff glides exponentially f0 -> f1 over the noise's length. Envelope:
 *  attack (raised cosine), hold, then decay tau, a release at the end. */
export function noise(out, rate, { at = 0, dur, attack = 0.002, hold = 0, tau = Infinity, release = 0.008, amp = 1, seed = 7, filters = [] }) {
  const i0 = Math.round(at * rate);
  const n = Math.min(Math.round(dur * rate), out.length - i0);
  const na = Math.round(attack * rate);
  const nr = Math.round(release * rate);
  const r = rng(seed);
  const fs = filters.map((f) => ({ ...f, run: svf() }));
  for (let k = 0; k < n; k++) {
    const t = k / rate;
    let x = r();
    for (const f of fs) {
      const fc = f.f0 * Math.pow((f.f1 ?? f.f0) / f.f0, t / dur);
      x = f.run(x, fc, f.q ?? 0.707, rate)[f.type];
    }
    const env = rc(k, na) * Math.exp(-Math.max(0, t - attack - hold) / tau) * rc(n - 1 - k, nr);
    out[i0 + k] += amp * env * x;
  }
}

// ---------- loudness ----------

/** Ear-weighted loudness in dB: two one-pole low cuts at 200 Hz (lows count for less, as they
 *  do to the ear and in AirPods), then the loudest 50 ms RMS (5 ms hop). */
export function loudnessDb(samples, rate = RATE) {
  const a = Math.exp((-TAU * 200) / rate);
  const w = new Float32Array(samples.length);
  let x1 = 0, y1 = 0, x2 = 0, y2 = 0;
  for (let i = 0; i < samples.length; i++) {
    y1 = a * (y1 + samples[i] - x1);
    x1 = samples[i];
    y2 = a * (y2 + y1 - x2);
    x2 = y1;
    w[i] = y2;
  }
  const win = Math.round(0.05 * rate);
  const hop = Math.round(0.005 * rate);
  let best = 0;
  for (let s = 0; s < Math.max(1, w.length - win + 1); s += hop) {
    let e = 0;
    const end = Math.min(w.length, s + win);
    for (let i = s; i < end; i++) e += w[i] * w[i];
    best = Math.max(best, e / win);
  }
  return 10 * Math.log10(best || 1e-12);
}

export function peakDb(samples) {
  let p = 0;
  for (const x of samples) p = Math.max(p, Math.abs(x));
  return 20 * Math.log10(p || 1e-12);
}

/** Set to the common loudness, the peak held under the cap. */
function level(samples, rate) {
  let g = Math.pow(10, (LOUDNESS_DB - loudnessDb(samples, rate)) / 20);
  const pk = Math.pow(10, peakDb(samples) / 20) * g;
  const cap = Math.pow(10, PEAK_CAP_DB / 20);
  if (pk > cap) g *= cap / pk;
  for (let i = 0; i < samples.length; i++) samples[i] *= g;
  return samples;
}

// ---------- the palette ----------

const C5 = 523.25, E5 = 659.25, G5 = 783.99, C6 = 1046.5;
const G4 = 392.0, B4 = 493.88, D5 = 587.33;

/** Each cue: label (Settings), metaphor (what it sounds like), when (where it plays), trimDb
 *  (its level against the others, at play time), ms (its length) and build(out, rate). */
export const PALETTE = {
  listen_start: {
    label: "Microphone on",
    metaphor: "a latch clicks open and a bubble rises: bloop up",
    when: "the mic starts taking his voice: a hold confirmed, hands-free hears speech begin, the greeting's end, Waiting for Hey",
    trimDb: 0,
    ms: 150,
    build(o, r) {
      noise(o, r, { at: 0, dur: 0.006, attack: 0.0005, tau: 0.0015, amp: 0.9, seed: 11, filters: [{ type: "bp", f0: 3200, q: 1.4 }] });
      tone(o, r, { at: 0.004, dur: 0.146, f0: 440, f1: 990, glide: 0.08, attack: 0.006, tau: 0.07, release: 0.02, harm: [[2, 0.15]] });
    },
  },
  listen_stop: {
    label: "Microphone off",
    metaphor: "the bubble falls and the latch shuts: bloop down, tock",
    when: "the mic stops: a hold released (it is on its way), hands-free hears speech end, a follow-up window closes unused",
    trimDb: 0,
    ms: 160,
    build(o, r) {
      tone(o, r, { at: 0, dur: 0.12, f0: 990, f1: 440, glide: 0.08, attack: 0.006, tau: 0.06, release: 0.02, harm: [[2, 0.15]] });
      tone(o, r, { at: 0.11, dur: 0.05, f0: 300, f1: 210, glide: 0.03, attack: 0.001, tau: 0.012, release: 0.01, amp: 0.8, harm: [[2, 0.3]] });
      noise(o, r, { at: 0.11, dur: 0.006, attack: 0.0005, tau: 0.0015, amp: 0.5, seed: 12, filters: [{ type: "bp", f0: 1600, q: 1.2 }] });
    },
  },
  sending: {
    label: "Sent",
    metaphor: "a whoosh leaving, then a far-off ting",
    when: "a message is on its way, 0.4 s after the send (again for a slow send)",
    trimDb: -8, // repeats for a slow send: under the others, as the ting-ting was
    ms: 290,
    build(o, r) {
      // the swoosh: a narrow band of air sweeping from low to high, swelling then gone
      noise(o, r, { at: 0, dur: 0.22, attack: 0.1, tau: 0.05, release: 0.04, seed: 21, filters: [{ type: "bp", f0: 350, f1: 3800, q: 3.5 }, { type: "bp", f0: 350, f1: 3800, q: 3.5 }] });
      tone(o, r, { at: 0.2, dur: 0.09, f0: 2637, attack: 0.003, tau: 0.022, release: 0.012, amp: 0.22 });
    },
  },
  received: {
    label: "Delivered",
    metaphor: "it lands: one soft wooden tok",
    when: "the terminal has the message",
    trimDb: -2,
    ms: 90,
    build(o, r) {
      tone(o, r, { at: 0, dur: 0.09, f0: 1300, f1: 1000, glide: 0.012, attack: 0.0015, tau: 0.02, release: 0.012, harm: [[2.76, 0.35]] });
    },
  },
  shh: {
    label: "Silent send",
    metaphor: "a finger to the lips: shh",
    when: "a silent send goes (its reply shown, not spoken)",
    trimDb: 0,
    ms: 300,
    build(o, r) {
      noise(o, r, { at: 0, dur: 0.3, attack: 0.08, hold: 0.05, tau: 0.06, release: 0.012, seed: 31,
        filters: [{ type: "hp", f0: 1700, q: 0.7 }, { type: "lp", f0: 6200, q: 0.7 }] });
    },
  },
  cancel: {
    label: "Cancelled",
    metaphor: "paper crumpled, then dropped: a crackle and one falling boop",
    when: "what he said is thrown away (cancel, a swipe up, \"never mind\")",
    trimDb: 0,
    ms: 220,
    build(o, r) {
      // the crumple: a cluster of small dry crackles, uneven, fading
      [[0, 1], [0.011, 0.6], [0.019, 0.9], [0.034, 0.7], [0.042, 1], [0.058, 0.5], [0.067, 0.8], [0.083, 0.45], [0.094, 0.6], [0.108, 0.35]].forEach(([at, a], i) =>
        noise(o, r, { at, dur: 0.008, attack: 0.0004, tau: 0.0025, release: 0.002, amp: 1.6 * a, seed: 41 + i, filters: [{ type: "bp", f0: 1600 + 700 * ((i * 7) % 4), q: 1.6 }] }));
      // dropped: one round note falling an octave
      tone(o, r, { at: 0.1, dur: 0.12, f0: 560, f1: 280, glide: 0.1, attack: 0.005, tau: 0.05, release: 0.025, amp: 0.8 });
    },
  },
  send_retry: {
    label: "Send stumbled, trying again",
    metaphor: "a stumble: thunk, thunk? (the second lifts: not the end)",
    when: "a send could not reach the Mac and will be tried again (once per message)",
    trimDb: 0,
    ms: 250,
    build(o, r) {
      const thunk = (at, f0, f1, glide, tau, seed) => {
        tone(o, r, { at, dur: 0.11, f0, f1, glide, attack: 0.003, tau, release: 0.02, harm: [[2, 0.3], [3, 0.12]] });
        noise(o, r, { at, dur: 0.016, attack: 0.001, tau: 0.005, amp: 0.5, seed, filters: [{ type: "lp", f0: 700, q: 0.8 }] });
      };
      thunk(0, 270, 230, 0.02, 0.035, 51);
      thunk(0.135, 230, 290, 0.1, 0.06, 52);
    },
  },
  send_failed: {
    label: "Send failed",
    metaphor: "a low brassy bwah-bwomp that sighs and sags: final",
    when: "a message could not be sent for good (refused, the session gone); its words are kept",
    trimDb: 1,
    ms: 380,
    build(o, r) {
      const brass = [2, 3, 4, 5, 6, 7, 8].map((m) => [m, Math.pow(m, -1.4)]);
      tone(o, r, { at: 0, dur: 0.15, f0: 233.08, attack: 0.012, tau: 0.12, release: 0.03, amp: 0.85, harm: brass });
      tone(o, r, { at: 0.14, dur: 0.24, f0: 196, f1: 160, glide: 0.24, attack: 0.014, tau: 0.16, release: 0.07, harm: brass, flutter: { hz: 6, depth: 0.25 } });
    },
  },
  // The link to the Mac: one family, electronic (hollow, odd harmonics: a beep, not a bell).
  link_up: {
    label: "Connected to the Mac",
    metaphor: "a plug clicks in, two beeps join upward and hold together",
    when: "the link to the Mac is back after a drop he heard",
    trimDb: -2,
    ms: 300,
    build(o, r) {
      noise(o, r, { at: 0, dur: 0.006, attack: 0.0005, tau: 0.0015, amp: 0.6, seed: 101, filters: [{ type: "bp", f0: 2500, q: 1.4 }] });
      const beep = [[3, 0.3], [5, 0.15], [7, 0.07]];
      tone(o, r, { at: 0.005, dur: 0.295, f0: 440, attack: 0.004, tau: 0.16, release: 0.05, amp: 0.7, harm: beep });
      tone(o, r, { at: 0.085, dur: 0.215, f0: 659.25, attack: 0.004, tau: 0.16, release: 0.05, harm: beep });
    },
  },
  link_down: {
    label: "Connection lost",
    metaphor: "the same two beeps falling apart, the second sagging",
    when: "the link to the Mac is down: 1.5 s after the drop, then while it retries",
    trimDb: -8, // repeats while it retries: soft, as the retry pulse was
    ms: 310,
    build(o, r) {
      const beep = [[3, 0.3], [5, 0.15], [7, 0.07]];
      tone(o, r, { at: 0, dur: 0.12, f0: 659.25, attack: 0.004, tau: 0.05, release: 0.03, amp: 0.8, harm: beep });
      tone(o, r, { at: 0.13, dur: 0.18, f0: 440, f1: 370, glide: 0.18, attack: 0.004, tau: 0.08, release: 0.05, harm: beep });
    },
  },
  link_failed: {
    label: "Could not connect",
    metaphor: "a short dull buzz: bzzt",
    when: "the link to the Mac stayed down two minutes and the retry sound gives up",
    trimDb: 0,
    ms: 200,
    build(o, r) {
      const buzz = [];
      for (let m = 3; m <= 31; m += 2) buzz.push([m, (1 / m) * Math.exp((-m * 110) / 1800)]);
      tone(o, r, { at: 0, dur: 0.2, f0: 110, attack: 0.005, tau: 0.3, release: 0.03, harm: buzz, flutter: { hz: 28, depth: 0.45 } });
    },
  },
  btn_press: {
    label: "Button pressed",
    metaphor: "a bright switch click going down",
    when: "a remote button (Bluetooth, Flic) goes down",
    trimDb: 3, // pocket presses must be heard
    ms: 30,
    build(o, r) {
      noise(o, r, { at: 0, dur: 0.005, attack: 0.0003, tau: 0.0012, amp: 1, seed: 61, filters: [{ type: "bp", f0: 4200, q: 1 }] });
      tone(o, r, { at: 0, dur: 0.03, f0: 3200, attack: 0.0005, tau: 0.005, release: 0.006, amp: 0.6 });
    },
  },
  btn_release: {
    label: "Button released",
    metaphor: "the click coming back up: lower, softer",
    when: "a remote button comes up and the release was taken",
    trimDb: 1,
    ms: 30,
    build(o, r) {
      noise(o, r, { at: 0, dur: 0.005, attack: 0.0003, tau: 0.0012, amp: 1, seed: 62, filters: [{ type: "bp", f0: 2300, q: 1 }] });
      tone(o, r, { at: 0, dur: 0.03, f0: 1900, attack: 0.0005, tau: 0.005, release: 0.006, amp: 0.6 });
    },
  },
  btn_nothing: {
    label: "Button did nothing",
    metaphor: "a soft dull thud, no click",
    when: "a remote button press that came to nothing",
    trimDb: -2,
    ms: 80,
    build(o, r) {
      tone(o, r, { at: 0, dur: 0.08, f0: 210, f1: 150, glide: 0.05, attack: 0.002, tau: 0.02, release: 0.015 });
      noise(o, r, { at: 0, dur: 0.012, attack: 0.001, tau: 0.004, amp: 0.3, seed: 63, filters: [{ type: "lp", f0: 500, q: 0.7 }] });
    },
  },
  wake: {
    label: "\"Hey\" heard",
    metaphor: "a quick grace note into a bright bell: ding",
    when: "a wake phrase (\"Hey X\") is recognized: the switch is made",
    trimDb: 3, // heard over his own voice
    ms: 200,
    build(o, r) {
      tone(o, r, { at: 0, dur: 0.045, f0: 1567.98, attack: 0.002, tau: 0.012, release: 0.01, amp: 0.55 });
      tone(o, r, { at: 0.035, dur: 0.165, f0: 2093, attack: 0.002, tau: 0.055, release: 0.03, harm: [[2.76, 0.3]] });
    },
  },
  // "Briefly X" (2026-12-03, the owner: [the owner's words, omitted]). Retune here:
  // the two pips' pitch (f0), spacing (the second's `at`) and length (dur, tau).
  brief: {
    label: "\"Briefly\" heard",
    metaphor: "short and to the point: two quick bright pips, dit-dit",
    when: "\"Briefly X\" is recognized: a message for a one-line answer, without switching",
    trimDb: 3, // heard over his own voice, as the wake tone
    ms: 150,
    build(o, r) {
      tone(o, r, { at: 0, dur: 0.055, f0: 1760, attack: 0.002, tau: 0.016, release: 0.012, amp: 0.9, harm: [[2.76, 0.25]] });
      tone(o, r, { at: 0.075, dur: 0.075, f0: 1760, attack: 0.002, tau: 0.022, release: 0.02, harm: [[2.76, 0.25]] });
    },
  },
  handsfree_on: {
    label: "Hands-free on",
    metaphor: "the room opens: a quick harp strum up, swelling and left ringing",
    when: "hands-free starts (a conversation opens)",
    trimDb: 0,
    ms: 330,
    build(o, r) {
      [C5, E5, G5, C6, E5 * 2].forEach((f, i) => tone(o, r, { at: 0.028 * i, dur: 0.33 - 0.028 * i, f0: f, attack: 0.025, tau: 0.16, release: 0.06, amp: 0.45, harm: [[2, 0.05]] }));
    },
  },
  handsfree_off: {
    label: "Hands-free off",
    metaphor: "the door closing: three damped steps down, then a soft shut",
    when: "hands-free ends",
    trimDb: 0,
    ms: 320,
    build(o, r) {
      [G5, E5, C5].forEach((f, i) => tone(o, r, { at: 0.075 * i, dur: 0.085, f0: f, attack: 0.004, tau: 0.035, release: 0.02, amp: 0.7, harm: [[2, 0.15]] }));
      tone(o, r, { at: 0.24, dur: 0.08, f0: 180, f1: 130, glide: 0.04, attack: 0.002, tau: 0.02, release: 0.02, amp: 0.8, harm: [[2, 0.2]] });
      noise(o, r, { at: 0.24, dur: 0.012, attack: 0.0008, tau: 0.004, amp: 0.4, seed: 91, filters: [{ type: "lp", f0: 900, q: 0.8 }] });
    },
  },
  typed: {
    label: "Done",
    metaphor: "settled: one soft marimba chord",
    when: "a reply that is not spoken is done; text landed in an old terminal; the app is back",
    trimDb: 0,
    ms: 250,
    build(o, r) {
      for (const f of [G4, B4, D5]) tone(o, r, { at: 0, dur: 0.25, f0: f, attack: 0.002, tau: 0.08, release: 0.04, amp: 0.5, harm: [[4, 0.18]] });
      noise(o, r, { at: 0, dur: 0.01, attack: 0.0005, tau: 0.003, amp: 0.3, seed: 71, filters: [{ type: "bp", f0: 1200, q: 1 }] });
    },
  },
  needs: {
    label: "Needs you",
    metaphor: "knock, knock, knock at the door",
    when: "a send waits on him (a menu, unsent text, typed but not submitted)",
    trimDb: 0,
    ms: 280,
    build(o, r) {
      [0, 0.095, 0.19].forEach((at, i) => {
        tone(o, r, { at, dur: 0.085, f0: 520, f1: 430, glide: 0.03, attack: 0.001, tau: 0.018, release: 0.012, amp: i === 2 ? 0.8 : 1, harm: [[2.3, 0.4]] });
        noise(o, r, { at, dur: 0.012, attack: 0.0005, tau: 0.004, amp: 0.6, seed: 81 + i, filters: [{ type: "bp", f0: 900, q: 1.5 }] });
      });
    },
  },
  alert: {
    label: "Urgent from another agent",
    metaphor: "a quick high trill, like a desk phone",
    when: "another session's priority 3 reply",
    trimDb: 0,
    ms: 290,
    build(o, r) {
      [1318.5, 1568, 1318.5, 1568, 1318.5, 1568].forEach((f, i) => tone(o, r, { at: 0.042 * i, dur: 0.08, f0: f, attack: 0.002, tau: 0.03, release: 0.015, amp: 0.7, harm: [[2, 0.12]] }));
    },
  },
  pause: {
    label: "Paused",
    metaphor: "a tape winding down to a stop",
    when: "a reply is paused (for buttons and the lock screen; not wired yet)",
    trimDb: 0,
    ms: 240,
    build(o, r) {
      tone(o, r, { at: 0, dur: 0.24, f0: 620, f1: 140, glide: 0.24, attack: 0.004, tau: 0.16, release: 0.04, harm: [[2, 0.45], [3, 0.25], [4, 0.12]] });
    },
  },
  resume: {
    label: "Resumed",
    metaphor: "the tape spinning back up to speed",
    when: "a paused reply goes on (for buttons and the lock screen; not wired yet)",
    trimDb: 0,
    ms: 240,
    build(o, r) {
      tone(o, r, { at: 0, dur: 0.24, f0: 140, f1: 620, glide: 0.17, attack: 0.03, tau: 0.25, release: 0.05, harm: [[2, 0.45], [3, 0.25], [4, 0.12]] });
    },
  },
};

/** Old names still played under them (other branches, older code): link "retry" pulse and
 *  "back" note are the lost and connected sounds now. */
export const ALIASES = { retry: "link_down", back: "link_up" };

/** Every event that sounds, and its cue (one name per event; tests check each exists). */
export const EVENTS = {
  mic_open: "listen_start",
  mic_closed: "listen_stop",
  sent: "sending",
  delivered: "received",
  silent_send: "shh",
  cancel: "cancel",
  send_failed_will_retry: "send_retry",
  send_failed: "send_failed",
  link_connected: "link_up",
  link_lost: "link_down",
  link_failed: "link_failed",
  button_down: "btn_press",
  button_up: "btn_release",
  button_nothing: "btn_nothing",
  wake: "wake",
  brief_wake: "brief",
  handsfree_on: "handsfree_on",
  handsfree_off: "handsfree_off",
  reply_done: "typed",
  needs_you: "needs",
  priority_alert: "alert",
  pause: "pause",
  resume: "resume",
};

/** The Settings list order: the talk cycle first, then the link, buttons, the rest. */
export const ORDER = ["listen_start", "listen_stop", "sending", "received", "shh", "cancel", "send_retry", "send_failed",
  "link_up", "link_down", "link_failed", "btn_press", "btn_release", "btn_nothing",
  "wake", "brief", "handsfree_on", "handsfree_off", "typed", "needs", "alert", "pause", "resume"];

const cache = new Map();

/** One cue rendered: {samples: Float32Array, rate}, at the common loudness (before the cue
 *  volume and its trim). Cached per name and rate; callers get their own copy. */
export function renderCue(name, rate = RATE) {
  const key = `${ALIASES[name] || name}@${rate}`;
  if (!cache.has(key)) {
    const c = PALETTE[ALIASES[name] || name];
    if (!c) throw new Error(`no cue ${name}`);
    const out = new Float32Array(Math.round((c.ms / 1000) * rate));
    c.build(out, rate);
    cache.set(key, level(out, rate));
  }
  return { samples: Float32Array.from(cache.get(key)), rate };
}

export const cueNames = () => Object.keys(PALETTE);
