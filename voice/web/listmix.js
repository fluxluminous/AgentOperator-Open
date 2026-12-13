// RETIRED Dec 9, 2026, 7:55 PM: app.js no longer uses this module. No list item is a Lightning round
// stop; the agent that owns it is asked to prepare and presents it in its own words (liveround.js
// listStops). The owner: [the owner's words, omitted]
// Kept (pure, still node tested) as the record of H-047.
// listmix.js: his lists mixed into Lightning round (Dec 8, 2026, H-047), pure: the rules. Wired by
// listweave.js (one pass's state) and app.js (list stops run as the list round's one-item mode).
//
// The owner, Dec 8, about 2:20 to 2:30 AM: [the owner's words, omitted]
//
//
// Then: [the owner's words, omitted]
// To the rhythm below:
// "That sounds good."
// The lists are the list feeds (extensions.js), taking turns in their order (feedsByOrder).
//
//   listOrder(items, {skipped, quickMin})   one list in its round order: quick first (an estimate of
//                                           quickMin minutes or less), then Important (high, normal,
//                                           low; none is normal), then due date (earliest first, none
//                                           last), then the list's own order; an item he skipped goes
//                                           to the very bottom of ITS list (oldest skip first)
//   mix(questions, lists, {every, after})   the round's stops: every-1 agent questions, then one list
//                                           item, the lists taking turns (an empty list gives
//                                           its slot to the next); the lists never take more than
//                                           every third stop. When the questions run out, one batch of
//                                           `after` list items (alternating), then the round ends as
//                                           an ordinary round end (no new wording).
//   skipAdd / skipPrune                     the skip-to-bottom record, kept like H-038's (prefs, by id)

import "./listround.js"; // the built-in to-dos feed is registered with it
import { feedsByOrder } from "./extensions.js";

export const QUICK_MIN = 5;
export const EVERY = 3; // the setting roundListEvery: a list item is every third stop
export const AFTER = 3; // list items in one batch once the questions are done
export const SKIP_KEEP_MS = 7 * 24 * 3600 * 1000;
/** The lists, in the order they take turns (the list feeds, extensions.js feedsByOrder). */
export const feeds = () => feedsByOrder();
/** The list after f, in turn. */
export const nextFeed = (f, order = feeds()) => order[(order.indexOf(f) + 1) % order.length];

const IMP = { high: 0, normal: 1, low: 2 };
const low = (v) => String(v ?? "").trim().toLowerCase();

export const isQuick = (it, min = QUICK_MIN) => Number(it?.estimate_min) > 0 && Number(it.estimate_min) <= min;
export function importanceRank(it) {
  const v = low(it?.important ?? it?.loop?.important);
  return v in IMP ? IMP[v] : IMP.normal;
}
function dueMs(it) {
  const t = Date.parse(String(it?.due || ""));
  return Number.isFinite(t) ? t : Infinity;
}

/** One list in its round order (a new array). skipped: {id: at} (skipAdd), this list's skips. */
export function listOrder(items = [], { skipped = {}, quickMin = QUICK_MIN } = {}) {
  return items
    .map((it, i) => ({ it, i, s: Number(skipped?.[it?.id]) || 0 }))
    .sort((a, b) =>
      (a.s ? 1 : 0) - (b.s ? 1 : 0) ||
      (a.s && b.s ? a.s - b.s : 0) ||
      (isQuick(a.it, quickMin) ? 0 : 1) - (isQuick(b.it, quickMin) ? 0 : 1) ||
      importanceRank(a.it) - importanceRank(b.it) ||
      (dueMs(a.it) === dueMs(b.it) ? 0 : dueMs(a.it) < dueMs(b.it) ? -1 : 1) ||
      a.i - b.i)
    .map((x) => x.it);
}

/** The round's stops. questions: the agents' stops in the round's own order; lists: {<feed>: [...],
 *  ...}, each already in listOrder. Returns [{kind: "question", c} | {kind: "list", feed,
 *  item, batch: false|true}]; batch true marks the list items after the questions (the last is the
 *  round's end). */
export function mix(questions = [], lists = {}, { every = EVERY, after = AFTER, first = feeds()[0] } = {}) {
  const per = Math.max(1, Math.floor(Number(every) || EVERY) - 1); // questions before each list item
  const order = feeds();
  const q = Object.fromEntries(order.map((f) => [f, [...(lists[f] || [])]]));
  let turn = order.includes(first) ? first : order[0];
  const take = () => {
    let feed = "";
    for (let i = 0, f = turn; i < order.length && !feed; i++, f = nextFeed(f, order)) if (q[f].length) feed = f;
    if (!feed) return null;
    turn = nextFeed(feed, order); // the next slot is the next list's
    return { feed, item: q[feed].shift() };
  };
  const out = [];
  let since = 0;
  for (const c of questions) {
    out.push({ kind: "question", c });
    since += 1;
    if (since >= per) {
      since = 0;
      const t = take();
      if (t) out.push({ kind: "list", ...t, batch: false });
    }
  }
  for (let n = 0; n < Math.max(0, Number(after) || 0); n++) {
    const t = take();
    if (!t) break;
    out.push({ kind: "list", ...t, batch: true });
  }
  return out;
}

/** He skipped a list item: it goes to the bottom of its own list (the record, by feed and id). */
export function skipAdd(store = {}, feed, id, now = Date.now()) {
  if (!feeds().includes(feed) || !id) return store;
  return { ...store, [feed]: { ...(store?.[feed] || {}), [String(id)]: now } };
}
/** Skips older than SKIP_KEEP_MS, or of items no longer in the list, are forgotten. */
export function skipPrune(store = {}, lists = {}, now = Date.now()) {
  const out = {};
  for (const f of feeds()) {
    const live = new Set((lists?.[f] || []).map((it) => String(it?.id)));
    const kept = Object.entries(store?.[f] || {}).filter(([id, at]) => live.has(id) && now - Number(at) < SKIP_KEEP_MS);
    if (kept.length) out[f] = Object.fromEntries(kept);
  }
  return out;
}
