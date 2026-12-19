// olderturn.js: every Nth move the line makes, the agent that has waited on him longest (Dec 17, 2026,
// L-299). Pure; app.js wires it (rapidQueue, nextLine, rapidMove, buttonNextUrgent), node tested in
// tests/olderturn_1217.test.mjs.
//
// His words, Dec 17: he ends up going back and forth between two agents and the older waiting ones
// never get a turn; The live
// global setting flowOlderEvery (flow.js TUNING, default 10, 0 to 50, 0 off). Every Nth move to another
// agent that the line decides (the Flow carry, next, the double press, a swipe forward, next in One, the
// Lightning round's own step), the target is instead the agent waiting longest: the earliest "at" (when
// its oldest unanswered question or reply that needs him began to wait) among the agents in his line
// (his group applied, the one on screen aside). Then the count starts again. A blocked agent (the red
// pill) still goes first: that move leaves the older turn due for the move after. Nobody older than the
// normal target: a normal move, and the count still starts again.

export const KEY = "fleetvoice.flowOlder";

/** Is the next move the Nth (the older turn)? count: moves since the last older turn. */
export const due = (count, every) => every > 0 && (Number(count) || 0) >= every - 1;

/** The agent waiting longest: earliest at > 0 among items that need him. null when none. */
export function oldestOf(line = [], { needs = () => true } = {}) {
  let best = null;
  for (const c of line || []) if (c?.sid && c.at > 0 && needs(c) && (!best || c.at < best.at)) best = c;
  return best;
}

/** The line with the older turn applied: when due, the longest waiting agent's items first (kept
 *  together, in their order), unless the line's first is blocked. Returns {line, older, why}:
 *  older is the item brought forward (null when nothing changed), why one of "not-due", "blocked",
 *  "nobody", "is-first", "older". */
export function olderFirst(line = [], { every = 0, count = 0, needs = () => true, isBlocked = () => false } = {}) {
  const l = [...(line || [])];
  if (!due(count, every) || !l.length) return { line: l, older: null, why: "not-due" };
  if (isBlocked(l[0])) return { line: l, older: null, why: "blocked" };
  const o = oldestOf(l, { needs });
  if (!o) return { line: l, older: null, why: "nobody" };
  if (o.sid === l[0].sid) return { line: l, older: null, why: "is-first" };
  return { line: [...l.filter((c) => c?.sid === o.sid), ...l.filter((c) => c?.sid !== o.sid)], older: o, why: "older" };
}

/** The count after a move to another agent. st: {n}. blocked: the move went to a blocked agent while
 *  the older turn was due (it stays due). Returns {n, reset}. */
export function afterMove(st, { every = 0, blocked = false } = {}) {
  const n = Number(st?.n) || 0;
  if (!(every > 0)) return { n: 0, reset: false };
  if (!due(n, every)) return { n: n + 1, reset: false };
  return blocked ? { n, reset: false } : { n: 0, reset: true };
}

/** The kept count from storage (raw JSON), {n}; anything unreadable starts at 0. */
export function countRestore(raw) {
  try {
    const s = typeof raw === "string" ? JSON.parse(raw) : raw;
    const n = Number(s?.n);
    return { n: Number.isFinite(n) && n > 0 ? Math.floor(n) : 0 };
  } catch {
    return { n: 0 };
  }
}
