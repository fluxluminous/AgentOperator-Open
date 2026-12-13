// talkinsert.js: a talk replaces the selected text, or goes in at the caret (V-163, the owner
// 2026-12-10 about 2:50 PM: [the owner's words, omitted]
//
// ).
//
// One rule everywhere, as typing works in any editor: when a text field holds words and part of
// them is selected, the words a talk produces REPLACE the selection, wherever it is (start, middle
// or end). With no selection but the caret placed inside the text while he was editing, the words
// go in at the caret. Otherwise (field not in use, or the caret at the end) they are appended, as
// before (typedjoin.js). Nothing is replaced until speech gives words: a press with no speech, a
// cancel or an empty transcription leaves the text and the selection as they were.
//
// The selection is read at the press, before the talk takes focus from the field (the phone hides
// the keyboard and the field blurs): talkSelection picks it from the field itself while it still
// has focus, from the snapshot taken at the press, or from the one taken when the field lost
// focus (a real selection only: a bare caret left in a field he walked away from means nothing).
//
// The join fixes spacing and capitals: one space between words on both sides, none before
// punctuation, a capital at the start or after a sentence end, common words lower case when they
// land mid-sentence, the speech engine's closing period dropped when the sentence goes on. The
// text after the insertion keeps its content. (Pure; node tested: tests/talkinsert.test.mjs.)

/** A press snapshot counts this long (a hold confirms within a second; the shell's own recording
 *  can begin a little later). */
export const PRESS_FRESH_MS = 10000;

/** Words the speech engine capitalizes only because they open its sentence: lower case when they
 *  land mid-sentence. Names and anything not listed keep their capital (never "casey"). */
export const STARTERS = new Set(`a about above after again all also am an and another any are as at be because been before
being both but by can could did do does doing done during each either even every few for from had has have having he her here
hers him his how however if in instead into is it its just least less let let's like many may maybe me might more most much
must my next no nor not now of off ok okay on once one only or other our ours out over perhaps please rather really same she
should since so some such than that that's the their theirs them then there there's these they this those though through
thus to too under until up upon us very was we were what what's when where whether which while who why will with within
without would yes yet you your yours actually basically except plus whatever whenever wherever today tomorrow yesterday
tonight later soon always never sometimes often first last second third already still almost again`.split(/\s+/));

const len = (s) => String(s ?? "").length;

/** The selection a talk acts on, or null (append at the end, as before).
 *   focused: the field has focus now; live: its {start, end} now; press: {value, start, end, at}
 *   taken at the talk's press while it had focus; kept: {value, start, end} taken when it lost
 *   focus; value: the field's text now. Returns {start, end, how: "focus" | "press" | "kept"}. */
export function talkSelection({ focused = false, value = "", live = null, press = null, kept = null, now = Date.now(), fresh = PRESS_FRESH_MS } = {}) {
  const v = String(value ?? "");
  if (!v.trim()) return null;
  const norm = (s, how) => {
    if (!s || s.start == null) return null;
    let a = Math.max(0, Math.min(v.length, Number(s.start) || 0));
    let b = Math.max(0, Math.min(v.length, s.end == null ? a : Number(s.end) || 0));
    if (b < a) [a, b] = [b, a];
    if (a === b && a === v.length) return null; // the caret at the end: append, as before
    return { start: a, end: b, how };
  };
  if (focused && live) return norm(live, "focus");
  if (press && press.value === v && now - (press.at || 0) <= fresh) return norm(press, "press");
  if (kept && kept.value === v && Number(kept.end) > Number(kept.start)) return norm(kept, "kept");
  return null;
}

/** Where a selection sits, for the log: "end", "start", "middle", "all" (null: none). */
export function selPlace(text, sel) {
  if (!sel) return null;
  const t = String(text ?? "");
  const head = !t.slice(0, sel.start).trim();
  const tail = !t.slice(sel.end).trim();
  if (head && tail) return "all";
  if (tail) return "end";
  if (head) return "start";
  return "middle";
}

const SENTENCE_END = /[.!?]["'”’)\]]*$/;
const OPENERS = /[([{“‘]$/;
const CLOSING = /^[.,;:!?)\]}”’]/;

/** The dictated words with their first letter fitted to where they land. */
function fitCase(w, start, mid) {
  if (start) return w.replace(/^(\W*)([a-z])/, (_, p, c) => p + c.toUpperCase());
  if (!mid) return w;
  const m = /^(\W*)([A-Z][a-z']*)(?=$|[^A-Za-z'])/.exec(w);
  if (!m || !STARTERS.has(m[2].toLowerCase())) return w;
  return m[1] + m[2].toLowerCase() + w.slice(m[0].length);
}

/**
 * The text with the words in place of sel (null: appended at the end, exactly as joinTyped did:
 * no case or punctuation changes, so a plain append behaves as before). Returns {text, caret,
 * parts: [head, words, tail], start, end, replaced} where head + words + tail === text, caret is
 * the end of the inserted words, replaced the count of characters taken out. With no words the
 * text is returned unchanged (caret null, replaced 0): nothing goes until speech gives words.
 */
export function spliceWords(text, sel, words) {
  const t = String(text ?? "");
  let w = String(words ?? "").trim();
  if (!w) return { text: t, caret: null, parts: [t, "", ""], start: null, end: null, replaced: 0 };
  if (!sel) {
    // Appended, exactly as before (typedjoin.js joinTyped): one space, or the line break he ended
    // his typing with; the dictated words as the speech engine wrote them.
    const tt = t.replace(/^\s+/, "").replace(/\s+$/, "");
    if (!tt) return { text: w, caret: w.length, parts: ["", w, ""], start: t.length, end: t.length, replaced: 0 };
    const head = tt + (/\n\s*$/.test(t) ? "\n" : " ");
    return { text: head + w, caret: head.length + w.length, parts: [head, w, ""], start: t.length, end: t.length, replaced: 0 };
  }
  const start = Math.max(0, Math.min(t.length, sel.start));
  const end = Math.max(start, Math.min(t.length, sel.end));
  let before = t.slice(0, start).replace(/[ \t]+$/, "");
  const after = t.slice(end).replace(/^[ \t]+/, "");
  if (!before.trim()) before = before.replace(/^[ \t]+/, "");
  if (!before.trim() && !after.trim()) {
    // Nothing kept around them: the words alone, as the speech engine wrote them.
    return { text: w, caret: w.length, parts: ["", w, ""], start, end, replaced: end - start };
  }
  const atStart = !before.trim() || SENTENCE_END.test(before) || /\n$/.test(before);
  w = fitCase(w, atStart, !atStart);
  if (after) {
    if (CLOSING.test(after)) w = w.replace(/[.,;:!?]+$/, ""); // his own punctuation follows
    else if (/^[a-z0-9]/.test(after) && /[^.]\.$/.test(w)) w = w.slice(0, -1); // the sentence goes on
  }
  const sepL = before && !/\n$/.test(before) && !OPENERS.test(before) ? " " : "";
  const sepR = after && !/^\s/.test(after) && !CLOSING.test(after) ? " " : "";
  const head = before + sepL;
  const mid = w;
  const tail = sepR + after;
  return { text: head + mid + tail, caret: head.length + mid.length, parts: [head, mid, tail], start, end, replaced: end - start };
}

/** What the dictation bubble shows during a talk over claimed words: {parts: [head, mid, tail],
 *  mark}. mark "sel": mid is the selected text still waiting to be replaced (shown highlighted, as
 *  in the field); "caret": the words will go in between head and tail; "words": mid is the live
 *  words in place; null: plain (appended, or nothing claimed). */
export function talkPreview(text, sel, live) {
  const t = String(text ?? "");
  const l = String(live ?? "").trim();
  if (l) {
    const r = spliceWords(t, sel, l);
    return { parts: r.parts, mark: sel ? "words" : null };
  }
  if (!sel) return { parts: [t.trim() ? t : "", "", ""], mark: null };
  return { parts: [t.slice(0, sel.start), t.slice(sel.start, sel.end), t.slice(sel.end)], mark: sel.end > sel.start ? "sel" : "caret" };
}

/** Words moved to the text field (a swipe down, or the button action "Move what I said to the
 *  text field"): the caret goes to the very end of the whole text (the owner 2026-12-12: [the owner's words, omitted]

 ). On the phone the web view can put the caret back at the start once
 *  its own focus settles, after the app placed it. This says where the caret must go again:
 *  {start, end} at the end, or null (already there, the text changed since, or he touched the
 *  field himself). A later talk then appends (talkSelection: a caret at the end is no selection). */
export function caretAtEnd({ value = "", placed = "", start = null, end = null, touched = false } = {}) {
  const v = String(value ?? "");
  if (touched || v !== String(placed ?? "")) return null;
  const n = v.length;
  return start === n && end === n ? null : { start: n, end: n };
}

/** The log line for a talk that replaced or inserted (lengths only, never the words). */
export function insertLog(text, sel, r, via) {
  return { via, at: selPlace(text, sel), selected: sel ? sel.end - sel.start : 0, inserted: len(r?.parts?.[1]), total: len(r?.text) };
}
