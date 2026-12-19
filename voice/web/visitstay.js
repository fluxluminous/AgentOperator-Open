// visitstay.js: does leaving an agent count as having visited it? (TRIAL, Dec 17, 2026), pure (app.js
// wires it in rapidSwitched and rapidSkip; node tested in tests/visitstay_1217.test.mjs).
//
// The owner, Dec 17: his next (the double press, the next button, the automatic move after his send)
// marks the agent done and seen, as before. Passing through it any other way (a swipe left or right, a
// tap on another agent or bubble, a hey-name jump) counts as a visit only if he stayed at least
// visitStaySec, or at least half of its current reply was spoken, or he sent it a message. Otherwise
// the agent keeps its place in the line, nothing it presented is settled, its verdict is not retired,
// and next offers it again. Setting visitNeedsStay (on for the trial); off: every leave counts.

export const STAY_SEC_DEFAULT = 20;

/** Leaves that are a pass, not his next: his own jump (jumpcut.js isJump), or the round's skip that a
 *  left swipe started (rapidSkip how "swipe", leaveWhy "skip-swipe"). */
export function leaveIsPass({ jump = false, why = "" } = {}) {
  return Boolean(jump) || String(why || "") === "skip-swipe";
}

/** {counts, why}: why is "off", "next", "sent", "stayed", "half" or "quick" (does not count).
 *  at: when he arrived (ms); half: at least half of its current reply was heard. */
export function visitCounts({ on = true, jump = false, why = "", at = 0, now = Date.now(), staySec = STAY_SEC_DEFAULT, sent = false, half = false } = {}) {
  if (!on) return { counts: true, why: "off" };
  if (!leaveIsPass({ jump, why })) return { counts: true, why: "next" };
  if (sent) return { counts: true, why: "sent" };
  const sec = Number.isFinite(Number(staySec)) ? Math.max(0, Number(staySec)) : STAY_SEC_DEFAULT;
  if (at > 0 && now - at >= sec * 1000) return { counts: true, why: "stayed" };
  if (half) return { counts: true, why: "half" };
  return { counts: false, why: "quick" };
}

/** Marks an arrival makes (the verdict retired, an empty stop done) wait for the leave while the trial
 *  is on: pend(p, sid, what, val) adds to the pending record of sid (p: {sid: {retire, done}}). */
export function pend(p, sid, what, val = true) {
  if (!sid) return p || {};
  return { ...(p || {}), [sid]: { ...((p || {})[sid] || {}), [what]: val } };
}

/** The pending marks of sid and the record without them: {got, rest}. */
export function takePend(p, sid) {
  const got = (p || {})[sid] || null;
  const rest = { ...(p || {}) };
  delete rest[sid];
  return { got, rest };
}
