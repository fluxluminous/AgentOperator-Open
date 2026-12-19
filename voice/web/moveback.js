// Back to his agent after an automatic move (the owner, Dec 18, 2026; voice-app V-move-back in
// docs/features/voice-app.md).
//
// He pressed to talk at the very moment a Lightning round, Flow, One or a live handoff moved him to
// another agent, and his words were meant for the agent he was on. Now a talk press within
// moveBackSec (2 s by default, 0: off) after an AUTOMATIC move takes him back to the agent he was on
// before it: its name is said again (the arrival name first rule then holds the start cue for it),
// and the same press records for that agent. He never presses again.
//
// - Automatic: the app or an agent chose the move (the round, Flow, One, a live handoff or agent
//   switch). His own move (a swipe, a tap, a row, the picker, his next or skip press, "Hey X") never
//   triggers it.
// - Only the first press inside the window counts: the move back is his own move from then on.
// - Chained automatic moves (one after another, each inside the window of the last) go back to the
//   agent he was on before the chain began: the last one he was on by his own doing or long enough
//   to have talked there.
// - The stop he was taken from is not settled (not heard, not skipped): the round comes back to it.
//
// Pure: app.js passes the facts in and does what the plan says.

export const BACK_SETTING = "moveBackSec"; // global, synced (settings.js, bridge settings.py)
export const BACK_DEFAULT_SEC = 2;
export const BACK_MAX_SEC = 10;
export const BACK_BY = "talk-back"; // selectSession's by for the move back
export const BACK_LOG_MS = 5000; // presses this soon after an automatic move are logged either way

// How the app moved him (selectSession's by, rapidMove's by): only these are automatic.
const AUTO_BY = new Set(["rapid", "auto", "flow", "one", "agent"]);
export const isBackAuto = (by) => AUTO_BY.has(String(by || ""));

/** The window in ms from the setting (seconds): clamped; anything not a number is the default. */
export function backWindowMs(v) {
  const n = Number(v);
  if (v == null || v === "" || typeof v === "boolean" || !Number.isFinite(n)) return BACK_DEFAULT_SEC * 1000;
  return Math.round(Math.max(0, Math.min(BACK_MAX_SEC, n)) * 1000);
}

/**
 * The record of a move (state.lastMove's back fields).
 *  prev: the last record; from: the agent he was on; to: where he goes; by; at: ms; windowMs.
 * home: where a press inside the window takes him back to.
 */
export function moveRecord({ prev = null, from = null, to = null, by = "", at = Date.now(), windowMs = BACK_DEFAULT_SEC * 1000 } = {}) {
  const backAuto = isBackAuto(by);
  const chained = Boolean(backAuto && prev && prev.backAuto && !prev.backUsed && prev.sid === from && prev.home && at - prev.at < windowMs);
  return { sid: to, at, by, backAuto, home: chained ? prev.home : from || null };
}

/**
 * What a talk press does about the last move.
 *  move: the record (moveRecord's fields); sid: the agent on screen; pressAt: wall-clock ms of the
 *  press; windowMs: backWindowMs(); known(sid): the agent is still here and can be opened.
 * Returns {back, to, ms, why, log}: back, move him to `to` and record there.
 */
export function backPlan({ move = null, sid = null, pressAt = Date.now(), windowMs = BACK_DEFAULT_SEC * 1000, known = () => true } = {}) {
  if (!move || !move.backAuto || move.sid !== sid) return { back: false, to: null, ms: null, why: "no-auto-move", log: null };
  const ms = Math.max(0, pressAt - move.at);
  const log = (back, why) => (ms < Math.max(windowMs, BACK_LOG_MS)
    ? { from: String(sid || "").slice(0, 8), to: move.home ? String(move.home).slice(0, 8) : null, ms, by: move.by || null, windowMs, back, why }
    : null);
  const no = (why) => ({ back: false, to: null, ms, why, log: log(false, why) });
  if (windowMs <= 0) return no("off");
  if (ms >= windowMs) return no("outside");
  if (move.backUsed) return no("used");
  if (!move.home || move.home === sid) return no("no-home");
  if (!known(move.home)) return no("home-gone");
  return { back: true, to: move.home, ms, why: "inside", log: log(true, "inside") };
}
