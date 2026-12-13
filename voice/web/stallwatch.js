// stallwatch.js: pure rules for a page that started but cannot reach the Mac (I-071).
//
// Dec 10, 11:15 AM: bluemac's Mac app showed no sessions and "Starting..." and stayed that way;
// closing and reopening the window only showed the same window (closing hides it). The page had
// reloaded for an update at 7:26:36 PM the day before, right into a bridge restart, and from then
// on no request of it reached the bridge (16 hours). The owner had to ask for help. And a page that is
// up can be left on dead connections after the Mac changes networks: every request hangs.
//
// The rule, after the page loads and again after an online event, a return to the foreground or
// a wake from sleep (a timer that jumped): the bridge must answer an HTTP request of this page
// and boot must have finished.
//   STALL_RETRY_MS (12 s) with neither: the first reads again (fresh requests, each with a timeout).
//   STALL_RELOAD_MS (24 s) still nothing: a fresh page (or, in the Mac app, a fresh network
//     process and page), once, and never while he talks, dictates, a reply plays, or there is
//     unsent text. The app says "Reconnecting to the Mac" meanwhile.
// Reloads in a row are spaced by stallGapMs: 1 min, then 2, 4, capped at 5 (never a loop faster
// than once a minute); a page that comes up healthy starts the count over.

export const STALL_RETRY_MS = 12000;
export const STALL_RELOAD_MS = 24000;
export const STALL_HOLD_RECHECK_MS = 2000;
export const STALL_GAP_FIRST_MS = 60000;
export const STALL_GAP_CAP_MS = 300000;
export const STALL_KEY = "fleetvoice.stallReload"; // sessionStorage {n, at}; index.html uses the same
export const WAKE_GAP_MS = 20000; // a 1 s timer that ran this late: the Mac slept

/** How long after the last stall reload (n of them in a row) the next one may go. */
export function stallGapMs(n) {
  if (!(n > 0)) return 0;
  return Math.min(STALL_GAP_CAP_MS, STALL_GAP_FIRST_MS * 2 ** (n - 1));
}

/** The stored streak of stall reloads ({n, at}), from sessionStorage's raw text. */
export function readStreak(raw) {
  try {
    const r = JSON.parse(raw || "null");
    if (r && Number.isFinite(r.n) && Number.isFinite(r.at)) return { n: r.n, at: r.at };
  } catch {}
  return { n: 0, at: 0 };
}

/**
 * The next step of the watch.
 *   now, since: now and when the watch began (load, online, visible, wake)
 *   bootDone: boot's first reads have finished
 *   answeredAt: when the bridge last answered an HTTP request of this page
 *   retried: the first reads were already done again in this watch
 *   streak: {n, at} of stall reloads in a row
 *   hold: why a reload must wait now ("recording", "playing", "unsent", ...), or ""
 * Returns {step, waitMs}: step "ok" | "wait" | "retry" | "backoff" | "held" | "reload".
 */
export function stallStep({ now, since, bootDone = false, answeredAt = 0, retried = false, streak = { n: 0, at: 0 }, hold = "" } = {}) {
  if (bootDone && answeredAt >= since) return { step: "ok", waitMs: 0 };
  const age = now - since;
  if (age < STALL_RETRY_MS) return { step: "wait", waitMs: STALL_RETRY_MS - age };
  if (!retried) return { step: "retry", waitMs: STALL_RELOAD_MS - age > 0 ? STALL_RELOAD_MS - age : 0 };
  if (age < STALL_RELOAD_MS) return { step: "wait", waitMs: STALL_RELOAD_MS - age };
  const gapLeft = (streak?.at || 0) + stallGapMs(streak?.n || 0) - now;
  if (gapLeft > 0) return { step: "backoff", waitMs: gapLeft };
  if (hold) return { step: "held", waitMs: STALL_HOLD_RECHECK_MS };
  return { step: "reload", waitMs: 0 };
}

/** What a reload should do: "native" (the Mac app makes a fresh network process and page, also
 *  when the bridge did not answer: its loader page waits for the Mac by itself), "reload" (the
 *  bridge answered, a fresh page will load), or "wait" (no answer: a reload would land on an
 *  error page with nothing left to retry; the link banner and its retries go on). */
export function reloadHow({ native = false, reachable = false } = {}) {
  if (native) return "native";
  return reachable ? "reload" : "wait";
}

/** Why a stall reload must wait, or "" (the facts of the page now). */
export function stallHold({ recording = false, talking = false, playing = false, unsent = false, hiddenInApp = false, updating = false } = {}) {
  if (recording) return "recording";
  if (talking) return "talking";
  if (playing) return "playing";
  if (unsent) return "unsent";
  if (hiddenInApp) return "hidden";
  if (updating) return "updating";
  return "";
}
