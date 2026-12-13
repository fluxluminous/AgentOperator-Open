// cutoff.js: a recording cut off by something other than the owner (the app went to the
// background, the phone locked, an audio interruption, the microphone stopped) is kept and
// sent, marked, never dropped. The owner 2026-11-10: [the owner's words, omitted]
// , and "If it fails to send
// should keep trying to send." The page side is in app.js (cutCapture, deliverCut).

/** What the agent sees after his words: the message may stop mid-sentence. */
export const CUT_SUFFIX = " [recording cut off]";

const LABELS = {
  background: "cut off when the app went to the background",
  closed: "cut off when the page closed",
  interrupted: "cut off by an audio interruption",
  "mic-stopped": "cut off when the microphone stopped",
  "focus-lost": "cut off when the app lost focus",
  "hold-lost": "cut off when the hold was interrupted",
};

/** The small plain marker on his bubble. */
export function cutLabel(cause) {
  return LABELS[cause] || "cut off";
}

/** His words as they are, then the plain suffix. */
export function cutAgentText(words) {
  return `${String(words || "").trim()}${CUT_SUFFIX}`;
}

/** The words of a cut message: the dictated parts already heard, then the clip's words. */
export function cutWords(prefix, clipWords) {
  return [prefix, clipWords].map((s) => String(s || "").trim()).filter(Boolean).join(" ");
}

/** Causes after which the page used to finish a press the ordinary way (a release). */
const RELEASE_CAUSES = new Set(["background", "closed", "focus-lost"]);

/**
 * What a cut takes (pure). facts:
 *   hold: {confirmed, released, cancelled, gesture, error} | null  (a press of the mic)
 *   seg: a hands-free clip is open
 *   standbyIdle: Off, listening only for "Hey ..." (an open clip there is addressed to no one)
 *   dict: a message is open (after a wake, a follow-up, a tap to talk, the watch) with words
 *         heard or being transcribed
 *   captureStops: capture really ends with this cause (the native mic in the background, an
 *         interruption, a stopped mic). Otherwise only a press is cut (its finger is gone).
 *   hold.button: a Bluetooth button holds the press. It still holds when the app leaves the
 *         screen and its release still arrives, so leaving the app cuts it only when capture
 *         really stops (the owner, 2026-11-22: his button hold was sent half-said when he switched
 *         to another app mid-sentence).
 * Returns "hold" | "seg" | "dict" | "release" (the press is not a hold yet, or was swiped:
 * the ordinary release handles it, as before) | null (nothing to keep).
 */
export function cutTarget({ cause, hold = null, seg = false, standbyIdle = false, dict = false, captureStops = false }) {
  if (hold && !hold.released && hold.button && (cause === "background" || cause === "focus-lost") && !captureStops) return null; // recording goes on
  if (hold && !hold.released) {
    if (hold.confirmed && !hold.cancelled && !hold.gesture && !hold.error) return "hold";
    return RELEASE_CAUSES.has(cause) ? "release" : null;
  }
  if (!captureStops) return null;
  if (seg && (dict || !standbyIdle)) return "seg";
  if (dict) return "dict";
  return null;
}

/** A cut hold is wake-checked (as a released hold is) only when it is a press's own clip: no
 * words of an open message before it, not a relayed note, not a clip that was woken early. */
export function cutChecksWake(it) {
  return Boolean(it && it.kind === "hold" && !it.prefix && it.relayFrom == null && !it.early);
}

// A cut hold that began "Hey <agent>" (the owner, 2026-11-12: at 13:41 his button hold [the owner's words, omitted]
// was cut by a tap and sent as text to OperatorLab). Within this long of the cut it is the wake
// it would have been on release; later (a retry after a reload, the network back) only the words
// after the name go to that agent, with no switch.
export const CUT_WAKE_FRESH_MS = 30000;

/**
 * What a cut hold whose words began with a wake does (pure). wake: the bridge's match ({id,
 * rest}); payload: the words after the name, filler dropped. Returns {action: "wake"} (fresh:
 * switch exactly as a spoken wake), {action: "send", sid, words} (late: the words to that agent)
 * or {action: "drop"} (late and nothing after the name: a wake that is old news), or null (no
 * wake: send as usual).
 */
export function cutWakeAction(it, wake, payload, now = Date.now()) {
  if (!wake?.id || !cutChecksWake(it)) return null;
  if (now - (it.created || 0) <= CUT_WAKE_FRESH_MS && (it.attempts || 1) <= 1) return { action: "wake" };
  const words = String(payload || "").trim();
  return words ? { action: "send", sid: wake.id, words } : { action: "drop" };
}

/** Retry spacing for a cut message that did not go out: 5 s, doubling, at most 60 s. */
export function nextCutRetryMs(prevMs) {
  return prevMs ? Math.min(60000, prevMs * 2) : 5000;
}
