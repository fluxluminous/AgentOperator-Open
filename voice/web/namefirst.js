// The arrival name first (the owner, Dec 17, 2026; voice-app V-name-first in docs/features/voice-app.md).
//
// In Flow, a Lightning round and One the app moves him to the next agent by itself and says the new
// session's name on arrival. A talk press used to cut that name (or keep it from playing), so he
// spoke into the new session while he still thought he was in the old one. Now:
//
// 1. The arrival name is never cut or skipped by a talk press. A press while it plays or waits to
//    play lets it finish; the start cue and the barge-in on anything after it come at its end. The
//    microphone records from the press (the page's capture starts there), so nothing he says
//    meanwhile is lost.
// 2. A press within moveTalkGuardMs (1500 ms by default) after an automatic move whose name he did
//    not hear to its end (cut, dropped, never said) says the name again first, then the start cue.
//    A move he made himself (a swipe, his next or skip press, a tap, "Hey X") keeps rule 1 only.
// 3. Every press within TALK_AFTER_MOVE_LOG_MS of a move is logged (talk-after-move).
//
// Pure: app.js passes the facts in and does what the plan says.

export const GUARD_SETTING = "moveTalkGuardMs"; // global, synced (settings.js, bridge settings.py)
export const GUARD_DEFAULT_MS = 1500;
export const GUARD_MAX_MS = 5000;
export const TALK_AFTER_MOVE_LOG_MS = 5000; // presses this soon after any move are logged (the window may be widened later)
export const NAME_WAIT_MAX_MS = 2500; // a name that never ends (a stalled clip) holds the start cue no longer than this

// How the app moved him (rapidMove's by, selectSession's by). Only these are automatic: the round or
// Flow chose the next agent (after his send, an agent finishing, an update-only stop moving on).
const AUTO_BY = new Set(["rapid", "auto", "flow", "one"]);
export const isAutoMove = (by) => AUTO_BY.has(String(by || ""));

/** The guard window from the setting: a number of ms, clamped; anything else is the default. */
export function guardMs(v) {
  const n = Number(v);
  if (v == null || v === "" || !Number.isFinite(n)) return GUARD_DEFAULT_MS;
  return Math.max(0, Math.min(GUARD_MAX_MS, Math.round(n)));
}

/** Is this queue item an arrival's name line for sid (not a bare wake's greeting)? */
export function isArrivalName(meta, sid) {
  if (!meta?.agentName || meta.greeting) return false;
  return sid == null || meta.sid == null || meta.sid === sid;
}

/** The name's state for sid now: "playing" | "queued" | "heard" | "cut" | null (never said). */
export function nameState({ sid, playing = null, items = [], ended = null } = {}) {
  if (playing && isArrivalName(playing.meta, sid)) return "playing";
  if (items.some((it) => it && it !== playing && isArrivalName(it.meta, sid))) return "queued";
  if (ended && ended.sid === sid) return ended.heard ? "heard" : "cut";
  return null;
}

/**
 * What a talk press does about the name.
 *  move: {sid, at, by, auto} the last move (or null); sid: the session on screen;
 *  name: nameState(); pressAt: wall-clock ms of the press; guard: guardMs(); muted: talk muted.
 * Returns {wait, replay, ms, inWindow, log}: wait, the start cue and barge-in wait for the name's
 * end; replay, the name is said again first (then waited for).
 */
export function pressPlan({ move = null, sid = null, name = null, pressAt = Date.now(), guard = GUARD_DEFAULT_MS, muted = false } = {}) {
  const here = Boolean(move && move.sid === sid);
  const ms = here ? Math.max(0, pressAt - move.at) : null;
  const inWindow = here && ms < guard;
  const auto = Boolean(here && move.auto);
  let wait = name === "playing" || name === "queued";
  let replay = false;
  if (!wait && auto && inWindow && name !== "heard" && !muted) (replay = true), (wait = true);
  const log = here && ms < Math.max(TALK_AFTER_MOVE_LOG_MS, guard)
    ? { sid: String(sid || "").slice(0, 8), ms, by: move.by || null, auto, inWindow, name: name || "none", waited: wait, replayed: replay }
    : null;
  return { wait, replay, ms, inWindow, log };
}
