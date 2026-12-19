// mutemic.js: mute mutes both the microphone and speech (the owner, 2026-11-19)
// Pure (node tested); app.js acts on it.
//
// Muted: nothing is spoken (the b2a3ea5 gate, talkback.js) AND the mic is closed: wake word and
// hands-free off (Mic off), the iPhone's always-on mic stopped and its 2 s ring dropped, the
// orange dot out. A talk press while muted records nothing (MUTED_PRESS_RECORDS below; the shell
// has the same switch, MutedPress.records in OwnMicPure.swift). Unmuting brings back the mic
// state he had before (Waiting for Hey or Hands-free; Mic off comes back as Waiting for Hey)
// and the always-on mic.

/** THE ONE LINE TO FLIP (the owner to confirm): false, a press while muted records nothing (muted
 * means the mic is off, full stop); true, a press records and sends as if unmuted. */
export const MUTED_PRESS_RECORDS = false;

/** The button's words, the same on the phone and the Mac. */
export const MUTE_LABEL = { muted: "Muted: mic and voice off", on: "Mic and voice on" };
export const MUTED_BANNER = "Muted: mic and voice off. Replies show as text only.";
/** What a refused press says (a flash; no voice while muted). */
export const MUTED_PRESS_TEXT = "Muted: the mic is off. Hold the mute button to unmute.";
/** Muted, the talk button let go before its buildup was full (mutehold.js mutedTalkHold). */
export const MUTED_TALK_HINT = "Muted: hold to talk. The mute button unmutes.";

export function muteLabel(muted) {
  return muted ? MUTE_LABEL.muted : MUTE_LABEL.on;
}

/** Does mute refuse a talk press now? */
export function mutedRefusesPress(muted, records = MUTED_PRESS_RECORDS) {
  return Boolean(muted) && !records;
}

/** The mic state to remember at mute: "off", "standby" (Waiting for Hey) or "handsfree". */
export function micStateOf({ voiceOff = false, standby = true } = {}) {
  if (voiceOff) return "off";
  return standby ? "standby" : "handsfree";
}

/** At unmute: what to bring back from what was remembered. Mic off comes back as Waiting for
 * Hey (2026-11-19): a tap no longer leaves Mic off, and unmuting says "Mic and voice on".
 * Unknown or missing (muted before this build): Waiting for Hey, the app's own default. */
export function restoreTarget(saved) {
  return saved === "handsfree" ? "handsfree" : "standby";
}

// Mute keeps the reply's place (the owner, 2026-11-19)
// Before, mute flushed the queue:
// the reply was gone and the next Play went to the newest unheard reply from its start. Now mute
// pauses an agent's reply where it is (the clip keeps its position, the rest stays queued) and
// silences it; unmute leaves it paused (nothing speaks by itself, as before); Play, a single
// button press or the lock screen's Play goes on from there. Sentences of that reply that come
// while muted wait with it and join it at unmute.

/** At mute: "hold" (pause it where it is) for an agent's reply or a replay that is loaded,
 * "flush" (stop and drop, as before) for anything else (a system line, nothing loaded). */
export function muteAction(playingMeta) {
  const m = playingMeta;
  if (!m || typeof m !== "object") return "flush";
  if (m.system || m.sysVoice || m.preview || m.nameCheck) return "flush";
  return m.replay || m.turn_id != null ? "hold" : "flush";
}

/** A sentence that comes while muted: kept for the held reply (true) when it is of its turn. */
export function muteKeepsSentence(hold, turn, muted) {
  return Boolean(muted && hold && hold.turn != null && turn != null && turn === hold.turn);
}

/** At unmute, the held reply's late sentences: "queue" (behind it, still paused there) or
 * "unheard" (it was stopped or replaced meanwhile: shown, marked unheard, replayable). */
export function muteHoldAtUnmute(hold, { active, paused, playingTurn }) {
  if (!hold?.more?.length) return "none";
  return active && paused && playingTurn === hold.turn ? "queue" : "unheard";
}

/** The always-on mic, in plain words for Settings (the shell's status: {mode, phase, text}). */
export function alwaysOnLine(s) {
  if (!s || typeof s !== "object") return "";
  return s.text ? `Now: ${s.text}.` : "";
}
