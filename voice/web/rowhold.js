// rowhold.js: press and hold a session's row in the Sessions list to talk to THAT session
// (the owner, 2026-11-11: [the owner's words, omitted]
// ). Pure rules; app.js owns the capture (the mic
// button's hold machinery with a target), the row states and the send.
//
// A press on a row starts capture at once (the first word is kept). It is:
//   a tap    released before ROW_HOLD_MS with no move: opens the session, as before
//   a scroll moved more than ROW_SLOP_PX before ROW_HOLD_MS: the list scrolls, nothing is kept
//   a hold   still at ROW_HOLD_MS: "Listening" on the row; from then on the list does not scroll
// While holding, a slide sideways of ROW_CANCEL_PX or more arms cancel (sliding back un-arms);
// the release sends, or with cancel armed sends nothing.

export const ROW_SLOP_PX = 10; // under the browser's own pan slop, so the scroll is never half started
export const ROW_CANCEL_PX = 80;

/** A pointer move during a row press. dx, dy from the press point; confirmed: the hold began.
 * -> "scroll" (before the hold: let the list scroll, drop the capture) | "cancel" (armed) |
 *    "send" (holding, not armed) | null (nothing changes yet). */
export function rowMove({ dx = 0, dy = 0, confirmed = false, slopPx = ROW_SLOP_PX, cancelPx = ROW_CANCEL_PX } = {}) {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (!confirmed) return Math.hypot(ax, ay) > slopPx ? "scroll" : null;
  return ax >= cancelPx && ax >= ay ? "cancel" : "send";
}

/** How a row press ended. -> "tap" | "scroll" | "hold" (send) | "cancel". */
export function rowPressEnd({ moved = false, confirmed = false, armed = null, lost = false } = {}) {
  if (moved) return "scroll";
  if (!confirmed) return lost ? "scroll" : "tap"; // a pointercancel before the hold: the system took it (a pan)
  return armed === "cancel" ? "cancel" : "hold";
}

/** Why a row cannot take a held message, in one plain sentence ("" when it can).
 * attachable: isAttachable(s); why: notAttachableText(s, "It") for that case. */
export function rowTalkBlock(s, { attachable = false, why = "" } = {}) {
  if (!s) return "That session is gone.";
  if (s.internal) return "It is one of the fleet's own runs, so it can't take a message.";
  if (s.state === "closed") return "It is closed, so it can't take a message.";
  if (!attachable) return why || "It can't take a message from here.";
  return "";
}

/** The row's own words for its state while a held message goes to it. */
export const ROW_TALK_TEXT = {
  listening: "Listening. Slide sideways to cancel",
  cancel: "Release to cancel",
  sending: "Sending",
  sent: "Sent ✓",
};
