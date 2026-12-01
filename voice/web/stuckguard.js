// stuckguard.js: a failing Bluetooth button must not run the app (once a talk
// button's switch reported presses nobody made, flipping down and up about 90 ms apart and
// "held" for 43, 93 and 69 silent seconds; the app paused replies, switched agents on phantom
// double presses and showed "Holding" for over a minute). One guard, per button (device and
// key), so a faulty unit never affects another button:
//
// Silent stuck hold. A remote button's talk that has carried no speech for SILENT_HOLD_MS since
// its down is ended as a cancelled hold (nothing sent; a reply it paused resumes, as after any
// talk that came to nothing). "No speech" is measured from the down, never from the last word:
// with the speech detector's frames, under SILENT_VOICED_MS of voiced audio in total since the
// down (a dictation that said anything at all is never cut, however long it pauses); recording
// without the detector, the clip so far below the silent-hold-dropped level (noise.js
// minHoldRmsDb), which would drop it at release anyway. That button is then ignored until it
// reports a release (up); the down after that is a fresh press. For QUIET_AFTER_STUCK_MS after
// that release its multi-press actions (agent picks, next message, the taps that decide a held
// message) are off: a unit that just stuck is not trusted to count presses. Hold to talk and a
// single press still work.
// Data: the phantom holds had 0 to 448 ms of voiced audio in their first 20 s; every real hold
// over 25 s in two days had speech within about 5 s of its down.
//
// No rule on flip timing (chatter): replayed over every raw press (6005 state
// changes, 239 deliberate multi-press runs, 50 of them triple or more), the owner's deliberate fast
// presses measure the same 85 to 100 ms flips as the fault (the link delivers on a grid), and
// three such flips in a row came from 4 real runs, a quadruple press among them. No timing
// threshold separated them (tests/stuckguard.test.mjs replays them).
//
// Pure: no DOM, no clock of its own; node tested (tests/stuckguard.test.mjs).

export const SILENT_HOLD_MS = 20_000;
export const SILENT_VOICED_MS = 1000;
export const QUIET_AFTER_STUCK_MS = 30_000;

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
    this.keys = new Map(); // "device|key" -> { stuck, quietUntil }
  }
  _s(k) {
    let s = this.keys.get(k);
    if (!s) this.keys.set(k, (s = { stuck: false, quietUntil: 0 }));
    return s;
  }
  /** Every down and up of a button, first. Returns { ignore, released }: ignore: the button is
   *  stuck, this event does nothing; released: its up that ends that. */
  event(k, phase, t) {
    const s = this.keys.get(k);
    if (!s?.stuck) return { ignore: false, released: false };
    if (phase === "up") {
      s.stuck = false;
      s.quietUntil = t + QUIET_AFTER_STUCK_MS;
      return { ignore: true, released: true };
    }
    return { ignore: true, released: false };
  }
  /** Its talk was ended as stuck: ignored until its next up. */
  stuck(k) {
    this._s(k).stuck = true;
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
