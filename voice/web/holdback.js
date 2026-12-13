// holdback.js: a remote button's talk waits a moment before it goes (2026-11-12).
//
// His Pryme is a one finger button: to cancel he must let go of talk, then press Left. So a talk
// started from a remote button that has Cancel or Send silently on another button is held back
// for a short window after its release (Settings: buttonHoldBackSec, 0.5 s by default, 0 to 4;
// 0 sends at once). Inside the window:
//   Left (cancel)        the message is dropped whole: nothing reaches the terminal
//   Right (send quietly) it goes now, as a silent send (the reply waits, unspoken)
//   main pressed again   it goes now (he is talking again: no reason to wait)
// And on the talk button itself (his one finger design, 2026-11-12), a tap starting inside the
// window holds the message until the tap gesture ends (the multi-press gap):
//   one tap              send silently
//   two taps (or more)   cancel: nothing sent, the falling cancel cue
//   a hold               the SAME message goes on ("join", 2026-11-22): a press that starts inside
//                        the window and is held past the tap line (600 ms) is a slipped finger,
//                        not a new message. The held clip is carried into the new hold and the
//                        two go as one message at its final release (plus the window again).
//   taps, then a hold    the held message goes at once, the new talk records (as before)
// The slip and the deliberate taps differ by the re-press's own length: his taps after a talk
// are 130 to 580 ms with no speech, his slips (19:17:48 and 16:35:28 on 2026-11-22: releases of
// 95 and 270 ms after long holds) were held 1.7 s and 0.9 s, talking. A tap starting after the
// window is not about that message (the usual tap rules).
// Otherwise it goes when the window closes. Transcription runs during the window, so the only
// added time is what is left of the window once the words are ready (the post waits, the
// transcription does not). Only those talks: on-screen holds and every other input keep their
// speed.
//
// A little past the window, while it is honest: until the page posts the words (the
// transcription still running), Left still takes it back and Right still makes it silent. Once
// posted, nothing here can reach it (the bridge types it within about half a second; it has no
// way to take a message back): Left finds nothing and gets the soft thud.
//
// Pure apart from the clock and timer it is given; node tested (tests/holdback.test.mjs).

export const HOLD_BACK_DEFAULT_SEC = 0.5; // 1.5 s felt far too long in use
export const HOLD_BACK_MAX_SEC = 4;
export const HOLD_BACK_CHOICES = [0, 0.5, 1, 1.5, 2, 3, 4];
const STALE_MS = 8000; // past the window: a message not posted by then never will be

/** Seconds from a stored value: 0..4 in half seconds, else the default. */
export function holdBackSec(v) {
  const n = Number(v);
  if (v === null || v === undefined || v === "" || typeof v === "boolean" || !Number.isFinite(n)) return HOLD_BACK_DEFAULT_SEC;
  return Math.min(HOLD_BACK_MAX_SEC, Math.max(0, Math.round(n * 2) / 2));
}

// ---- a long talk let go by accident (the owner, 2026-11-30, driving) ----
// [the owner's words, omitted]
// A hold of SLIP_LONG_HOLD_MS
// or more always gets a re-press window of at least the slip window after its release, whatever
// the hold-back setting (0 included) and whether or not the button has an undo button: a press
// held again inside it is the same message (the "join" above). Its end cue (listen_stop) waits
// for the window, so a slip he catches never hears "it went". Shorter holds keep the hold-back
// exactly as before. Hidden setting slipWindowSec (0 turns this off), as the other trials.
export const SLIP_LONG_HOLD_MS = 3000;
export const SLIP_WINDOW_DEFAULT_SEC = 0.5; // a slip is caught quickly in practice
export const SLIP_WINDOW_MAX_SEC = 2;

/** Seconds from a stored slipWindowSec: 0..2 in tenths, else the default (0: off). */
export function slipWindowSec(v) {
  const n = Number(v);
  if (v === null || v === undefined || v === "" || typeof v === "boolean" || !Number.isFinite(n)) return SLIP_WINDOW_DEFAULT_SEC;
  return Math.min(SLIP_WINDOW_MAX_SEC, Math.max(0, Math.round(n * 10) / 10));
}

/** Was this a long talk (its release gets the slip window)? */
export function longHold(heldMs, slipMs) {
  return slipMs > 0 && Number(heldMs) >= SLIP_LONG_HOLD_MS;
}

/** The window after a talk's release, in ms: the hold-back for short talks (as before), at least
 *  the slip window for long ones. 0: none (the message goes at once). */
export function releaseWindowMs(heldMs, holdBackMs, slipMs) {
  const hb = Math.max(0, Number(holdBackMs) || 0);
  return longHold(heldMs, slipMs) ? Math.max(hb, slipMs) : hb;
}

/** The undo buttons of a device: is there another button whose press cancels or sends silently? */
export function hasUndoButton(buttons = {}, talkKey = "") {
  return Object.entries(buttons).some(([k, b]) => k !== talkKey && (b?.press === "cancel" || b?.press === "sendQuiet"));
}

export class HoldBack {
  constructor({ now = () => Date.now(), timer = (fn, ms) => setTimeout(fn, ms), log = () => {} } = {}) {
    this.now = now;
    this.timer = timer;
    this.log = log;
    this.cur = null; // { token, until, verdict, late, posted, waiters, clip }
  }

  /** A remote button's talk was released: its message waits ms (from now) for a verdict.
   *  onSettle(verdict): called once, when the verdict is in (a long talk's end cue waits for it). */
  open(token, ms, { onSettle = null } = {}) {
    if (!(ms > 0)) return null;
    this.close("send"); // an older one still waiting goes now
    // clip: the app's promise of this release's audio (a join carries it into the next hold).
    const hb = { token, until: this.now() + ms, verdict: null, late: null, posted: false, extended: false, gen: 0, waiters: [], clip: null, onSettle };
    this.cur = hb;
    this.timer(() => !hb.extended && this._settle(hb, "send", "window"), ms);
    this.log("button-holdback", { act: "open", ms });
    return hb;
  }

  /** Is the window open now (a press starting now is about the held message)? */
  get windowOpen() {
    const hb = this.cur;
    return Boolean(hb && !hb.verdict && (hb.extended || this.now() < hb.until));
  }

  /** A tap of the talk button began inside the window: the message stays held until that
   *  gesture decides (act), at most `maxMs` more (then it goes, so nothing is ever stuck). */
  extend(maxMs = 3000) {
    const hb = this.cur;
    if (!hb || hb.verdict) return false;
    hb.extended = true;
    const gen = ++hb.gen;
    this.timer(() => hb.gen === gen && this._settle(hb, "send", "gesture timeout"), maxMs);
    this.log("button-holdback", { act: "extend" });
    return true;
  }

  /** The window for this utterance token, if one was opened for it. */
  forToken(token) {
    return this.cur && this.cur.token === token ? this.cur : null;
  }

  /** Is a message still reachable (not posted, not cancelled, not long gone)? A message that
   *  never posts (dropped as silence, nothing heard) stops counting after STALE_MS. */
  get reachable() {
    const hb = this.cur;
    const o = hb && this.outcome(hb);
    return Boolean(hb && !hb.posted && o !== "cancel" && o !== "join" && this.now() < hb.until + STALE_MS);
  }

  /** A press: "cancel" | "quiet" | "send" | "join". In the window it decides at once; after it,
   *  until the words are posted, a cancel or quiet still applies (late). "join" (a slipped
   *  finger held again, the same message goes on in the new hold) only while undecided. Once
   *  joined, the message lives in the new hold: nothing here reaches it. True when it applied. */
  act(kind) {
    const hb = this.cur;
    if (!hb || hb.posted || hb.verdict === "join") return false;
    if (!hb.verdict) {
      this._settle(hb, kind, "press");
      return true;
    }
    if (kind === "send" || kind === "join") return false;
    hb.late = kind;
    this.log("button-holdback", { act: kind, why: "late", pastMs: Math.round(this.now() - hb.until) });
    return true;
  }

  /** What became of it in the end: "cancel" | "quiet" | "send" | "join" (it goes on in the next hold). */
  outcome(hb) {
    return hb?.late || hb?.verdict || "send";
  }

  /** The page posts the words now: from here nothing takes them back. */
  posted(hb) {
    if (hb) hb.posted = true;
  }

  /** The window ends now with this verdict (default: it goes). */
  close(kind = "send") {
    if (this.cur && !this.cur.verdict) this._settle(this.cur, kind, "closed");
  }

  /** Resolves with the verdict: at once when settled, else when the window closes. */
  wait(hb) {
    if (!hb) return Promise.resolve("send");
    if (hb.verdict) return Promise.resolve(hb.verdict);
    return new Promise((r) => hb.waiters.push(r));
  }

  _settle(hb, kind, why) {
    if (hb.verdict) return;
    hb.verdict = kind;
    this.log("button-holdback", { act: kind, why, leftMs: Math.max(0, Math.round(hb.until - this.now())) });
    for (const r of hb.waiters.splice(0)) r(kind);
    const f = hb.onSettle;
    hb.onSettle = null;
    try {
      f?.(kind);
    } catch {}
  }
}
