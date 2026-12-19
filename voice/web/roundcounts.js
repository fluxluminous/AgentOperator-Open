// roundcounts.js: Lightning round's numbers (H-041, Dec 7, 2026), pure.
//
// Then, asked whether both numbers count
//
// One definition for both numbers: everything waiting on him, each a stop: an open loop of an agent
// is one, and each reply, prompt, verdict, ask or owed answer that needs him is one. Each stop belongs
// to exactly one row of the Sessions list, and the bolt's yellow badge is the sum of the rows, so the
// rows always add up to the bolt. A row shows its number beside a small bolt; nothing at zero.
//
// Counted from the round's own list (app.js rapidRoundItems: the queue's items that need him, and
// loopfeed.js count with here: one entry per agent with n, its open loops), never recounted: the
// bridge already leaves out deferred loops and list items; the page leaves out the operator's
// stops that are only its replies (its own asks and loops count; rapidExcludeOperator on: all of it), loops he answered (24 h) or whose answer is on its way, and loops he dismissed. Since Dec 9,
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

/** The open agent's own number (Dec 12, 2026, the owner about 9:05 PM)
 *  the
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

// ---------- the number is where next can take him (Dec 17, 2026, 9:11 PM, round ab9f43d9) ----------
// The four were that agent's own loops, the agent he was on, while it prepared its
// next opening (asked at 9:09:24, ready at 9:10:34); his double press at 9:10:07 found no other agent
// and played the round's end sound. Just before, ZestFX's L-84 counted while its prepare had timed out
// (its nothing was refused twice while it closed the loop), so no press could reach it either.
// The rule: every stop the bolt counts is one next can take him to now, where he is: another agent in
// the line, an agent the round can take him to and wait at (a holder that can prepare), or the agent he
// is on when it is preparing or its stop is live there (the press then waits in place, with the round's
// thinking sound, never the end sound). A counted row none of these reach is a mismatch: left off the
// bolt and logged round-count-mismatch with its names.

/** rows: roundCounts().rows (row sid -> stops); line: the session ids next can go to (the round's
 *  queue); holders: the session ids the round can take him to and wait at (liveHolders, waitable);
 *  here: the session he is on; hereLive: its stop is live (he is answering an opening there); rowOf: a
 *  session id -> its row (rowOf above). Returns {reach, inPlace, unreachable} (row ids), stops (the
 *  bolt's number: reach and inPlace only), lost (the stops left off) and press: "move" (another agent),
 *  "wait-here" (only the agent he is on, preparing), "end" (counted, nobody reachable) or "cleared". */
export function countReach({ rows = new Map(), line = [], holders = [], here = "", hereLive = false, rowOf: rowOfSid = (s) => s } = {}) {
  const hereRow = here ? rowOfSid(here) || here : "";
  const lineRows = new Set((line || []).filter((s) => s && s !== here).map((s) => rowOfSid(s) || s));
  const holdRows = new Set((holders || []).filter(Boolean).map((s) => rowOfSid(s) || s));
  const reach = [], inPlace = [], unreachable = [];
  let stops = 0, lost = 0;
  for (const [r, n] of rows || []) {
    if (!(n > 0)) continue;
    if (r !== hereRow && (lineRows.has(r) || holdRows.has(r))) reach.push(r), (stops += n);
    else if (r === hereRow && (hereLive || holdRows.has(r) || lineRows.has(r))) inPlace.push(r), (stops += n);
    else unreachable.push(r), (lost += n);
  }
  const press = reach.length ? "move" : inPlace.length ? "wait-here" : unreachable.length ? "end" : "cleared";
  return { reach, inPlace, unreachable, stops, lost, press };
}

// The wait in place and its thinking sound (Dec 17, 2026, 11:20 PM, The Surveyor)
// The thinking sound means one thing: the agent he is on is
// producing something for him now. A press that waits in place ("wait-here") also covers a stop that is
// live there (he is answering its opening, the agent waits on him): no sound for that. The sound the
// press starts ends at once when that agent is no longer preparing (its opening landed, its prepare
// failed, or the round's wait for it ran out: liveround.js preparing), or when he moved elsewhere.

/** Should his press that waits in place start the thinking sound? press: countReach's press;
 *  preparing: the agent he is on is preparing its opening now (liveround preparingNow). Pure. */
export function waitHereThinks({ press = "", preparing = false } = {}) {
  return press === "wait-here" && Boolean(preparing);
}

/** Why the thinking sound the wait in place started must stop now ("" while it is still justified).
 *  ours: that sound is still the one playing (thinking.since unchanged since the press); sid: the agent
 *  the press waited on; here: the agent he is on now; preparing: that agent still prepares. Pure. */
export function waitHereOver({ ours = false, sid = "", here = "", preparing = false } = {}) {
  if (!ours) return "";
  if (sid !== here) return "moved";
  return preparing ? "" : "not-preparing";
}
// ---------- only what next can reach is counted (Dec 18, 2026, next-misses) ----------
// The audit of Dec 18: the rule above was logged but not applied (eb02138 kept every counted stop), and
// outside a live round nothing checked it. His phone today: Sketch2CNC counted while unreachable from
// 11:28 to 11:33 AM, The Surveyor's three stops at 11:45 AM, The Mailman at 12:16 PM, and The
// Examiner's loop at 2:08 PM (bolt 1, his next had nobody).
/** items: the round's count items; reach: countReach's answer; rowOfItem(c): the row an item belongs to
 *  (rowOf above). The items of rows next can reach or of the agent he is on, so the bolt, the rows and
 *  his next agree. Pure. */
export function reachableItems(items = [], reach = null, rowOfItem = (c) => c?.sid || "") {
  if (!reach) return [...(items || [])];
  const ok = new Set([...(reach.reach || []), ...(reach.inPlace || [])]);
  return (items || []).filter((c) => ok.has(rowOfItem(c) || ""));
}
