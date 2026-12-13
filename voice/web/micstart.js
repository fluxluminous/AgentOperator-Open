// micstart.js: the one owner of bringing the microphone detector up (pure logic, no DOM).
//
// 2026-11-09: a tap during the 7 to 16 s warm-up after a page load used to start a
// second detector next to the warm one; the first one's "stale start" cleanup then
// destroyed the second, and the mic never came on. The rules now:
//  - StartGate: one start in flight. Callers join it. cancel() (a pipeline reset) makes
//    it stale; a caller of a stale start follows the next start instead of failing, and
//    the next start waits (up to settleMs) for the stale one to unwind first.
//  - SharedBuild: the slow part (library, wasm, model) is built once and is never thrown
//    away because a start went stale; whoever asks next gets the same build.
//  - pressKind: a press shorter than holdMinMs with no swipe is a tap, even if the hold
//    timer fired, so a slow tap never runs the hold path.
//  - recoveryVerdict: an automatic mic recovery counts only when the mic is on and audio
//    frames are arriving.
//  - RebuildFunnel (2026-11-10): the only way the page asks the iPhone app to rebuild its
//    native engine. One rebuild in flight (others join it), a minimum spacing, and never
//    while a start is still running (a Bluetooth headset start took 4.2 s: slow, not
//    hung) or while raw frames say the engine is alive.
//  - micReasonText: a stored mic failure reason in plain words (the line under the button).
//  - reloadHold: why a reload into a new build must wait (recording, a reply playing,
//    listening with speech in the last minute), or null when it may go.

export class StaleStart extends Error {
  constructor() {
    super("stale start");
    this.stale = true;
  }
}

export const isStale = (err) => Boolean(err?.stale);

const sleepDefault = (ms) => new Promise((r) => setTimeout(r, ms));

export class StartGate {
  constructor({ settleMs = 3000, sleep = sleepDefault } = {}) {
    this.gen = 0;
    this.inflight = null; // the current start's promise (what callers get)
    this.settling = null; // a cancelled start still unwinding
    this.settleMs = settleMs;
    this.sleep = sleep;
  }

  /** The start in flight, or null. */
  get starting() {
    return this.inflight;
  }

  /** Run fn(token) as the one start, or join the one in flight. token.stale() says whether
   * cancel() ran since; fn should check it after each slow step and throw new StaleStart(). */
  run(fn) {
    if (this.inflight) return this.inflight;
    const gen = this.gen;
    const prev = this.settling;
    const token = { gen, stale: () => gen !== this.gen };
    const inner = (async () => {
      if (prev) await Promise.race([prev, this.sleep(this.settleMs)]);
      if (token.stale()) throw new StaleStart();
      return fn(token);
    })();
    const outer = inner.catch((err) => {
      // Stale: follow the start that replaced it, so a caller never sees "stale start"
      // just because a reset happened while it waited.
      if (isStale(err) && this.inflight && this.inflight !== outer) return this.inflight;
      throw err;
    });
    this.inflight = outer;
    const clear = () => {
      if (this.inflight === outer) this.inflight = null;
      if (this.settling === settled) this.settling = null;
    };
    const settled = inner.then(clear, clear);
    this._settled = settled;
    return outer;
  }

  /** Invalidate the start in flight (a reset). The next run() waits for it to unwind. */
  cancel() {
    this.gen++;
    if (this.inflight) {
      this.settling = this._settled;
      this.inflight = null;
    }
  }
}

/** One build shared by every start; a cancelled start never discards it. */
export class SharedBuild {
  constructor(make, { now = () => Date.now() } = {}) {
    this.make = make;
    this.now = now;
    this.p = null;
    this.t0 = 0;
  }

  get() {
    if (!this.p) {
      const p = Promise.resolve().then(() => this.make());
      this.p = p;
      this.t0 = this.now();
      p.catch(() => {}).finally(() => {
        if (this.p === p) this.p = null;
      });
    }
    return this.p;
  }

  get pending() {
    return Boolean(this.p);
  }

  /** Forget a build that has hung longer than ms, so the next get() makes a fresh one. */
  dropIfOlder(ms) {
    if (this.p && this.now() - this.t0 > ms) {
      this.p = null;
      return true;
    }
    return false;
  }
}

/** What a mic button release means. dur: ms pressed. */
export function pressKind({ dur, gesture = null, continued = false, holdMinMs = 500, tapMs = 250 }) {
  if (gesture) return "hold";
  if (dur < tapMs) return "tap";
  // A slow tap (the 250 ms hold timer fired) is still a tap, unless it continues an
  // utterance already in progress (then it is a hold that keeps those words).
  if (!continued && dur < holdMinMs) return "tap";
  return "hold";
}

// The mic's double tap was hands-free (2026-11-11 to 2026-11-19). Since then a run of taps is
// the Bluetooth talk key's press count (app.js micTap). DOUBLE_TAP_MS is only how long a Mic off
// keeps the mic after a tap (releaseMicWhenOff).
export const DOUBLE_TAP_MS = 350;

// Hold gestures (the owner's map, 2026-11-11, swapped later that day): release sends; down puts the
// words in the text field; up cancels; left or right sends "confirm only". Measured from where
// the finger went down, so sliding back un-arms. The larger axis decides (a diagonal is never
// two gestures), and sideways needs a longer, clearly sideways travel: a thumb drifts sideways
// during a long hold, and that drift must not turn a normal send into a silent one.
export const SWIPE_Y_PX = 60; // up and down (unchanged for down, which he uses constantly)
export const SWIPE_X_PX = 80; // left and right
/** dx, dy from the press point (px, screen axes) -> "up" | "down" | "side" | null. */
export function swipeGesture(dx, dy, { y = SWIPE_Y_PX, x = SWIPE_X_PX } = {}) {
  const ax = Math.abs(dx || 0);
  const ay = Math.abs(dy || 0);
  if (ay >= ax) return dy <= -y ? "up" : dy >= y ? "down" : null;
  return ax >= x && ax >= 1.5 * ay ? "side" : null;
}

/** After an automatic mic recovery attempt: "wait" (still in progress, or audio not yet
 * expected), "recovered", "off" (he no longer wants the mic), or "failed" with a reason. */
export function recoveryVerdict({ busy, wants, micOn, frameAgoMs, sinceAttemptMs, graceMs = 3000 }) {
  if (busy) return { verdict: "wait" };
  if (!wants) return { verdict: "off" };
  if (micOn && frameAgoMs < 1500) return { verdict: "recovered" };
  if (sinceAttemptMs < graceMs) return { verdict: "wait" };
  return { verdict: "failed", reason: micOn ? "no audio frames" : "mic not on" };
}

/**
 * The one gate for native engine rebuilds (page side). Every caller (the frame watchdog,
 * a tap, a resume, a playback kick) asks request(why, facts, action); the action runs only
 * when the engine is proven dead and no other rebuild ran within spacingMs.
 * facts: starting (a capture start or a native op still running), alive (true/false when
 * known, e.g. from the shell's status), frameAgoMs (raw native frames), soundAgoMs (raw
 * frames that were not all zero, or something of ours playing).
 * Verdicts: "rebuild" (the action runs), "join" (one is in flight; its promise is
 * returned), "starting", "alive", "spaced" (declined; the caller retries later).
 */
export class RebuildFunnel {
  constructor({ now = () => performance.now(), spacingMs = 15000, deadMs = 10000, deafMs = 10000 } = {}) {
    this.now = now;
    this.spacingMs = spacingMs;
    this.deadMs = deadMs; // no raw frames this long: dead
    this.deafMs = deafMs; // frames, but all zero this long with nothing of ours playing: deaf
    this.inflight = null;
    this.lastAt = 0;
    this.count = 0;
  }

  /** force (2026-12-06, micwait.js): the page has shown "Starting..." or "Mic paused..." for
   * MIC_STUCK_MS while every request was declined; "alive" and "spaced" no longer decline
   * it (a start in flight still does, bounded by its own timeout). */
  decide({ starting = false, alive = null, frameAgoMs = Infinity, soundAgoMs = 0, force = false } = {}) {
    if (this.inflight) return "join";
    if (starting) return "starting";
    if (force) return "rebuild";
    const ok = alive != null ? alive : frameAgoMs < this.deadMs && soundAgoMs < this.deafMs;
    if (ok) return "alive";
    if (this.lastAt && this.now() - this.lastAt < this.spacingMs) return "spaced";
    return "rebuild";
  }

  /** A rebuild happened elsewhere (the shell rebuilt by itself): count it for the spacing. */
  noteRebuild() {
    this.lastAt = this.now();
  }

  /** Resolves { verdict, result }; rejects only when this request's own action failed. */
  async request(facts, action) {
    const verdict = this.decide(facts);
    if (verdict === "join") return { verdict, result: await this.inflight.catch(() => null) };
    if (verdict !== "rebuild") return { verdict, result: null };
    this.lastAt = this.now();
    this.count++;
    const p = Promise.resolve().then(action);
    this.inflight = p;
    try {
      return { verdict, result: await p };
    } finally {
      if (this.inflight === p) this.inflight = null;
      this.lastAt = this.now(); // spacing counts from the end of a slow rebuild too
    }
  }
}

/** Why a reload into a new build must wait, or null when it may go now. A reload while
 * the mic is wanted cost 12 of 77 visible mic failures (2026-11-10). waitedMs: how long
 * this reload has waited; after speechCapMs, speech alone (a TV in standby) no longer holds it. */
export function reloadHold({ recording = false, playing = false, busy = false, listening = false, speechAgoMs = Infinity, waitedMs = 0 } = {}, { speechWindowMs = 60000, speechCapMs = 20 * 60000 } = {}) {
  if (recording) return "recording";
  if (playing) return "playing";
  if (busy) return "busy";
  if (listening && speechAgoMs < speechWindowMs && waitedMs < speechCapMs) return "speech";
  return null;
}

/** A stored mic failure reason (an error message) in plain words, one short sentence. */
export function micReasonText(reason) {
  const s = String(reason || "").trim();
  if (!s) return "";
  if (/denied|NotAllowed|permission/i.test(s)) return "Microphone permission is off.";
  if (/background/i.test(s)) return "The app was in the background.";
  if (/timed out|timeout/i.test(s)) return "The microphone took too long to start.";
  if (/not responding|hung/i.test(s)) return "The phone's audio system is busy.";
  if (/no microphone input|no input/i.test(s)) return "No microphone input is available.";
  if (/interrupt/i.test(s)) return "Another app or a call has the audio.";
  if (/no audio frames/i.test(s)) return "The microphone is on but sends no sound.";
  if (/mic not on/i.test(s)) return "The microphone did not turn on.";
  if (/did not come back/i.test(s)) return "It did not come back after several tries.";
  if (/wasm|backend|module script|VAD library/i.test(s)) return "The speech detector did not load.";
  const first = s.replace(/^[A-Za-z]*Error:\s*/, "").split(/[.\n]/)[0].trim().slice(0, 80);
  return first ? first[0].toUpperCase() + first.slice(1) + "." : "";
}

// Two-finger tap on the mic button: hands-free on, and the same again off (the owner, 2026-11-19:
// "something like a two-finger tap on the screen button" ... "Enable hands free"). Both fingers
// land within TWO_FINGER_MS of each other, at least one on the button and the other on it or
// within TWO_FINGER_NEAR_PX of it (two thumbs on a phone), and both lift within
// TWO_FINGER_MAX_MS of the first touch. It is never read as a tap, a press count or a hold: the
// second finger lands before the first could become a hold (TAP_MS, 250 ms), and from then on
// the pair is only this gesture. Held longer: nothing.
export const TWO_FINGER_MS = 200;
export const TWO_FINGER_NEAR_PX = 56;
export const TWO_FINGER_MAX_MS = 700;

/** Is a point on the button (dist 0) or near it? rect: {left, top, right, bottom}. */
export function nearRect(rect, x, y, px = TWO_FINGER_NEAR_PX) {
  if (!rect) return "far";
  const dx = Math.max(rect.left - x, 0, x - rect.right);
  const dy = Math.max(rect.top - y, 0, y - rect.bottom);
  if (!dx && !dy) return "on";
  return Math.hypot(dx, dy) <= px ? "near" : "far";
}

/** The two-finger tap, pure. down(id, t, where) where = "on" | "near" | "far" (nearRect):
 *  -> "two" (the gesture starts: whatever the first finger began is called off), "one" (a
 *  finger on the button, for now an ordinary press), "more" (another finger of the gesture),
 *  null (not ours). up(id, t) / cancel(id) -> "tap" (both lifted in time: toggle hands-free),
 *  "held" (too long: nothing), null (not the end of the gesture). */
export class TwoFingerTap {
  constructor({ windowMs = TWO_FINGER_MS, maxMs = TWO_FINGER_MAX_MS } = {}) {
    this.windowMs = windowMs;
    this.maxMs = maxMs;
    this.downs = new Map(); // id -> { t, where }
    this.active = null; // { at, ids: Set }
  }
  down(id, t, where) {
    if (this.active) {
      if (where === "far") return null;
      this.active.ids.add(id);
      return "more";
    }
    if (where === "far") return null;
    for (const [oid, o] of this.downs) {
      if (oid === id || Math.abs(t - o.t) > this.windowMs) continue;
      if (where !== "on" && o.where !== "on") continue;
      this.active = { at: Math.min(t, o.t), ids: new Set([id, oid]) };
      this.downs.clear();
      return "two";
    }
    this.downs.set(id, { t, where });
    return where === "on" ? "one" : null;
  }
  up(id, t) {
    this.downs.delete(id);
    const a = this.active;
    if (!a || !a.ids.has(id)) return null;
    a.ids.delete(id);
    if (a.ids.size) return null;
    this.active = null;
    return t - a.at <= this.maxMs ? "tap" : "held";
  }
  cancel(id) {
    this.downs.delete(id);
    const a = this.active;
    if (!a || !a.ids.has(id)) return null;
    a.ids.delete(id);
    if (a.ids.size) return null;
    this.active = null;
    return "held";
  }
  /** A finger of the gesture is down now. */
  get busy() {
    return Boolean(this.active);
  }
}

// Right-click on the mic button: the mouse's two-finger tap (the owner, 2026-12-03: [the owner's words, omitted]
// ). A mouse's
// second button, a trackpad's two-finger click and ctrl-click on a Mac all raise contextmenu.
// Only a mouse or trackpad acts: a touch long-press raises contextmenu too and stays nothing.

/** A pointerdown that is no press of the button: another button than the first, or ctrl-click
 *  with a mouse on a Mac (a right-click there, followed by contextmenu). */
export function secondaryPress({ pointerType = "", button = 0, ctrlKey = false, mac = false } = {}) {
  if (button > 0) return true;
  return Boolean(mac && ctrlKey && pointerType === "mouse");
}

/** What a contextmenu on the mic button does. pointerType: the event's own (Chrome sends a
 *  PointerEvent); WebKit sends a MouseEvent without one, so lastPointerType (the last
 *  pointerdown's) decides. busy: a hold or a two-finger tap is under way (left alone).
 *  -> "leave" | "enter" | "pick" (no session: "Pick a session first.") | null (nothing). */
export function rightClickAction({ pointerType = "", lastPointerType = "", busy = false, mode = "", activeId = null } = {}) {
  if ((pointerType || lastPointerType) !== "mouse") return null;
  if (busy) return null;
  if (mode === "handsfree") return "leave";
  return activeId ? "enter" : "pick";
}
