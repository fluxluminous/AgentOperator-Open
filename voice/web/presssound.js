// presssound.js: a remote button's press and release, heard (2026-11-12).
//
// Every press of a remote button (a Bluetooth button through the app, buttonmap.js; an HTTP press
// from a Flic, remotebutton.js) sounds at once:
//   down     "press": a bright high tap (cues.js buttonPress, 45 ms)
//   up       "release": the same tap a fifth lower (buttonRelease, 45 ms), when the release was
//            taken (a talk sent, an action run, a press counted toward a multi-press)
//            "nothing": a soft dull thud gliding down (buttonNothing, 100 ms, 8 dB softer), when
//            nothing came of it (a quick press that does nothing, an action with nothing to act
//            on, a refused press)
//   later    "nothing" again when a press taken at release came to nothing after all: a held talk
//            dropped as silence, or a single press of a multi-press button (the run ended at one)
//   held     "nothing" again every 1.2 s while a talk that failed is still held (DeadHoldRepeat)
// The sounds are cues, not speech: they play on the page's cue players (cues.js tap(), the native
// player in the app, mixed, through the current output), never ask the speech owner for the floor
// and never cut a reply; under the speech detector's shortest utterance (400 ms), and the voice
// processing keeps them out of the recording. Settings: pressSounds (on by default; the bridge's
// settings, so agents can switch it).
//
// Pure apart from the play and clock functions it is given; node tested (tests/presssound.test.mjs).

export const SOUNDS = { press: "btn_press", release: "btn_release", nothing: "btn_nothing" };
export const RESULT_WAIT_MS = 80; // an action's answer decides the release sound; never longer than this
export const AFTER_PRESS_MS = 15; // a release never starts over its own press: this long after it ends

/** An action's answer as a release sound: "nothing" when nothing came of it, else "release".
 *  Nothing: false, "", and the remote button's "none", "nothing", "unknown", "unsupported",
 *  "error". Anything else (undefined included: most actions answer nothing and did act).
 *  "end": the action answered with Lightning round's end sound itself (ROUND_END, roundend.js):
 *  the release adds no sound of its own. */
export const ROUND_END = "round-end";
export function resultKind(r) {
  if (r === ROUND_END) return "end";
  if (r === false || r === "" || r === null) return "nothing";
  if (typeof r === "string" && ["none", "nothing", "unknown", "unsupported", "error", "cannot"].includes(r)) return "nothing";
  return "release";
}

/** Several answers (one release can run a talk end and an action): taken if any one was; else
 *  the round's end sound if one answered with it; else nothing. */
export function anyTaken(kinds) {
  return kinds.some((k) => k === "release") ? "release" : kinds.some((k) => k === "end") ? "end" : "nothing";
}

export class PressSounds {
  /** play(name) -> length in ms; enabled() -> bool; now() ms; timer(fn, ms). */
  constructor({ play, enabled = () => true, now = () => Date.now(), timer = (fn, ms) => setTimeout(fn, ms), log = () => {} } = {}) {
    this.play = play;
    this.enabled = enabled;
    this.now = now;
    this.timer = timer;
    this.log = log;
    this.pressEnds = new Map(); // key -> when its press sound ends (ms)
  }

  _on() {
    try {
      return Boolean(this.enabled());
    } catch {
      return true;
    }
  }

  _sound(kind) {
    try {
      return Number(this.play(SOUNDS[kind])) || 0;
    } catch {
      return 0;
    }
  }

  /** The button went down: the press sound, now. */
  down(key = "") {
    if (!this._on()) return;
    const ms = this._sound("press");
    this.pressEnds.set(key, this.now() + ms);
  }

  /** The button went up. outcome: "release" | "nothing", or a promise of one (an action's
   *  answer, waited for at most RESULT_WAIT_MS; late, the release counts as taken). The sound
   *  starts at once, or just after its own press sound when the press was quicker than it. */
  up(key = "", outcome = "release") {
    if (!this._on()) return Promise.resolve(null);
    const pressEnd = this.pressEnds.get(key) ?? 0;
    this.pressEnds.delete(key);
    const sound = (kind) => {
      if (kind === "end") return kind; // the action played the round's end sound itself
      const wait = Math.max(0, pressEnd + AFTER_PRESS_MS - this.now());
      if (wait > 0) this.timer(() => this._sound(kind), wait);
      else this._sound(kind);
      return kind;
    };
    const as = (k) => (k === "nothing" || k === "end" ? k : "release");
    if (!outcome || typeof outcome.then !== "function") return Promise.resolve(sound(as(outcome)));
    return new Promise((resolve) => {
      let done = false;
      const settle = (kind) => {
        if (done) return;
        done = true;
        resolve(sound(kind));
      };
      this.timer(() => settle("release"), RESULT_WAIT_MS);
      outcome.then((k) => settle(as(k)), () => settle("nothing"));
    });
  }

  /** Something taken at release came to nothing after all: the soft thud. */
  nothing(why = "") {
    if (!this._on()) return;
    this._sound("nothing");
    if (why) this.log("press-sound", { nothing: why });
  }
}

// A button's talk that failed while the button is still held (the open app's side of the lock
// screen's DeadPressRepeat, ButtonLinkPure.swift; the owner, 2026-12-01, asked whether the open app
// should repeat it as the lock screen does: "Yeah, that sounds good"). The press's own fail sound
// (the "nothing" thud) plays again every DEAD_REPEAT_EVERY_MS while the talk key stays down. It
// stops at the release, the moment the press recovers (a recording runs after all), and at the
// cap (a lost release never thuds on). The same cadence and cap as the lock screen.
export const DEAD_REPEAT_EVERY_MS = 1200;
export const DEAD_REPEAT_CAP_MS = 60_000;

export class DeadHoldRepeat {
  constructor() {
    this.since = null;
    this.count = 0; // sounds played again (the first one is the failure's own)
  }

  get on() {
    return this.since != null;
  }

  /** The failure's own sound just played. false: already repeating. */
  start(t) {
    if (this.since != null) return false;
    this.since = t;
    this.count = 0;
    return true;
  }

  /** The timer, every DEAD_REPEAT_EVERY_MS. held: the talk key is still down; recording: the
   *  press recovered. { play: true } or { stop: why }. */
  tick(t, { held = false, recording = false } = {}) {
    if (this.since == null) return { stop: "off" };
    if (!held) return { stop: "released" };
    if (recording) return { stop: "recording" };
    if (t - this.since >= DEAD_REPEAT_CAP_MS) return { stop: "cap" };
    this.count++;
    return { play: true };
  }

  /** Over: how many sounds played again and for how long; null when it was not on. */
  stop(t) {
    if (this.since == null) return null;
    const r = { count: this.count, ms: Math.round(t - this.since) };
    this.since = null;
    this.count = 0;
    return r;
  }
}
