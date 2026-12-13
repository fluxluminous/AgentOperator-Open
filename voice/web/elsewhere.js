// Replies in turns he started at another client (the Claude app on the Mac, Remote Control, a
// terminal): the bridge's receipts show them as "ext-" turns of origin "him". Until Dec 5 such a
// reply counted as read there, and nothing before it counted either (rapidfire.js latestForHim,
// catchup.js awayReplies). But he often writes to an agent from the Mac and walks away: Dec 5,
// 10:37 PM OperatorLab asked [the owner's words, omitted] in a Mac-started turn, and
// Lightning round never offered it; it sat unanswered for 42 minutes.
//
// The rule now (pure; the page's hooks are described in the Dec 5 handoff): such a reply counts
// as read only once it was shown or heard on a device of his (the receipts' seen and heard, or
// this page's own read marks), or he answered it (a message of his there after it ended). Until
// WAIT_MS has passed with no activity of his in that session (his messages, on any device) it is
// still taken as being read where he wrote it. After that it is like any other unread reply: a
// "needs" reply enters the Lightning round rotation and the notices.
// WAIT_MS was 60 s; three minutes since Dec 6, 2026 (the owner, about 1:20 AM: [the owner's words, omitted]).

export const WAIT_MS = 3 * 60 * 1000;

const msOf = (t) => {
  if (t == null || t === "") return null;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : null;
};
const textOf = (r) => (r?.texts || []).filter(Boolean);

/** A receipt row of a turn he started at another client. */
export function startedElsewhere(r) {
  return String(r?.turn_id ?? "").startsWith("ext-") && r?.origin === "him";
}

/** When the reply of a receipt row ended (its last change), ms: the receipts' ts, else t0. */
export function replyEndedAt(r) {
  return msOf(r?.ts) ?? msOf(r?.t0);
}

/** Why the reply of a turn he started elsewhere counts as read now, or "" when it does not.
 *  r: a receipt row (startedElsewhere). answeredAt: his newest message in that session, ms, on
 *  any device (the roster's last_user_active, this page's sent marker). read(r): this device
 *  counts it read. "open": not finished or no words (his turn is still going). */
export function elsewhereRead(r, { now = Date.now(), answeredAt = 0, read = () => false, waitMs = WAIT_MS } = {}) {
  if (!r || r.ended === false || !textOf(r).length) return "open";
  if (r.seen === true) return "seen";
  const n = Number(r.sentences) || textOf(r).length;
  const heard = Number(r.heard) || 0;
  if (heard > 0 && heard * 2 >= n) return "heard";
  if (read(r)) return "read";
  const end = replyEndedAt(r) || 0;
  if ((answeredAt || 0) > end) return "answered";
  if (now - Math.max(end, answeredAt || 0) < waitMs) return "waiting";
  return "";
}

/** latestForHim (rapidfire.js) with this rule: the reply that speaks for a session now. A turn he
 *  started elsewhere that still counts as read ends the search as before (nothing before it
 *  counts); one that no longer does is the candidate, returned with t0 set to when the reply
 *  ended (its turn began with his own message, which would otherwise count as answering it) and
 *  elsewhere: true. quiet(r): a quiet row. opts: as elsewhereRead. */
export function latestForHimAnywhere(rec = [], quiet = () => false, opts = {}) {
  let last = null;
  const rows = [...(rec || [])].sort((a, b) => (msOf(a?.t0 ?? a?.ts) || 0) - (msOf(b?.t0 ?? b?.ts) || 0));
  for (const r of rows) {
    const turn = String(r?.turn_id ?? "");
    if (!turn) continue;
    if (startedElsewhere(r)) {
      last = !r.quiet && !quiet(r) && !elsewhereRead(r, opts) ? { ...r, t0: replyEndedAt(r), elsewhere: true } : null;
      continue;
    }
    if (r.ended === false || r.quiet === true || !textOf(r).length) continue;
    if (turn.startsWith("say-") || turn.startsWith("handoff-") || quiet(r)) continue;
    last = r;
  }
  return last;
}
