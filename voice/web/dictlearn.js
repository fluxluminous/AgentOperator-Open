// dictlearn.js: offer a word he fixed by hand for the dictionary (Dec 12, 2026).
//
// The owner, Dec 12: [the owner's words, omitted]
//
//
// And how: "Maybe if it looks like you clearly have changed the spelling of one word
// or the mishearing of one word or even like two words ... Maybe there's a small pop-up that says
// add the dictionary that you can select yes on within a few seconds."
//
// When dictated words go into the text field, the field's text is kept (createDictEdits). When
// that field is sent and its text differs, wordEdit compares the two: one place where one or two
// words became one or two others, the rest the same, the new words looking like a name. Then the
// page shows "Add "DeskBot" to the dictionary?" with Yes for OFFER_MS; no answer adds nothing.
// Never more: an insertion, a deletion, several changes, a rewrite, or capitals or punctuation
// alone are not asked about (each logged with its reason). Pure; node tested:
// tests/dictlearn.test.mjs.
//
// The owner, Dec 12, later: [the owner's words, omitted]
//
//
// So the strongest signal is how he edits: one or two whole words
// selected and typed over (selectionEdit, from the field's beforeinput), offered whether or not
// the new word looks like a name. And on changes of mind: [the owner's words, omitted]
// [the owner's words, omitted]
//
// So
// size is the main test: one or two words for one or two, not much longer, is offered in the body
// of the text; at its end only when alike (likeness: spelled or sounds like what was heard,
// DeskPot to DeskBot, their to there, not Tuesday to Friday). Three or more words, or a much
// longer replacement, never.

export const OFFER_MS = 6000;
export const KEEP_MS = 2 * 60 * 60 * 1000; // dictated words kept this long for their send
export const MAX_WORDS = 2;
export const LIKE_MIN = 0.7; // at the end of the text: alike at or above, a mishearing fixed
const MAX_TOKENS = 400;

const edge = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const wordy = /[\p{L}\p{N}]/u;
const fold = (s) => String(s || "").normalize("NFKC").toLocaleLowerCase();
const bare = (w) => String(w || "").replace(edge, "");

/** Token alignment (longest common run of words, exact); [[op, a[], b[]]] with op "=" or "~". */
function hunks(a, b) {
  const n = a.length;
  const m = b.length;
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [];
  let cur = null;
  const push = (op, x, y) => {
    if (!cur || cur[0] !== op) out.push((cur = [op, [], []]));
    if (x != null) cur[1].push(x);
    if (y != null) cur[2].push(y);
  };
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) push("=", a[i++], b[j++]);
    else if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) push("~", null, b[j++]);
    else push("~", a[i++], null);
  }
  return out;
}

/** True when the words look like a name: a capital inside a word (DeskBot), a digit, a capital
 *  not at a sentence's start, or a capitalized word right before a comma ("Mila, check it"), or
 *  a name the app already knows. */
export function nameLike(words, { atStart = false, known = [] } = {}) {
  const k = new Set(known.map(fold));
  if (k.has(fold(words.map(bare).join(" ")))) return true;
  return words.some((w, i) => {
    const b = bare(w);
    if (!b) return false;
    if (/\p{N}/u.test(b) || /\p{Lu}/u.test(b.slice(1))) return true;
    if (!/^\p{Lu}/u.test(b)) return false;
    return !(atStart && i === 0) || /,$/.test(w);
  });
}

/** The one small replacement between what was dictated and what he sent:
 *  {ok: true, heard, meant} or {ok: false, why}. known: names the app knows (agents, the list). */
export function wordEdit(dictated, sent, { known = [] } = {}) {
  const a = String(dictated || "").split(/\s+/).filter(Boolean);
  const b = String(sent || "").split(/\s+/).filter(Boolean);
  if (!a.length || !b.length) return { ok: false, why: "empty" };
  if (a.length > MAX_TOKENS || b.length > MAX_TOKENS) return { ok: false, why: "too long to compare" };
  let at = 0;
  const changes = [];
  for (const [op, x, y] of hunks(a, b)) {
    if (op === "~") {
      const same = x.length === y.length && x.every((w, i) => fold(bare(w)) === fold(bare(y[i])));
      if (!same) changes.push({ x, y, at });
    }
    at += x.length;
  }
  if (!changes.length) return { ok: false, why: "unchanged apart from capitals or punctuation" };
  if (changes.length > 1) return { ok: false, why: "several changes" };
  const { x, y, at: start } = changes[0];
  if (!x.length) return { ok: false, why: "words added" };
  if (!y.length) return { ok: false, why: "words removed" };
  if (x.length > MAX_WORDS || y.length > MAX_WORDS) return { ok: false, why: "more than two words changed" };
  if (a.length > 1 && x.length > Math.ceil(a.length / 2)) return { ok: false, why: "a rewrite" };
  let heard = x.map(bare).filter(Boolean).join(" ");
  let meant = y.map(bare).filter(Boolean).join(" ");
  if (/'s$/i.test(heard) && /'s$/i.test(meant)) (heard = heard.slice(0, -2)), (meant = meant.slice(0, -2));
  if (!heard || !meant) return { ok: false, why: "punctuation only" };
  if (fold(heard) === fold(meant)) return { ok: false, why: "capitals only" };
  if (meant.length > 60 || /@|:\/\/|www\./i.test(meant)) return { ok: false, why: "not a name" };
  const atStart = start === 0 || /[.!?]$/.test(a[start - 1] || "");
  if (muchLonger(heard, meant)) return { ok: false, why: "much longer than what it replaces" };
  if (!nameLike(y, { atStart, known })) return { ok: false, why: "not a name" };
  const atEnd = !a.slice(start + x.length).some((w) => wordy.test(w));
  if (atEnd && !alike(heard, meant)) return { ok: false, why: "at the end and unlike: a change of mind" };
  return { ok: true, heard, meant };
}

/** Edit distance (insert, delete, change one letter). */
function distance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

const letters = (s) => fold(s).replace(/[^\p{L}\p{N}]/gu, "");

/** A rough sounds-alike key: the consonants, with letters that sound the same folded together
 *  (ph f, c k or s, q k, x ks, z s, b p, d t, g k, v f), vowels, h, w and y dropped, doubles once. */
export function soundKey(w) {
  return letters(w)
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/ph/g, "f")
    .replace(/ck/g, "k")
    .replace(/c(?=[eiy])/g, "s")
    .replace(/[cq]/g, "k")
    .replace(/x/g, "ks")
    .replace(/z/g, "s")
    .replace(/b/g, "p")
    .replace(/d/g, "t")
    .replace(/g/g, "k")
    .replace(/v/g, "f")
    .replace(/[aeiouyhw]/g, "")
    .replace(/(.)\1+/g, "$1");
}

/** How alike two spellings are, 0 to 1: the better of the letters' and the sound keys' likeness
 *  (1 less the edit distance over the longer length). Sound keys under two letters do not count. */
export function likeness(heard, meant) {
  const sim = (a, b) => (a.length || b.length ? 1 - distance(a, b) / Math.max(a.length, b.length) : 0);
  const a = letters(heard);
  const b = letters(meant);
  if (!a || !b) return 0;
  const ka = soundKey(heard);
  const kb = soundKey(meant);
  const sound = ka.length >= 2 && kb.length >= 2 ? sim(ka, kb) : 0;
  return Math.max(sim(a, b), sound);
}

/** A replacement much longer than what it replaces (more than twice the letters and over four
 *  more): a new idea, not a fixed word. */
export function muchLonger(heard, meant) {
  const h = letters(heard).length;
  const m = letters(meant).length;
  return m > 2 * h && m - h > 4;
}

/** True when meant is spelled or sounds like heard: a fix of a mishearing, not a change of mind. */
export function alike(heard, meant) {
  return likeness(heard, meant) >= LIKE_MIN;
}


/** A typed-over selection: o = {before, start, end}, the field's text and selection when he typed
 *  (or deleted) over it; sent, the text he sent. {ok: true, heard, meant} when one or two whole
 *  words became one or two words, not much longer, and (at the end of the text only) alike;
 *  else {ok: false, why}. */
export function selectionEdit(o, sent) {
  const before = String(o?.before || "");
  let start = Math.max(0, Math.min(o?.start ?? 0, before.length));
  let end = Math.max(start, Math.min(o?.end ?? 0, before.length));
  while (start < end && /\s/.test(before[start])) start++;
  while (end > start && /\s/.test(before[end - 1])) end--;
  if (start === end) return { ok: false, why: "empty selection" };
  if (wordy.test(before[start - 1] || "") || wordy.test(before[end] || "")) return { ok: false, why: "part of a word" };
  const toks = [...before.matchAll(/\S+/g)].map((m) => ({ s: m.index, e: m.index + m[0].length, w: m[0] }));
  const picked = toks.map((t, i) => (t.s < end && t.e > start ? i : -1)).filter((i) => i >= 0);
  if (!picked.length) return { ok: false, why: "empty selection" };
  if (picked.length > MAX_WORDS) return { ok: false, why: "three or more words" };
  const atEnd = !wordy.test(before.slice(end));
  const a = toks.map((t) => t.w);
  const b = String(sent || "").split(/\s+/).filter(Boolean);
  if (a.length > MAX_TOKENS || b.length > MAX_TOKENS) return { ok: false, why: "too long to compare" };
  const lo = picked[0];
  const hi = picked[picked.length - 1] + 1;
  const s = String(sent || "");
  const head = before.slice(0, toks[lo].s);
  const tail = before.slice(toks[hi - 1].e);
  let y;
  if (s.length >= head.length + tail.length && s.startsWith(head) && s.endsWith(tail)) {
    y = s.slice(head.length, s.length - tail.length).split(/\s+/).filter(Boolean); // only the selection changed
    if (y.join(" ") === a.slice(lo, hi).join(" ")) return { ok: false, why: "unchanged" };
  } else {
    // edits elsewhere too: line the words up and find what took the selection's place
    let at = 0;
    const over = [];
    for (const [op, x, yy] of hunks(a, b)) {
      if (x.length && at < hi && at + x.length > lo) over.push({ op, x, y: yy, at });
      at += x.length;
    }
    if (over.length === 1 && over[0].op === "=") return { ok: false, why: "unchanged" };
    if (over.length !== 1 || over[0].at !== lo || over[0].x.length !== hi - lo) return { ok: false, why: "words next to it changed too" };
    y = over[0].y;
  }
  if (!y.length) return { ok: false, why: "words removed" };
  if (y.length > MAX_WORDS) return { ok: false, why: "three or more words" };
  let heard = a.slice(lo, hi).map(bare).filter(Boolean).join(" ");
  let meant = y.map(bare).filter(Boolean).join(" ");
  if (/'s$/i.test(heard) && /'s$/i.test(meant)) (heard = heard.slice(0, -2)), (meant = meant.slice(0, -2));
  if (!heard || !meant) return { ok: false, why: "punctuation only" };
  if (fold(heard) === fold(meant)) return { ok: false, why: "capitals only" };
  if (meant.length > 60 || /@|:\/\/|www\./i.test(meant)) return { ok: false, why: "not a word" };
  if (muchLonger(heard, meant)) return { ok: false, why: "much longer than what it replaces" };
  if (atEnd && !alike(heard, meant)) return { ok: false, why: "at the end and unlike: a change of mind" };
  return { ok: true, heard, meant };
}

/** What to offer after a send: a typed-over selection first (the newest that tells), else the
 *  name path for edits made without one. {ok, heard, meant, how} or {ok: false, why, how}. */
export function pickEdit({ dictated, sent, overwrites = [], known = [] }) {
  for (let i = overwrites.length - 1; i >= 0; i--) {
    const r = selectionEdit(overwrites[i], sent);
    if (r.ok || r.why !== "words next to it changed too") return { ...r, how: "selection" };
  }
  return { ...wordEdit(dictated, sent, { known }), how: overwrites.length ? "words, after a selection elsewhere" : "words" };
}

/** The words a pop-up asks about. */
export function offerText(meant) {
  return `Add "${meant}" to the dictionary?`;
}

/** The text field's dictated words, per session, until that field is sent. */
export function createDictEdits({ now = () => Date.now() } = {}) {
  const kept = new Map();
  return {
    /** Dictated words just went into the field of sid: its whole text now. */
    placed(sid, text) {
      if (sid && text) kept.set(sid, { text: String(text), at: now(), overwrites: [] });
    },
    /** He typed or deleted over a selection in the field of sid: {before, start, end}. Kept only
     *  when dictated words are in that field (the newest 20). */
    edited(sid, o) {
      const k = kept.get(sid);
      if (!k || !o || o.start === o.end) return;
      k.overwrites.push({ before: String(o.before || ""), start: o.start, end: o.end });
      if (k.overwrites.length > 20) k.overwrites.shift();
    },
    /** The field of sid was sent with text: what was dictated into it and his typed-over
     *  selections ({dictated, overwrites, sentText}), or null when
     *  nothing was, it is old, or he sent it unchanged. Forgets it either way. */
    sent(sid, text) {
      const k = kept.get(sid);
      kept.delete(sid);
      if (!k || now() - k.at > KEEP_MS) return null;
      if (k.text.trim() === String(text || "").trim()) return null;
      return { dictated: k.text, overwrites: k.overwrites, sentText: String(text) };
    },
  };
}
