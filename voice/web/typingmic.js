// Typing lets go of the microphone, so Apple's built-in dictation stays easy to use.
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

/** The switch as the page sets it: "on" | "nohold" | "off" (unset or unknown: "on"). */
export function typingMicSetting(get = (k) => globalThis.localStorage?.getItem(k)) {
  let v = null;
  try {
    v = get(TYPING_KEY);
  } catch {}
  return v === "off" || v === "nohold" ? v : "on";
}

/** The mode the owner was in, to go back to: "off" (Mic off), "standby" (Waiting for Hey) or "handsfree". */
export function typingPrior({ voiceOff = false, standby = false } = {}) {
  if (voiceOff) return "off";
  return standby ? "standby" : "handsfree";
}

/**
 * focus() / blur() from the field, end(why) for a press, a send or the shell. onBegin({prior})
 * releases the mic, onEnd(why, {prior, ms}) restores it; each is called once per typing spell.
 * busy() is true while a capture is still finishing: focus waits (rechecking while focused).
 */
export class TypingMic {
  constructor({ enabled = () => true, busy = () => false, prior = () => "standby", onBegin = () => {}, onEnd = () => {},
    now = () => Date.now(), timer = (fn, ms) => setTimeout(fn, ms), clear = (h) => clearTimeout(h) } = {}) {
    Object.assign(this, { enabled, busy, prior, onBegin, onEnd, now, timer, clear });
    this.focused = false;
    this.active = null; // { prior, at } while the mic is let go
    this.pressEndedAt = 0;
    this.retry = null;
    this.begins = 0;
    this.ends = 0;
  }

  focus() {
    this.focused = true;
    this._try();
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
    try {
      this.onEnd(why, { prior: a.prior, ms: this.now() - a.at });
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
    if (this.busy() || this._settling()) {
      this.retry = this.timer(() => ((this.retry = null), this._try()), TYPING_RETRY_MS);
      return;
    }
    this.active = { prior: this.prior(), at: this.now() };
    this.begins++;
    try {
      this.onBegin({ prior: this.active.prior });
    } catch (err) {
      console.warn("typing begin failed", err);
    }
  }

  _cancelRetry() {
    if (this.retry) this.clear(this.retry);
    this.retry = null;
  }
}
