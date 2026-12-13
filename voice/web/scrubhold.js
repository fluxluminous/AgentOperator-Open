// scrubhold.js: the sentence scrub on the transcript as hold, buzz, slide. Pure, no DOM; the
// timers and the haptics are handed in.
//
// The owner, 2026-12-10 about 3:40 PM, asked whether the skip should need a clearly longer swipe:
// [the owner's words, omitted]
//
//
// 
//
// Before this a sideways drift of 10 px started a scrub at once and paused playback: at 11:16 AM
// a resting finger drifting 26 px did it by accident (scrubend.js). Now:
//   1. A press held still (within ARM_SLOP_PX) for the hold arms the scrub: one tick (the "arm"
//      haptic) and the label "This sentence". Playback is not touched yet. At the default hold
//      any move past the slop before that (sideways, a swipe, a scroll) ends it: nothing happens
//      to playback, and a vertical move is his ordinary scroll.
//   2. Armed, each STEP_PX sideways is one sentence (left back, right ahead), with STEP_HYST_PX of
//      give so a finger resting on a step's edge does not tick back and forth. The first step
//      pauses playback ("begin"); each step to another sentence ticks ("step"), and a step into
//      another bubble of the reply ticks a little stronger ("edge").
//   3. Lifting ends it ("up"): playback goes to the chosen sentence, or, never moved, stays as it
//      was. A lift iOS drops ("lost", LOST_MS after no finger is left), a new press while one is
//      open ("stale") and the system taking the touch for text selection ("select") never move
//      playback (scrubend.js scrubRelease). An armed press that then moves mostly up or down is
//      his scroll after all ("scroll"): it ends untouched and the page scrolls.
//
// The owner, 2026-12-10 about 4:00 PM: [the owner's words, omitted]
//
// The hold is the device setting scrubHoldMs (0 to 600 ms in
// steps of 50, default ARM_MS). Below ARM_MS a quick swipe also scrubs, but only a clear one:
// mostly sideways (at least twice as far across as up or down) and at least swipeNeedPx: SWIPE_PX
// (48 px) when the finger did not rest at all, less the longer it rested before it moved, down to
// 2 x ARM_SLOP_PX at the full hold (then the hold arms it anyway). At 0 there is no hold at all:
// only a clear swipe. The 11:16 AM drift (26 px left, 22 px down) is never one. The swipe itself
// is the first sentence: it arms and steps at once, with the arm tick and the step tick.

export const ARM_MS = 250; // his "quarter of a second": the default hold (setting scrubHoldMs)
export const HOLD_MIN_MS = 0;
export const HOLD_MAX_MS = 600;
export const HOLD_STEP_MS = 50;
export const ARM_SLOP_PX = 10; // a resting finger's drift; past it before arming it is a scroll or a swipe
export const STEP_PX = 40; // one sentence per 40 px once armed: the first step at a full 40 px
export const STEP_HYST_PX = 6; // past a step's edge by this much before it changes (no jitter ticks)
export const SWIPE_PX = 48; // a quick swipe without any rest must cross this far to scrub (hold below ARM_MS)

/** The setting scrubHoldMs as a hold: a whole step of 50 ms between 0 and 600; anything else the default. */
export function clampHoldMs(v) {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  if (!Number.isFinite(n)) return ARM_MS;
  return Math.min(HOLD_MAX_MS, Math.max(HOLD_MIN_MS, Math.round(n / HOLD_STEP_MS) * HOLD_STEP_MS));
}

/** How far a quick swipe must go to scrub, for a hold setting holdMs and a finger that rested
 * restedMs before it moved. Infinity: no swipe scrubs (the hold is ARM_MS or longer, his first
 * ruling: [the owner's words, omitted]). */
export function swipeNeedPx(holdMs, restedMs = 0, slopPx = ARM_SLOP_PX) {
  if (holdMs >= ARM_MS) return Infinity;
  if (holdMs <= 0) return SWIPE_PX;
  const f = Math.min(1, Math.max(0, restedMs / holdMs));
  return Math.round(SWIPE_PX - (SWIPE_PX - 2 * slopPx) * f);
}

/** Whole steps for a sideways distance dx, starting from the current steps cur: a step changes
 * only once the finger is STEP_HYST_PX past its edge. The first step comes at a full stepPx. */
export function stepsFor(dx, cur = 0, stepPx = STEP_PX, hyst = STEP_HYST_PX) {
  const whole = (d) => Math.sign(d) * Math.floor(Math.abs(d) / stepPx) || 0;
  const raw = whole(dx);
  if (raw === cur) return cur;
  // Toward a larger step: it must be passed by hyst; back toward a smaller one likewise.
  if (raw > cur) return Math.max(cur, whole(dx - hyst));
  return Math.min(cur, whole(dx + hyst));
}

/**
 * The scrub's gesture. opts:
 *   timers    {setTimeout, clearTimeout}; now() the time in ms
 *   holdMs    the hold before it arms (a number, or a function read at each press; clampHoldMs)
 *   context() where playback is: {list: [{el, ...}], index} or null (nothing to scrub: no arm)
 *   haptic(kind) "arm" | "step" | "edge" | "end"; a missing haptic is fine (silent)
 *   onArm(g)  armed: show the label (g.how "hold" or "swipe")
 *   onBegin(g) the first step: pause playback; may return a fresh context (playback moved on
 *             while he held), which then is the scrub's
 *   onStep(g, target) the sentence index now chosen (g.steps set)
 *   onEnd(g, how) "up" | "cancel" | "lost" | "stale" | "select" | "scroll"; only for an armed scrub
 *   lostMs    how long after the last finger left before an open scrub counts as lost
 * g: {id, phase: "pending"|"armed", how, ctx, steps, begun, moved, hold}
 */
export function createScrubHold({ timers = globalThis, now = () => Date.now(), holdMs = ARM_MS, context, haptic = () => {},
  onArm, onBegin, onStep, onEnd, lostMs = 300, slopPx = ARM_SLOP_PX, stepPx = STEP_PX, hystPx = STEP_HYST_PX } = {}) {
  let g = null;
  const buzz = (kind) => {
    try {
      haptic(kind);
    } catch {}
  };
  const clearTimer = () => {
    if (g?.timer) timers.clearTimeout(g.timer);
    if (g) g.timer = null;
  };
  const drop = () => {
    clearTimer();
    g = null;
  };
  function finish(how) {
    const done = g;
    drop();
    if (!done || done.phase !== "armed") return null;
    buzz("end");
    onEnd?.(done, how);
    return done;
  }
  function arm(how) {
    if (!g || g.phase !== "pending") return false;
    clearTimer();
    const ctx = context?.();
    if (!ctx || !ctx.list?.length) {
      g = null;
      return false;
    }
    g.phase = "armed";
    g.how = how;
    g.ctx = ctx;
    g.ox = g.lx; // steps count from where the finger was when it armed
    buzz("arm");
    onArm?.(g);
    return true;
  }
  function step(dx) {
    const want = stepsFor(dx, g.steps, stepPx, hystPx);
    if (want === g.steps) return;
    if (!g.begun) {
      g.begun = true;
      const fresh = onBegin?.(g);
      if (fresh?.list?.length) g.ctx = fresh;
    }
    const c = g.ctx;
    const last = c.list.length - 1;
    const target = Math.max(0, Math.min(last, c.index + want));
    const steps = target - c.index;
    if (steps === g.steps) return; // at the reply's first or last sentence: no tick
    const from = c.list[c.index + g.steps];
    g.steps = steps;
    buzz(from && c.list[target] && from.el !== c.list[target].el ? "edge" : "step");
    onStep?.(g, target);
  }
  return {
    get gesture() {
      return g;
    },
    get armed() {
      return g?.phase === "armed";
    },
    /** A finger (or the mouse) goes down. primary false: a second finger, never a scrub. */
    down(id, x, y, primary = true) {
      if (g?.phase === "armed") finish("stale"); // an old scrub still open (its lift never came)
      else drop();
      if (!primary) return;
      const hold = clampHoldMs(typeof holdMs === "function" ? holdMs() : holdMs);
      g = { id, x, y, lx: x, ly: y, ox: x, t0: now(), hold, phase: "pending", how: null, ctx: null, steps: 0, begun: false, moved: false, timer: null };
      if (hold > 0) g.timer = timers.setTimeout(() => arm("hold"), hold); // 0: no hold, only a clear swipe
    },
    /** Returns "scroll" when the press turned out to be his scroll or an unclear swipe (never a
     * scrub, playback untouched), else nothing. */
    move(id, x, y) {
      if (!g || id !== g.id) return;
      g.lx = x;
      g.ly = y;
      if (g.phase === "pending") {
        const dx = x - g.x;
        const dy = y - g.y;
        if (Math.hypot(dx, dy) <= slopPx) return;
        clearTimer(); // it left the slop: no hold arms it any more
        if (g.rested == null) g.rested = now() - g.t0;
        const need = swipeNeedPx(g.hold, g.rested, slopPx);
        if (need === Infinity || Math.abs(dy) * 2 > Math.abs(dx)) {
          drop();
          return "scroll";
        }
        if (Math.abs(dx) < need) return; // sideways so far, not yet clear: wait
        if (!arm("swipe")) return "scroll";
        g.ox = x - Math.sign(dx) * (stepPx + hystPx); // the swipe is the first sentence
        g.moved = true;
        step(x - g.ox);
        return;
      }
      const dx = x - g.ox;
      if (!g.moved && Math.hypot(dx, y - g.y) > slopPx) {
        g.moved = true;
        // Held, then mostly up or down: his scroll after all; nothing was touched.
        if (!g.begun && Math.abs(y - g.y) > Math.abs(dx)) {
          finish("scroll");
          return "scroll";
        }
      }
      step(dx);
    },
    /** This move must not scroll the page: an armed scrub, unless it has not moved and goes
     * mostly up or down; or a press that may yet be a clear swipe, while it goes mostly sideways. */
    holdsPage() {
      if (!g) return false;
      const dx = Math.abs(g.lx - g.x);
      const dy = Math.abs(g.ly - g.y);
      if (g.phase === "armed") return g.begun || g.moved || dx >= dy;
      return swipeNeedPx(g.hold, 0, slopPx) !== Infinity && dx > dy;
    },
    up(id, how = "up") {
      if (!g || (id != null && id !== g.id)) return null;
      return finish(how);
    },
    /** The system started a text selection under this finger: armed but never moved, the scrub
     * gives way (returns "yield"); once he moved, the selection is refused (returns "refuse"). */
    selecting() {
      if (!g) return null;
      if (g.phase === "pending") {
        drop();
        return "yield";
      }
      if (g.moved || g.begun) return "refuse";
      finish("select");
      return "yield";
    },
    /** No finger left on the glass (touchend/touchcancel with no touches): a pending press ends
     * now; an open scrub ends as lost unless its pointerup comes within lostMs. */
    gone() {
      if (!g) return;
      if (g.phase === "pending") return void drop();
      const was = g;
      timers.setTimeout(() => g === was && finish("lost"), lostMs);
    },
  };
}

/** The scrub's ticks on whatever the device has. H: the iPhone app's Capacitor Haptics plugin
 * (HapticsPlugin is in the installed shell, build 2612051916: its generated capacitor.config.json
 * packageClassList), else vibrate (a browser's navigator.vibrate; none on iOS), else nothing (the
 * Mac app, desktop browsers): the gesture works the same.
 *
 * The owner, 2026-12-10, after trying the first version on his phone: [the owner's words, omitted]

 Then: [the owner's words, omitted]

 The first version ticked each step with selectionChanged (UISelectionFeedbackGenerator,
 * a picker's click) and the reply edge with a light impact. Now the strength is the device setting
 * scrubBuzz (light, medium, strong; default strong). Strong: each sentence one HEAVY impact (the
 * strongest single tap the plugin has; one per sentence in both directions), a step into another
 * bubble of the reply a double HEAVY tap, the arm the ERROR notification (iOS's strongest built-in
 * pattern, three taps, unlike any step). Haptics.vibrate is not used: on iOS it makes a new Core
 * Haptics engine per call (kept alive by its own reset handler) and falls back to the system's long
 * vibration, too slow and too long for a tick per sentence.
 * Returns {via: "plugin" | "vibrate" | "none", call}: call is the plugin's first promise, for the log. */
export const SCRUB_BUZZ_LEVELS = ["light", "medium", "strong"];
export const SCRUB_BUZZ_DEFAULT = "strong";
const IMPACT = (style) => ["impact", { style }];
const NOTE = (type) => ["notification", { type }];
export const SCRUB_TICKS = {
  // each: taps [method, opts] played DOUBLE_MS apart, ms for a browser's vibrate
  strong: {
    arm: { taps: [NOTE("ERROR")], ms: 40 },
    step: { taps: [IMPACT("HEAVY")], ms: 25 },
    edge: { taps: [IMPACT("HEAVY"), IMPACT("HEAVY")], ms: [25, 60, 25] },
  },
  medium: {
    arm: { taps: [NOTE("SUCCESS")], ms: 30 },
    step: { taps: [IMPACT("MEDIUM")], ms: 15 },
    edge: { taps: [IMPACT("HEAVY")], ms: 25 },
  },
  light: {
    arm: { taps: [IMPACT("MEDIUM")], ms: 20 },
    step: { taps: [IMPACT("LIGHT")], ms: 8 },
    edge: { taps: [IMPACT("MEDIUM")], ms: 15 },
  },
};
export const DOUBLE_MS = 90; // the gap of a double tap: two taps felt apart, before the next sentence

/** The setting scrubBuzz as a level; anything else the default (strong). */
export function scrubBuzzLevel(v) {
  return SCRUB_BUZZ_LEVELS.includes(v) ? v : SCRUB_BUZZ_DEFAULT;
}

export function scrubHaptic(kind, H, vibrate, level = SCRUB_BUZZ_DEFAULT, later = (fn, ms) => setTimeout(fn, ms)) {
  const tick = SCRUB_TICKS[scrubBuzzLevel(level)][kind];
  if (!tick) return { via: "none" }; // "end": nothing to feel
  if (H && tick.taps.every(([m]) => typeof H[m] === "function")) {
    const [first, ...rest] = tick.taps;
    const call = H[first[0]](first[1]);
    rest.forEach(([m, o], i) => later(() => {
      try {
        H[m](o);
      } catch {}
    }, DOUBLE_MS * (i + 1)));
    return { via: "plugin", call };
  }
  if (vibrate) {
    vibrate(tick.ms);
    return { via: "vibrate" };
  }
  return { via: "none" };
}
