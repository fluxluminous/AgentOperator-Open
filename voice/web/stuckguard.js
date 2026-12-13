// stuckguard.js: a failing Bluetooth button must not run the app (2026-11-26, 1:26 PM: a talk
// button's switch reported presses nobody made, flipping down and up about 90 ms apart and
// "held" for 43, 93 and 69 silent seconds; the app paused replies, switched agents on phantom
// double presses and showed "Holding" for over a minute). One guard, per button (device and
// key), so a faulty unit never affects another button:
//
// A held talk never ends on silence (2026-12-10, the owner, 9:20 AM: [the owner's words, omitted]
//
// ). Until then a
// talk with under 1 s of voiced audio 20 s after its down was cut as a stuck button (client.log:
// Dec 9 7:21:11 PM, 0.9 s said then 15 s of thinking; Dec 10 9:15:46 AM, thinking before the
// first word). Now the only limit is the stuck hold cap below; his release ends a hold.
//
// Stuck hold cap. A remote button's talk still held after stuckHoldMs (the device setting
// stuckHoldMin, default STUCK_HOLD_DEFAULT_MIN minutes) is ended, whatever was or was not said:
// with speech in it (holdIsSilent false) it ends as his release would (the words are sent whole);
// silent all along it ends as a cancelled hold (nothing sent; a reply it paused resumes, as after
// any talk that came to nothing). "Silent" is measured from the down: with the speech detector's
// frames, under SILENT_VOICED_MS of voiced audio in total; recording without the detector, the
// clip so far below the silent-hold-dropped level (noise.js minHoldRmsDb). Either way the button
// is then ignored until it reports a release (up); the down after that is a fresh press. After a
// silent (stuck) cap, for QUIET_AFTER_STUCK_MS after that release its multi-press actions (agent
// picks, next message, the taps that decide a held message) are off: a unit that just stuck is
// not trusted to count presses. Hold to talk and a single press still work. The iPhone app's own
// recordings (always-on mic, Push to Talk) have the same 30 minute cap in Swift (PTTPress and
// OwnMicPress maxOpenMs).
// Data (2026-11-26): the phantom holds had 0 to 448 ms of voiced audio in their first 20 s.
//
// No rule on flip timing (chatter): replayed over every raw press since 2026-11-12 (6005 state
// changes, 239 deliberate multi-press runs, 50 of them triple or more), his deliberate fast
// presses measure the same 85 to 100 ms flips as the fault (the link delivers on a grid), and
// three such flips in a row came from 4 real runs, a quadruple press among them. No timing
// threshold separated them (tests/stuckguard.test.mjs replays them).
//
// Pure: no DOM, no clock of its own; node tested (tests/stuckguard.test.mjs).

export const STUCK_HOLD_DEFAULT_MIN = 30;
export const STUCK_HOLD_MIN_MIN = 1;
export const STUCK_HOLD_MAX_MIN = 120;
export const SILENT_VOICED_MS = 1000;
export const QUIET_AFTER_STUCK_MS = 30_000;

/** Minutes from a stored stuckHoldMin: whole minutes 1..120, else the default (30). */
export function stuckHoldMin(v) {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  if (!Number.isFinite(n)) return STUCK_HOLD_DEFAULT_MIN;
  return Math.min(STUCK_HOLD_MAX_MIN, Math.max(STUCK_HOLD_MIN_MIN, Math.round(n)));
}
/** The cap in ms from a stored stuckHoldMin. */
export const stuckHoldMs = (v) => stuckHoldMin(v) * 60_000;
export const STUCK_HOLD_MS = STUCK_HOLD_DEFAULT_MIN * 60_000;

/** How a hold that reached the cap ends: "cancel" (silent all along: a stuck button, nothing
 *  sent) or "send" (he said something, or nothing to judge by: sent as his release would). */
export function capEnd(m) {
  return holdIsSilent(m) ? "cancel" : "send";
}

/** Is this talk silent so far? m: { voicedMs } (the detector's voiced time since the down) or
 *  { rmsDb, minRmsDb } (the clip's level). Anything else (null, unknown): never silent. */
export function holdIsSilent(m) {
  if (!m) return false;
  if (Number.isFinite(m.voicedMs)) return m.voicedMs < SILENT_VOICED_MS;
  if (Number.isFinite(m.rmsDb) && Number.isFinite(m.minRmsDb)) return m.rmsDb < m.minRmsDb;
  return false;
}

export class ButtonGuard {
  constructor() {
    this.keys = new Map(); // "device|key" -> { stuck, quiet, quietUntil }
  }
  _s(k) {
    let s = this.keys.get(k);
    if (!s) this.keys.set(k, (s = { stuck: false, quiet: true, quietUntil: 0 }));
    return s;
  }
  /** Every down and up of a button, first. Returns { ignore, released }: ignore: the button is
   *  stuck, this event does nothing; released: its up that ends that. */
  event(k, phase, t) {
    const s = this.keys.get(k);
    if (!s?.stuck) return { ignore: false, released: false };
    if (phase === "up") {
      s.stuck = false;
      if (s.quiet) s.quietUntil = t + QUIET_AFTER_STUCK_MS;
      return { ignore: true, released: true };
    }
    return { ignore: true, released: false };
  }
  /** Its talk was ended at the cap: ignored until its next up. quiet: its multi-presses stay off
   *  QUIET_AFTER_STUCK_MS after that up (a silent, stuck hold; not one he talked in). */
  stuck(k, { quiet = true } = {}) {
    const s = this._s(k);
    s.stuck = true;
    s.quiet = quiet;
  }
  isStuck(k) {
    return Boolean(this.keys.get(k)?.stuck);
  }
  /** Its multi-press actions are off now (stuck, or just released from a stuck hold). */
  multiOff(k, t) {
    const s = this.keys.get(k);
    return Boolean(s && (s.stuck || t < s.quietUntil));
  }
}
