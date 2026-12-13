// Interaction trace: what was pressed, how long, what the app did as a result.
// Every pointerdown..up/cancel sequence is one "ui-gesture" event with a monotonic seq (g).
// action() and state() events carry the g that caused them, so a timeline reads
// "gesture 17 tap on #micBtn -> action handsfree-start -> state micState off->starting".
// Events go through the app's own client log sender (init(log)). Overhead: three capture
// listeners and a 150 ms sampler of a few properties; no logging unless something changed.

export const TAP_MAX_MS = 250; // app.js TAP_MS: shorter is a tap
export const HOLD_MS = 500; // app.js HOLD_MIN_MS (mic hold); play buttons and talk-back use 550
export const LONG_PRESS_MS = 550; // RUN_HOLD_MS, talk-back long press
export const DRAG_PX = 30; // a press that moved this far is a drag (mic slide starts at 20 px left)
export const LINGER_MS = 1500; // an action this soon after pointerup is still credited to the gesture

/** Pure: classify one finished press. dx, dy in px, durationMs, canceled (pointercancel). */
export function classifyGesture({ durationMs, dx = 0, dy = 0, canceled = false, holdMs = HOLD_MS }) {
  if (canceled) return "cancel";
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (Math.max(ax, ay) >= DRAG_PX) {
    if (ax >= ay) return dx < 0 ? "drag-left" : "drag-right";
    return "drag-vertical";
  }
  if (durationMs >= holdMs) return "hold";
  return "tap";
}

/** Pure: short name for an element: nearest ancestor with id, data-action or aria-label. */
export function describeTarget(el) {
  let n = el;
  for (let i = 0; n && n.nodeType === 1 && i < 8; i++, n = n.parentElement) {
    const id = n.id;
    const act = n.getAttribute?.("data-action");
    const aria = n.getAttribute?.("aria-label");
    if (id || act || aria) {
      const cls = typeof n.className === "string" ? n.className.trim().split(/\s+/)[0] : "";
      const role = n.getAttribute?.("role") || n.tagName?.toLowerCase();
      const name = id ? "#" + id : act ? `[data-action=${act}]` : `[aria-label=${String(aria).slice(0, 30)}]`;
      return { target: name, role, cls: cls || undefined };
    }
  }
  const t = el?.tagName?.toLowerCase();
  return { target: t ? t : "none", role: t, cls: undefined };
}

/** Pure: the hold threshold that applies to a target. */
export function holdFor(target) {
  return /play|replay|mute|talk/i.test(target || "") ? LONG_PRESS_MS : HOLD_MS;
}

let log = () => {};
let seq = 0;
let active = null; // {g, ...} while a finger is down
let last = null; // {g, endedAt}
const watches = [];
let timer = null;

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

/** The gesture an event right now belongs to (0 when none: a timer, the bridge, voice). */
export function currentGesture() {
  if (active) return { g: active.g, ageMs: Math.round(now() - active.t0), down: true };
  if (last && now() - last.endedAt < LINGER_MS) return { g: last.g, ageMs: Math.round(now() - last.endedAt), down: false };
  return null;
}

export function action(name, detail = {}) {
  const c = currentGesture();
  log("action", { name, ...(c ? { g: c.g, gAge: c.ageMs, gDown: c.down } : {}), ...detail });
}

export function state(name, from, to, why) {
  if (from === to) return;
  const c = currentGesture();
  log("state", { name, from, to, ...(why ? { why } : {}), ...(c ? { g: c.g, gAge: c.ageMs, gDown: c.down } : {}) });
}

/** Sample fn() and log a state event whenever it changes (why "observed"; g if a press is near). */
export function watch(name, fn) {
  let cur;
  try {
    cur = fn();
  } catch {}
  watches.push({ name, fn, cur });
}

function sample() {
  for (const w of watches) {
    let v;
    try {
      v = w.fn();
    } catch {
      continue;
    }
    if (v !== w.cur) {
      const from = w.cur;
      w.cur = v;
      state(w.name, from, v, "observed");
    }
  }
}

function onDown(e) {
  if (active && active.id !== e.pointerId) return; // a second finger: not a new gesture
  const d = describeTarget(e.target);
  active = { g: ++seq, id: e.pointerId, t0: now(), x0: e.clientX, y0: e.clientY, dx: 0, dy: 0, maxd: 0, ...d, pt: e.pointerType, ev: e };
  setTimeout(() => active && (active.prevented = e.defaultPrevented), 0);
  sample();
}

function onMove(e) {
  if (!active || active.id !== e.pointerId) return;
  active.dx = e.clientX - active.x0;
  active.dy = e.clientY - active.y0;
  active.maxd = Math.max(active.maxd, Math.hypot(active.dx, active.dy));
}

// iOS can drop a finger's pointerup and pointercancel (2026-11-10 16:01): that gesture
// stayed "down" for good and every later press was taken for a second finger. Once no
// finger is on the glass and no pointer event has ended it, it ends as "lost".
export const LOST_MS = 300;
function onTouchGone(e) {
  if (!e.touches || e.touches.length || !active) return; // no list: a synthetic event
  const a = active;
  setTimeout(() => active === a && onEnd({ type: "lost", pointerId: a.id, defaultPrevented: false }), LOST_MS);
}

function onEnd(e) {
  if (!active || active.id !== e.pointerId) return;
  const a = active;
  const canceled = e.type === "pointercancel" || e.type === "lost";
  if (e.clientX != null && !canceled) {
    a.dx = e.clientX - a.x0;
    a.dy = e.clientY - a.y0;
  }
  const durationMs = Math.round(now() - a.t0);
  const endedAt = now();
  active = null;
  last = { g: a.g, endedAt };
  // Finish after the app's own handlers ran, so defaultPrevented and results are settled.
  setTimeout(() => {
    log("ui-gesture", {
      g: a.g,
      target: a.target,
      role: a.role,
      cls: a.cls,
      pt: a.pt,
      downT: Math.round(Date.now() - (now() - a.t0)),
      ms: durationMs,
      dx: Math.round(a.dx),
      dy: Math.round(a.dy),
      gesture: classifyGesture({ durationMs, dx: a.dx, dy: a.dy, canceled, holdMs: holdFor(a.target + " " + (a.cls || "")) }),
      end: e.type,
      prevented: Boolean(a.prevented),
      endPrevented: Boolean(e.defaultPrevented),
      canceled,
    });
    sample();
  }, 0);
}

export function init(logFn, doc = typeof document !== "undefined" ? document : null) {
  log = logFn;
  if (!doc) return;
  doc.addEventListener("pointerdown", onDown, true);
  doc.addEventListener("pointermove", onMove, true);
  doc.addEventListener("pointerup", onEnd, true);
  doc.addEventListener("pointercancel", onEnd, true);
  doc.addEventListener("touchend", onTouchGone, { passive: true, capture: true });
  doc.addEventListener("touchcancel", onTouchGone, { passive: true, capture: true });
  if (!timer) timer = setInterval(() => !doc.hidden && sample(), 150);
}

export const trace = { init, action, state, watch, currentGesture };
export default trace;
