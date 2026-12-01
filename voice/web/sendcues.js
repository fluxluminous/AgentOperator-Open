// sendcues.js: what a send sounds like until the terminal has it (a soft tone repeated while
// sending). Never a voice (a spoken "still sending" is too intrusive): the chime is
// the whole message, and why it waits is plain text under the bubble. The chime is the soft
// "ting-ting", covering sending and transcribing from the end of speech until the message
// lands at the agent.
//
// From release, or the end of a hands-free utterance (or Send), until delivered:
//   under 400 ms        nothing (a typed send that lands at once feels instant)
//   at 0.4 s            one ting-ting (a voice send takes 2 to 4 s: this is the one the owner hears)
//   at 4.9 s            a second one (only a slower send gets it)
//   5 s to 2 min        then one every 8 s (a long wait is audible, never busy)
//   at 2 min            it stops (the state stays on screen)
// The first chime is never lost: if it may not play when due (the 400 ms gap after the
// listening sound, a speech segment just opening), it waits for its turn until the 5 s mark.
// A wait that needs the owner (their terminal shows a menu, or has unsent text that is not this
// message) plays one "needs you" cue, once, from 5 s on (a reason that clears sooner was never
// the owner's to fix). Their own words typed but not taken yet are still sending: the bridge presses
// Enter again itself, so they never ring the bell (what was just sent is meant to be sent).
// When the wait is the link, linkcues.js has the link's own
// sound. Several sends in a row share one timeline (the oldest one's). Delivered, failed and
// thinking sounds are the page's (app.js); this is only the "still sending" part. ("tick"
// below is one ting-ting.) Whether a due tick may sound is statesound.js's (one loop at a time:
// listening > sending > thinking): `due` (onChange tells the page when it changes) is this module's input to it.
//
// Pure: timers and the clock are injected, so tests assert the schedule with a fake clock.

export const SEND_SCHEDULE = { graceMs: 400, fastMs: 4500, settleMs: 5000, slowMs: 8000, capMs: 120000, retryMs: 100 };

/** Bridge wait codes that only the owner can clear (the "needs you" cue). */
export const NEEDS_YOU = new Set(["menu", "unsent_text"]);
/** Bridge wait codes that are the app still sending the owner's own words (the pill says Sending). */
export const STILL_SENDING = new Set(["not_submitted", "stuck"]);

export class SendSound {
  constructor({ tick, needsYou = () => {}, onCap = () => {}, canTick = () => true, canNeed = canTick, onChange = () => {}, now = () => Date.now(), setTimer = (f, ms) => setTimeout(f, ms), clearTimer = (t) => clearTimeout(t), schedule = SEND_SCHEDULE } = {}) {
    this.tick = tick; // () => play the sending chime (one ting-ting)
    this.needsYou = needsYou; // ({key, who, code}) => play the needs-you cue (once per episode)
    this.onCap = onCap; // ({key, who, code}) => the ticks stopped at 2 min (telemetry only)
    this.canTick = canTick; // cues on, voice on, talk-back not muted, nothing being recorded or spoken
    this.canNeed = canNeed; // the same, but it may play with wait sounds off
    this.onChange = onChange; // () => void: `due` may have changed (statesound.js input)
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.s = schedule;
    this.keys = new Map(); // key -> {since, who, code}
    this._reset();
  }

  _reset() {
    this.clearTimer(this.timer);
    this.timer = null;
    this.t0 = 0;
    this.nextTickAt = 0;
    this.needed = false; // the needs-you cue played this episode
    this.played = 0; // ticks played this episode
    this.slot = null; // when the first chime was due, while it waits for its turn
    this.capped = false;
  }

  get active() {
    return this.keys.size > 0;
  }

  /** Ticks are still due: a send in flight, not past its 2 min cap. */
  get due() {
    return this.keys.size > 0 && !this.capped;
  }

  _changed() {
    try {
      this.onChange();
    } catch {}
  }

  /** A send began (release, Send). Starting a key that runs already keeps its start. */
  start(key, { since = null, who = null } = {}) {
    if (!key) return;
    const at = since ?? this.now();
    const k = this.keys.get(key);
    if (k) {
      if (who) k.who = who;
      return;
    }
    this.keys.set(key, { since: at, who, code: null });
    if (this.keys.size === 1) {
      this._reset();
      this.t0 = at;
      this.nextTickAt = at + this.s.graceMs;
    } else if (at < this.t0) {
      this.t0 = at;
    }
    this._arm();
    if (this.keys.size === 1) this._changed();
  }

  /** Who it goes to, and why it waits (a code from the bridge), once known. */
  update(key, { who = undefined, code = undefined } = {}) {
    const k = this.keys.get(key);
    if (!k) return;
    if (who !== undefined && who) k.who = who;
    if (code !== undefined) k.code = code || null;
    this._maybeNeed();
  }

  /** Delivered, failed, or no send after all (a command, a cancel): its ticks end. */
  stop(key) {
    if (!this.keys.delete(key)) return;
    if (!this.keys.size) {
      this._reset();
      this._changed();
    }
  }

  stopAll() {
    const had = this.keys.size > 0;
    this.keys.clear();
    this._reset();
    if (had) this._changed();
  }

  _oldest() {
    let best = null;
    let at = Infinity;
    for (const [k, v] of this.keys) if (v.since < at) (best = k), (at = v.since);
    return best;
  }

  /** The needs-you cue: once per episode, from 5 s on, while a send waits on the owner. Held (not
   * dropped) while it can't play now (the owner is talking, speech is playing). */
  _maybeNeed() {
    if (this.needed || this.capped || !this.keys.size) return;
    if (this.now() - this.t0 < this.s.settleMs) return;
    let hit = null;
    for (const [key, v] of this.keys) if (NEEDS_YOU.has(v.code)) { hit = { key, who: v.who, code: v.code }; break; }
    if (!hit || !this.canNeed()) return;
    this.needed = true;
    this.needsYou(hit);
  }

  _arm() {
    this.clearTimer(this.timer);
    this.timer = null;
    if (!this.keys.size || this.capped) return;
    const settle = this.needed || this.now() >= this.t0 + this.s.settleMs ? Infinity : this.t0 + this.s.settleMs;
    const due = Math.min(this.nextTickAt, settle, this.t0 + this.s.capMs);
    this.timer = this.setTimer(() => this._fire(), Math.max(0, due - this.now()));
  }

  _fire() {
    this.timer = null;
    if (!this.keys.size) return;
    const now = this.now();
    const el = now - this.t0;
    if (el >= this.s.capMs) {
      this.capped = true;
      const key = this._oldest();
      const k = this.keys.get(key);
      this.onCap({ key, who: k?.who || null, code: k?.code || null });
      this._changed();
      return; // silence until it changes (a new episode starts with the next send)
    }
    this._maybeNeed();
    if (now >= this.nextTickAt) {
      const ok = this.canTick();
      if (ok) this.tick(), this.played++;
      const slot = this.slot ?? this.nextTickAt; // when this chime was due
      if (!ok && !this.played && el < this.s.settleMs) {
        // The first one waits for its turn (until the 5 s mark) instead of being skipped.
        this.slot = slot;
        this.nextTickAt = now + this.s.retryMs;
      } else {
        // The next one keeps the schedule (a late first chime does not shift it).
        this.slot = null;
        const at = (t) => {
          const e = t - this.t0;
          let next = t + (e < this.s.settleMs ? this.s.fastMs : this.s.slowMs);
          // The first slow one comes a slow step after the 5 s mark (none lands just past it).
          if (e < this.s.settleMs && next > this.t0 + this.s.settleMs) next = Math.max(next, this.t0 + this.s.settleMs + this.s.slowMs);
          return next;
        };
        this.nextTickAt = at(slot);
        if (this.nextTickAt <= now) this.nextTickAt = at(now);
      }
    }
    this._arm();
  }
}
