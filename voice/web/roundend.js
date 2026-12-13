// roundend.js: Lightning round caught up (H-046). The round stays on at its end, the bolt gets a
// green outline while nothing is left, the next-agent button steps aside while there is nobody to
// go to, and his next there answers with a short soft "nothing further" sound.
//
// The owner, Dec 8, 2026, about 2:40 AM: [the owner's words, omitted]
//
//
//
//
//
//
//
// 
//
// The sound is new and his to choose: three candidates, made in code the same way as the palette's
// cues and the round-complete candidates (palette.js tone and noise), set to the cues' loudness
// less SOFT_DB, so he can hear each on his phone with the synced setting roundEndSound: a | b | c |
// off (default a). Off: his next at the end gets the press's old nothing thud, as before. Played
// through the cue player (cues.js chime, forced as the round-complete sound: the wait-sounds switch
// does not silence it, mute does), so it never asks the speech owner for the floor and never cuts
// a reply. A press answer, so it plays at once (never waits for a gap), every time he presses.
//
// Pure apart from playRoundEnd (which is handed the cue player and the log); node tested
// (tests/roundend.test.mjs).

// Since Dec 10, 2026 (about 4:30 PM) his next in a round that is truly cleared plays the round
// cleared sound instead (roundCompleteSound, his "h"; nextPressPlan, playNextPress below): [the owner's words, omitted]
//
// This soft sound stays for a next
// with stops still counted and nobody he can be taken to at that instant.

import { tone, noise, loudnessDb, peakDb, RATE, LOUDNESS_DB, PEAK_CAP_DB } from "./palette.js";
import { choiceOf as doneChoiceOf, cueName as doneCueName, renderRoundSound } from "./roundsound.js";

export const SETTING = "roundEndSound";
export const DEFAULT = "a";
export const CHOICES = ["a", "b", "c", "off"];
/** Short: well under half a second, each one. */
export const MAX_MS = 400;
/** Soft: this many dB under the cues' common loudness (the nothing thud sits 2 dB under). */
export const SOFT_DB = 4;

// Pitches (equal temperament).
const D4 = 293.66, E4 = 329.63, A4 = 440.0, C4 = 261.63;

/** Each candidate: label, metaphor (what it sounds like) and how it differs from the sounds that
 *  exist, ms and build(out, rate). Pure tones with soft rounded attacks (no click, no noise burst
 *  except c's felt), low-mid pitches with overtones a phone speaker carries. */
export const ROUND_END_SOUNDS = {
  a: {
    label: "Soft double tap",
    metaphor: "two soft pillowy taps on the same low note, the second fainter, like a gentle 'pum-pum'",
    differs: "the knocks (needs) are three bright wooden raps with a click; the stumble (send_retry) lifts its second thunk; the pips (brief) are high; these are two equal, low, round notes with no click",
    ms: 270,
    build(o, r) {
      const soft = [[2, 0.35], [3, 0.1]];
      tone(o, r, { at: 0, dur: 0.11, f0: D4, attack: 0.006, tau: 0.04, release: 0.03, amp: 1, harm: soft });
      tone(o, r, { at: 0.14, dur: 0.12, f0: D4, attack: 0.006, tau: 0.045, release: 0.035, amp: 0.65, harm: soft });
    },
  },
  b: {
    label: "Falling two-note",
    metaphor: "a short gentle step down from one round note to a lower one, like a quiet 'that's all'",
    differs: "connection lost (link_down) is two buzzy beeps a sixth higher, the second sagging in pitch; the pause is one note sliding down; these are two clean steady notes, lower and softer",
    ms: 330,
    build(o, r) {
      const round = [[2, 0.3], [3, 0.06]];
      tone(o, r, { at: 0, dur: 0.11, f0: A4, attack: 0.006, tau: 0.06, release: 0.03, amp: 0.85, harm: round });
      tone(o, r, { at: 0.12, dur: 0.2, f0: E4, attack: 0.008, tau: 0.08, release: 0.05, amp: 1, harm: round });
    },
  },
  c: {
    label: "Muted thunk",
    metaphor: "one low wooden note stopped by a hand at once, a muffled 'thunk' with a little ring",
    differs: "the nothing thud (btn_nothing) is shorter, slides down in pitch and has no ring; delivered (received) is a high tok; this one holds one low pitch with a damped wooden overtone",
    ms: 200,
    build(o, r) {
      tone(o, r, { at: 0, dur: 0.18, f0: C4, attack: 0.004, tau: 0.05, release: 0.04, amp: 1, harm: [[2, 0.4], [4, 0.22], [9.9, 0.04]] });
      noise(o, r, { at: 0, dur: 0.02, attack: 0.002, tau: 0.006, amp: 0.12, seed: 701, filters: [{ type: "lp", f0: 900, q: 0.7 }] });
    },
  },
};

/** Set to the cues' common loudness less SOFT_DB, the peak under the cap, a 3 ms rise and a 15 ms
 *  fade so it never clicks. */
function level(samples, rate) {
  let g = Math.pow(10, (LOUDNESS_DB - SOFT_DB - loudnessDb(samples, rate)) / 20);
  const pk = Math.pow(10, peakDb(samples) / 20) * g;
  const cap = Math.pow(10, PEAK_CAP_DB / 20);
  if (pk > cap) g *= cap / pk;
  const rise = Math.round(0.003 * rate), fade = Math.round(0.015 * rate);
  for (let i = 0; i < samples.length; i++) {
    const left = samples.length - 1 - i;
    samples[i] *= g * (i < rise ? i / rise : 1) * (left < fade ? left / fade : 1);
  }
  return samples;
}

const cache = new Map();

/** One candidate rendered: {samples: Float32Array, rate}, before the cue volume. Cached; callers
 *  get their own copy. */
export function renderRoundEndSound(which, rate = RATE) {
  const c = ROUND_END_SOUNDS[which];
  if (!c) throw new Error(`no round end sound ${which}`);
  const key = `${which}@${rate}`;
  if (!cache.has(key)) {
    const out = new Float32Array(Math.round((c.ms / 1000) * rate));
    c.build(out, rate);
    cache.set(key, level(out, rate));
  }
  return { samples: Float32Array.from(cache.get(key)), rate };
}

/** The setting's value read safely: a, b, c or off; anything else is the default. */
export function choiceOf(v) {
  return CHOICES.includes(v) ? v : DEFAULT;
}

/** The name the cue player keeps a candidate under. */
export const cueName = (which) => `round_end_${which}`;

/** Whether the sound answers his next now: {play, which, why, handled}. handled: the caller's
 *  own nothing thud is not played (the end sound answered). Off: not handled (the old thud).
 *  Muted talk-back: silent, and not handled either (the press sounds keep their own rule). */
export function roundEndPlan({ choice, muted = false } = {}) {
  const which = choiceOf(choice);
  if (which === "off") return { play: false, which, why: "off", handled: false };
  if (muted) return { play: false, which, why: "muted", handled: false };
  return { play: true, which, why: "", handled: true };
}

/** His next at the end (app.js roundEndNext): the chosen sound through the cue player, at once.
 *  Logs rapid-next-at-end {how, which, played, why} every time. Returns the plan. */
export function playRoundEnd({ cues, choice, muted = false, how = "", log = () => {}, extra = {} } = {}) {
  const plan = roundEndPlan({ choice, muted });
  if (plan.play && cues) {
    const name = cueName(plan.which);
    cues.raw ||= {};
    cues.raw[name] ||= renderRoundEndSound(plan.which);
    // force: a round sound, as the round-complete one: the wait-sounds switch does not silence it (mute does)
    cues.chime(name, { force: true })?.catch?.(() => {});
  }
  log("rapid-next-at-end", { how, which: plan.which, played: plan.play, why: plan.why || undefined, ...extra });
  return plan;
}

/** The round truly cleared at his next press (Dec 10, about 4:30 PM): the same "nothing left" as the
 *  done chime and the green bolt: the regular round is on, every source is read, his next has
 *  nowhere to go, the bolt counts no stop (an agent still preparing with counted items keeps its
 *  stops in that count, the agent he is on included), the round's queue is empty and the list
 *  round is not running. Unlike roundEndState it ignores the stop he is at (his next passes it) and
 *  an agent preparing with nothing counted. */
export function pressCleared({ on = false, agentRound = false, ready = false, next = false, stops = 0, queue = 0, listRound = false } = {}) {
  return Boolean(on && !agentRound && ready && !next && !(stops > 0) && !(queue > 0) && !listRound);
}

/** What his next with nobody ready plays: {sound: "done" | "end", which, play, why, handled}.
 *  Cleared: the round cleared sound (roundCompleteSound, his h), every press; muted: silent and not
 *  handled (the press's own sounds keep their rule, as the end sound always did). Done sound set
 *  off: the end sound, as before. Not cleared: the end sound (roundEndSound). */
export function nextPressPlan({ cleared = false, done, end, muted = false } = {}) {
  if (cleared) {
    const which = doneChoiceOf(done);
    if (which !== "off") return muted ? { sound: "done", which, play: false, why: "muted", handled: false } : { sound: "done", which, play: true, why: "", handled: true };
  }
  return { sound: "end", ...roundEndPlan({ choice: end, muted }) };
}

/** His next with nobody ready (app.js roundEndNext): the plan's sound at once through the cue
 *  player's own sound-effect element (cues.sfx: never waits, never cuts a reply or a press sound;
 *  restarted by each press, so every press is heard), else its chime, forced. Logs
 *  rapid-next-at-end {how, sound, which, played, why} every press. Returns the plan. */
export function playNextPress({ cues, cleared = false, done, end, muted = false, how = "", log = () => {}, extra = {} } = {}) {
  const plan = nextPressPlan({ cleared, done, end, muted });
  if (plan.play && cues) {
    const name = plan.sound === "done" ? doneCueName(plan.which) : cueName(plan.which);
    cues.raw ||= {};
    cues.raw[name] ||= plan.sound === "done" ? renderRoundSound(plan.which) : renderRoundEndSound(plan.which);
    if (cues.sfx) cues.sfx(name);
    else cues.chime(name, { force: true })?.catch?.(() => {});
  }
  log("rapid-next-at-end", { how, sound: plan.sound, which: plan.which, played: plan.play, why: plan.why || undefined, ...extra });
  return plan;
}

/** The round's end state now (app.js roundEndRender). next: there is an agent (or a loop of this
 *  one) his next goes to (app.js rapidSkipTarget). caughtUp: the regular round is on, every source
 *  is read, his next has nowhere to go, the bolt counts no stop, the round's queue is empty, the
 *  stop he is at is dealt with, the list round is not running, and no loop of the agent he is on
 *  waits out its thinking time (thinking: their number, L-217, Dec 9: not counted, not "complete"). */
export function roundEndState({ on = false, agentRound = false, ready = false, next = false, stops = 0, queue = 0, pending = false, listRound = false, thinking = 0 } = {}) {
  const hasNext = Boolean(on && next);
  const caughtUp = Boolean(on && !agentRound && ready && !next && !(stops > 0) && !(queue > 0) && !pending && !listRound && !(thinking > 0));
  return { next: hasNext, caughtUp };
}

/** Why it left the caught-up state (for its log): the mode went off, a round for one agent began,
 *  or something is waiting again. */
export function leftWhy({ on = false, agentRound = false, listRound = false, ready = true } = {}) {
  if (!on) return "off";
  if (agentRound) return "one-agent";
  if (listRound) return "list-round";
  if (!ready) return "reading";
  return "waiting";
}
