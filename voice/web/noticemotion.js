// noticemotion.js: the notices at the top ("X has something", app.js renderHeldChips) move
// organically (the owner, Dec 6, 3:05 PM: [the owner's words, omitted]
//
//
//
// ).
//
// Fresh on top: a session's notice is fresh for noticeFreshSec (default 20, 0 off) after a NEW
// reason of it came (a key of openItems not seen before), dated by the event's own time, so a
// reload does not make old notices fresh again (one 15 s old at reload keeps 5 s). Fresh ones
// sit above the priority order, the newest first; when the time ends, the priority order holds.
//
// Motion (FLIP, keyed by session): a new notice slides down from the top edge of the stack, the
// others glide to their new places, one pushed past the visible count hazes out (slides down,
// fades, blurs) under the stack's soft bottom edge, a cleared one fades in place while the ones
// below slide up. Only a notice's face (its children) moves: the notice itself stays at its new
// place, so a moving notice is tapped where it is going. prefers-reduced-motion: no slides,
// a quick cross-fade.
//
// Tap guard: a press within TAP_GUARD_MS of a reorder that lands on a notice other than the one
// that was under that point before the move is ignored (app.js logs notice-tap-guarded).
// The pure parts are node tested (tests/noticemotion.test.mjs); the DOM parts by
// tests/noticemotion.check.mjs.

export const FRESH_SETTING = "noticeFreshSec";
export const FRESH_SEC = 20; // The owner's "like 20 seconds"
export const FRESH_MAX_SEC = 600;
/** Reasons with no time of their own (an ask) seen this soon after the page started were already
 *  there (a reload restoring them), not new. */
export const SETTLE_MS = 15000;
export const MOVE_MS = 300; // a glide or a push-out
export const FADE_MS = 250; // a cleared notice fading in place
export const REDUCED_MS = 140; // the cross-fade under prefers-reduced-motion
export const TAP_GUARD_MS = 300;
export const GAP_PX = 6; // the stack's gap (styles.css .held-stack)
const EASE = "cubic-bezier(0.2, 0.8, 0.3, 1)"; // ease-out

/** The setting's seconds: any garbage reads as the default; negative as 0 (off). */
export function freshSecOf(v) {
  if (v === null || v === undefined || v === "" || typeof v === "boolean") return FRESH_SEC;
  const n = Number(v);
  if (!Number.isFinite(n)) return FRESH_SEC;
  return Math.min(FRESH_MAX_SEC, Math.max(0, n));
}

/** When each session's notice last got something new. note() is fed every list drawn. */
export class FreshClock {
  constructor(startedAt = Date.now(), settleMs = SETTLE_MS) {
    this.startedAt = startedAt;
    this.settleMs = settleMs;
    this.recs = new Map(); // sid -> {keys: Set, start}
  }
  /** items: [{sid, key, at, keyAt: {key: ms}}]. Returns [{sid, start}] whose start moved now.
   *  A key seen before never moves it again (a re-render, a count going down); a new key moves
   *  it to that key's time, never later than now (a clock ahead) and never earlier than before. */
  note(items, now = Date.now()) {
    const began = [];
    const settled = now - this.startedAt >= this.settleMs;
    for (const c of items || []) {
      if (!c?.sid) continue;
      let r = this.recs.get(c.sid);
      if (!r) this.recs.set(c.sid, (r = { keys: new Set(), start: 0 }));
      let start = r.start;
      const keyAt = c.keyAt && typeof c.keyAt === "object" ? c.keyAt : { [c.key ?? `k:${c.sid}`]: c.at || 0 };
      for (const [k, at] of Object.entries(keyAt)) {
        if (r.keys.has(k)) continue;
        r.keys.add(k);
        const t = Number(at) > 0 ? Math.min(Number(at), now) : settled ? now : 0;
        if (t > start) start = t;
      }
      if (r.keys.size > 200) r.keys = new Set([...r.keys].slice(-100));
      if (start > r.start) {
        r.start = start;
        began.push({ sid: c.sid, start });
      }
    }
    return began;
  }
  startOf(sid) {
    return this.recs.get(sid)?.start || 0;
  }
}

/** The notices' drawing order: fresh ones (start + freshMs still ahead) on top, the newest first,
 *  then the rest in the order given (rapidfire.js byPriority). freshMs 0: the order given.
 *  Returns {list, fresh: [{sid, start, until}]} (fresh in drawing order). */
export function freshOrder(items = [], startOf = () => 0, now = Date.now(), freshMs = FRESH_SEC * 1000) {
  if (!(freshMs > 0)) return { list: [...items], fresh: [] };
  const fresh = items
    .map((c, i) => ({ c, i, start: startOf(c.sid) || 0 }))
    .filter((x) => x.start > 0 && x.start + freshMs > now)
    .sort((a, b) => b.start - a.start || a.i - b.i);
  const top = new Set(fresh.map((x) => x.c.sid));
  return {
    list: [...fresh.map((x) => x.c), ...items.filter((c) => !top.has(c.sid))],
    fresh: fresh.map((x) => ({ sid: x.c.sid, start: x.start, until: x.start + freshMs })),
  };
}

/** Is a press on notice `sid` at (x, y), made at downAt, to be ignored? reorderAt: when the stack
 *  last moved; before: the notices' places just before that move [{sid, left, top, right, bottom}].
 *  Ignored when within ms of the move the notice under that point before was another one (or
 *  none, in a stack that had notices). Returns {guard, was}. */
export function tapGuarded({ downAt, reorderAt, before = [], x, y, sid, ms = TAP_GUARD_MS } = {}) {
  if (!reorderAt || !(downAt >= reorderAt) || downAt - reorderAt >= ms || !before?.length) return { guard: false, was: null };
  const hit = before.find((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);
  const was = hit ? hit.sid : null;
  return { guard: was !== sid, was };
}

// ---------- the DOM part ----------

const plainRect = (r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height });

/** The notices drawn in a stack now: Map sid -> {el, vis (where its face is seen, mid-move
 *  included), hit (where it is tapped: its own box)}. */
export function layoutOf(stack) {
  const m = new Map();
  if (!stack) return m;
  for (const el of stack.querySelectorAll(":scope > .held-chip-wrap")) {
    const face = el.firstElementChild || el;
    m.set(el.dataset.sid, { el, vis: plainRect(face.getBoundingClientRect()), hit: plainRect(el.getBoundingClientRect()) });
  }
  return m;
}

/** Move a notice's face (its children) through frames; the notice itself stays where it is (it
 *  takes the taps there while its face moves: .moving). */
function moveFace(el, frames, ms, delay = 0) {
  const kids = [...el.children];
  if (!kids.length || typeof kids[0].animate !== "function") return;
  el.classList.add("moving");
  const anims = kids.map((k) => k.animate(frames, { duration: ms, delay, easing: EASE, fill: "backwards" }));
  Promise.all(anims.map((a) => a.finished.catch(() => {}))).then(() => el.classList.remove("moving"));
}

/** A copy of a notice that is going, at the place it was seen, fading as it goes. pushed: still
 *  open, pushed past the visible count (it hazes out downwards); else cleared (fades in place). */
function ghost(stack, b, stackRect, pushed, reduced, onGone) {
  const g = b.el.cloneNode(true);
  g.className = "held-ghost";
  g.removeAttribute("data-sid");
  g.removeAttribute("style");
  for (const x of g.querySelectorAll("[data-sid]")) x.removeAttribute("data-sid");
  g.setAttribute("aria-hidden", "true");
  g.inert = true;
  Object.assign(g.style, { left: `${b.vis.left - stackRect.left}px`, top: `${b.vis.top - stackRect.top}px`, width: `${b.vis.width}px`, height: `${b.vis.height}px` });
  stack.appendChild(g);
  const frames = reduced
    ? [{ opacity: 1 }, { opacity: 0 }]
    : pushed
      ? [{ transform: "none", opacity: 1, filter: "blur(0px)" }, { transform: `translateY(${b.vis.height + GAP_PX}px)`, opacity: 0, filter: "blur(3px)" }]
      : [{ transform: "none", opacity: 1 }, { transform: "scale(0.97)", opacity: 0 }];
  const done = () => (g.remove(), onGone?.());
  if (typeof g.animate !== "function") return done();
  g.animate(frames, { duration: reduced ? REDUCED_MS : pushed ? MOVE_MS : FADE_MS, easing: EASE, fill: "forwards" }).finished.catch(() => {}).then(done);
}

/** After a redraw: animate from `before` (layoutOf before it) to what is drawn now. all: the sids
 *  still open (shown or behind "+N more"). oldHeight: the stack's height before. Returns the
 *  sids that moved, came or went (empty: nothing moved). onSettle: called once the last ghost is
 *  gone and the held height released. */
export function playMotion(stack, before, { all = new Set(), oldHeight = 0, reduced = false, onSettle } = {}) {
  const changed = [];
  const stackRect = stack.getBoundingClientRect();
  const wraps = [...stack.querySelectorAll(":scope > .held-chip-wrap")];
  const here = new Set(wraps.map((w) => w.dataset.sid));
  // One coming up from behind "+N more" into a place a cleared one is fading out of waits for most
  // of that fade (never two notices drawn over each other).
  const clearing = [...before.keys()].some((sid) => !here.has(sid) && !all.has(sid));
  wraps.forEach((el, i) => {
    const sid = el.dataset.sid;
    const b = before.get(sid);
    const r = el.getBoundingClientRect();
    if (b) {
      const dy = b.vis.top - r.top;
      if (Math.abs(dy) < 1) return;
      changed.push(sid);
      if (reduced) moveFace(el, [{ opacity: 0.35 }, { opacity: 1 }], REDUCED_MS);
      else moveFace(el, [{ transform: `translateY(${dy}px)` }, { transform: "none" }], MOVE_MS);
    } else {
      changed.push(sid);
      // The top one comes down from above the stack's top edge (clipped there: it slides into
      // view) by one slot, in step with the ones it pushes down; one lower down drops in a little.
      const from = i === 0 ? -(r.height + GAP_PX) : -12;
      if (reduced) moveFace(el, [{ opacity: 0 }, { opacity: 1 }], REDUCED_MS);
      else moveFace(el, [{ transform: `translateY(${from}px)`, opacity: 0 }, { transform: "none", opacity: 1 }], MOVE_MS, i > 0 && clearing ? Math.round(FADE_MS * 0.7) : 0);
    }
  });
  let waiting = 1;
  const settle = () => --waiting === 0 && onSettle?.();
  for (const [sid, b] of before) {
    if (here.has(sid)) continue;
    changed.push(sid);
    waiting++;
    ghost(stack, b, stackRect, all.has(sid), reduced, settle);
  }
  // Shrinking: the old height is held while things leave (a moving or fading notice is never cut
  // by the edge), then given up at once, as before.
  if (oldHeight - stackRect.height > 0.5 && changed.length) {
    stack.style.minHeight = `${oldHeight}px`;
    const tok = (stack._holdTok = (stack._holdTok || 0) + 1);
    waiting++;
    setTimeout(() => {
      if (stack._holdTok === tok) stack.style.minHeight = "";
      settle();
    }, reduced ? REDUCED_MS : MOVE_MS);
  }
  settle();
  return changed;
}
