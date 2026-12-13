// deliberatetouch.js: while the physical talk button is held, a touch on the screen's talk or
// cancel controls counts only when it is deliberate (B-032).
//
// The owner, Dec 12, 2026 (about 7:45 PM, driving), asked whether a touch as brief as the one that
// cancelled his talk at 5:20 PM should be ignored while he holds the button: "Absolutely. While
// holding the button, the physical button, then touch on the screen button should be very
// deliberate."
//
// The data (his phone's client.log, Dec 12, every finger that took over a button hold and acted,
// 28 of them): his own swipes to cancel or to the text field are quick, 34 to 262 ms (12 of them
// under 100 ms), but they travel far, 109 to 224 px. The touch that cut his talk at 5:20:54 PM
// slid 76 px (dx 33, dy -69) in 57 ms on the mic button. Time alone cannot tell them apart (a
// floor of 100 ms would have thrown away 12 of his real swipes that day), so a slide must be both:
//  - on the glass at least MIN_MS (26 of his 27 real swipes took 53 ms or more; one took 34 ms and
//    would now be ignored; a tenth of all his taps that day were 24 ms or less), and
//  - at least SLIDE_MIN_PX long from where the finger landed (between the 76 px brush and his
//    shortest real swipe, 109 px; the slide arms at 60 px up or down, 80 px sideways, as before).
// A tap on a control (the cancel bar) must last MIN_MS and stay within TAP_MOVE_PX.
// Only while a physical button (or the Space key) holds the talk; a finger's own hold is untouched.
// Pure; tests/deliberatetouch.test.mjs.

export const MIN_MS = 50;
export const SLIDE_MIN_PX = 90;
export const TAP_MOVE_PX = 12;

const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** A finger's slide during a button hold: does it act? {ok, why: "" | "short" | "small"}. */
export function slideCounts({ ms, dx = 0, dy = 0 } = {}) {
  if (!(n(ms) >= MIN_MS)) return { ok: false, why: "short" };
  if (Math.hypot(n(dx), n(dy)) < SLIDE_MIN_PX) return { ok: false, why: "small" };
  return { ok: true, why: "" };
}

/** A tap on a control during a button hold: does it act? {ok, why: "" | "short" | "slid"}. */
export function tapCounts({ ms, dx = 0, dy = 0 } = {}) {
  if (!(n(ms) >= MIN_MS)) return { ok: false, why: "short" };
  if (Math.hypot(n(dx), n(dy)) > TAP_MOVE_PX) return { ok: false, why: "slid" };
  return { ok: true, why: "" };
}

/** The log record of an ignored touch (client.log event "hold-touch-ignored"). */
export function ignoredRecord({ control, gesture = null, ms, dx = 0, dy = 0, why }) {
  return { control, gesture: gesture || undefined, ms: Math.round(n(ms)), dx: Math.round(n(dx)), dy: Math.round(n(dy)), why,
    minMs: MIN_MS, minPx: control === "mic" ? SLIDE_MIN_PX : undefined, maxPx: control === "mic" ? undefined : TAP_MOVE_PX };
}

/** Times a control's touches: () => {ms, dx, dy} of the last touch that ended on it (for its click). */
export function tapTimer(el, now = () => performance.now()) {
  let down = null;
  let last = { ms: 0, dx: 0, dy: 0 };
  el.addEventListener("pointerdown", (e) => (down = { at: now(), x: e.clientX, y: e.clientY }));
  el.addEventListener("pointerup", (e) => {
    if (down) last = { ms: now() - down.at, dx: e.clientX - down.x, dy: e.clientY - down.y };
    down = null;
  });
  return () => last;
}
