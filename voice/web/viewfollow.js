// Where the transcript should be: "the view follows the action" (the owner, 2026-11-11). One
// arbiter, used by every scroller in app.js (new content, the spoken sentence, his dictation,
// a send, the keyboard, layout changes, the end of a hold). Pure: no DOM, the clock is an input.
//
//   1. A reply is being spoken (live, replay, catch-up, scrub): ONLY the spoken sentence moves
//      the view, kept in a band (bandFollower below). Nothing else moves it, not new content,
//      not a re-render; between two sentences, or a sentence with no highlight, it stays still.
//      A sideways scrub is not his scroll: the scrubbed-to sentence is followed the same way
//      (chased, see CHASE_TAU_MS).
//   2. Else he is dictating or just sent: his words at the bottom are in view.
//   3. Else the view sat at the bottom: it stays at the bottom as content grows. Anywhere else
//      it does not move (the owner, 2026-11-12: [the owner's words, omitted]).
//   4. Only exception: he scrolled by hand. His place is held for the return time (a setting,
//      20 s by default) from his last manual scroll; then, if a reply is being spoken, the view
//      glides back to its sentence. A text selection or an open sheet or image viewer extends
//      the hold until it ends. Scrolling back to the action himself, "Jump to current", a
//      voice message or a play tap ends it.

/** How long his own scroll holds the view by default. The setting is RETURN_KEY (seconds,
 * Settings > Reading along); HOLD_KEY (ms) overrides it for tests. */
export const HOLD_MS = 20000;
export const HOLD_KEY = "fleetvoice.viewHoldMs";
export const RETURN_KEY = "viewReturnSec";
export const RETURN_MIN_SEC = 3;
export const RETURN_MAX_SEC = 120;
export const clampReturnSec = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.max(RETURN_MIN_SEC, Math.min(RETURN_MAX_SEC, n)) : HOLD_MS / 1000;
};

export function holdMsFrom(storage) {
  try {
    const v = Number(storage?.getItem?.(HOLD_KEY));
    if (Number.isFinite(v) && v > 0) return v;
    const sec = storage?.getItem?.("fleetvoice." + RETURN_KEY);
    return sec == null ? HOLD_MS : Math.round(clampReturnSec(JSON.parse(sec)) * 1000);
  } catch {
    return HOLD_MS;
  }
}

/** A scroll event within this long of a wheel or paging key is his. */
export const WHEEL_MS = 150;
/** iOS momentum after a flick: scroll events chained this close to the touchend (or to the
 * previous momentum event) are still his. */
export const MOMENTUM_GAP_MS = 200;

/** Was this scroll event his? Only a real gesture counts: a finger down, the scrollbar held,
 * a wheel or paging key just now, or momentum chained to his touchend that no scroll of ours
 * has interrupted. Our own scrolls, content growth, layout shifts, the keyboard opening and
 * image loads never count. */
export function isManualScroll({ now, touching = false, scrollbar = false, wheelAt = 0, touchEndAt = 0, lastManualAt = 0, progAt = 0, progUntil = 0 }) {
  if (touching || scrollbar) return true;
  if (wheelAt && now - wheelAt < WHEEL_MS) return true;
  if (now < progUntil) return false; // ours, still gliding
  if (!touchEndAt || progAt > touchEndAt) return false; // we scrolled since his finger left
  return now - Math.max(touchEndAt, lastManualAt) < MOMENTUM_GAP_MS;
}

/** Does a landing end his scroll hold? The app moved the view itself (a round stop, a notice, held
 *  replies): the place his earlier scroll kept is gone, so a hold from before it would only stop the
 *  follow-along for its return time (Dec 10, 2026, 2:20:35 PM, OKRbot: his flick 0.3 s before the
 *  landing on the old reply kept the view from following any of its sentences). A finger or the
 *  scrollbar still down keeps it: that scroll is newer than the landing. */
export function landingEndsHold({ manualAt = 0, touching = false, scrollbar = false } = {}) {
  return manualAt > 0 && !touching && !scrollbar;
}

/** The decision. Inputs:
 *  now, holdMs
 *  manualAt   his last manual scroll (0: no hold)
 *  gesture    a finger, scrollbar drag or momentum under way: never scroll under it
 *  extend     a selection in the transcript, a sheet or the image viewer open
 *  speaking   a reply is being spoken (follow-along; with or without a highlight right now)
 *  dictating  his live words, a draft or a pending bubble at the bottom
 *  due        he asked for the bottom: his message started or was sent
 *  pinned     the view sat at the bottom before this change
 * Output: { go: "speaking" | "bottom" | "leave", held, left (ms of hold left), ended (a hold
 * just ran out), why }. */
export function decide(s) {
  const holdMs = s.holdMs > 0 ? s.holdMs : HOLD_MS;
  const manual = s.manualAt > 0;
  if (s.gesture) return { go: "leave", held: manual, left: holdMs, ended: false, why: "gesture" };
  const inTime = manual && s.now - s.manualAt < holdMs;
  if (manual && (inTime || s.extend)) {
    return { go: "leave", held: true, left: inTime ? holdMs - (s.now - s.manualAt) : 0, ended: false, why: inTime ? "hold" : "extended" };
  }
  const base = { held: false, left: 0, ended: manual };
  if (s.speaking) return { ...base, go: "speaking", why: "speaking" };
  if (s.dictating) return { ...base, go: "bottom", why: "dictating" };
  if (s.due) return { ...base, go: "bottom", why: "mine" };
  if (s.pinned) return { ...base, go: "bottom", why: "pinned" };
  return { ...base, go: "leave", why: "idle" };
}

/** Where to scroll to follow the bottom ("bottom"; a spoken sentence is followed by
 * bandFollower below). Geometry: scrollTop, max (scrollHeight - clientHeight), glide (a
 * return from a hold or "Jump to current": smooth), reduce (Reduce Motion: never smooth).
 * Following the bottom jumps (it also cancels a glide in flight). Returns { top, behavior }
 * or null. */
export function scrollTarget(go, g) {
  if (go !== "bottom" || g.max - g.scrollTop < 1) return null;
  return { top: g.max, behavior: g.glide && !g.reduce ? "smooth" : "instant" };
}

// ---------- the spoken sentence, kept in a band ----------
// The owner, 2026-11-12: following the spoken words [the owner's words, omitted]
//
// (It replaces "kept in the centre", 2026-11-11, which moved on every sentence.)
// The spoken sentence is kept inside a band of the visible area (BAND_TOP to BAND_BOTTOM of its
// height). Inside the band nothing moves. When it leaves the band the view moves by the
// smallest distance that brings it back, with a short ease, and never more than FOLLOW_STEP_PX
// in one frame (a longer move just takes longer, at most about 1900 px/s at 60 frames a second).
// No mark (between two sentences, or a sentence the page could not find) means no move at all.
// Only his own requests (the end of his hold, "Back to speaking", a play tap on an old reply)
// and a sentence more than a screen away (a catch-up of an old reply) glide: a longer ease, not
// capped per frame, never instant.

/** The band, as fractions of the visible area's height from its top. */
export const BAND_TOP = 0.25;
export const BAND_BOTTOM = 0.6;
/** The most a follow move scrolls in one frame (px), whatever the frame rate. */
export const FOLLOW_STEP_PX = 32;
/** A move longer than this many visible heights is a glide (one eased move, not a crawl). */
export const FAR_SCREENS = 1;
/** While he scrubs (the owner, 2026-11-12: [the owner's words, omitted]
 ), the view chases the scrubbed-to sentence: each frame it closes part of the gap
 * (time constant CHASE_TAU_MS, so it eases in toward a sentence that stopped moving), never more
 * than FOLLOW_STEP_PX in one frame, and never more than FAR_SCREENS visible heights behind. */
export const CHASE_TAU_MS = 90;

const clampTo = (v, max) => Math.max(0, Math.min(max, v));

/** The scrollTop that brings the sentence into the band by the smallest move (top, bottom: the
 * visible area in viewport px, already cut at the keyboard; mark: the sentence's rect in viewport
 * px). Inside the band: scrollTop unchanged. A sentence taller than the band keeps its top at
 * the band's top. Clamped to [0, max]. */
export function bandTarget({ scrollTop, max, top, bottom, mark, band = [BAND_TOP, BAND_BOTTOM] }) {
  const h = bottom - top;
  const lo = top + band[0] * h;
  const hi = top + band[1] * h;
  let delta = 0;
  if (mark.top < lo) delta = mark.top - lo;
  else if (mark.bottom > hi) delta = Math.min(mark.bottom - hi, mark.top - lo);
  return clampTo(scrollTop + delta, max);
}

/** How long a move of dist px takes: a follow move 220 to 320 ms when small, longer when far
 * so its peak speed stays under `step` px a frame at 60 fps; a glide (his return) up to 1200 ms (gentle acceleration even over thousands of px). */
export function moveMs(dist, glide, step = FOLLOW_STEP_PX) {
  const d = Math.abs(dist);
  if (glide) return Math.min(1200, 320 + d * 0.25);
  return Math.max(Math.min(320, 220 + d * 0.5), ((Math.PI / 2) * d * 16.7 * 1.05) / step);
}

/** Ease in and out (sine): gentle start and landing, no overshoot. */
export const ease = (p) => (p <= 0 ? 0 : p >= 1 ? 1 : 0.5 - Math.cos(Math.PI * p) / 2);

/** The follow loop's brain, one call per animation frame (pure; the clock is an input).
 * frame(g): g = { now (ms), scrollTop, max, top, bottom, mark {top, bottom, height} or null,
 * key (the sentence's identity), reduce, glide (a return: glide even when near), chase (he is
 * scrubbing) }.
 * Returns { top (write this scrollTop, or null), done (at rest: the loop may stop), target }.
 * - No mark: no new move (one in flight lands).
 * - The same sentence moved on screen by a layout change (content above re-rendered, an image
 *   loaded) and not by our write: the scroll moves with it in the same frame, so the sentence
 *   stays still on screen (WebKit has no scroll anchoring).
 * - Reduce Motion: straight to the band, no animation (the moves are small by design).
 * - chase (he is scrubbing: the sentence changes many times a second): no eased move with a
 *   start and an end, which would restart from rest at every sentence and fall behind; each
 *   frame closes part of the gap instead (CHASE_TAU_MS), at most `step` px, at most `far`
 *   visible heights behind. A scrub that starts more than `far` screens away glides there first.
 * reset(): forget the motion (his touch, the end of speech). */
export function bandFollower({ step = FOLLOW_STEP_PX, far = FAR_SCREENS, band = [BAND_TOP, BAND_BOTTOM] } = {}) {
  let move = null; // { from, to, at, dur, glide }
  let last = null; // { e (where the sentence `key` should be on screen after our write), key, now, chase }
  return {
    reset() {
      move = null;
      last = null;
    },
    get moving() {
      return Boolean(move);
    },
    frame(g) {
      const s = g.scrollTop;
      // Whole pixels only, in and out (2026-11-17, the owner: [the owner's words, omitted]
      // ). WebKit stores scrollTop as an integer
      // and truncates a write (100.7 reads back 100). A fractional write therefore never lands
      // where we said, the gap looked like a layout shift, and the loop corrected it: +1, -1,
      // +1 ... every frame while the sentence sat in the band. Every engine stores a whole
      // pixel exactly, so the browser's own scrollTop is the truth and no gap is ever ours.
      let pos = s;
      if (g.mark && last && last.key === g.key && last.e != null) {
        const shift = g.mark.top - last.e; // its move on screen not caused by our write
        if (Math.abs(shift) > 0.5) {
          pos = s + shift;
          if (move) (move.from += shift), (move.to += shift);
        }
      }
      pos = clampTo(pos, g.max);
      const target = g.mark ? Math.round(bandTarget({ ...g, band })) : move ? clampTo(move.to, g.max) : null;
      let out = pos;
      if (target != null && g.reduce) {
        out = target;
        move = null;
      } else if (target != null && g.chase && !move?.glide && (last?.chase || Math.abs(target - pos) <= far * (g.bottom - g.top))) {
        // (A scrub that starts more than a screen from its sentence, the view elsewhere, first
        // glides there like his return; the chase takes over once it has landed.)
        move = null;
        const gap = target - pos;
        const dt = last?.now != null ? Math.max(1, Math.min(50, g.now - last.now)) : 16.7;
        let d = Math.abs(gap) < 0.5 ? gap : gap * (1 - Math.exp(-dt / CHASE_TAU_MS));
        d = Math.max(-step, Math.min(step, d));
        if (Math.abs(gap) >= 1 && Math.abs(d) < 1) d = Math.sign(gap); // whole pixels: at least one, or it never lands
        out = pos + d;
        const behind = far * (g.bottom - g.top);
        if (Math.abs(target - out) > behind) out = target - Math.sign(gap) * behind; // never more than a screen behind
        out = clampTo(out, g.max);
      } else if (target != null) {
        if (move?.glide && Math.abs(target - move.to) >= 1 && Math.abs(target - move.to) < g.bottom - g.top) {
          move.to = target; // mid-glide, the next sentence: the same glide lands there (no restart from rest)
        } else if (Math.abs(target - (move ? move.to : pos)) >= 1) {
          const glide = Boolean(g.glide || move?.glide || Math.abs(target - pos) > far * (g.bottom - g.top));
          move = { from: pos, to: target, at: g.now - 16, dur: moveMs(target - pos, glide, step), glide };
        }
        if (move) {
          const want = move.from + (move.to - move.from) * ease((g.now - move.at) / move.dur);
          out = move.glide ? want : pos + Math.max(-step, Math.min(step, want - pos));
          out = clampTo(Math.round(out), g.max);
          if (g.now - move.at >= move.dur && Math.abs(out - move.to) < 1) {
            out = clampTo(move.to, g.max);
            move = null;
          }
        }
      }
      out = clampTo(Math.round(out), g.max); // whole pixels (see the top of frame)
      // Where the sentence should be after this write. A frame without its highlight (a re-render
      // took it away for a moment) keeps the expectation, so the same sentence placed again
      // further down is still held still on screen.
      const e = g.mark ? g.mark.top - (out - s) : last?.e != null ? last.e - (out - pos) : null;
      const chasing = Boolean(g.chase && !g.reduce && !move && target != null);
      last = { e, key: g.mark ? g.key : e != null ? last.key : null, now: g.now, chase: chasing };
      // (Over half a pixel: a fractional scrollTop of his own is not snapped to a whole one.)
      return { top: Math.abs(out - s) > 0.5 ? out : null, done: !move && !(chasing && Math.abs(target - out) >= 0.5), target };
    },
  };
}
