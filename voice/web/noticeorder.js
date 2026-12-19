// noticeorder.js: the order of the notices at the top ("X has something", app.js renderHeldChips).
//
// Setting noticeOrder (synced, global; bridge settings.py): "line" (the default), "recent" or "priority".
//   line (Dec 17, 12:58 PM, L-299: one order for next and the pills): the pills in next's own order
//     (nextline.js pillsInLine): the top pill is the agent the next-agent button would take him to in
//     the mode he is in, the rest follow that line, blocked first; shown as recent (only the top one).
//   recent: newest first by when each session's newest reply or question came, whatever its kind
//     or priority (ties keep the priority order); one per session; only the newest is shown, the
//     rest wait behind "+N more" in the same order, as notices past the visible ones always have.
//   priority: as before, untouched (rapidfire.js byPriority, fresh on top for noticeFreshSec, two
//     shown: noticemotion.js freshOrder).
// An acknowledgement never makes a notice (rapidfire.js openItems: queueKind gives it no kind), nor
// does the session on screen (openItems activeId); recentOrder drops both again so the rule holds
// whatever it is given. Pure, node tested (tests/noticeorder.test.mjs).

export const ORDER_SETTING = "noticeOrder";
export const ORDERS = ["line", "recent", "priority"];
export const ORDER_DEFAULT = "line"; // next's order, the default since Dec 17 (recent until then)
export const RECENT_SHOWN = 1; // only the newest session's request pops up

/** The setting's mode: anything else reads as the default. */
// "+N more" shows every notice; the same control then reads FEWER_LABEL and folds them back to the
// first ones, in the same order (the owner, Dec 8, 5:50 PM)
// Folding dismisses nothing: the list is the
// same, only how many are drawn changes.
export const FEWER_LABEL = "Show fewer";

/** How the notices are drawn: total open, cap shown when folded, all (he pressed "+N more").
 *  {shown, more, fewer}: more > 0 draws "+N more"; fewer draws FEWER_LABEL. Pure. */
export function foldOf(total, cap, all) {
  const n = Math.max(0, Math.floor(Number(total) || 0));
  const c = Math.max(0, Math.floor(Number(cap) || 0));
  if (n <= c) return { shown: n, more: 0, fewer: false };
  return all ? { shown: n, more: 0, fewer: true } : { shown: c, more: n - c, fewer: false };
}

/** His press on the control under the notices: the next value of all. */
export const foldPress = (fold) => !fold?.fewer;

export const orderOf = (v) =>(ORDERS.includes(v) ? v : ORDER_DEFAULT);

/** When a notice's session last had something for him (ms): its newest reason's time (at, each
 *  reason's keyAt), or when the page first saw a reason with no time of its own (startOf: the
 *  fresh clock, noticemotion.js FreshClock). 0: unknown. */
export function recentAt(c, startOf = () => 0) {
  const times = [Number(c?.at) || 0, Number(startOf(c?.sid)) || 0];
  for (const v of Object.values(c?.keyAt && typeof c.keyAt === "object" ? c.keyAt : {})) times.push(Number(v) || 0);
  return Math.max(0, ...times.filter(Number.isFinite));
}

/** An acknowledgement (never a notice). */
const isAck = (c) => c?.kind === "ack" || c?.declared === "ack" || (Array.isArray(c?.kinds) && c.kinds.length > 0 && c.kinds.every((k) => k === "ack"));

/** The notices newest first. items: in priority order (ties keep it). One per session (its
 *  newest), never an acknowledgement, never activeId's. */
export function recentOrder(items = [], startOf = () => 0, activeId = "") {
  const best = new Map();
  (items || []).forEach((c, i) => {
    if (!c?.sid || c.sid === activeId || isAck(c)) return;
    const at = recentAt(c, startOf);
    const had = best.get(c.sid);
    if (!had || at > had.at) best.set(c.sid, { c, i: had ? Math.min(had.i, i) : i, at });
  });
  return [...best.values()].sort((a, b) => b.at - a.at || a.i - b.i).map((x) => x.c);
}

/** For the log (notice-shown): each notice drawn at a place it did not have before (new, or
 *  moved), with its age (s) and place (0 = top). prev: Map sid -> place, updated. */
export function shownChanges(prev, drawn = [], startOf = () => 0, now = Date.now()) {
  const out = [];
  const seen = new Set();
  drawn.forEach((c, pos) => {
    seen.add(c.sid);
    if (prev.get(c.sid) === pos) return;
    prev.set(c.sid, pos);
    const at = recentAt(c, startOf);
    out.push({ sid: c.sid, pos, ageS: at ? Math.max(0, Math.round((now - at) / 1000)) : null });
  });
  for (const sid of [...prev.keys()]) if (!seen.has(sid)) prev.delete(sid);
  return out;
}
