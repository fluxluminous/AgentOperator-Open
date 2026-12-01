// replay.js: read an assistant message again, from the start or from a chosen word.
// Pure helpers (node tested) plus the sentence highlighter.
import { speakLinks, linkify } from "./links.js";
import { speakCode, speakNoise, standInOnly, STAND_IN_SRC } from "./speechnoise.js";
import { spellForSpeech, spellMapped } from "./spoken.js";

const IMAGE_FILE_RE = /`[^`\n]*\.(?:png|jpe?g|gif|webp|heic|heif|bmp|tiff?)`|(?<![\w/.~:-])[~./\w@%+-]*[\w-]\.(?:png|jpe?g|gif|webp|heic|heif|bmp|tiff?)\b/gi;

/** Sentences with their character ranges in `text`. A "." or "?" inside a word (a URL, a
 *  file name, 3.5) does not end a sentence. */
export function splitSentences(text) {
  const out = [];
  const re = /(?:[^.!?\n]|[.!?]+(?=[^\s.!?"'’”)\]]))+(?:[.!?]+["'’”)\]]*|\n+|$)/g;
  let m;
  while ((m = re.exec(text))) {
    if (!m[0]) {
      re.lastIndex++;
      continue;
    }
    const raw = m[0];
    const lead = raw.length - raw.trimStart().length;
    const t = raw.trim();
    if (t) out.push({ start: m.index + lead, end: m.index + lead + t.length, text: t });
  }
  return out;
}

/** Snap a character offset back to the start of its word. */
export function wordStartAt(text, offset) {
  let i = Math.max(0, Math.min(offset, text.length));
  while (i > 0 && !/\s/.test(text[i - 1])) i--;
  return i;
}

/**
 * The words of a piece of reply text as they are spoken: a link says "link to example.org",
 * a command, a path, an id or a long number is said short (speechnoise.js), markdown markers
 * (**, __, `, ~~, single-* emphasis, heading, bullet, number and quote prefixes) are dropped,
 * spacing collapsed. The bridge does the same for live replies (chunker.py clean_for_speech);
 * every replay, run, read-from-here and scrub uses this one, so no path reads "asterisk" aloud.
 */
export function speakableText(text) {
  // Numbers, times, versions and names the engines cannot read, in words (spoken.js).
  return spellForSpeech(cleanNoise(text));
}

/** speakableText before spelling: markdown dropped and noise said short (chunker.py clean_noise). */
export function cleanNoise(text) {
  // Images show as thumbnails (images.js): their markdown is not read, an image file is "an image" (chunker.py too).
  let s = String(text ?? "").replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, "").replace(IMAGE_FILE_RE, "an image").replace(/[ \t]+([,.;:!?])/g, "$1");
  s = speakNoise(speakLinks(speakCode(s)));
  s = s.replace(/^\s*(#{1,6}\s+|[-*+]\s+|>\s+|\d+[.)]\s+(?=\S))/gm, "");
  s = s.replace(/\*\*|__|`|~~/g, "");
  s = s.replace(/(?<!\w)\*(?!\s)|(?<!\s)\*(?!\w)/g, ""); // single-* emphasis
  return s.replace(/\s+/g, " ").trim();
}

/** What is said for a fenced code block: its language and size, never its text (chunker.py
 *  code_marker says the same for live replies). */
export function codeMarker(lang, lines) {
  const kind = lang ? `${lang} code block` : "code block";
  const article = /^[aeiou]/i.test(kind) ? "An" : "A";
  if (!(lines > 0)) return `${article} ${kind} is in the message.`;
  return `${article} ${kind}, ${lines} line${lines === 1 ? "" : "s"}, is in the message.`;
}

/** Fenced code blocks: [start, end) ranges (``` lines and what is between), with the
 *  language and the number of lines between the fences. Said as one marker, never read. */
function fences(text) {
  const out = [];
  const re = /^[ \t]*```(.*)$/gm;
  let m;
  let open = null;
  const make = (a, b, closed) => {
    const lang = (/^[A-Za-z][\w+#-]{0,15}/.exec(open.info.trim()) || [""])[0];
    const lines = text.slice(a, b).split("\n").length - (closed ? 2 : 1);
    return [a, b, lang, Math.max(0, lines)];
  };
  while ((m = re.exec(text))) {
    if (open == null) open = { at: m.index, info: m[1] };
    else {
      const nl = text.indexOf("\n", m.index);
      out.push(make(open.at, nl < 0 ? text.length : nl, true));
      open = null;
    }
  }
  if (open != null) out.push(make(open.at, text.length, false));
  return out;
}

const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const cells = (row) => row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());

/** A table row as it is spoken: paired with the header when the table has one
 *  ("Loaf: Rye, Oven: Daily."), else its cells. chunker.py table_rows says the same. */
export function tableRowSpeech(row, header = []) {
  const parts = [];
  cells(row).forEach((c, i) => {
    if (!c) return;
    const h = header[i] || "";
    parts.push(h ? `${h}: ${c}` : c);
  });
  return parts.length ? parts.join(", ") + "." : "";
}

/**
 * What to read: from `offset` in messages[from] to the end, then every later message.
 * Returns [{msg, idx, text, start, end}] where idx is the sentence index in its message and
 * text is what is spoken (speakableText); start and end are offsets in the shown text.
 */
export function planFrom(messages, from = 0, offset = 0) {
  const plan = [];
  for (let k = from; k < messages.length; k++) {
    const text = messages[k];
    const sents = splitSentences(text);
    const code = fences(text);
    const saidCode = new Set();
    const isRow = (i) => i >= 0 && i < sents.length && sents[i].text.startsWith("|");
    sents.forEach((s, idx) => {
      if (k === from && s.end <= offset) return;
      const block = code.find(([a, b]) => s.start >= a && s.start < b);
      if (block) {
        // A code block is said as one marker (at its first sentence read), never read.
        if (!saidCode.has(block)) {
          saidCode.add(block);
          plan.push({ msg: k, idx, text: codeMarker(block[2], block[3]), start: block[0], end: block[1] });
        }
        return;
      }
      if (/^\d+[.)]$/.test(s.text)) return; // a numbered list's "2." (split off as its own sentence)
      if (s.text.startsWith("|")) {
        // A markdown table: every row is read, with its header (tableRowSpeech).
        let first = idx;
        while (isRow(first - 1)) first--;
        const hasHeader = isRow(first + 1) && TABLE_SEP.test(sents[first + 1].text) && !TABLE_SEP.test(sents[first].text);
        if (TABLE_SEP.test(s.text)) return;
        let said;
        if (hasHeader && idx === first) {
          if (isRow(first + 2)) return; // the header is said with each row
          said = cells(s.text).filter(Boolean).join(", ") + ".";
        } else said = tableRowSpeech(s.text, hasHeader ? cells(sents[first].text) : []);
        const piece = speakableText(said);
        if (piece && /[\p{L}\p{N}]/u.test(piece)) plan.push({ msg: k, idx, text: piece, start: s.start, end: s.end });
        return;
      }
      const start = k === from && offset > s.start ? wordStartAt(text, offset) : s.start;
      const piece = speakableText(text.slice(start, s.end));
      if (!piece || !/[\p{L}\p{N}]/u.test(piece)) return;
      // Three links on lines of their own say "link to example.com" once (chunker.py too).
      const prev = plan[plan.length - 1];
      const bare = (t) => t.replace(/[.,;:!?]+$/, "").toLowerCase();
      if (prev?.msg === k && standInOnly(piece) && bare(prev.text) === bare(piece)) return;
      plan.push({ msg: k, idx, text: piece, start, end: s.end });
    });
  }
  return plan;
}

/** Wrap a message's text in per-sentence spans (once) so a sentence can be lit up. */
export function ensureSentenceSpans(el, text) {
  let box = el.querySelector(":scope > .mtext");
  if (box && box.dataset.text === text) return box;
  for (const n of [...el.childNodes]) if (n.nodeType === 3) n.remove(); // the plain text
  el.querySelector(":scope > .md-body")?.remove(); // rendered markdown (restored after playback)
  box?.remove();
  box = document.createElement("span");
  box.className = "mtext";
  box.dataset.text = text;
  let pos = 0;
  // Bare URLs stay tappable while a reply plays (same characters, so offsets still match).
  const put = (parent, t) => linkify(parent, t, document, { bareOnly: true });
  for (const s of splitSentences(text)) {
    if (s.start > pos) put(box, text.slice(pos, s.start));
    const sp = document.createElement("span");
    sp.className = "snt";
    sp.dataset.start = String(s.start);
    put(sp, text.slice(s.start, s.end));
    box.appendChild(sp);
    pos = s.end;
  }
  if (pos < text.length) put(box, text.slice(pos));
  const heads = el.querySelectorAll(":scope > .replay-rail, :scope > .who, :scope > .src-tag");
  if (heads.length) heads[heads.length - 1].after(box); // keep the play button and name labels on top
  else el.prepend(box);
  return box;
}

const WORDCH = /[\p{L}\p{N}]/u;

const norm = (s) => [...String(s || "").toLowerCase()].filter((ch) => WORDCH.test(ch)).join("");
const SMALL_GAP = 60; // letters a spoken word may sit past the last one (a path said by its name, a hash by four)
const BIG_GAP = 600; // the span a stand-in ("link to example.com", "a long number") stands for

/** A spoken sentence as words to find in order: [{ w, gap }] (gap: most letters skipped before
 *  w), and whether a stand-in leads or ends it. */
function spokenWords(sentence) {
  const s = String(sentence || "");
  const words = [];
  let pos = 0;
  let pending = false; // a stand-in since the last word
  let lead = false;
  const re = new RegExp(STAND_IN_SRC, "gi");
  const take = (seg) => {
    for (const raw of seg.split(/\s+/)) {
      const w = norm(raw);
      if (!w) continue;
      words.push({ w, gap: pending ? BIG_GAP : SMALL_GAP });
      pending = false;
    }
  };
  let m;
  while ((m = re.exec(s))) {
    take(s.slice(pos, m.index));
    if (!words.length) lead = true;
    pending = true;
    pos = m.index + m[0].length;
  }
  take(s.slice(pos));
  return { words, lead, tail: pending && words.length > 0 };
}

/** The words in order in hay from k on, each within its gap of the last: [start, end) or null.
 *  First fit, no backtracking past the first word (a pathological sentence cannot hang it). */
function looseFind(hay, words, k) {
  let start = hay.indexOf(words[0].w, k);
  for (let tries = 0; start >= 0 && tries < 50; tries++, start = hay.indexOf(words[0].w, start + 1)) {
    let at = start + words[0].w.length;
    let ok = true;
    for (let i = 1; i < words.length && ok; i++) {
      const j = hay.indexOf(words[i].w, at);
      if (j < 0 || j - at > words[i].gap) ok = false;
      else at = j + words[i].w.length;
    }
    if (ok) return [start, at];
  }
  return null;
}

/** The whitespace-separated token next to i in text (a URL a stand-in stands for). */
const tokenBefore = (text, i) => {
  while (i > 0 && !/\s/.test(text[i - 1])) i--; // the start of the first word ("(then")
  while (i > 0 && /[ \t]/.test(text[i - 1])) i--;
  while (i > 0 && !/\s/.test(text[i - 1])) i--;
  return i;
};
const tokenAfter = (text, i) => {
  while (i < text.length && !/\s/.test(text[i])) i++; // the rest of the last word ("task:")
  while (i < text.length && /[ \t]/.test(text[i])) i++;
  while (i < text.length && !/\s/.test(text[i])) i++;
  return i;
};

/**
 * Where a spoken sentence sits in a bubble's text: [start, end) offsets into `text`,
 * or null. Matching ignores case, spacing and punctuation (the speech text is cleaned
 * up for TTS), prefers the first match at or after `from` (sentences are spoken in
 * order, so a repeated phrase lands on the right copy), and falls back to the start
 * of the sentence when the tail differs. Speech says some things short (speechnoise.js:
 * "link to example.com" for a long URL, "a long number", a path by its file name): those
 * words are found in order with the span a stand-in stands for skipped, so the highlight
 * still covers the shown link, and a sentence that is only a stand-in lights the next one.
 */
export function locateSentence(text, sentence, from = 0) {
  const nd = norm(sentence);
  if (!nd) return null;
  const sp = spokenWords(sentence);
  if (!sp.words.length && !text.length) return null;
  // The shown text as letters, each mapped to its offset in `text`: as written, then as spelled
  // for speech (spoken.js: "15.8.3" is heard "fifteen point eight point three", and names by their dictionary spelling),
  // which a live sentence from the bridge now is. Spelled spans map back onto what they spell.
  const hayOf = (s, srcAt) => {
    let hay = "";
    const map = [];
    for (let i = 0; i < s.length; i++) {
      for (const ch of s[i].toLowerCase()) {
        if (WORDCH.test(ch)) {
          hay += ch;
          map.push(srcAt(i));
        }
      }
    }
    let fromK = map.findIndex((i) => i >= from);
    if (fromK < 0) fromK = hay.length;
    return { hay, map, fromK };
  };
  const finish = ({ hay, map }, k, kEnd, sp = null) => {
    let start = map[k];
    let end = map[Math.min(kEnd, hay.length) - 1] + 1;
    if (sp?.lead) start = tokenBefore(text, start);
    if (sp?.tail) end = tokenAfter(text, end);
    while (end < text.length && !/\s/.test(text[end]) && !WORDCH.test(text[end])) end++; // "!", closing quote
    return [start, end];
  };
  const whole = (h) => {
    let k = h.hay.indexOf(nd, h.fromK);
    if (k < 0) k = h.hay.indexOf(nd);
    return k >= 0 ? finish(h, k, k + nd.length) : null;
  };
  const loose = (h) => {
    const hit = looseFind(h.hay, sp.words, h.fromK) || looseFind(h.hay, sp.words, 0);
    return hit ? finish(h, hit[0], hit[1], sp) : null;
  };
  const prefix = (h) => {
    for (const n of [nd.slice(0, 40), nd.slice(0, 16)]) {
      let k = h.hay.indexOf(n, h.fromK);
      if (k < 0) k = h.hay.indexOf(n);
      if (k >= 0) return finish(h, k, k + nd.length);
    }
    return null;
  };
  const shown = hayOf(text, (i) => i);
  if (!shown.hay) return null;
  const found = whole(shown);
  if (found) return found;
  if (!sp.words.length) {
    // Only a stand-in ("link to example.com" for a link on a line of its own): the next sentence.
    if (!standInOnly(sentence)) return null;
    const next = splitSentences(text).find((x) => x.end > from);
    return next ? [Math.max(next.start, from), next.end] : null;
  }
  const spelledText = spelledOf(text);
  const spelled = spelledText.s === text ? null : hayOf(spelledText.s, (i) => spelledText.map[i]);
  return (spelled && whole(spelled)) || loose(shown) || (spelled && (loose(spelled) || prefix(spelled))) || prefix(shown);
}

let spelledCache = { text: null, out: null }; // the bubble being read: spelled once, not per sentence
function spelledOf(text) {
  if (spelledCache.text !== text) spelledCache = { text, out: spellMapped(text) };
  return spelledCache.out;
}

/**
 * Which of `texts` (bubble texts, oldest first) a spoken sentence comes from: the newest one
 * that holds the whole sentence (ignoring case, spacing and punctuation), else the newest that
 * holds its words in order with what a stand-in stands for skipped (locateSentence), else the
 * newest that holds its first 40 letters. -1 if none (a sentence that is only a stand-in).
 * For a reply spoken by turn id when no bubble carries that id (bubbles rebuilt from history).
 */
export function findSpokenText(texts, sentence) {
  const nd = norm(sentence);
  if (!nd) return -1;
  // Each text as written, and as spelled for speech (spoken.js), which a live sentence now is.
  const shown = texts.map(norm);
  let spelledHays = null;
  const spelled = () => (spelledHays ??= texts.map((t) => norm(spellForSpeech(t))));
  const newest = (hays, test) => {
    for (let i = hays.length - 1; i >= 0; i--) if (test(hays[i])) return i;
    return -1;
  };
  const { words } = spokenWords(sentence);
  const tries = [
    () => newest(shown, (h) => h.includes(nd)),
    () => newest(spelled(), (h) => h.includes(nd)),
    () => (words.length >= 2 ? newest(shown, (h) => looseFind(h, words, 0)) : -1),
    () => (words.length >= 2 ? newest(spelled(), (h) => looseFind(h, words, 0)) : -1),
    () => (nd.length > 40 ? newest(spelled(), (h) => h.includes(nd.slice(0, 40))) : -1),
    () => (nd.length > 40 ? newest(shown, (h) => h.includes(nd.slice(0, 40))) : -1),
  ];
  for (const t of tries) {
    const i = t();
    if (i >= 0) return i;
  }
  return -1;
}

/** The messages a hold on el's play button plays: el, then every later reply with text, heard or
 * not, in order (a hold on a message's play button keeps playing all the following
 * messages). It used to take only unplayed ones, so once they
 * had been heard (the usual case) a hold played just the one reply, the same as a tap. */
export function runGroup(bubbles, el) {
  const i = bubbles.indexOf(el);
  if (i < 0) return [el];
  return [el, ...bubbles.slice(i + 1).filter((b) => (b.dataset.text ?? b.textContent ?? "").trim())];
}
