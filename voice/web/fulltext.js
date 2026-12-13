// Full text, always reachable (the owner, Dec 10, 2026, 11:08 AM, after a Lightning round opening of
// an agent's came cut with "..." in the app: [the owner's words, omitted]
// ).
//
// Agent text he reads or hears is never cut (bubbles, round openings, copy blocks). A short line that
// is meant to be short (a small system line in the transcript) may show only its start, cut at a word,
// with a plain "Show all" that shows the whole text in place: never bare dots with nothing behind them.

/** text cut for a short line: {shown, cut}. Whole when it fits in max; else up to the last whole word
 *  that fits (a single long word: at max). */
export function foldAt(text, max) {
  const t = String(text ?? "");
  if (t.length <= max) return { shown: t, cut: false };
  const head = t.slice(0, max + 1);
  const sp = head.search(/\s\S*$/);
  return { shown: (sp > 0 ? head.slice(0, sp) : t.slice(0, max)).replace(/[\s,;:]+$/, ""), cut: true };
}

export const SHOW_ALL = "Show all";

/** el shows text, folded at max: its start and a "Show all" button that puts the whole text in place
 *  (the button goes, the line keeps its look). Returns true when it was folded. */
export function foldedLine(el, text, max, doc = globalThis.document) {
  const { shown, cut } = foldAt(text, max);
  el.textContent = cut ? `${shown} ` : shown;
  if (!cut) return false;
  const b = doc.createElement("button");
  b.type = "button";
  b.className = "show-all";
  b.textContent = SHOW_ALL;
  b.addEventListener("click", (e) => {
    e.stopPropagation?.();
    el.textContent = String(text ?? "");
  });
  el.appendChild(b);
  return true;
}
