// errtext.js: what a failure means, in plain words (pure, node tested). The raw text
// ("GET api/machines failed (404): not found", "Failed to fetch", "Load failed") goes to
// the client log only; the screen gets one short sentence saying what happened.

/** The request never reached the Mac (no network, the bridge down or restarting). */
export function isNetErr(err) {
  if (err && err.status) return false; // the Mac answered, with an error
  const s = String((err && err.message) || err || "");
  return /failed to fetch|load failed|networkerror|network connection was lost|network request failed|internet connection appears to be offline|could not connect to the server|the operation couldn.t be completed|timed? ?out|aborted/i.test(s);
}

/** A short reason to add after a sentence of our own, or "" when there is nothing plain to
 *  say. The bridge's own detail is used only when it already reads as a sentence for people. */
export function plainReason(err) {
  if (isNetErr(err)) return "The Mac can't be reached.";
  const st = err && err.status;
  const detail = String((err && err.detail) || "").trim();
  if (st === 503) return "The Mac is busy restarting.";
  if (st >= 500) return "The Mac had a problem.";
  if (detail && detail.length <= 120 && /^[A-Z][^{}<>\[\]/\\_=]*[.!?]?$/.test(detail) && /\s/.test(detail)) {
    return /[.!?]$/.test(detail) ? detail : `${detail}.`;
  }
  return "";
}

/** `lead` (a sentence of ours: "Couldn't load the voices.") plus the plain reason, if any. */
export function plainError(lead, err) {
  const r = plainReason(err);
  return r ? `${lead} ${r}` : lead;
}
