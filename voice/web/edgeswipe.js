// Edge swipes switch sessions: a drag that starts in the outer 24 px of the screen.
// Left edge moving right = previous session, right edge moving left = next (the roster's order).
// Pure helpers, node tested (tests/edgeswipe.test.mjs).

export const EDGE_PX = 24; // only the outer strip starts a switch
export const MIN_DX = 56; // how far it must travel inward
export const MAX_SLOPE = 0.6; // |dy| / |dx| above this is a scroll, not a swipe

/** "left" | "right" | null: which edge zone an x position is in. */
export function edgeZone(x, width, zone = EDGE_PX) {
  if (!(width > 0) || x == null) return null;
  if (x <= zone) return "left";
  if (x >= width - zone) return "right";
  return null;
}

/** The decision for a finished drag: "prev" | "next" | null. Starts outside an edge zone: null. */
export function swipeDecision({ x0, y0, x1, y1, width }) {
  const zone = edgeZone(x0, width);
  if (!zone) return null;
  const dx = x1 - x0;
  const dy = y1 - y0;
  if (Math.abs(dx) < MIN_DX || Math.abs(dy) > Math.abs(dx) * MAX_SLOPE) return null;
  if (zone === "left" && dx > 0) return "prev";
  if (zone === "right" && dx < 0) return "next";
  return null; // dragging off the screen edge
}

/**
 * The session after (dir "next") or before ("prev") the active one in `list` (already in sort
 * order), skipping rows `ok` rejects. No wrap: null at the ends. Active not in the list: the
 * first (next) or last (prev) usable row.
 */
export function neighborSession(list, activeId, dir, ok = () => true) {
  const i = list.findIndex((s) => s.session_id === activeId);
  const step = dir === "next" ? 1 : -1;
  let j = i < 0 ? (step > 0 ? 0 : list.length - 1) : i + step;
  for (; j >= 0 && j < list.length; j += step) if (ok(list[j])) return list[j];
  return null;
}

// ---- interactive page carousel (the drag follows the finger) ----
export const START_PX = 10; // travel before the page starts to follow the finger
export const COMMIT_FRAC = 0.35; // release past this share of the width: complete the switch
export const FLICK_V = 0.5; // px per ms inward: a quick flick completes it
export const FLICK_MIN_PX = 24; // a flick needs at least this much travel
export const RESIST = 0.3; // at the ends of the roster the page moves this much of the finger
export const RESIST_MAX = 60;

/** Inward distance (>= 0) of a drag: right for a left-edge drag (prev), left for a right-edge (next). */
export function inwardPx(dx, dir) {
  const v = dir === "prev" ? dx : -dx;
  return v > 0 ? v : 0;
}

/** Signed page offset for a drag of `dx`: 1:1 with a neighbor, a short rubber band without one. */
export function dragOffset(dx, dir, hasTarget, width) {
  const inward = inwardPx(dx, dir);
  const o = hasTarget ? Math.min(inward, width) : Math.min(inward * RESIST, RESIST_MAX);
  return dir === "prev" ? o : -o;
}

/** Release decision: true = finish the switch. `inward` px travelled, `v` inward px/ms at release. */
export function snapDecision({ inward, v = 0, width }) {
  if (!(width > 0)) return false;
  if (inward >= width * COMMIT_FRAC) return true;
  return v >= FLICK_V && inward >= FLICK_MIN_PX;
}
