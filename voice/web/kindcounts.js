// kindcounts.js: the coloured bolts on the Sessions list's rows (Dec 8, 2026), pure.
//
// One bolt per list feed (listround.js, extensions.js), coloured by the feed (its color hook; the
// built-in to-dos are purple), right of the agent's session name. The colour follows the KIND of
// item, never an agent's name (the app is for other people too), on the row of whichever agent holds
// them.
//
// What counts is exactly what the list round's sections count (listround.js feedItems, the open
// loops list's section rows): each section's own file items (the bridge names whose they are:
// feed.agent and feed.machine) and every other agent's loop of the section's kind (it.loop.agent,
// it.loop.machine, it.loop.sid). Same rules as there: the bridge leaves out deferred, dismissed,
// Later and just-answered loops; the page leaves out items before their not_before; an item held for
// another context (ctx_held) still counts, as in every count. None of these are on the yellow bolt
// or its badge (the bridge leaves list kinds out of Lightning round), so nothing is counted twice. A
// row's number is placed with roundcounts.js's own rule (its session, else the first listed row of
// the same agent and Mac); an agent with no row is counted nowhere (unlisted).
// Node tested (tests/kindcounts_1208.test.mjs).

import { roundCounts, rowOf } from "./roundcounts.js";
import { feedItems, feedsOf } from "./listround.js";
import { feedsByOrder, tagOf, feedHooks } from "./extensions.js";

/** The kinds, one per list feed, in the order their bolts stand left of the yellow one. kind: the
 *  feed's tag; feed: the list round's section; cls: the bolt's class (styles.css .s-kind-<tag>);
 *  color: the feed's own colour (its color hook), "" for the stylesheet's. */
export const kinds = () => feedsByOrder().map((feed) => Object.freeze({ kind: tagOf(feed), feed, cls: `s-kind-${tagOf(feed)}`, color: String(feedHooks(feed)?.color || "") }));
export const kindOfFeed = (feed) => kinds().find((k) => k.feed === feed)?.kind || "";
export const feedOfKind = (kind) => kinds().find((k) => k.kind === kind)?.feed || "";

const low = (v) => String(v || "").trim().toLowerCase();

/** "agent@mac" of an item of a section (a loop's own, else the section's), or "". */
export function ownerOf(it, feed) {
  const a = it?.loop ? it.loop.agent : feed?.agent;
  const m = it?.loop ? it.loop.machine : feed?.machine;
  return low(a) ? `${low(a)}@${low(m)}` : "";
}

/** The session row of an item's owner (a loop's own agent, else the section's agent and Mac), the
 *  row its count stands on, or "" when that agent has no row (Dec 8, H-047: a list stop is shown in
 *  its owner's own conversation, never in another agent's). */
export function ownerRow(it, feed, { rows = [], listed = null } = {}) {
  // feed.sid: the session the bridge names for the section's agent (loopfeed.py session_for: its main
  // session first, then a live one). Dec 9, 7:53 PM: a helper session started in a list agent's
  // folder (no history) stood first in the list and took the section's items.
  return rowOf({ sid: it?.loop?.sid || (it?.loop ? "" : feed?.sid || ""), who: ownerOf(it, feed) }, { rows, listed });
}

/** The list round's open items of one section, each {sid, who} for roundCounts. */
export function kindItems(data, feedName, { now = Date.now() } = {}) {
  const f = data?.[feedName];
  return feedItems(f, { now }).map((it) => ({ sid: it?.loop?.sid || "", who: ownerOf(it, f) }));
}

/** data: GET api/listround; mode: the setting listRound (a section it turns off counts nothing);
 *  rows, listed: as roundcounts.js. Returns {<kind>: Map sid -> n, ..., unlisted: {<kind>: n}}. */
export function kindCounts({ data = null, mode = "all", rows = [], listed = null, now = Date.now() } = {}) {
  const on = new Set(feedsOf(mode));
  const out = { unlisted: {} };
  for (const k of kinds()) {
    const r = on.has(k.feed) && data ? roundCounts({ items: kindItems(data, k.feed, { now }), rows, listed }) : { rows: new Map(), unlisted: 0 };
    out[k.kind] = r.rows;
    out.unlisted[k.kind] = r.unlisted;
  }
  return out;
}

/** The items of one kind that belong to one agent ("agent@mac"): the one-agent form of the list
 *  round (listroundrun.js start(feed, {who})). */
export const ownedBy = (who) => (it, feed) => ownerOf(it, feed) === low(who);

/** The "Open loops" sort's number for a row (V-147): everything waiting on him from that agent, the
 *  yellow bolt's stops and every list kind. */
export function sortCounts(yellow = new Map(), byKind = {}) {
  const m = new Map(yellow);
  for (const k of kinds()) for (const [sid, n] of byKind?.[k.kind] || []) m.set(sid, (m.get(sid) || 0) + n);
  return m;
}
