// sidekeys.js: the gestures of a Bluetooth button that does not talk (a Pryme's Left and
// Right keys, any other side button): single, double, triple and more presses, and a hold,
// each set in the button map (buttonmap.js) from the one action list (buttonactions.js).
//
// Left and Right each have independent single, double, triple and hold controls. While an agent
// talks, Left skips back and Right skips forward; holding Right raises the speed by 0.5x per
// step for the rest of that reply (release keeps it, another hold adds another 0.5x), and
// holding Left slows it the same way.
// Skip granularity: by sentence within the reply.
//
// The pure parts are node tested (tests/sidekeys.test.mjs); the app has the same rules in
// ButtonLinkPure.swift (SideGesture, SideSpeed, SideSkip) for a press with the page frozen.

/** One speed step, and how often another clicks in while the key stays held. */
export const SPEED_STEP = 0.5;
export const SPEED_REPEAT_MS = 800;
/** A side key's hold line, and its multi-press window counted from the downs (measured on a Pryme
 *  PTT-MA28 ring): the ring reports a release only on its link's ~390 ms
 *  grid, so a quick tap reads 43, 430 or 821 ms held and a real one second hold 1212 ms or more.
 *  The talk key's 600 ms line (buttonmap.js HOLD_MS) turned an 821 ms tap into a speed step;
 *  1000 sits between the 821 and 1212 steps. A double press there measured 735 ms from the first
 *  release to the second down (past the 450 ms gap) but 777 ms from down to down, while separate
 *  taps were 1123 ms or more down to down (one only 742 ms after its release): the down to down
 *  time tells them apart, so a down within SIDE_DOWN_GAP_MS of the run's last down also counts
 *  (950: between the 780 and 1170 ms grid steps). The release gap (gapMs) still counts too.
 *  The app: ButtonTiming.sideHoldMs, sideDownGapMs (ButtonLinkPure.swift). */
export const SIDE_HOLD_MS = 1000;
export const SIDE_DOWN_GAP_MS = 950;
/** The speeds a hold can reach (the voice's own speed numbers, as the Speed button shows them).
 *  The owner's normal speed is the session's (voiceFor(sid).speed, saved per session on the bridge). */
export const STEP_SPEED_MIN = 0.5;
export const STEP_SPEED_MAX = 3;
/** Skip while a reply speaks: "sentence" (the user's choice) or "message" (the play bar's Previous / Next). */
export const SKIP_BY = "sentence";

export const SPEED_ACTIONS = new Set(["speedUp", "speedDown"]);
/** Actions whose meaning depends on a reply being spoken (Settings marks them "while speaking"). */
export const SPEECH_ACTIONS = new Set(["playPrev", "playNext", "speedUp", "speedDown"]);

const r2 = (v) => Math.round(v * 100) / 100;

/** One step from the speed now: { speed, limit }. limit: it cannot go further (speed unchanged). */
export function stepSpeed(cur, dir) {
  const c = Number.isFinite(Number(cur)) ? Number(cur) : 1;
  if (dir > 0) return c >= STEP_SPEED_MAX - 1e-9 ? { speed: c, limit: true } : { speed: r2(Math.min(STEP_SPEED_MAX, c + SPEED_STEP)), limit: false };
  return c <= STEP_SPEED_MIN + 1e-9 ? { speed: c, limit: true } : { speed: r2(Math.max(STEP_SPEED_MIN, c - SPEED_STEP)), limit: false };
}

/** The sentence a skip goes to: an index in the reply, or null (forward past the last one: the
 *  reply ends as if it finished). index: the sentence now. Back is always the sentence before,
 *  however far into this one; at the first sentence, the first again. */
export function skipTarget(dir, index, count) {
  if (dir > 0) return index + 1 < count ? index + 1 : null;
  return Math.max(0, index - 1);
}

/**
 * A single press of Left or Right while a reply speaks or is paused in place: a sentence back
 * (Left) or on (Right), whatever is saved for the plain press (a press during speech is about that speech,
 * even where an older map had Previous / Next pinned agent). The saved press
 * applies only with nothing speaking. speech: "playing" | "paused" | "none"; role: "left" |
 * "right" | null. The answer is the action to run instead, or null (the saved one runs).
 */
export function speakingPress(role, speech) {
  if (speech !== "playing" && speech !== "paused") return null;
  return role === "left" ? "playPrev" : role === "right" ? "playNext" : null;
}

/** A message back or on (a double tap skips a whole message forward or back): the play bar's Previous / Next, by reply, never by sentence. */
export const MESSAGE_ACTIONS = new Set(["msgPrev", "msgNext"]);
/** Single presses that only move through replies: a double press after one of them may act at
 *  once (it starts from the reply the single press was in). */
const PLAYBACK_SINGLES = new Set(["playPrev", "playNext", "msgPrev", "msgNext"]);

/**
 * The run decides each press at its release, without waiting for more (no
 * delay on the single press): the double press is a message skip (MESSAGE_ACTIONS), nothing is
 * set from three presses up, and the single press moves through the reply (a sentence while a
 * reply speaks, over: speakingPress's answer) or is itself a playback step or Nothing. With an
 * agent switch as the single press and nothing speaking, the run waits as before (a double then
 * never switches agent first). The single press acts at the first release; a second release
 * inside the gap runs the double's action.
 */
export function eagerDouble(b, pressFor, over = null) {
  if (!MESSAGE_ACTIONS.has(countAction(b, 2, pressFor))) return false;
  for (let n = 3; n <= 10; n++) if (countAction(b, n, pressFor)) return false;
  return Boolean(over) || !b?.press || PLAYBACK_SINGLES.has(b.press);
}

/** What n presses of this key do (n >= 2; the single press is b.press), from the button's map. */
export const countAction = (b, n, pressFor) => (n === 1 ? b?.press || null : pressFor(b?.presses, n, "side"));

/** Any count from a double press up does something: then a single press waits out the gap. */
export function waitsForMore(b, pressFor, max = 10) {
  for (let n = 2; n <= max; n++) if (countAction(b, n, pressFor)) return true;
  return false;
}

/**
 * The gesture grammar of one side key, clock-free (times in ms from the caller), the same as the
 * app's SideGesture (ButtonLinkPure.swift):
 *  - a hold: down holdMs. It fires { hold: 0 } then, when repeat is on (a speed action), another
 *    { hold: k } every repeatMs while it stays down. Presses before it in the run end first.
 *  - presses: each short press counts; the run ends gapMs after the last release and downGapMs
 *    after the last press's down, whichever is later ({ presses: n }).
 *    With wait off (no count from 2 up is set) a press is decided at its release, at once, as
 *    the side keys always were. Eager (eagerDouble, set at a run's first down): every release
 *    is decided at once as the count so far ({ presses: 1 }, then { presses: 2 } ...), and the
 *    run's end says nothing more.
 * Events: { presses: n } { hold: k } { holdEnd: steps }.
 */
export class SideGesture {
  constructor({ holdMs = SIDE_HOLD_MS, gapMs = 450, downGapMs = SIDE_DOWN_GAP_MS, repeatMs = SPEED_REPEAT_MS } = {}) {
    this.holdMs = holdMs;
    this.gapMs = gapMs;
    this.downGapMs = downGapMs;
    this.repeatMs = repeatMs;
    this.reset();
  }
  reset() {
    this.downAt = null;
    this.steps = 0; // hold steps fired in this down
    this.repeat = false;
    this.holds = true; // a hold action is set (none: every release is a press, as before)
    this.wait = false;
    this.eager = false;
    this.count = 0;
    this.lastUp = null;
    this.lastDown = null; // the down of the run's last press
  }
  /** When the run of presses ends: gapMs after the last release or downGapMs after its down. */
  get runEnd() {
    if (!(this.count > 0 && this.lastUp != null)) return null;
    return Math.max(this.lastUp + this.gapMs, (this.lastDown ?? -Infinity) + this.downGapMs);
  }
  get deadline() {
    if (this.downAt != null) return !this.holds || (this.steps && !this.repeat) ? null : this.downAt + this.holdMs + this.steps * this.repeatMs;
    return this.runEnd;
  }
  get idle() {
    return this.downAt == null && this.count === 0;
  }
  /** repeat: the hold action steps (speed); wait: counts from 2 up are set; holds: a hold action
   *  is set (without one a long press is a press, as the side keys always were). */
  down(t, { repeat = false, wait = false, holds = true, eager = false } = {}) {
    if (this.downAt != null) return [];
    const out = [];
    if (this.runEnd != null && t >= this.runEnd) out.push(...this._close());
    if (this.count === 0) this.eager = eager; // a run's first down decides
    this.downAt = t;
    this.steps = 0;
    this.repeat = repeat;
    this.holds = holds;
    this.wait = wait || this.count > 0;
    return out;
  }
  up(t) {
    if (this.downAt == null) return [];
    const ms = t - this.downAt;
    this.downAt = null;
    if (this.steps || (this.holds && ms >= this.holdMs)) {
      const out = [];
      if (!this.steps) out.push(...this._holdStep()); // the tick came late
      out.push({ holdEnd: this.steps });
      this.steps = 0;
      return out;
    }
    this.count += 1;
    this.lastUp = t;
    this.lastDown = t - ms;
    if (this.eager) return [{ presses: this.count }];
    return this.wait ? [] : [this._end()];
  }
  tick(t) {
    if (this.downAt != null) {
      const due = this.deadline;
      if (due == null || t < due) return [];
      return this._holdStep();
    }
    if (this.runEnd != null && t >= this.runEnd) return this._close();
    return [];
  }
  _holdStep() {
    const out = [];
    if (this.steps === 0 && this.count > 0) out.push(...this._close());
    out.push({ hold: this.steps });
    this.steps += 1;
    return out;
  }
  /** The run ends: its count (an eager run said each press already: nothing more). */
  _close() {
    const e = this._end();
    return this.eager ? [] : [e];
  }
  _end() {
    const n = this.count;
    this.count = 0;
    this.lastUp = null;
    this.lastDown = null;
    return { presses: n };
  }
}

/**
 * The side keys of the page (awake): one SideGesture per key, its actions run through deps.
 * deps: now(), timer(fn, ms), slots(dev, key) -> {press, hold, presses}, pressFor(presses, n, role),
 * gapMs(), holdMs, downGapMs, act(dev, key, action, { hold, step }) -> what the action answered (may be a
 * promise; "" or false: nothing came of it), sounds (presssound.js, the thud), kind(r) -> "release"
 * | "nothing" (presssound.js resultKind), log(ev, d), speaking(dev, key) -> the action a single
 * press runs instead while a reply speaks (speakingPress), or null.
 */
export function makeSideKeys(deps) {
  const keys = new Map(); // "dev|key" -> { g, gen, dev, key, taken }
  const st = (dev, key) => {
    const k = `${dev}|${key}`;
    let s = keys.get(k);
    if (!s) keys.set(k, (s = { g: new SideGesture({ holdMs: deps.holdMs ?? SIDE_HOLD_MS, gapMs: deps.gapMs?.() ?? 450, downGapMs: deps.downGapMs ?? SIDE_DOWN_GAP_MS }), gen: 0, dev, key, taken: false }));
    if (s.g.idle) s.g.gapMs = deps.gapMs?.() ?? s.g.gapMs;
    return s;
  };
  const kindOf = (r) => (r && typeof r.then === "function" ? r.then((x) => deps.kind(x), () => "nothing") : deps.kind(r));
  function events(s, evs) {
    const out = [];
    for (const ev of evs) {
      const b = deps.slots(s.dev, s.key);
      if (ev.presses != null) {
        const saved = countAction(b, ev.presses, deps.pressFor);
        const over = ev.presses === 1 ? deps.speaking?.(s.dev, s.key) || null : null;
        const a = over || saved;
        deps.log?.("button-side", { key: s.key, presses: ev.presses, action: a || "none", ...(over ? { saved: saved || "none", why: "speaking" } : {}) });
        if (!a) {
          out.push("nothing");
          continue;
        }
        out.push(kindOf(deps.act(s.dev, s.key, a, { hold: false })));
      } else if (ev.hold != null) {
        const a = b.hold || null;
        if (ev.hold === 0) deps.log?.("button-side", { key: s.key, hold: a || "none" });
        if (!a) {
          out.push("nothing");
          continue;
        }
        // A hold of a one-shot action fires once; a speed action steps on while held.
        const k = kindOf(deps.act(s.dev, s.key, a, { hold: true, step: ev.hold }));
        if (ev.hold === 0) s.firstHold = k;
        out.push(k);
      }
    }
    return out;
  }
  // A run that ended between presses (the gap passed): its single thud, when nothing came of it.
  const thudLater = (kinds) => {
    for (const k of kinds) {
      if (k === "nothing") deps.sounds?.nothing?.("side press: nothing");
      else if (k && typeof k.then === "function") k.then((x) => x === "nothing" && deps.sounds?.nothing?.("side press: nothing"));
    }
  };
  function arm(s) {
    const gen = ++s.gen;
    const at = s.g.deadline;
    if (at == null) return;
    deps.timer(() => {
      if (s.gen !== gen) return;
      const down = s.g.downAt != null;
      const kinds = events(s, s.g.tick(Math.max(deps.now(), at)));
      if (!down) thudLater(kinds); // a run ended after its release: heard now
      else for (const k of kinds.slice(0, -1)) thudLater([k]); // presses before a hold; the hold is heard at its release
      arm(s);
    }, Math.max(0, at - deps.now()));
  }
  return {
    /** The key went down (a side key: its hold does not talk). */
    down(dev, key, t) {
      const s = st(dev, key);
      const b = deps.slots(dev, key);
      s.firstHold = undefined;
      const eager = eagerDouble(b, deps.pressFor, deps.speaking?.(dev, key) || null);
      const kinds = events(s, s.g.down(t, { repeat: SPEED_ACTIONS.has(b.hold), wait: waitsForMore(b, deps.pressFor), holds: Boolean(b.hold), eager }));
      thudLater(kinds);
      arm(s);
    },
    /** The key went up: the release sound's outcome ("release", "nothing", or a promise of one). */
    up(dev, key, t) {
      const s = keys.get(`${dev}|${key}`);
      if (!s) return "nothing";
      const held = s.g.steps > 0;
      const kinds = events(s, s.g.up(t));
      arm(s);
      // A hold: heard as whether its first step was taken (no reply to speed up: the thud).
      if (held || s.firstHold !== undefined) return s.firstHold ?? "nothing";
      if (kinds.length) return kinds.find((x) => x !== "nothing") ?? "nothing";
      if (s.g.count > 0) return "release"; // counted toward a run: its own thud comes at the run's end
      return "nothing";
    },
    /** Is this key down now (its gesture)? */
    isDown: (dev, key) => keys.get(`${dev}|${key}`)?.g.downAt != null,
    /** This key's press is not its own (a chord of two keys took it): forgotten, nothing runs. */
    cancel(dev, key) {
      const s = keys.get(`${dev}|${key}`);
      if (s) (s.gen++, s.g.reset());
    },
    /** The link dropped: every run is forgotten (a hold's steps stay). */
    reset() {
      for (const s of keys.values()) (s.gen++, s.g.reset());
    },
  };
}
