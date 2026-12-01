// releasetail.js: a hold released while the owner is still talking (a cut-off message).
// The owner's finger lifted within about a second of their last word and the clip went as it was: the
// end of the sentence was never recorded. Now, when the detector heard speech in the last
// 400 ms before the lift, the release does not cut at once: capture goes on through a short
// grace tail. Most releases come right at the last word, so the tail is short and silent unless
// there is evidence of a slip:
//  - no speech after the lift (the normal end of a sentence): the tail ends 350 ms after the
//    last voiced frame and the clip goes at once (before this it always waited 300 ms);
//  - speech after the lift (the owner kept talking, the finger came off): "Still listening..." until
//    600 ms of quiet or 2.5 s after the lift, and the send is held until 1.5 s after the lift,
//    so a quick re-press (a slipped finger, a re-grip) continues the same message.
// A release when the owner was already quiet sends at once, exactly as before. Pure: times are arguments.

export const RELEASE_TAIL = {
  recentMs: 400, // speech this recent at the lift: the owner may still be talking
  settleMs: 350, // no speech after the lift: the tail ends this long after the last voiced frame
  quietMs: 600, // speech after the lift: the tail ends after this much quiet
  maxMs: 2500, // ... or this long after the lift, whatever the owner does
  rejoinMs: 1500, // a slip: a press this soon after the lift continues the same message
  afterLiftMs: 120, // speech counts as after the lift only past this (frames arrive in batches)
  liveMs: 300, // the detector's frames are live (a cold hold from Mic off has none)
  lostMs: 500, // frames stopped this long: the capture is gone, the tail ends
};

/** At a hold's release. msSinceSpeech: since the detector last heard speech during this hold
 * (null when it heard none, or when no detector runs). grace: run a tail before the send. */
export function releaseDecision({ now, holdStartAt = 0, lastVoicedAt = 0, lastFrameAt = 0, sends = true, button = false }, cfg = RELEASE_TAIL) {
  const detector = Boolean(lastFrameAt) && now - lastFrameAt < cfg.liveMs;
  const heard = Boolean(lastVoicedAt) && lastVoicedAt >= holdStartAt;
  const msSinceSpeech = heard ? Math.max(0, Math.round(now - lastVoicedAt)) : null;
  const grace = Boolean(sends && !button && detector && msSinceSpeech != null && msSinceSpeech <= cfg.recentMs);
  return { msSinceSpeech, detector, grace };
}

/** A new tail, at the lift. */
export function newTail(releasedAt) {
  return { releasedAt, phase: "grace", graceEndAt: 0, why: null, done: false, heardAfterLift: false };
}

/** One step of the tail: a new tail object. phase "grace" (still listening), then, only for a
 * slip (speech after the lift, or the hard limit), "window" (quiet, waiting out the re-press
 * window); done once the send may go. why: how the grace ended ("quiet", "limit" or "lost").
 * Speech heard again in the window goes back to grace. */
export function tailStep(t, { now, lastVoicedAt = 0, lastFrameAt = 0 }, cfg = RELEASE_TAIL) {
  if (!t || t.done) return t;
  const sinceLift = now - t.releasedAt;
  const lost = !lastFrameAt || now - lastFrameAt >= cfg.lostMs;
  let n = { ...t, heardAfterLift: t.heardAfterLift || lastVoicedAt > t.releasedAt + cfg.afterLiftMs };
  if (n.phase === "window" && !lost && lastVoicedAt > n.graceEndAt && sinceLift < cfg.maxMs) {
    n = { ...n, phase: "grace", graceEndAt: 0, why: null }; // the owner talks again: listen again
  }
  if (n.phase === "grace") {
    const quiet = n.heardAfterLift ? cfg.quietMs : cfg.settleMs;
    const why = sinceLift >= cfg.maxMs ? "limit" : lost ? "lost" : now - Math.max(lastVoicedAt, 0) >= quiet ? "quiet" : null;
    if (why) n = { ...n, phase: "window", graceEndAt: now, why };
  }
  if (n.phase === "window") {
    const slip = n.heardAfterLift || n.why === "limit";
    if (!slip || now >= Math.max(n.graceEndAt, n.releasedAt + cfg.rejoinMs)) n.done = true;
  }
  return n;
}

/** A press now continues the released message (its send has not gone). */
export function tailJoinable(t) {
  return Boolean(t && !t.done);
}
