// roundcounts.js: Lightning round's numbers (H-041, Dec 7, 2026), pure.
//
// The owner, about 5:15 PM, after seeing it built: [the owner's words, omitted]
//
//
//
// Then: [the owner's words, omitted]
// About 6:00 PM, asked what a loop is: [the owner's words, omitted]
// Then, asked whether both numbers count
// everything waiting on him so they always add up: [the owner's words, omitted]
//
// One definition for both numbers: everything waiting on him, each a stop: an open loop of an agent
// is one, and each reply, prompt, verdict, ask or owed answer that needs him is one. Each stop belongs
// to exactly one row of the Sessions list, and the bolt's yellow badge is the sum of the rows, so the
// rows always add up to the bolt. A row shows its number beside a small bolt; nothing at zero.
//
// Counted from the round's own list (app.js rapidRoundItems: the queue's items that need him, and
// loopfeed.js count with here: one entry per agent with n, its open loops), never recounted: the
// bridge already leaves out deferred loops and list items; the page leaves out the operator
// (setting rapidExcludeOperator, on by default; when off, its stops count on the bolt and its row
// alike), loops he answered (24 h) or whose answer is on its way, and loops he dismissed. Since Dec 9,
// about 8:10 PM ("Now it should always show the number of open loops.") a loop passed this round, or
// held for where he is or for the agent's thinking, still counts, round on or off (loopfeed.js count).
// Node tested (tests/roundcounts_1207.test.mjs, tests/boltbadge_1209.test.mjs).

const low = (v) => String(v || "").trim().toLowerCase();
/** The agent key of a roster row, as rapidfire.js agentCount and loopround.js loopAgents make it. */
const rowKey = (r) => (low(r?.persona || r?.name) ? `${low(r?.persona || r?.name)}@${low(r?.machine)}` : "");
const stopsOf = (c) => (c.kind === "loop" ? Math.max(0, Number(c.n) || 1) : 1);

/** The row a stop belongs to: the session it names when that row is listed; else the first listed row
 *  of the same agent (name and Mac: a loop of an agent with no session he can be put in, or a session
 *  the list hides); else "" (no row in the list). */
function rowFor(c, all, listed, firstOf) {
  if (c?.sid && listed.has(c.sid)) return c.sid;
  const r = c?.sid ? all.get(c.sid) : null;
  const key = r ? rowKey(r) : c?.who ? low(c.who) : "";
  return (key && firstOf.get(key)) || "";
}

/** items: the round's list (needs entries {sid, kind}, loop entries {sid, who, kind: "loop", n});
 *  rows: the roster (state.sessions); listed: the rows the Sessions list shows, in its order (default
 *  rows). Returns {stops, rows, agents, unlisted}: rows, session id -> its stops (only rows with any);
 *  stops, their sum (the bolt); agents, how many rows have any (the log); unlisted, stops of agents
 *  with no row in the list (not counted anywhere, logged only: the round cannot go there either). */
export function roundCounts({ items = [], rows = [], listed = null } = {}) {
  const all = new Map((rows || []).filter((r) => r?.session_id).map((r) => [r.session_id, r]));
  const shown = (listed || rows || []).filter((r) => r?.session_id);
  const listedIds = new Set(shown.map((r) => r.session_id));
  const firstOf = new Map();
  for (const r of shown) if (rowKey(r) && !firstOf.has(rowKey(r))) firstOf.set(rowKey(r), r.session_id);
  const per = new Map();
  let unlisted = 0;
  for (const c of items || []) {
    if (!c?.sid && !c?.who) continue;
    const sid = rowFor(c, all, listedIds, firstOf);
    const n = stopsOf(c);
    if (!sid) unlisted += n;
    else if (n > 0) per.set(sid, (per.get(sid) || 0) + n);
  }
  let stops = 0;
  for (const v of per.values()) stops += v;
  return { stops, rows: per, agents: per.size, unlisted };
}

/** The row one item belongs to ({sid, who} as in items), as the counts place it, or "" (Dec 8: a
 *  list stop goes to its owner's own conversation). */
export function rowOf(c, { rows = [], listed = null } = {}) {
  const all = new Map((rows || []).filter((r) => r?.session_id).map((r) => [r.session_id, r]));
  const shown = (listed || rows || []).filter((r) => r?.session_id);
  const firstOf = new Map();
  for (const r of shown) if (rowKey(r) && !firstOf.has(rowKey(r))) firstOf.set(rowKey(r), r.session_id);
  return rowFor(c, all, new Set(shown.map((r) => r.session_id)), firstOf);
}

/** The open agent's own number (Dec 12, 2026, the owner about 9:05 PM: [the owner's words, omitted]
 ): the
 *  share of the row its session belongs to, as the Sessions list shows it, so it is always a part of
 *  the bolt's total and the two never disagree. 0 with no session open. */
export function agentCount({ items = [], rows = [], listed = null, sid = "" } = {}) {
  if (!sid) return 0;
  const at = rowOf({ sid }, { rows, listed });
  return at ? roundCounts({ items, rows, listed }).rows.get(at) || 0 : 0;
}

/** The Sessions list's numbers: session id -> its stops (roundCounts().rows). */
export const rowCounts = (args) => roundCounts(args).rows;

/** A row's number as the bolt writes its own ("99+" past 99). */
export const rowLabel = (n) => (n > 0 ? String(n > 99 ? "99+" : n) : "");
