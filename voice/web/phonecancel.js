// phonecancel.js: which phone clips nobody waits for any more (2026-12-12, S-061).
//
// The phone's voice engine makes the sentences it is asked for side by side, sharing it, at about
// real time. On Dec 12 around 2:48 AM (Lightning round) the sentence he waited for came late
// because the engine was still making clips nobody wanted: the next stops' prefetches after he had
// moved past them, and the reply his jump had cut. A shell that can stop a sentence
// (phonetts.js phoneCancel) lets app.js stop those; this file is the pure rule for which ones.
//
// A clip (app.js ttsCache entry) is stopped only when all of these hold:
//  - it is still being made, on the phone (phone > 0): a clip made already is kept; one on the Mac
//    is left alone (the Mac finishes it anyway and the page keeps its audio, as before);
//  - nothing waits for it: no queue item is waiting on it (waiters), no other caller asked for it
//    outside Lightning round's prefetch (claimed);
//  - it is not in the speech queue (playing or queued) nor in a reply paused under his talk
//    (queued: their keys): the reply he is hearing or about to hear is never stopped;
//  - it is not a prefetch of the stop he is at (active) or of the stop that is next (next).

/** Is this clip still wanted? Pure. e: {done, failed, phone, waiters, claimed, group: {key, sid}}. */
export function clipWanted(e, key, { queued = new Set(), active = null, next = null } = {}) {
  if (!e || e.done || e.failed) return true; // nothing being made: nothing to stop
  if (!(e.phone > 0)) return true; // not on the phone's engine (the Mac's, or not started)
  if (e.claimed || e.waiters > 0) return true;
  if (queued.has(key)) return true;
  const g = e.group;
  if (g && ((active && g.sid === active) || (next && g.key === next))) return true;
  return false;
}

/** The clips to stop now: [key, entry] pairs, in cache order. Pure on the map. */
export function unwantedClips(cache, ctx = {}) {
  const out = [];
  for (const [key, e] of cache) if (!clipWanted(e, key, ctx)) out.push([key, e]);
  return out;
}
