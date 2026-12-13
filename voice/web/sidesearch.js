// sidesearch.js: find an agent from the Sessions list (V-152).
//
// The owner, 2026-12-08: [the owner's words, omitted]
// . 2026-12-09: [the owner's words, omitted].
//
// A magnifier at the top of the list opens a field; each typed word must appear (case-insensitive,
// anywhere) in the agent's name, a nickname, its Mac's name or its summary line. Best first: the
// name starts with what he typed, then every word is in the name, then the rest. Ties keep the
// order the list already has. Pure: node tested (tests/sidesearch.test.mjs); app.js draws it.

/** The words of a query: lower case, split on spaces, empty ones dropped. */
export function queryWords(q) {
  return String(q || "")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

const low = (x) => String(x || "").toLowerCase();

/** The text a row is searched by: { name, other } (lower case). name: what the row shows as its
 *  name; other: nicknames, the Mac's name and the summary line, in one string. */
export function searchText(s, { name = "", nicknames = [], machine = "" } = {}) {
  const other = [...nicknames, ...(s?.aliases || []), machine, s?.machine, s?.machine_display, s?.summary, s?.need, s?.need_hint]
    .filter(Boolean)
    .map(low)
    .join("\n");
  return { name: low(name), other };
}

/** The tier of one row for these words: 0 name starts with the query, 1 every word in the name,
 *  2 every word somewhere, -1 no match. */
export function matchTier(text, words) {
  if (!words.length) return -1;
  const { name, other } = text;
  if (!words.every((w) => name.includes(w) || other.includes(w))) return -1;
  if (name.startsWith(words.join(" "))) return 0;
  if (words.every((w) => name.includes(w))) return 1;
  return 2;
}

/**
 * The rows that match, best first. rows: in the order the list shows them (ties keep it).
 * textOf(row) gives searchText for a row (app.js knows display names and Mac labels).
 * An empty query returns null: the full list, unchanged.
 */
export function searchRows(rows, q, textOf) {
  const words = queryWords(q);
  if (!words.length) return null;
  const hits = [];
  (rows || []).forEach((r, i) => {
    const t = matchTier(textOf(r), words);
    if (t >= 0) hits.push({ r, t, i });
  });
  hits.sort((a, b) => a.t - b.t || a.i - b.i);
  return hits.map((h) => h.r);
}

/** "/" or Cmd-K (Ctrl-K off a Mac) focuses the search, never while he types in a field. */
export function isSearchKey(e, { typing = false, mac = false } = {}) {
  if (!e || e.isComposing) return false;
  const k = String(e.key || "").toLowerCase();
  if (k === "k" && (mac ? e.metaKey : e.ctrlKey) && !e.altKey && !e.shiftKey) return true;
  return !typing && e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey;
}

export const NO_MATCH_TEXT = "No agents found";
