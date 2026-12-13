// copyblock.js: a fenced block tagged `copy` is text for him to hear AND copy (a message draft,
// an address, a name, a prompt). The owner, 2026-12-09: [the owner's words, omitted]
// It shows as a card in the reading font with one
// Copy button (markdown.js, copycode.js) and is read aloud in place like any sentence
// (replay.js planFrom, spoken.js spellForSpeech, and the bridge's chunker.py / copyblock.py).
// A plain fenced code block stays shown and not spoken, as before.
//
// The info string after the backticks: `copy`, `text copy` or `copy text`, any case.
// Pure. Node tested (tests/copyblock.test.mjs). The bridge's copyblock.py says the same.

export const COPY_INFO = /^(?:copy|text\s+copy|copy\s+text)$/i;
const FENCE = /^[ \t]*```(.*)$/;

/** Is this info string (the words after ```) a copy block's? */
export function isCopyInfo(info) {
  return COPY_INFO.test(String(info ?? "").trim());
}

/** Is this line an opening fence of a copy block ("```copy")? */
export function isCopyFence(line) {
  const m = FENCE.exec(String(line ?? ""));
  return Boolean(m) && isCopyInfo(m[1]);
}

/**
 * Text as it is spoken when nothing else has prepared it (an opening an agent wrote, a line the
 * page says itself): a copy block's fence lines go, its words stay where they were. Plain code
 * blocks are left exactly as they are. Running it twice changes nothing more.
 */
export function unfenceCopy(text) {
  const s = String(text ?? "");
  if (!s.includes("```")) return s;
  const lines = s.split("\n");
  let inCopy = false;
  let inCode = false;
  for (let i = 0; i < lines.length; i++) {
    const m = FENCE.exec(lines[i]);
    if (!m) continue;
    if (inCopy) {
      lines[i] = "";
      inCopy = false;
    } else if (inCode) inCode = false;
    else if (isCopyInfo(m[1])) {
      lines[i] = "";
      inCopy = true;
    } else inCode = true;
  }
  return lines.join("\n");
}
