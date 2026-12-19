// playsounds.js: an agent plays him named app sounds by voice, so a sound can be chosen hands-free
// (L-192, the fleet tool play_sounds, bridge app/playsounds.py).
//
// Until now only the Settings sound list
// could play a sound, by touch.
//
// The bridge sends {type: "play_sounds", id, device, items: [{sound, label}], sid, at}; only the
// page of that device acts. For each item: its label said in the calling agent's voice (speak(),
// so the spoken log has it), then the sound through the cue player exactly as the Settings list
// plays it (cues.chime, forced: the same element, volume and route as in use), then a short gap.
// At most MAX_ITEMS items and MAX_TOTAL_MS in all. Refused while he is talking (a hold, a
// dictation, a recording) or muted; while a reply is being said it waits for the end of it (up to
// WAIT_SPEECH_MS), so the agent never has to try again and nothing plays over a voice. Stopped at
// once if he starts talking. Only with the app in front: in the background or locked it is refused
// (the page may be asleep, and a sound must never surprise him later). Changes no setting. The page answers the bridge (ack) when it starts,
// waits or refuses, and again when it is done, with what was played.
// Pure apart from runPlay (handed every effect); tests/playsounds.test.mjs.

import { PALETTE, ORDER } from "./palette.js";
import { ROUND_END_SOUNDS, cueName as endCue, renderRoundEndSound } from "./roundend.js";
import { ROUND_SOUNDS, cueName as doneCue, renderRoundSound, TOGGLE_SOUNDS, toggleCueName, renderToggleSound } from "./roundsound.js";
import { MESSAGE_SENT_SOUNDS, MESSAGE_SENT_DEFAULT, eventCueName, renderEventSound } from "./eventsounds.js";

export const MAX_ITEMS = 6;
export const MAX_TOTAL_MS = 20000;
export const GAP_MS = 600; // after each sound, before the next label
export const LABEL_MAX = 40;
export const WAIT_SPEECH_MS = 20000; // a reply being said: wait this long for its end, then refuse
export const STALE_MS = 15000; // a command older than this (a page frozen in the background) never plays

/** Every sound an agent may play, by the name the app keeps it under: the Settings sound list (the
 *  palette, in its order), the Lightning round end sounds (setting roundEndSound), the round cleared
 *  sounds (roundCompleteSound) and the round on or off sounds (roundToggleSound).
 *  [{name, label, group, setting?, value?, ms}] */
export function soundCatalog() {
  const out = [];
  const pal = [...ORDER.filter((n) => PALETTE[n]), ...Object.keys(PALETTE).filter((n) => !ORDER.includes(n))];
  for (const n of pal) out.push({ name: n, label: PALETTE[n].label, group: "cue", ms: PALETTE[n].ms });
  for (const [v, c] of Object.entries(ROUND_END_SOUNDS)) out.push({ name: endCue(v), label: c.label, group: "round end", setting: "roundEndSound", value: v, ms: c.ms });
  for (const [v, c] of Object.entries(ROUND_SOUNDS)) out.push({ name: doneCue(v), label: c.label, group: "round cleared", setting: "roundCompleteSound", value: v, ms: c.ms });
  for (const [v, c] of Object.entries(TOGGLE_SOUNDS)) out.push({ name: toggleCueName(v), label: c.label, group: "round on or off", setting: "roundToggleSound", value: v, ms: c.ms });
  // An agent's own event sounds (eventsounds.js, play_sound): message_sent plays the default candidate.
  const def = MESSAGE_SENT_SOUNDS[MESSAGE_SENT_DEFAULT];
  out.push({ name: eventCueName(), label: "Message sent", group: "event", ms: def.ms });
  for (const [v, c] of Object.entries(MESSAGE_SENT_SOUNDS)) out.push({ name: eventCueName(v), label: c.label, group: "event", ms: c.ms });
  return out;
}

/** The names only, in catalog order. */
export const soundNames = () => soundCatalog().map((s) => s.name);

/** The samples of a sound the cue player does not make by itself (the round sounds), or null for a
 *  palette cue (cues.chime makes those). */
export function renderFor(name) {
  const ev = renderEventSound(name);
  if (ev) return ev;
  const m = /^round_(end|complete|toggle)_([a-z])$/.exec(String(name || ""));
  if (!m) return null;
  if (m[1] === "end") return renderRoundEndSound(m[2]);
  if (m[1] === "complete") return renderRoundSound(m[2]);
  return renderToggleSound(m[2]);
}

/** About how long a short label takes to say (a few words at his usual speed). */
export const labelMs = (text) => (String(text || "").trim() ? 500 + 65 * String(text).trim().length : 0);

const clean = (s) => String(s ?? "").replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim();

/** What to do with a command now. facts: {deviceId, now, hidden, talking, muted, speaking, busy, cuesOff}.
 *  ev.cue: an agent's own event sound (play_sound, one item, no label): also refused with sounds off.
 *  hidden: the app is not in front (in the background or locked): refused, never played later.
 *  -> {act: "ignore" | "refuse" | "wait" | "play", why, items, ms}. busy: another sequence plays. */
export function planPlay(ev, facts = {}) {
  const e = ev || {};
  if (!e.device || e.device !== facts.deviceId) return { act: "ignore", why: "another device" };
  const now = facts.now ?? Date.now();
  if (Number.isFinite(e.at) && now - e.at > STALE_MS) return { act: "ignore", why: "stale" };
  const catalog = new Map(soundCatalog().map((s) => [s.name, s]));
  const raw = Array.isArray(e.items) ? e.items : [];
  if (!raw.length) return { act: "refuse", why: "no_items" };
  if (raw.length > MAX_ITEMS) return { act: "refuse", why: "too_many" };
  const items = [];
  for (const it of raw) {
    const s = catalog.get(String(it?.sound || ""));
    if (!s) return { act: "refuse", why: "unknown_sound", sound: String(it?.sound || "").slice(0, 40) };
    items.push({ sound: s.name, label: clean(it?.label).slice(0, LABEL_MAX), ms: s.ms });
  }
  const ms = items.reduce((t, i) => t + labelMs(i.label) + i.ms + GAP_MS, 0);
  if (ms > MAX_TOTAL_MS) return { act: "refuse", why: "too_long", ms };
  if (facts.hidden) return { act: "refuse", why: "away" };
  if (facts.muted) return { act: "refuse", why: "muted" };
  if (e.cue && facts.cuesOff) return { act: "refuse", why: "cues_off" }; // an agent's event sound (play_sound) keeps his sounds-off setting
  if (facts.talking) return { act: "refuse", why: "talking" };
  if (facts.busy) return { act: "refuse", why: "busy" };
  if (facts.speaking) return { act: "wait", why: "speaking", items, ms };
  return { act: "play", why: "", items, ms };
}

/** Plays a planned sequence. fx: {say(label) -> Promise (resolves when said), cue(name) -> ms,
 *  talking() -> bool, speaking() -> bool, sleep(ms) -> Promise, now() -> ms}. Waits for a reply to
 *  end first (WAIT_SPEECH_MS). -> {played: [names], stopped: "" | "talking" | "speaking"}. */
export async function runPlay(plan, fx) {
  const played = [];
  const now = fx.now || (() => Date.now());
  if (plan.act === "wait") {
    const until = now() + WAIT_SPEECH_MS;
    while (fx.speaking() && now() < until) {
      if (fx.talking()) return { played, stopped: "talking" };
      await fx.sleep(150);
    }
    if (fx.speaking()) return { played, stopped: "speaking" };
  }
  for (const it of plan.items || []) {
    if (fx.talking()) return { played, stopped: "talking" };
    if (it.label) await fx.say(it.label);
    if (fx.talking()) return { played, stopped: "talking" };
    const ms = fx.cue(it.sound) || it.ms || 0;
    played.push(it.sound);
    await fx.sleep(ms + GAP_MS);
  }
  return { played, stopped: "" };
}

/** The words a refusal is given to the agent in (the bridge passes them on). */
export const WHY_WORDS = {
  no_items: "No sounds were given.",
  too_many: `At most ${MAX_ITEMS} sounds at a time.`,
  too_long: `That would take over ${MAX_TOTAL_MS / 1000} seconds; play fewer, or shorter labels.`,
  unknown_sound: "One of the sounds is not a name the app has (use the list mode).",
  away: "His app is not in front (in the background or the phone is locked), so nothing was played.",
  muted: "His app is muted, so nothing was played.",
  cues_off: "His app sounds are turned off, so nothing was played.",
  talking: "He is talking right now, so nothing was played. Try again after he has finished.",
  busy: "Another set of sounds is playing.",
  speaking: "A reply was still being said after 20 seconds, so nothing was played.",
};
