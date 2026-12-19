// nextmark.js: his next marks the agent read (V-176, Dec 17, 2026), pure (app.js wires it, node tested
// in tests/nextmark_1217.test.mjs).
//
// His words (Dec 17, dictated; the reading of two misheard words is The Surveyor's: "pattern" read
//
// Each press of next (the next-agent button, the double press mapped to next, One's next, a Flic next)
// on an agent marks every item that agent has open now (its keys: a reply or owed answer by turn, an
// ask by its ledger id, a verdict by its words, a loop, a prompt) as read by next, whether next moved
// him or not. A marked item is out of the line, the pills, the bolt's count, the rows' word and the
// notices, whatever its kind (an owed answer or a ledger ask included: those ignore the round's own
// done marks). Only an item with a new key (a new reply, a new ask) brings the agent back. A verdict
// is the fleet's paraphrase of the agent's last turn: one dated at or before the mark is not new even
// when its words were re-triaged. The marks are kept in localStorage (app prefs "nextMarks"), so a
// reload, an update or a crash does not un-skip an agent.

/** Marks older than this are dropped (the items they name are long gone). */
export const MARK_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
/** At most this many keys are kept (oldest dropped first). */
export const MARK_MAX = 600;

/** The marks after next on sid with its open keys now: [{sid, key, at}], one per key (a key marked
 *  again keeps its first time), aged out and capped. A press with no keys still records the agent
 *  (key "") so a verdict dated before it stays out. */
export function markAdd(marks = [], sid, keys = [], now = Date.now(), { maxAgeMs = MARK_MAX_AGE_MS, max = MARK_MAX } = {}) {
  const list = (marks || []).filter((m) => m?.sid && now - (m.at || 0) <= maxAgeMs);
  if (!sid) return list.slice(-max);
  const have = new Set(list.map((m) => m.key));
  const out = list.filter((m) => !(m.sid === sid && m.key === ""));
  out.push({ sid, key: "", at: now });
  for (const k of keys || []) if (k && !have.has(k)) (have.add(k), out.push({ sid, key: String(k), at: now }));
  return out.slice(-max);
}

/** The marks of sid taken away (his own send there bounced or is held behind its question). */
export const markDrop = (marks = [], sid) => (marks || []).filter((m) => m?.sid && m.sid !== sid);

/** The view the pool filter reads: {keys: Set, at: Map sid -> latest mark ms}. */
export function markView(marks = []) {
  const keys = new Set(), at = new Map();
  for (const m of marks || []) {
    if (!m?.sid) continue;
    if (m.key) keys.add(m.key);
    if ((m.at || 0) > (at.get(m.sid) || 0)) at.set(m.sid, m.at || 0);
  }
  return { keys, at };
}

// Correction (Dec 17, the follow-up brief; "a blocked agent must always be reachable on the phone"):
// next passing a blocked agent (a permission prompt, a hard block) or an open ask does not hide it.
// It stays visible and counted (its red pill on top, its row's word, the bolt's count) and flagged
// skipped; only the automatic return (the round's or Flow's carry) and next's repeat within the same
// pass (next offers it only once nothing else is in the line) are held, until a new key comes.
export const SKIP_STAYS_KINDS = new Set(["prompt", "block", "ask"]);
/** Does item c stay in the pool when his next marked it (flagged skipped) rather than leave it? */
export const skipStays = (c) => Boolean(c) && (SKIP_STAYS_KINDS.has(c.kind) || Boolean(c.ledger));
/** Next's line without the skipped entries while anything else is in it (no repeat in the same pass). */
export const skippedLast = (line = [], activeId = "") => {
  const rest = (line || []).filter((c) => !c?.skipped);
  return rest.some((c) => c?.sid && c.sid !== activeId) ? rest : [...(line || [])];
};

const ms = (x) => {
  const n = Number(x);
  return Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : 0;
};

/** Is the item c out because his next marked it? Every key of c marked, or a verdict of a marked
 *  agent dated at or before the mark. view: markView. */
export function markedOut(c, view) {
  if (!c?.sid || !view) return false;
  const keys = (c.keys && c.keys.length ? c.keys : [c.key]).filter(Boolean);
  if (keys.length && keys.every((k) => view.keys.has(k))) return true;
  const kinds = c.kinds?.length ? c.kinds : [c.kind];
  const t = view.at.get(c.sid) || 0;
  return Boolean(t) && kinds.every((k) => k === "verdict") && ms(c.at) <= t;
}

// The automatic move takes him to an open ask once (Dec 17, 8:05 PM, his words)
// The Lightning round or Flow moved him to The Bright Beacon for its ledger ask after each of
// his sends; each arrival had nothing new and replayed the reply that asked it. An ask or a verdict the
// round has taken him to once is offered again only by his own next (at the back of the line, as a
// reach entry the round never carries him to), until the agent brings a reply or a new ask.
export const ONCE_KINDS = new Set(["ask", "verdict"]);

/** The keys the round has taken him to after this arrival: [{key, at}], one per key, aged and capped. */
export function onceAdd(list = [], keys = [], now = Date.now(), { maxAgeMs = MARK_MAX_AGE_MS, max = MARK_MAX } = {}) {
  const out = (list || []).filter((m) => m?.key && now - (m.at || 0) <= maxAgeMs);
  const have = new Set(out.map((m) => m.key));
  for (const k of keys || []) if (k && !have.has(k)) (have.add(k), out.push({ key: String(k), at: now }));
  return out.slice(-max);
}

/** Only an ask or a verdict the round already took him to: every kind of c in ONCE_KINDS and every
 *  key in seen (a Set of keys). A reply, an owed answer, a prompt or a new ask makes it a stop again. */
export function offeredOnce(c, seen) {
  if (!c?.sid || !seen?.size) return false;
  const kinds = c.kinds?.length ? c.kinds : [c.kind];
  if (!kinds.length || !kinds.every((k) => ONCE_KINDS.has(k))) return false;
  const keys = (c.keys && c.keys.length ? c.keys : [c.key]).filter(Boolean);
  return keys.length > 0 && keys.every((k) => seen.has(k));
}

/** Every reply of an arrival's landing was heard to its end before (heard(turn): any record of it):
 *  the arrival plays none of it again. turns: the landed bubbles' turn ids (null: unknown, not heard). */
export const allHeard = (turns = [], heard = () => false) => turns.length > 0 && turns.every((t) => t != null && t !== "" && heard(String(t)));

/** A landed bubble that is a [quiet] reply (a progress note): never played on arrival (Dec 17, 8:00 PM,
 *  The Bright Beacon: its was replayed on each arrival for the ask).
 *  Any of: the page knows the turn quiet (live quiet event), the text still carries the tag, or the
 *  receipts row says quiet (a reply loaded from history: the bridge strips the tag, so only the row
 *  still knows). */
export const quietLanded = ({ turn = "", text = "", isQuiet = () => false, row = null } = {}) =>
  Boolean(isQuiet(turn)) || /^\s*\[quiet\]/i.test(String(text || "")) || row?.quiet === true;
