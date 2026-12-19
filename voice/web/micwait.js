// micwait.js: every mic "connecting" state ends (pure decisions, no DOM). 2026-12-06.
//
//
// The diagnosis (mic-connecting-and-old-reply-2026-12-05.md) found states with no exit:
//  - "Mic paused..." (micHealth "recovering") and "Starting..." (micHealth "starting"): the
//    native rebuild funnel declined every second ("alive", "spaced", "starting") and nothing
//    ever escalated. Now: after MIC_STUCK_MS in one of them the step itself is retried with a
//    forced rebuild (the funnel's "alive" and "spaced" no longer decline it), again every
//    MIC_STUCK_MS; the third failed restart makes it "lost", which the automatic retries own.
//  - A native op reported "hung" and never "unhung": the funnel said "starting" for good.
//    Now a hung mark older than HUNG_LIMIT_MS no longer counts as a start in progress.
//  - A label set directly (setMicLabel outside renderMic) outlived its state. Now it lives
//    LABEL_LIFE_MS, then the button is drawn again from the state (unless a start or a
//    recovery is still running, then it looks again later).
//  - The automatic retries waited 30 s between tries after the first three (1, 3, 10 s).
//    Now every MIC_BACKOFF_STEADY_MS (10 s). "Mic failed, tap to retry" is unchanged (3 min).
// And the holds of pure digital silence (weird-things finding 6; 4 of 15 empty holds at
// -113 to -120 dB, no mic-outage logged, he repeated himself): a hold at or below
// ZERO_HOLD_DB lasting ZERO_HOLD_MIN_SEC or more is a mic failure, not "nothing said".

export const MIC_STUCK_MS = 10000; // "Starting..." or "Mic paused..." this long: retry the step itself
export const HUNG_LIMIT_MS = 20000; // a native op "hung" this long, with no "unhung": stop waiting on it
export const LABEL_LIFE_MS = 5000; // a label set outside renderMic is drawn again from the state after this
export const LABEL_LONG_MS = 10000; // a connecting label on screen this long: one mic-label-long event
export const MIC_BACKOFF_MS = [1000, 3000, 10000]; // automatic retries after a lost mic: first three
export const MIC_BACKOFF_STEADY_MS = 10000; // then this often (was 30 s)
export const ZERO_HOLD_DB = -110; // RMS at or below this: digital silence (a live mic in a quiet room is above -95)
export const ZERO_HOLD_MIN_SEC = 0.5; // shorter holds are taps, not talk

const STUCK = new Set(["starting", "recovering"]);

/**
 * One look at a mic that is on but has no frames.
 *   health: state.micHealth ("ok" | "starting" | "recovering" | "lost")
 *   stuckMs: how long it has been in this stuck stretch (0: just began)
 * Returns "wait" (keep the usual handling) or "force" (retry the step now, forced).
 */
export function stuckStep({ health, stuckMs = 0 } = {}) {
  if (!STUCK.has(health)) return "wait";
  return stuckMs >= MIC_STUCK_MS ? "force" : "wait";
}

/** The automatic retry wait after attempt n (1-based): 1 s, 3 s, 10 s, then every 10 s. */
export function autoRetryMs(attempt) {
  return MIC_BACKOFF_MS[attempt] ?? MIC_BACKOFF_STEADY_MS;
}

/** A native op marked hung at hungAt (performance time, 0: none) still counts as a start in
 * progress only for HUNG_LIMIT_MS. */
export function hungCounts(hungAt, now) {
  return Boolean(hungAt) && now - hungAt < HUNG_LIMIT_MS;
}

/** A label that says the mic is on its way (the ones that must end by themselves). */
export function connectingLabel(text) {
  return /^(Starting|Still connecting|Resuming audio|Reconnecting the microphone|Mic paused)/.test(String(text || ""));
}

/**
 * The label life: what to do LABEL_LIFE_MS after a direct setMicLabel.
 *   same: the label equals what the state would draw now
 *   busy: a start, a recovery or a restart is still running
 * Returns "keep" (nothing to do), "later" (look again in LABEL_LIFE_MS) or "redraw".
 */
export function labelLife({ same, busy }) {
  if (same) return "keep";
  return busy ? "later" : "redraw";
}

/** A hold recorded at rmsDb dBFS for sec seconds came out as pure digital silence: the mic
 * sent zeros, so it is a mic failure. */
export function zeroHold(rmsDb, sec) {
  return Number.isFinite(rmsDb) && rmsDb <= ZERO_HOLD_DB && sec >= ZERO_HOLD_MIN_SEC;
}

// The mic trouble labels tell the truth (2026-12-16, L-312). During a presentation with a wired
// display the shell ran a second page; the page on the phone got no frames (the shell sent them
// to the other page) and said "Reconnecting the microphone" while every press of the button was
// recorded and sent. A trouble label now needs the absence of every sign that the mic works.
export const MIC_WORKS_FRAME_MS = 1500; // a frame this recent: the mic works (the stall watch's own gap)
export const MIC_WORKS_CAPTURE_MS = 5000; // a recording with sound this recent: the mic works
export const SHELL_INPUT_MS = 2000; // the shell's mic delivered input this recently
export const SHELL_STATUS_LIFE_MS = 4000; // an older shell answer proves nothing

/**
 * Why the mic works now, or "" when nothing shows it does.
 *   frameAgoMs: since the last frame the speech detector saw on this page
 *   captureAgoMs: since the last recording on this page that held sound (a hold, an utterance)
 *   rawAgoMs: since the last raw frame from the shell reached this page
 *   shell: the shell's own answer {at, running, inputAgeMs, micOutage, interrupted}, or null
 * "frames" and "capture" are this page's own evidence. "elsewhere": this page gets no frames but
 * the shell's mic hears, so another page of the app gets them; this page must defer (no rebuild,
 * no trouble label). The shell counts only while this page gets no raw frames, so a page whose
 * detector is stuck on frames it does receive still recovers the old way.
 */
export function micWorks({ frameAgoMs = Infinity, captureAgoMs = Infinity, rawAgoMs = Infinity, shell = null, now = 0 } = {}) {
  if (frameAgoMs < MIC_WORKS_FRAME_MS) return "frames";
  if (captureAgoMs < MIC_WORKS_CAPTURE_MS) return "capture";
  if (!shell || rawAgoMs < MIC_WORKS_FRAME_MS) return "";
  if (!(now - shell.at < SHELL_STATUS_LIFE_MS)) return "";
  if (!shell.running || shell.micOutage || shell.interrupted) return "";
  return shell.inputAgeMs >= 0 && shell.inputAgeMs < SHELL_INPUT_MS ? "elsewhere" : "";
}

/** A label that says the mic does not work. Never drawn while micWorks gives a reason. */
export function troubleLabel(text) {
  return /^(Reconnecting the microphone|Mic paused|Mic failed)/.test(String(text || ""));
}
