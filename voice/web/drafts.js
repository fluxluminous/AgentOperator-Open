// drafts.js: the unsent words in the message field, kept per session. A draft stays with the
// session it was typed or dictated for; switching shows the next session's own draft. Stored
// as one small map { sid: { text, at } } (the app keeps it in localStorage under
// fleetvoice.drafts, so migrateSidKeys carries it across a rebound). Pure; tested in
// tests/drafts.test.mjs.
import { spliceWords } from "./talkinsert.js";

export const DRAFT_MAX_AGE_MS = 14 * 24 * 3600 * 1000;
export const DRAFT_MAX = 50;
/** The slot for words typed with no session open. */
export const NO_SESSION = "-";

/** load() -> map or null; save(map); resolve(sid) -> the current id of a rebound sid. */
export function createDrafts({ load, save, resolve = (s) => s, now = () => Date.now(), maxAgeMs = DRAFT_MAX_AGE_MS, max = DRAFT_MAX } = {}) {
  const key = (sid) => (sid ? resolve(sid) || sid : NO_SESSION);
  const read = () => {
    let m;
    try {
      m = load();
    } catch {}
    return m && typeof m === "object" ? m : {};
  };
  const write = (m) => {
    try {
      save(m);
    } catch {}
  };
  /** Old drafts go; then the oldest beyond the cap. */
  const prune = (m) => {
    const t = now();
    const live = Object.entries(m).filter(([, v]) => v && typeof v.text === "string" && v.text && t - (Number(v.at) || 0) < maxAgeMs);
    live.sort((a, b) => b[1].at - a[1].at);
    return Object.fromEntries(live.slice(0, max));
  };
  return {
    key,
    get(sid) {
      const v = read()[key(sid)];
      return v && typeof v.text === "string" && now() - (Number(v.at) || 0) < maxAgeMs ? v.text : "";
    },
    has(sid) {
      return Boolean(this.get(sid).trim());
    },
    /** Empty (or blank) text removes the draft. */
    set(sid, text) {
      const m = read();
      const k = key(sid);
      const t = String(text ?? "");
      if (t.trim()) m[k] = { text: t, at: now() };
      else if (k in m) delete m[k];
      else return;
      write(prune(m));
    },
    clear(sid) {
      this.set(sid, "");
    },
    /** Add words to a draft (a space between). */
    append(sid, words) {
      const w = String(words ?? "").trim();
      if (!w) return this.get(sid);
      const cur = this.get(sid);
      const next = cur ? `${cur} ${w}` : w;
      this.set(sid, next);
      return next;
    },
    /** A session got a new id: its draft follows unless the new id already has one. */
    rename(old, nw) {
      if (!old || !nw || old === nw) return;
      const m = read();
      if (m[old] && !m[nw]) m[nw] = m[old];
      delete m[old];
      write(m);
    },
    /** Session keys holding a draft. */
    keys() {
      return Object.keys(prune(read()));
    },
  };
}

/** The final transcription of a swipe-down lands in a draft. field: { base, placed, sel } from
 * the moment he let go (placed: the live words put in then, "" when none; sel: the selection the
 * talk replaces in base, null: appended, talkinsert.js V-163). The final words replace the live
 * ones while the draft is unchanged; with no live words they go in (at sel while the draft is
 * still base); if he edited the draft meanwhile it is left alone. {text, caret} (caret: the end
 * of the words put in, null when nothing changed). */
export function landWordsAt(cur, field, text) {
  const t = String(text || "").trim();
  const c = String(cur ?? "");
  if (!t) return { text: c, caret: null };
  const sel = field?.sel || null;
  let r = null;
  if (field?.placed && c === field.placed) r = spliceWords(field.base || "", sel, t);
  else if (!field?.placed) r = spliceWords(c, field && c === (field.base ?? "") ? sel : null, t);
  return r ? { text: r.text, caret: r.caret } : { text: c, caret: null };
}

export function landWords(cur, field, text) {
  return landWordsAt(cur, field, text).text;
}
