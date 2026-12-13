// linkcues.js: what a dropped link to the Mac sounds like. No voice for link state, ever
// (the owner, 2026-11-11). Sounds (palette.js): [the owner's words, omitted] (link_down) and [the owner's words, omitted]
// (link_failed, a short buzz). Coming back is silent (the owner, 2026-12-05: [the owner's words, omitted]
// ): the "connected" sound
// (link_up) is no longer played; the screen simply looks normal again.
//
// Link sounds play only when they carry meaning (the owner, 2026-11-12: [the owner's words, omitted]
// ; every blip and every deploy
// restart beeped):
//   lost        once per drop, only after the link has been down for lostAfterMs (default
//               10 s, a setting), and only while he is in an active interaction (recording, a
//               message of his waiting to send, a reply he is waiting for or hearing) or was
//               within the last 60 s. Checked again every 2 s while down, so a drop that
//               becomes his business (he starts talking) is still said once.
//   connected   never (2026-12-05); set(false) returns whether it would have played before.
//   failed      at 2 min, only when "lost" played for this drop and he is (or just was) active.
//   deploy      a drop the bridge announced (draining/restarting) plays nothing at all.
//   repeats     the same sound never twice within 30 s.
// The banner on screen says the link state either way.
// Never over another sound: canPlay() is false while a send's ticks run, with cues off or
// talk-back muted, while he records, while speech plays.
//
// Pure: timers and the clock are injected, so tests assert the rules with a fake clock.

export const LINK_SCHEDULE = { lostAfterMs: 10000, recheckMs: 2000, activeWindowMs: 60000, repeatMs: 30000, capMs: 120000 };

export class LinkSound {
  constructor({ pulse, back, failed = () => {}, canPlay = () => true, active = () => true, deploying = () => false, now = () => Date.now(), setTimer = (f, ms) => setTimeout(f, ms), clearTimer = (t) => clearTimeout(t), schedule = {} } = {}) {
    this.pulse = pulse; // () => play the "lost" sound
    this.back = back; // unused since 2026-12-05: the link coming back is silent
    this.failed = failed; // () => play the "could not connect" buzz (the 2 min mark)
    this.canPlay = canPlay;
    this.active = active; // () => he is in an active interaction right now
    this.deploying = deploying; // () => the bridge announced a restart (a deploy)
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.s = { ...LINK_SCHEDULE, ...schedule };
    this.down = false;
    this.timer = null;
    this.t0 = 0;
    this.heard = false; // "lost" played in this drop
    this.deploy = false; // this drop is a deploy restart
    this.lastActive = -Infinity;
    this.lastAt = {}; // sound name -> when it last played
  }

  /** The delay before "lost" (the setting, in ms). */
  setLostAfter(ms) {
    if (Number.isFinite(ms) && ms >= 0) this.s.lostAfterMs = ms;
  }

  /** He is in an active interaction now (the app samples this; set() and the checks do too). */
  noteActive() {
    this.lastActive = this.now();
  }

  _sample() {
    if (this.active()) this.noteActive();
    if (this.down && this.deploying()) this.deploy = true;
  }

  _engaged() {
    return this.now() - this.lastActive <= this.s.activeWindowMs;
  }

  _play(name, fn) {
    const now = this.now();
    if (now - (this.lastAt[name] ?? -Infinity) < this.s.repeatMs) return false;
    if (!this.canPlay()) return false;
    this.lastAt[name] = now;
    fn();
    return true;
  }

  /** The link is down (true) or back (false). Repeats of the same state are no-ops.
   * since: when the drop began, if it was said later (the page waits for sustained evidence
   * before it says the link is down, 2026-11-19): the wait counts from there. */
  set(down, since = 0) {
    down = Boolean(down);
    if (down === this.down) return false;
    this._sample();
    this.down = down;
    this.clearTimer(this.timer);
    this.timer = null;
    if (down) {
      this._start(since);
      this.deploy = Boolean(this.deploying());
      return false;
    }
    const heard = this.heard;
    this.heard = false;
    this.deploy = false;
    return heard; // "lost" played for this drop; the way back stays silent (2026-12-05)
  }

  /** Still down, but the drop starts over: a fresh wait (the app came back to the foreground;
   *  the time it spent away is not an outage he could hear). */
  restart() {
    if (!this.down) return;
    this.clearTimer(this.timer);
    this._start();
  }

  _start(since = 0) {
    const now = this.now();
    this.t0 = since > 0 && since < now ? since : now;
    this.heard = false;
    this._at(this.t0 + this.s.lostAfterMs);
  }

  _at(when) {
    if (when - this.t0 >= this.s.capMs) {
      this.timer = this.setTimer(() => this._cap(), Math.max(0, this.t0 + this.s.capMs - this.now()));
      return;
    }
    this.timer = this.setTimer(() => this._fire(), Math.max(0, when - this.now()));
  }

  _fire() {
    this.timer = null;
    if (!this.down) return;
    this._sample();
    if (!this.heard && !this.deploy && this._engaged() && this._play("lost", this.pulse)) this.heard = true;
    this._at(this.heard ? this.t0 + this.s.capMs : this.now() + this.s.recheckMs);
  }

  _cap() {
    this.timer = null;
    if (!this.down) return;
    this._sample();
    if (this.heard && !this.deploy && this._engaged()) this._play("failed", this.failed);
  }
}
