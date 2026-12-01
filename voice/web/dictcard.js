// dictcard.js: the words being dictated, shown in the talk button's own frame (people
// swiping to cancel or to move the words into text tend to drag the text itself, so the
// live text lives in the button).
// While a hold talks (a finger on the mic, or a Bluetooth button), the button grows upward into
// a card that holds the live words, and the whole frame follows the finger for the hold's
// gestures. The gestures themselves are unchanged (micstart.js swipeGesture decides them).
// Setting "Show dictation in the button" (pref dictInButton, on by default); off, the live
// words are the grey line in the transcript, as before.
// (Pure; node tested: tests/dictcard.test.mjs.)

export const PREF_KEY = "dictInButton";

/** The setting as stored (prefs.get(PREF_KEY, true)): only an explicit false turns it off. */
export function dictInButtonOn(stored) {
  return stored !== false;
}

/** Who holds the talk the card is for: "finger" (a finger on the screen's button: the words sit
 *  above it, never under the thumb), "button" (a Bluetooth button or Space alone: no finger on the
 *  glass), or null (no card: no hold, released, a row's hold, or the setting off). */
export function cardMode({ on = true, hold = null, fingers = 0 } = {}) {
  if (!on || !hold || !hold.confirmed || hold.released || hold.target || hold.cancelled) return null;
  return fingers > 0 ? "finger" : "button";
}

/** The card's tallest: about five lines, or 40 percent of the screen when that is less. */
export function cardMaxHeight(linePx, viewportH, { lines = 5, share = 0.4 } = {}) {
  return Math.max(linePx, Math.floor(Math.min(lines * linePx, share * viewportH)));
}

/** One axis of the frame's follow: 1:1 up to `free` px, then a soft pull (half as far, at most
 *  `free` more). Past the threshold it still moves, so the owner feels the edge without a wall. */
function follow(d, free) {
  const a = Math.abs(d);
  if (a <= free) return d;
  return Math.sign(d) * (free + Math.min(free, (a - free) * 0.5));
}

/** Where the frame (the card and the button) is drawn for the finger's drag from where it
 *  landed. Up and down follow freely to `free` px (past the 60 px swipe threshold, so arming
 *  shows as movement); down stops at `maxDown` (the text field's top, so nothing slides off
 *  screen); sideways follows the same way. */
export function frameOffset(dx, dy, { free = 90, maxDown = Infinity } = {}) {
  const x = follow(dx || 0, free);
  let y = follow(dy || 0, free);
  if (y > maxDown) y = Math.max(0, maxDown);
  return { x: Math.round(x), y: Math.round(y) };
}
