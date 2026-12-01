// taptoggle.js: one gesture, a quick tap on the transcript text, is play and pause, pure.
// app.js measures the touch and acts through the transport bar's own pause/resume and the
// shared play path (readFrom), so the bar, the pill and the per-bubble play buttons stay in step.
//
// While an agent is talking, a quick tap on the text pauses it; the same quick tap on a
// bubble plays it.
//
//   speaking          a tap anywhere on the text pauses (a different bubble too: it just pauses)
//   paused            a tap on the paused bubble resumes where it paused; a tap on a different
//                     reply plays that one from the tapped word (the paused one is replaced and
//                     stays unheard or replayable by the usual rules); a tap elsewhere resumes
//   nothing loaded    a tap on a reply plays it from the tapped word; elsewhere nothing
// A lost headset holds like a pause: resuming then is "play on this phone", as the bar's button.
// Long-press still reads from the caret (nothing loaded); a horizontal drag still scrubs.

export const TAP_MOVE_PX = 10; // more movement than this is a drag or a scroll
export const TAP_MAX_MS = 300; // held longer than this is a long-press (text selection, read from here)
export const DOUBLE_TAP_MS = 300; // a second tap this soon is a double tap (selects a word): neither tap counts

/** A tap on these is never a play/pause tap: links, buttons, images, the play button, inline
 * code (a tap copies it), notices and anything else interactive. */
export const NOT_A_TEXT_TAP = [
  "a", "button", "input", "select", "textarea", "label", "summary", "video", "audio", "img",
  "[role=button]", "[role=link]", "[contenteditable]", "[tabindex]:not(#transcript)",
  ".replay-btn", ".aimg", ".att-strip", ".code-copy", ".msg-copy", ".notice-x", ".held-chip-wrap", ".jump-now",
].join(", ");

/** Is this press a quick text tap? p: the press as measured (dx, dy px; ms down to up;
 * cancelled: the browser took it for a scroll) and the context at the press: interactive (on a
 * link, button, image...), selected (a text selection was up, so the tap only clears it), hold
 * (the mic is held), readMode, scrubbing. */
export function isQuickTap(p) {
  if (!p || p.cancelled) return false;
  if (p.interactive || p.selected || p.hold || p.readMode || p.scrubbing) return false;
  if (!(p.ms >= 0) || p.ms >= TAP_MAX_MS) return false;
  return Math.hypot(p.dx || 0, p.dy || 0) < TAP_MOVE_PX;
}

/** A second press soon after a tap, near it: a double tap (word selection), so the first tap
 * is not acted on either. */
export function isSecondTap(first, x, y, now) {
  if (!first) return false;
  return now - first.at < DOUBLE_TAP_MS && Math.hypot(x - first.x, y - first.y) < 3 * TAP_MOVE_PX;
}

/** What a quick tap does. f: active (a reply playing, on its way or paused), paused (held by
 * the owner, the lock screen or the system), routeHeld (held by a lost headset), onBubble (the tap
 * landed on a reply with text), onCurrent (on the reply being or last spoken).
 * Returns "pause" | "resume" | "play-on-phone" | "play-here" | null. */
export function textTapAction(f) {
  if (!f.active) return f.onBubble ? "play-here" : null;
  if (!f.paused && !f.routeHeld) return "pause";
  if (f.onBubble && !f.onCurrent) return "play-here";
  return f.routeHeld ? "play-on-phone" : "resume";
}

// A single press with nothing speaking and nothing paused (the Bluetooth talk key, a tap on the
// mic button) plays the topmost agent reply visible on screen, from its start (playing
// the unheard one instead is a later improvement).
/** A bubble counts as visible when this much of it (or all of it, if shorter) is in view. */
export const TOP_VISIBLE_MIN_PX = 24;
/** items: the transcript's bubbles in order, { reply (an agent reply with text), top, bottom }
 *  (px, the same frame as view); view: { top, bottom } of the transcript's visible area.
 *  -> the index of the first reply whose text is in view, reading from the top, or -1. */
export function topVisibleReply(items, view, minPx = TOP_VISIBLE_MIN_PX) {
  if (!Array.isArray(items) || !view) return -1;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it?.reply) continue;
    const shown = Math.min(it.bottom, view.bottom) - Math.max(it.top, view.top);
    if (shown >= Math.min(minPx, Math.max(1, it.bottom - it.top))) return i;
  }
  return -1;
}
