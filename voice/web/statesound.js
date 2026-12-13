// statesound.js: which of the three soft repeating sounds plays (the owner, 2026-11-11: [the owner's words, omitted]
//
//
// ).
//
//   listening  the app is taking his voice (the low steady pad, at the listening level):
//              a hold (once its capture is live), a hands-free utterance (from speech start
//              to its end), a "Hey X" message being taken
//   sending    from the end of his speech until the terminal has it: the soft "ting-ting"
//              (sendcues.js schedules it: once for a normal send, slowly repeated, then stops)
//   thinking   an agent is working on his message (the chosen thinking sound, by default
//              the soft tone an octave above the pad, pulsing at 0.5 Hz; cues.js startAmbient)
//
// Only one ever plays. Priority listening > sending > thinking. A higher one starting stops the
// lower one at once (a short fade, then the higher one: no overlap); when one ends, the next
// lower state that is still true comes back after a short gap. None plays while a reply is
// being spoken, with wait sounds off, or with talk-back muted. A press of the mic before its
// capture is live (or before it is known to be a hold) silences the others and plays nothing,
// so the listening sound is never heard before he is really being recorded.
//
// One-shot cues (wake, cancel, done, delivered, the needs-you bell, link pulses) are not
// arbitrated here: they play on top of whatever loop runs (they are short and 10 dB or more
// above the loops; the listening pad fades in over its first second, so a start cue is
// heard first).
//
// Pure: timers and the clock are injected, so tests run it on a fake clock.

export const LOOPS = ["listening", "sending", "thinking"]; // priority order, highest first
export const STATE_TIMING = { fadeMs: 80, endFadeMs: 300, gapMs: 400 };

const rank = (name) => LOOPS.indexOf(name);

/** Which loop should play for these inputs (null: none). Pure.
 *  pressed:   the mic is pressed and capture is not live yet (or not yet a hold)
 *  listening: capture is live and taking his voice
 *  sending:   a send's chime is due (a send in flight, not past its 2 min cap)
 *  thinking:  an agent is working on his message
 *  speaking:  a reply (or any speech) is playing
 *  paused:    the reply in hand is paused (not sounding: it waits for his talk's outcome)
 *  muted:     talk-back muted;  cuesOn: wait sounds on;  listenSound: the listening loop is on
 *  A talk over a reply he had paused (the owner, 2026-12-12: [the owner's words, omitted]
 ): the paused reply is silent, so
 *  the listening loop plays as for any talk. Only listening: nothing else plays under a paused reply. */
export function pickLoop({ pressed = false, listening = false, sending = false, thinking = false, speaking = false, paused = false, muted = false, cuesOn = true, listenSound = true } = {}) {
  if (!cuesOn || muted) return null;
  if (speaking && !(paused && listening)) return null;
  if (listening) return listenSound ? "listening" : null; // off in Settings: silence, nothing under it
  if (pressed) return null;
  if (sending) return "sending";
  if (thinking) return "thinking";
  return null;
}

export class StateSound {
  /** players: {listening, sending, thinking} each {start(), stop(fadeMs)}. */
  constructor({ players = {}, now = () => Date.now(), setTimer = (f, ms) => setTimeout(f, ms), clearTimer = (t) => clearTimeout(t), timing = STATE_TIMING, onLog = null } = {}) {
    this.players = players;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.t = timing;
    this.onLog = onLog; // ({ev, name, fadeMs}) => void
    this.inputs = {};
    this.current = null; // the loop playing now
    this.want = null; // the loop the inputs ask for
    this.lastStop = null; // {name, at, fadeMs}
    this.timer = null;
    this.log = []; // recent starts and stops, for checks
  }

  /** Merge new inputs and act on them (idempotent: call it as often as anything changes). */
  set(inputs = {}) {
    Object.assign(this.inputs, inputs);
    this._apply();
    return this.current;
  }

  /** Is this loop the one allowed to sound now? (sendcues asks before each chime.) */
  playing(name) {
    return this.current === name;
  }

  _note(ev, name, fadeMs) {
    const e = { t: this.now(), ev, name, fadeMs };
    this.log.push(e);
    if (this.log.length > 200) this.log.shift();
    this.onLog?.(e);
  }

  _apply() {
    const want = pickLoop(this.inputs);
    this.want = want;
    const cur = this.current;
    if (cur === want) return void this._cancel();
    if (cur) {
      // Something above it (or a press) takes over: a short fade. It simply ended: the long one.
      const preempt = this.inputs.pressed || this.inputs.listening || (want && rank(want) < rank(cur));
      const fadeMs = preempt ? this.t.fadeMs : this.t.endFadeMs;
      this.current = null;
      this.lastStop = { name: cur, at: this.now(), fadeMs };
      this._note("stop", cur, fadeMs);
      try {
        this.players[cur]?.stop(fadeMs);
      } catch {}
    }
    this._cancel();
    if (!want) return;
    const at = this._earliest(want);
    if (at <= this.now()) return void this._start(want);
    this.timer = this.setTimer(() => {
      this.timer = null;
      if (this.want === want && !this.current) this._start(want);
      else this._apply();
    }, at - this.now());
  }

  /** A higher loop waits only for the fade of the one it replaced; the same or a lower one
   * comes back after the gap. */
  _earliest(want) {
    const s = this.lastStop;
    if (!s) return this.now();
    const wait = rank(want) < rank(s.name) ? s.fadeMs : Math.max(s.fadeMs, this.t.gapMs);
    return s.at + wait;
  }

  _start(name) {
    this.current = name;
    this._note("start", name);
    try {
      this.players[name]?.start();
    } catch {}
  }

  _cancel() {
    if (this.timer != null) this.clearTimer(this.timer);
    this.timer = null;
  }
}
