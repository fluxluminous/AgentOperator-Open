// handedness.js: the playback row's order for the hand that holds the phone (Dec 6, 2026).
//
// The owner, about 1:45 AM: [the owner's words, omitted]
//
//
//
// 
// Label approved the same night ("Yeah, that's good."): "Handedness", "Left" / "Right".
//
// Setting "handedness" (synced, per device; bridge settings.py): "left" (default) or "right".
//   left:  speed chip, previous, play, stop, next (and the amber next-agent button), status pill
//   right: status pill, previous, play, stop, next (next agent), speed chip (the order until Dec 6)
// One line (Dec 6, about 11:20 AM, the owner: [the owner's words, omitted]
//
// ): the controls at one side, the pill at the other side of the same row, the
// pill taking the room left and shortening with an ellipsis. When the room is short of the pill's
// widest common state the gaps tighten first ("tight"); only when even PILL_MIN cannot fit does the
// pill take its own line above the controls ("stack"). pillLayout. Pure; node tested
// (tests/handedness.test.mjs).

export const SETTING = "handedness";
export const HANDS = ["left", "right"];
export const DEFAULT_HAND = "left";

/** The pill's common states: the row loosens its gaps only when the widest of them fits whole. */
export const PILL_STATES = ["Waiting for Hey", "Reconnecting", "Tap to start", "Holding: unsent text"];
/** The narrowest the pill may get beside the controls (dot and a few letters) before it wraps. */
export const PILL_MIN = 96;
/** The space between the controls and the pill. */
export const PILL_GAP = 6;

/** A stored value as a hand: "right" only when it says so; anything else is the default. */
export function handOf(v) {
  return v === "right" ? "right" : DEFAULT_HAND;
}

/** How the playback row holds the pill: "loose" (normal gaps; the widest common state fits whole),
 *  "tight" (gaps and side padding tightened; the pill shortens with an ellipsis, never under min)
 *  or "stack" (not even min fits: the pill on its own line above the controls). loose / tight:
 *  { row, bar } measured widths in each spacing; pillWidth: the widest common state, chrome
 *  included; short: a short window (keyboard, phone on its side) never stacks. */
export function pillLayout({ loose = {}, tight = {}, pillWidth = 0, gap = PILL_GAP, min = PILL_MIN, short = false } = {}) {
  const room = (m) => (m.row > 0 && m.bar > 0 ? m.row - m.bar - gap : Infinity);
  if (room(loose) >= pillWidth) return "loose";
  if (short || room(tight) >= min) return "tight";
  return "stack";
}
