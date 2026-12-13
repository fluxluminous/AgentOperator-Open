// Typing lets go of the microphone (2026-11-11, the owner: [the owner's words, omitted]
// ).
//
// While the message field has focus on a phone, the page stops its own capture (wake listening
// and hands-free pause, nothing is sent) and, on shells that can, tells the shell "typing" so its
// call-like I/O stops too: no input runs in the app, and the keyboard's dictation key can have
// the mic. Blur, Send, a press (mic button, Bluetooth button) or a Push to Talk transmission
// bring it back the way it was (hands-free only if it was on). A focus while a capture is still
// finishing (the swipe down "into the text field") waits for it.
//
// Switch: localStorage "fleetvoice.typingMic" = "on" (default) | "nohold" (no silent headset
// hold in the shell while typing) | "off" (the old behavior: the mic is kept while typing).
//
// This file is the state machine only (pure, no DOM); app.js wires it.

export const TYPING_KEY = "fleetvoice.typingMic";
export const TYPING_RETRY_MS = 300; // a busy focus checks again this often while focused
export const TYPING_SETTLE_MS = 600; // after a press ends, focus waits this long (its capture finishes)
// A focus that waits on a mic start (busy() says "starting") begins anyway after this long: a
// start holds none of his words, and a start that hangs (A10) kept the mic from the keyboard's
// dictation for as long as it hung (A20, 2026-12-06). A hold, a dictation or a segment still
// finishing is never cut: the wait goes on, logged.
export const TYPING_WAIT_MAX_MS = 3000;
// A field change that adds this many characters at once is a chunk (dictation, paste or a
// suggestion), not a key: the spell's end log counts them, so a "dictation did nothing" report
// can be told from a spell where he only typed.
export const TYPING_CHUNK_CHARS = 4;

/** The switch as the page sets it: "on" | "nohold" | "off" (unset or unknown: "on"). */
export function typingMicSetting(get = (k) => globalThis.localStorage?.getItem(k)) {
  let v = null;
  try {
    v = get(TYPING_KEY);
  } catch {}
  return v === "off" || v === "nohold" ? v : "on";
}

/** The mode he was in, to go back to: "off" (Mic off), "standby" (Waiting for Hey) or "handsfree". */
export function typingPrior({ voiceOff = false, standby = false } = {}) {
  if (voiceOff) return "off";
  return standby ? "standby" : "handsfree";
}

/**
 * focus() / blur() from the field, end(why) for a press, a send or the shell. onBegin({prior,
 * waited}) releases the mic, onEnd(why, {prior, ms, input}) restores it; each is called once per
 * typing spell. busy() is truthy while a capture is still finishing (a reason string: "hold",
 * "dict", "seg", "ptt", "starting"): focus waits (rechecking while focused); onWait({phase,
 * why, ms}) logs it ("start", then "over" when a "starting" wait ran out and typing begins).
 * noteInput(added) counts the field's changes during a spell (input in onEnd).
 */
export class TypingMic {
  constructor({ enabled = () => true, busy = () => false, prior = () => "standby", onBegin = () => {}, onEnd = () => {},
    onWait = () => {}, waitMax = TYPING_WAIT_MAX_MS,
    now = () => Date.now(), timer = (fn, ms) => setTimeout(fn, ms), clear = (h) => clearTimeout(h) } = {}) {
    Object.assign(this, { enabled, busy, prior, onBegin, onEnd, onWait, waitMax, now, timer, clear });
    this.waitSince = 0;
    this.input = null;
    this.focused = false;
    this.active = null; // { prior, at } while the mic is let go
    this.pressEndedAt = 0;
    this.retry = null;
    this.begins = 0;
    this.ends = 0;
  }

  focus() {
    this.focused = true;
    this.waitSince = 0;
    this._try();
  }

  /** The field changed by added characters (negative: deleted) while it had focus. */
  noteInput(added) {
    if (!this.active || !this.input) return;
    const n = Number(added) || 0;
    this.input.events++;
    if (n > 0) this.input.added += n;
    if (n >= TYPING_CHUNK_CHARS) this.input.chunks++;
  }

  blur() {
    this.focused = false;
    this._cancelRetry();
    this.end("blur");
  }

  /** A press ended (its capture may still be finishing): a focus right after it waits. */
  pressDone() {
    this.pressEndedAt = this.now();
  }

  /** Typing is over: "blur", "send", "press", "ptt", "native" (the shell ended it), "off". */
  end(why) {
    this._cancelRetry();
    const a = this.active;
    if (!a) return false;
    this.active = null;
    this.ends++;
    const input = this.input || { events: 0, added: 0, chunks: 0 };
    this.input = null;
    try {
      this.onEnd(why, { prior: a.prior, ms: this.now() - a.at, input });
    } catch (err) {
      console.warn("typing end failed", err);
    }
    return true;
  }

  _settling() {
    return this.pressEndedAt && this.now() - this.pressEndedAt < TYPING_SETTLE_MS;
  }

  _try() {
    this._cancelRetry();
    if (!this.focused || this.active || !this.enabled()) return;
    const busy = this.busy();
    if (busy || this._settling()) {
      const why = busy ? (typeof busy === "string" ? busy : "busy") : "settling";
      if (!this.waitSince) {
        this.waitSince = this.now();
        this._wait({ phase: "start", why, ms: 0 });
      }
      const ms = this.now() - this.waitSince;
      if (!(why === "starting" && ms >= this.waitMax)) {
        this.retry = this.timer(() => ((this.retry = null), this._try()), TYPING_RETRY_MS);
        return;
      }
      this._wait({ phase: "over", why, ms }); // a hung start: the keyboard gets the mic anyway
    }
    const waited = this.waitSince ? this.now() - this.waitSince : 0;
    this.waitSince = 0;
    this.active = { prior: this.prior(), at: this.now() };
    this.input = { events: 0, added: 0, chunks: 0 };
    this.begins++;
    try {
      this.onBegin({ prior: this.active.prior, waited });
    } catch (err) {
      console.warn("typing begin failed", err);
    }
  }

  _wait(d) {
    try {
      this.onWait(d);
    } catch {}
  }

  _cancelRetry() {
    if (this.retry) this.clear(this.retry);
    this.retry = null;
  }
}
