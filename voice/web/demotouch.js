// demotouch.js: demo mode, touches drawn on screen (the owner, 2026-12-15 about 6:45 PM, the design
// he confirmed at 6:50 PM). A Settings switch, off by default, per device (pref DEMO_PREF,
// a synced device setting since Dec 17, so an agent can switch it with set_app_setting). An overlay that never takes a touch (pointer-events: none) draws:
//   tap          a dot under the finger with one ring that expands and fades
//   double tap   two rings, the second larger and brighter
//   two fingers  two dots joined by a thin line, each with its ring
//   swipe        a comet behind the finger: brightest and widest at the finger, each point thinning
//                and fading with its age (COMET_MS), the path smoothed through midpoints; an
//                arrowhead at the release (Dec 16, his comet wish)
// A held finger draws nothing more: the ring that filled clockwise around it is gone (Dec 16, it got
// in his way). Presses of the physical buttons are not drawn (they show themselves on screen).

export const DEMO_PREF = "demoTouches";
export const DOUBLE_MS = 350; // a second tap this soon after the first, near it, is a double tap
export const DOUBLE_PX = 40;
export const SWIPE_PX = 14; // moved this far: a swipe, not a tap or hold
export const HOLD_MS = 300; // still down this long without moving: a hold (not a tap, so no double tap after it)
const TRAIL_MAX = 24;
export const COMET_MS = 600; // a comet point fades out over this long, finger moving or lifted
export const COMET_W = 9; // the comet's width at the finger, px
const COMET_MIN_W = 1.5; // its width at the very tail, px
const COMET_ALPHA = 0.85; // its opacity at the finger
const COMET_MAX = 120; // points kept per comet at most (about 2 s of moves)
const SVG = "http://www.w3.org/2000/svg";
// A dot can never outlive its finger (Dec 16, 11:19 PM: dots stuck on the mute button and the next
// touch was drawn as a second finger). A tracked finger with no event at all for this long is gone.
export const STALE_MS = 4000;

/** Which tracked fingers are gone: a touch id ("t<id>") not among the touches still down, or any
 *  tracked id (touch, mouse or pen) with no event for STALE_MS. live: Map id -> { seen }.
 *  down: the identifiers in event.touches, or null when the event carries no list. Pure. */
export function goneIds(live, down, now, staleMs = STALE_MS) {
  const ids = down ? new Set([...down].map((d) => `t${d}`)) : null;
  const out = [];
  for (const [id, p] of live) {
    if ((ids && id[0] === "t" && !ids.has(id)) || now - p.seen >= staleMs) out.push(id);
  }
  return out;
}

/** What a finished touch was, from its path: "tap" | "double" | "hold" | "swipe". Pure. */
export function touchKind({ dur, dist, lastTap = null, x, y, t }) {
  if (dist >= SWIPE_PX) return "swipe";
  if (dur >= HOLD_MS) return "hold";
  if (lastTap && t - lastTap.t <= DOUBLE_MS && Math.hypot(x - lastTap.x, y - lastTap.y) <= DOUBLE_PX) return "double";
  return "tap";
}

/** A comet point's strength from its age: 1 at the finger, 0 at COMET_MS and after. Pure. */
export function cometFade(age, ms = COMET_MS) {
  return Math.max(0, Math.min(1, 1 - age / ms));
}

/** The comet's width for a strength f in [0, 1]: COMET_W at the finger, tapering to COMET_MIN_W. Pure. */
export function cometWidth(f) {
  return COMET_MIN_W + (COMET_W - COMET_MIN_W) * f;
}

/** A smooth path through sample points: quadratic pieces from midpoint to midpoint with each inner
 *  sample as the control point, so there is no corner at any sample; the first piece starts at the
 *  first point and the last ends at the last. Each piece carries the time of its control point.
 *  pts: [{ x, y, t }]. Returns [{ x0, y0, cx, cy, x1, y1, t }]. Pure. */
export function smoothPieces(pts) {
  const n = pts.length;
  if (n < 2) return [];
  if (n === 2) {
    const [a, b] = pts;
    return [{ x0: a.x, y0: a.y, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, x1: b.x, y1: b.y, t: b.t }];
  }
  const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const out = [];
  let from = pts[0];
  for (let i = 1; i < n - 1; i++) {
    const to = i === n - 2 ? pts[n - 1] : mid(pts[i], pts[i + 1]);
    out.push({ x0: from.x, y0: from.y, cx: pts[i].x, cy: pts[i].y, x1: to.x, y1: to.y, t: pts[i].t });
    from = to;
  }
  return out;
}

/** The arrowhead at the end of a swipe: two short strokes back from (x, y) along the direction
 *  of travel from (px, py). Returns the three points "x1,y1 x,y x2,y2". Pure. */
export function arrowPoints(px, py, x, y, len = 14) {
  const a = Math.atan2(y - py, x - px);
  const p = (d) => `${Math.round(x - len * Math.cos(a + d))},${Math.round(y - len * Math.sin(a + d))}`;
  return `${p(0.5)} ${Math.round(x)},${Math.round(y)} ${p(-0.5)}`;
}

export function mountDemoTouches(doc = document, { on = false } = {}) {
  const layer = doc.createElement("div");
  layer.className = "demo-touches";
  layer.setAttribute("aria-hidden", "true");
  const svg = doc.createElementNS(SVG, "svg");
  const canvas = doc.createElement("canvas"); // the comets, redrawn per frame only while one shows
  canvas.className = "demo-comets";
  layer.append(canvas, svg);
  doc.body.append(layer);
  const comets = new Set(); // arrays of { x, y, t }, live or fading after the lift
  let frame = 0;
  const win = doc.defaultView || globalThis;

  function drawComets() {
    frame = 0;
    const now = performance.now();
    const dpr = win.devicePixelRatio || 1;
    const w = Math.round(win.innerWidth * dpr), h = Math.round(win.innerHeight * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.lineCap = "round";
    ctx.shadowColor = "rgba(255, 255, 255, 0.5)";
    ctx.shadowBlur = 3; // a light soft edge, no heavier glow
    for (const c of comets) {
      while (c.length && cometFade(now - c[0].t) <= 0 && !c.live) c.shift();
      while (c.length > 1 && cometFade(now - c[1].t) <= 0) c.shift(); // keep one point for a live finger's head
      if (!c.length || (!c.live && c.length < 2)) {
        comets.delete(c);
        continue;
      }
      for (const q of smoothPieces(c)) {
        const f = cometFade(now - q.t);
        if (f <= 0) continue;
        ctx.strokeStyle = `rgba(255, 255, 255, ${(COMET_ALPHA * f).toFixed(3)})`;
        ctx.lineWidth = cometWidth(f);
        ctx.beginPath();
        ctx.moveTo(q.x0, q.y0);
        ctx.quadraticCurveTo(q.cx, q.cy, q.x1, q.y1);
        ctx.stroke();
      }
    }
    if (comets.size) frame = win.requestAnimationFrame(drawComets); // nothing runs once every comet is gone
  }
  const wake = () => {
    if (!frame && comets.size) frame = win.requestAnimationFrame(drawComets);
  };
  const live = new Map(); // "t<touch id>" or "p<pointer id>" -> { x0, y0, t0, pts, dot, trail, seen, unhook }
  let lastTap = null;
  let pair = null; // the line joining two fingers
  let enabled = false;

  const mk = (cls, x, y) => {
    const d = doc.createElement("div");
    d.className = cls;
    d.style.left = `${x}px`;
    d.style.top = `${y}px`;
    layer.append(d);
    return d;
  };
  const fadeAway = (el, ms = 600) => setTimeout(() => el.remove(), ms);
  const ring = (x, y, cls = "") => fadeAway(mk(`demo-ring ${cls}`, x, y), 700);

  function drawPair() {
    const ps = [...live.values()];
    if (ps.length !== 2) {
      pair?.remove();
      pair = null;
      return;
    }
    if (!pair) {
      pair = doc.createElementNS(SVG, "line");
      pair.setAttribute("class", "demo-pair");
      svg.append(pair);
    }
    const [a, b] = ps.map((p) => p.pts[p.pts.length - 1]);
    pair.setAttribute("x1", a.x);
    pair.setAttribute("y1", a.y);
    pair.setAttribute("x2", b.x);
    pair.setAttribute("y2", b.y);
  }

  // A finger is followed by touch events, not pointer events: the browser sends pointercancel the
  // moment it takes a finger's move for scrolling, which cut every swipe over the chat short (Dec 16).
  // Touch events keep coming until the finger lifts, scrolling or not. Pointer events stay for the
  // mouse and pen. Both listen passive, in the capture phase, and never prevent anything.
  // A touch whose element is taken off the page while the finger is down (the mute button redraws
  // its icon and words the moment it turns red) sends its move and lift to that detached element
  // only; they no longer reach the document. So each finger also listens on its own target, and
  // every touch event ends any tracked finger no longer among those down, and a sweep clears a
  // finger silent for STALE_MS.
  let sweepTimer = 0;
  function sweep() {
    sweepTimer = 0;
    for (const id of goneIds(live, null, performance.now())) up(id, true);
    armSweep();
  }
  function armSweep() {
    if (!sweepTimer && live.size) sweepTimer = setTimeout(sweep, STALE_MS);
  }
  function reconcile(e) {
    if (e.touches) for (const id of goneIds(live, [...e.touches].map((t) => t.identifier), performance.now())) up(id, true);
  }
  function endAll() {
    for (const id of [...live.keys()]) up(id, true);
  }
  function down(id, x, y, target = null) {
    if (live.has(id)) up(id, true); // a finger id reused while its dot still shows: the old one ended
    const p = { x0: x, y0: y, t0: performance.now(), pts: [{ x, y, t: performance.now() }], dot: mk("demo-dot", x, y), trail: null, seen: performance.now(), unhook: null };
    if (target?.addEventListener) {
      // Acts only once the target is off the page; while it is on, the document sees the event.
      const own = (e) => {
        if (target.isConnected) return;
        handle(e);
      };
      const kinds = ["touchmove", "touchend", "touchcancel"];
      for (const k of kinds) target.addEventListener(k, own, { passive: true });
      p.unhook = () => kinds.forEach((k) => target.removeEventListener(k, own, { passive: true }));
    }
    ring(x, y);
    live.set(id, p);
    armSweep();
    drawPair();
  }
  function move(id, x, y) {
    const p = live.get(id);
    if (!p) return;
    const now = performance.now();
    p.seen = now;
    p.pts.push({ x, y, t: now });
    if (p.pts.length > TRAIL_MAX) p.pts.shift();
    if (p.trail) {
      p.trail.push({ x, y, t: now });
      if (p.trail.length > COMET_MAX) p.trail.shift();
    }
    p.dot.style.left = `${x}px`;
    p.dot.style.top = `${y}px`;
    if (!p.trail && Math.hypot(x - p.x0, y - p.y0) >= SWIPE_PX) {
      p.trail = p.pts.slice(); // the comet starts with the path so far
      p.trail.live = true;
      comets.add(p.trail);
    }
    if (p.trail) wake();
    drawPair();
  }
  function up(id, cancelled) {
    const p = live.get(id);
    if (!p) return;
    live.delete(id);
    p.unhook?.();
    const end = p.pts[p.pts.length - 1];
    const t = performance.now();
    const kind = cancelled && !p.trail ? "cancel" : touchKind({ dur: t - p.t0, dist: Math.hypot(end.x - p.x0, end.y - p.y0), lastTap, x: end.x, y: end.y, t });
    fadeAway(p.dot, 250);
    p.dot.classList.add("demo-out");
    if (kind === "swipe" && p.trail) {
      const from = p.pts[Math.max(0, p.pts.length - 4)];
      const head = doc.createElementNS(SVG, "polyline");
      head.setAttribute("class", "demo-arrow");
      head.setAttribute("points", arrowPoints(from.x, from.y, end.x, end.y));
      svg.append(head);
      head.classList.add("demo-out");
      fadeAway(head, 700);
    }
    if (p.trail) {
      p.trail.live = false; // fades out on its own over COMET_MS
      if (kind !== "swipe") comets.delete(p.trail);
      wake();
    }
    if (kind === "double") {
      ring(end.x, end.y, "demo-ring-2");
      lastTap = null;
    } else lastTap = kind === "tap" ? { x: end.x, y: end.y, t } : null;
    drawPair();
  }
  const opts = { capture: true, passive: true };
  const notTouch = (e) => e.pointerType !== "touch"; // fingers come through the touch events below
  doc.addEventListener("pointerdown", (e) => {
    if (enabled && notTouch(e) && !(e.pointerType === "mouse" && e.button !== 0)) down(`p${e.pointerId}`, e.clientX, e.clientY);
  }, opts);
  doc.addEventListener("pointermove", (e) => {
    if (!notTouch(e)) return;
    // A mouse released outside the window sends no pointerup here: no button down means it lifted.
    if (e.pointerType === "mouse" && e.buttons === 0) return void up(`p${e.pointerId}`, false);
    move(`p${e.pointerId}`, e.clientX, e.clientY);
  }, opts);
  doc.addEventListener("pointerup", (e) => notTouch(e) && up(`p${e.pointerId}`, false), opts);
  doc.addEventListener("pointercancel", (e) => notTouch(e) && up(`p${e.pointerId}`, true), opts);
  function handle(e) {
    for (const t of e.changedTouches || []) {
      const id = `t${t.identifier}`;
      if (e.type === "touchstart") enabled && down(id, t.clientX, t.clientY, t.target);
      else if (e.type === "touchmove") move(id, t.clientX, t.clientY);
      else if (e.type === "touchend") {
        move(id, t.clientX, t.clientY);
        up(id, false);
      } else up(id, true);
    }
    reconcile(e);
  }
  doc.addEventListener("touchstart", handle, opts);
  doc.addEventListener("touchmove", handle, opts);
  doc.addEventListener("touchend", handle, opts);
  doc.addEventListener("touchcancel", handle, opts);
  doc.addEventListener("visibilitychange", () => doc.visibilityState === "hidden" && endAll(), { passive: true });
  win.addEventListener?.("blur", endAll, { passive: true });

  function setOn(v) {
    enabled = Boolean(v);
    layer.hidden = !enabled;
    if (!enabled) {
      for (const p of live.values()) p.unhook?.();
      live.clear();
      clearTimeout(sweepTimer);
      sweepTimer = 0;
      comets.clear();
      if (frame) win.cancelAnimationFrame(frame);
      frame = 0;
      canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
      pair = null;
      svg.replaceChildren();
      for (const el of [...layer.children]) if (el !== svg) el.remove();
    }
  }
  setOn(on);
  return { setOn, get on() { return enabled; } };
}
