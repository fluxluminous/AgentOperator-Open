// stoptask.js: the Stop task button in the status pill (and the session menu's and a button's
// "Stop the agent's task"). Pure, node tested. The work is the bridge's
// (POST /api/sessions/{id}/stop, app/stoptask.py): one Escape, only while the session works,
// never into a question. It answers in plain sentences; the pill shows a few words for each
// (it shares a phone-width row with the playback bar and must never grow), the sentence is its
// tooltip. While they show, the playback bar steps aside (app.js) so they are never cut.

/** Pill states in which the open session is working on a turn. */
const WORKING_STATES = new Set(["thinking", "queued"]);

/** Show the stop button? pill: computeState(); working: the roster says this session works. */
export function showStop({ pill, working = false, offline = false, hasSession = true }) {
  if (!hasSession || offline) return false;
  return WORKING_STATES.has(pill) || Boolean(working);
}

/** A confirmed stop ends the page's own wait for the reply (the pill's "Thinking", with the stop
 *  button), unless a new turn showed up while the stop was on its way (his queued message going
 *  in, a new send): turnSeq counts those. 2026-11-12, the owner: after [the owner's words, omitted] the pill said
 *  "Thinking" again with the stop beside it, the thinking sound off; the wait was never ended. */
export function stopEndsWait(stopped, seqAtTap, seqNow) {
  return Boolean(stopped) && seqAtTap === seqNow;
}

// The bridge's outcome or refusal code -> the pill's few words.
const SHORT = {
  stopped: "Stopped",
  not_running: "Nothing was running",
  just_stopped: "Already stopped",
  not_confirmed: "It still shows working",
  question: "It's asking you a question",
  menu: "Its terminal shows a menu",
  typing: "Still typing your message",
  in_progress: "Already stopping",
  unknown: "Couldn't tell if working",
  unreadable: "Couldn't read its terminal",
  unreachable: "Couldn't reach the Mac",
  no_pane: "Not in a terminal",
  rate: "Too many stops; wait",
};

/** From the bridge's answer, or the error of a refused stop: { text (the pill's words),
 *  full (the bridge's sentence), stopped, long (show it a little longer than "Stopped") }. */
export function stopResult(res, err = null) {
  if (res && typeof res === "object" && !err) {
    const full = String(res.message || (res.stopped ? "Stopped." : "Nothing was running.")).trim();
    let text = SHORT[res.outcome] || (res.stopped ? "Stopped" : "Nothing was running");
    if (res.stopped && res.queued > 0) text = "Stopped. Yours goes next";
    return { text, full, stopped: Boolean(res.stopped), long: !res.stopped || res.queued > 0 };
  }
  const body = err?.body && typeof err.body === "object" ? err.body : null;
  if ((err?.status === 404 || err?.status === 405) && !body?.code) {
    return { text: "Bridge needs an update", full: "This Mac's bridge needs an update to stop tasks.", stopped: false, long: true };
  }
  const full = String(body?.message || body?.detail || "Could not reach the Mac to stop it.");
  return { text: SHORT[body?.code] || (body ? "Couldn't stop it" : "Couldn't reach the Mac"), full, stopped: false, long: true };
}
