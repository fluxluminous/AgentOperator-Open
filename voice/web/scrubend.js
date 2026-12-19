// scrubend.js: how a scrub (a sideways drag on the transcript while a reply plays) ends, and
// the words on its floating label. Pure, no DOM.
//
// His screen recording and the phone's log: at 11:16:04 a resting finger on the
// transcript drifted 26 px left and 22 px down, which started a scrub ("back 1"). iOS then
// dropped both the pointerup and the pointercancel of that finger (trace.js logged the gesture
// "lost"), so the scrub never ended: its label stayed over the text for good, and the app still
// believed he was scrubbing. Every later sentence end (the highlight unwrapped, a layout change)
// then put the highlight back on the scrubbed-to sentence of an older reply, and the view chased
// up to it and back down to the new sentence: the jump up at each sentence end.
//
// A scrub now also ends when no finger is left on the glass and no pointer event came within
// trace.js LOST_MS, or when a new press begins while an old scrub is still open. Such an end
// cannot tell a deliberate release from a dropped one, so it never moves playback: speech goes
// on where it was (no repeated sentence he did not ask for), and the label goes at once.

/** What the end of a scrub does. how: "up" (his finger lifted, the pointerup came), "cancel"
 * (pointercancel), "lost" (no finger left and no pointer event: iOS dropped them), "stale" (a new
 * press found the old scrub still open), "select" (the system took the still finger for a text
 * selection, scrubhold.js). steps: sentences moved from where playback was.
 * Returns "jump" (read on from the scrubbed-to sentence) or "resume" (carry on where it was). */
export function scrubRelease(how, steps) {
  if (how === "lost" || how === "stale" || how === "select") return "resume";
  return steps ? "jump" : "resume";
}

/** The floating label while he scrubs, in plain words (it was "back 1", "ahead 2", "here"). */
export function scrubLabel(steps) {
  const n = Math.abs(steps);
  if (!n) return "This sentence";
  return `${steps < 0 ? "Back" : "Ahead"} ${n} sentence${n === 1 ? "" : "s"}`;
}

/** Turns a scrub ahead skipped past: held in the queue before the release, gone from it after
 * (the read on from the scrubbed-to sentence carries the rest). His slide ahead is his choice, so
 * their unheard sentences are settled as skipped, never offered again later (2026-12-17 12:30 PM,
 * The Examiner: a slide ahead skipped the end of an owed earlier reply, the latest reply played to
 * its end, and the once-a-second safety net then played the skipped end: "it finished its voice
 * dictation and then jumped back to something earlier, unprompted").
 * before, after: queue items ({ sid?, meta: { turn_id, sid?, system? } }); a slide back skips
 * nothing. Returns turn ids as strings. */
export function scrubSkippedTurns(before = [], after = [], steps = 0, sid = null) {
  if (!(steps > 0)) return [];
  const turnOf = (x) => (x?.meta && x.meta.turn_id != null && !x.meta.system ? String(x.meta.turn_id) : null);
  const ofSid = (x) => sid == null || (x.sid ?? x.meta?.sid ?? sid) === sid;
  const kept = new Set((after || []).map(turnOf).filter(Boolean));
  const out = [];
  for (const x of before || []) {
    const t = turnOf(x);
    if (t && ofSid(x) && !kept.has(t) && !out.includes(t)) out.push(t);
  }
  return out;
}
