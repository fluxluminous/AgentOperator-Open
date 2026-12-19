// eventsounds.js: the named sounds an agent plays him on an event of its own, with no spoken label
// (L-299, Dec 16, 2026: the fleet tool play_sound, bridge app/playsounds.py POST /api/play_sound).
// The first is message_sent: a message an agent sent for him is confirmed sent (The Mailman).
//
// Code-made like the palette and the round sounds (palette.js tone and noise), short and soft,
// each levelled SOFT_DB under the palette's common loudness. Candidates a to g for him to hear with
// play_sounds (message_sent_a to _g); message_sent itself plays the default until he picks. He
// rejected a, b and c at 12:45 PM Dec 16 ("None of them sound like sending"), so d to g are
// outgoing whooshes (our own filtered noise and tones, the idea of a mail app's send swoosh, not
// its audio), each clearly apart from his own send cue, and d is the default. Files: node voice/web/dev/render_round_sounds.mjs <out-dir> writes message-sent-<x>.wav.

import { tone, noise, loudnessDb, peakDb, RATE, LOUDNESS_DB, PEAK_CAP_DB } from "./palette.js";

export const SOFT_DB = -4; // under the other cues: a quiet confirmation, never a call for attention
export const MESSAGE_SENT_DEFAULT = "d";

export const MESSAGE_SENT_SOUNDS = {
  a: {
    label: "Message sent: two soft notes up",
    metaphor: "two soft marimba notes stepping up a fourth: out and gone",
    ms: 260,
    build(o, r) {
      tone(o, r, { at: 0, dur: 0.12, f0: 659.25, attack: 0.003, tau: 0.05, release: 0.03, amp: 0.7, harm: [[4, 0.12]] });
      tone(o, r, { at: 0.09, dur: 0.17, f0: 880, attack: 0.003, tau: 0.07, release: 0.05, amp: 0.8, harm: [[4, 0.1]] });
    },
  },
  b: {
    label: "Message sent: soft puff",
    metaphor: "a soft breath of air rising, closed by a muted wooden tok",
    ms: 240,
    build(o, r) {
      noise(o, r, { at: 0, dur: 0.16, attack: 0.05, tau: 0.04, release: 0.03, amp: 0.6, seed: 901, filters: [{ type: "bp", f0: 600, f1: 2200, q: 1.6 }] });
      tone(o, r, { at: 0.15, dur: 0.09, f0: 1100, f1: 900, glide: 0.015, attack: 0.002, tau: 0.02, release: 0.015, amp: 0.55, harm: [[2.76, 0.25]] });
    },
  },
  c: {
    label: "Message sent: glass tap",
    metaphor: "one light tap on a glass, a single clear note fading",
    ms: 300,
    build(o, r) {
      tone(o, r, { at: 0, dur: 0.3, f0: 1567.98, attack: 0.002, tau: 0.08, release: 0.06, amp: 0.6, harm: [[2.4, 0.12], [5.3, 0.04]] });
      noise(o, r, { at: 0, dur: 0.008, attack: 0.0005, tau: 0.002, amp: 0.2, seed: 911, filters: [{ type: "bp", f0: 4000, q: 1.2 }] });
    },
  },
  // d to g are kept clearly apart from his own send cue (palette.js "sending": 290 ms, a narrow
  // band of air swelling UP from 350 to 3800 Hz, then a tiny 2637 Hz tick). He asked for that at
  // 12:50 PM Dec 16: right kind of sound, but these must sound very distinct from it. So none
  // sweeps upward through a narrow band, none ends on a high tick: they fall (moving away), sit
  // low, or are carried by a pitched tone, and run two to three times longer.
  d: {
    label: "Message sent: swoosh moving away",
    metaphor: "a broad, soft rush of air passing and falling away, as a letter flies off",
    ms: 700,
    build(o, r) {
      const air = [{ type: "bp", f0: 2200, f1: 260, q: 0.9 }, { type: "lp", f0: 3200, f1: 900, q: 0.7 }];
      noise(o, r, { at: 0, dur: 0.68, attack: 0.22, hold: 0.03, tau: 0.13, release: 0.16, amp: 1, seed: 921, filters: air });
    },
  },
  e: {
    label: "Message sent: small rocket",
    metaphor: "a low soft rumble with a pitched tone climbing out of it, a small rocket leaving",
    ms: 800,
    build(o, r) {
      noise(o, r, { at: 0, dur: 0.7, attack: 0.06, hold: 0.1, tau: 0.16, release: 0.16, amp: 0.7, seed: 931, filters: [{ type: "lp", f0: 420, f1: 900, q: 0.8 }, { type: "hp", f0: 90, q: 0.7 }] });
      tone(o, r, { at: 0.04, dur: 0.74, f0: 196, f1: 587.33, glide: 0.62, attack: 0.08, tau: 0.3, release: 0.18, amp: 0.55, harm: [[2, 0.3], [3, 0.08]], flutter: { hz: 22, depth: 0.12 } });
    },
  },
  f: {
    label: "Message sent: quick airy whip",
    metaphor: "a light flick of air that snaps in and drops away at once",
    ms: 400,
    build(o, r) {
      noise(o, r, { at: 0, dur: 0.36, attack: 0.012, tau: 0.07, release: 0.08, amp: 1, seed: 941, filters: [{ type: "bp", f0: 2600, f1: 500, q: 1.3 }, { type: "lp", f0: 3600, q: 0.7 }] });
    },
  },
  g: {
    label: "Message sent: swoosh and a soft bell",
    metaphor: "a soft rush falling away that settles on one warm ringing note: sent, and confirmed",
    ms: 900,
    build(o, r) {
      noise(o, r, { at: 0, dur: 0.42, attack: 0.16, hold: 0.02, tau: 0.09, release: 0.1, amp: 1, seed: 951, filters: [{ type: "bp", f0: 1800, f1: 300, q: 1 }, { type: "lp", f0: 3000, q: 0.7 }] });
      tone(o, r, { at: 0.32, dur: 0.56, f0: 880, attack: 0.006, tau: 0.2, release: 0.12, amp: 0.4, harm: [[2, 0.12], [3, 0.03]] });
    },
  },
};

/** The names an agent plays them by: message_sent (the default) and message_sent_a to _g. */
export const eventCueName = (which = "") => (which ? `message_sent_${which}` : "message_sent");

function level(samples, rate) {
  let g = Math.pow(10, (LOUDNESS_DB + SOFT_DB - loudnessDb(samples, rate)) / 20);
  const pk = Math.pow(10, peakDb(samples) / 20) * g;
  const cap = Math.pow(10, PEAK_CAP_DB / 20);
  if (pk > cap) g *= cap / pk;
  for (let i = 0; i < samples.length; i++) samples[i] *= g;
  return samples;
}

const cache = new Map();

/** One candidate rendered: {samples, rate}, at the soft level (before the cue volume). */
export function renderMessageSent(which = MESSAGE_SENT_DEFAULT, rate = RATE) {
  const c = MESSAGE_SENT_SOUNDS[which];
  if (!c) throw new Error(`no message_sent sound ${which}`);
  const key = `${which}@${rate}`;
  if (!cache.has(key)) {
    const out = new Float32Array(Math.round((c.ms / 1000) * rate));
    c.build(out, rate);
    cache.set(key, level(out, rate));
  }
  return { samples: Float32Array.from(cache.get(key)), rate };
}

/** The samples for an event sound name, or null when the name is not one of these. */
export function renderEventSound(name) {
  if (name === "message_sent") return renderMessageSent(MESSAGE_SENT_DEFAULT);
  const m = /^message_sent_([a-z])$/.exec(String(name || ""));
  return m && MESSAGE_SENT_SOUNDS[m[1]] ? renderMessageSent(m[1]) : null;
}
