// routine.js: replies to turns the owner did not start (the owner, 2026-11-11: [the owner's words, omitted]
// ).
// The bridge tags each turn with who started it (bridge transcript.prompt_origin): "him",
// "agent" (another session or fleet typed it) or "routine" (scheduled fire, heartbeat, hook,
// task or system notification). Absent means an older bridge: today's behaviour.
// A quiet reply (agent or routine) is shown with a small tag and never spoken by itself; he can
// tap play on it. Consecutive identical short quiet replies collapse into one line
// ("silent · 7 times"). A real one (not a no-op, see isNoop) is unheard like one of his own
// replies: outlined, and read by the unheard catch-up (operator, 2026-11-11). A no-op stays fully
// quiet. localStorage fleetvoice.routineUnheard = "off" makes every quiet reply fully quiet
// again (61d7bd3). Pure helpers, tested in tests/routine.test.mjs; app.js wires them.
// The session on screen (the owner, 2026-11-11: his own replies in OperatorLab were muted because its
// sub-agents had just messaged it): there a REAL reply of any origin is a reply to him, drawn as
// a normal bubble and spoken on arrival by the normal rules. Only no-ops (and collapsed runs) are
// drawn quiet, and they are quiet everywhere. Sessions off screen: as above.

export const QUIET = new Set(["agent", "routine"]);
export const SHORT_CHARS = 40; // a reply this short (or SHORT_WORDS) may collapse with its twins
export const SHORT_WORDS = 6;
export const NOOP_CHARS = 20; // a quiet reply this short (letters, digits, spaces) is a no-op

let unheardOn = true;
/** Read the fleetvoice.routineUnheard override (raw localStorage value): "off" turns it off. */
export const routineUnheardFrom = (raw) => !/^\s*"?off"?\s*$|^\s*false\s*$/i.test(String(raw ?? ""));
export const setRoutineUnheard = (on) => void (unheardOn = Boolean(on));
export const routineUnheard = () => unheardOn;

/** A reply to a turn he did not start. */
export const isQuiet = (origin) => QUIET.has(String(origin || ""));

/** A no-op: very short once punctuation is trimmed (".", "silent", "ok", "no change"). */
export function isNoop(text) {
  return String(text || "").replace(/[^\p{L}\p{N}]+/gu, " ").trim().length <= NOOP_CHARS;
}

/** A quiet reply that is never unheard: a no-op, part of a collapsed run, or any quiet reply
 * when the override is off. */
export const silentQuiet = (origin, text, inRun = false) => isQuiet(origin) && (!unheardOn || inRun || isNoop(text));

const receiptText = (t) => (t?.texts || []).filter(Boolean).join(" ");
const quietRow = (t) => isQuiet(t?.origin) && !t?.voice;

/** Turn ids of quiet receipt rows that collapse into a run with their twins (rows by time). */
export function receiptRuns(rec) {
  const rows = [...(rec || [])].sort((a, b) => (a.t0 ?? a.ts ?? 0) - (b.t0 ?? b.ts ?? 0));
  const out = new Set();
  for (const [a, b] of quietRuns(rows.map((t) => ({ quiet: quietRow(t), text: receiptText(t) })))) {
    for (let i = a; i <= b; i++) out.add(rows[i].turn_id);
  }
  return out;
}

/** A bridge receipt row that never counts as unheard: a silent quiet reply (above), unless it
 * was a voice follow-up (a background job he asked for by voice reporting back). runs: from
 * receiptRuns over the same rows. */
export const quietReceipt = (t, runs = null) =>
  t?.quiet === true || (quietRow(t) && silentQuiet(t.origin, receiptText(t), Boolean(runs?.has(t.turn_id)))); // quiet: background.js

/** The small tag on a quiet reply. */
export const quietTag = (origin) => (origin === "agent" ? "routine · agent" : "routine");

/** Drawn quiet (dashed, muted, "routine" tag): a silent quiet reply (a no-op, in a collapsed run,
 * or any with the override off). A real one looks like any reply, with a small origin tag. */
export const quietLook = silentQuiet;
export const originTag = (origin) => `reply \u00b7 ${origin === "agent" ? "agent" : "routine"}`;

/** The session on screen speaks a quiet turn only once it proves real: its sentences wait while
 * the reply so far is short enough to be a no-op or a collapsing twin (shortKey), then all go out
 * in order. push: what to say now. end: what to say at the turn's end (nothing for a no-op or a
 * reply that joined a collapsed run). */
export class QuietGate {
  constructor() {
    this.turns = new Map();
  }
  push(turn, item, text) {
    const st = this.turns.get(turn) || { items: [], texts: [], real: false };
    if (st.real) return [item];
    st.items.push(item);
    st.texts.push(String(text || ""));
    this.turns.set(turn, st);
    if (shortKey(st.texts.join(" ")) !== null) return [];
    st.real = true;
    const out = st.items;
    st.items = [];
    return out;
  }
  end(turn, text, inRun = false) {
    const st = this.turns.get(turn);
    this.turns.delete(turn);
    if (!st || st.real || inRun || isNoop(text ?? st.texts.join(" "))) return [];
    return st.items;
  }
}

/** The comparable form of a short reply ("Silent." and "silent" match), or null when the reply
 * is too long to collapse. Punctuation only ("." or "...") stays itself. */
export function shortKey(text) {
  const raw = String(text || "").replace(/\s+/g, " ").trim();
  if (!raw || raw.length > SHORT_CHARS || raw.split(" ").length > SHORT_WORDS) return null;
  const k = raw.toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, "").replace(/\s+/g, " ").trim();
  return k || raw;
}

/** Runs to collapse: [start, end] index pairs (inclusive, end > start) of consecutive items
 * that are all quiet and share one shortKey. items: [{ quiet, text }]. */
export function quietRuns(items) {
  const out = [];
  let start = -1, key = null;
  const close = (end) => {
    if (start >= 0 && end > start) out.push([start, end]);
    start = -1;
    key = null;
  };
  (items || []).forEach((it, i) => {
    const k = it?.quiet ? shortKey(it.text) : null;
    if (k !== null && k === key) return;
    close(i - 1);
    if (k !== null) [start, key] = [i, k];
  });
  close((items || []).length - 1);
  return out;
}

/** The collapsed line: `silent · 7 times · 10:35 AM` (the last time; omitted if unknown). */
export function runLabel(text, n, when = "") {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  return [t, `${n} times`, when].filter(Boolean).join(" · ");
}

/** The quiet count beside the transcript, shown only with the override off (61d7bd3): quiet replies worth a look (not short no-ops), newer
 * than his last message, that he has not read. items: [{ quiet, text, at, read }]. */
export function quietCount(items, sentAt = 0) {
  return (items || []).filter((x) => x?.quiet && !x.read && shortKey(x.text) === null && (x.at || 0) > (sentAt || 0)).length;
}

export const quietCountLabel = (n) => (n === 1 ? "1 routine reply" : `${n} routine replies`);
