// readstate.js: which replies count as READ (everything else is UNREAD).
// Pure helpers (tested in tests/readstate.test.mjs); app.js wires them to the page.
// A reply is read when: played to the end; at least half its sentences played and then
// stop or next; it stayed mostly in view long enough to read it (scaled to its length);
// the owner replied to it; or the owner tapped it. The state is kept per session in localStorage, with
// the caught-up marker: the owner's newest message to the session; only replies after it are ever
// spoken by themselves as unheard (afterMarker).

export const READ_MAX_KEYS = 200;
export const READ_WPM = 250;
export const DWELL_MIN_MS = 2000;
export const DWELL_MAX_MS = 12000;
export const HALF = 0.5;
export const VISIBLE_FRAC = 0.6; // "mostly visible"

export const wordCount = (text) => (String(text || "").match(/\S+/g) || []).length;

/** How long a reply must stay in view to count as read: words / 250 wpm, 2 s to 12 s. */
export function dwellNeededMs(words) {
  const ms = (Math.max(0, words) / READ_WPM) * 60000;
  return Math.min(DWELL_MAX_MS, Math.max(DWELL_MIN_MS, Math.round(ms)));
}

/** Stable short hash of the reply text, so a live bubble and its reloaded history twin
 * share one key (history bubbles have no turn id, and their timestamps differ). */
export function hashText(text) {
  const s = String(text || "").replace(/\s+/g, " ").trim().slice(0, 400);
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return `${h.toString(36)}.${s.length}`;
}

/** Keys a reply is stored under: its turn id (live) and its text hash (always). */
export function replyKeys(turnId, text) {
  const keys = [`h:${hashText(text)}`];
  if (turnId) keys.unshift(`t:${turnId}`);
  return keys;
}

/** Playback decision for one reply. done/total are sentences played and sentences in the
 * reply; ended says the reply is complete (so total is final); stopped says the owner hit stop
 * or next. Returns "played", "half-played" or null. */
export function playDecision({ done = 0, total = 0, ended = true, stopped = false } = {}) {
  if (total <= 0 || done <= 0) return null;
  if (ended && done >= total) return "played";
  if (stopped && done / total >= HALF) return "half-played";
  return null;
}

/** Whether a bubble box is mostly inside the viewport box (or, for one taller than the
 * view, whether the view is mostly filled by it). */
export function mostlyVisible(rect, box, frac = VISIBLE_FRAC) {
  if (!rect || !box || !rect.height) return false;
  const overlap = Math.min(rect.bottom, box.bottom) - Math.max(rect.top, box.top);
  if (overlap <= 0) return false;
  return overlap / Math.min(rect.height, box.bottom - box.top) >= frac;
}

/** Dwell per reply: items are {id, words}; a reply is read once it has accumulated
 * dwellNeededMs(words) mostly in view with the page in the foreground. Progress is kept
 * when the owner scrolls away or the page goes to the background (it resumes, never resets).
 * tick returns the ids that just became read; progress(id) is 0..1. */
export class ReadDwell {
  constructor() {
    this.acc = new Map(); // id -> accumulated ms
    this.need = new Map(); // id -> ms needed
    this.last = null; // time of the previous tick
  }

  progress(id) {
    const n = this.need.get(id);
    return n ? Math.min(1, (this.acc.get(id) || 0) / n) : 0;
  }

  forget(id) {
    this.acc.delete(id);
    this.need.delete(id);
  }

  /** Sequential: at most one reply dwells at a time, the first item in order (oldest first)
   * that is not read; when it completes the next starts from its held progress.
   * armed: a user scroll gesture (not arrival, reload, restore, switch or auto-follow) put
   * the replies in view; without it nothing dwells. An item with speaking:true is being
   * read aloud: it accumulates regardless of armed and of the sequence. */
  tick(items, now, foreground, armed = true) {
    const dt = this.last == null ? 0 : Math.min(now - this.last, 2000);
    this.last = now;
    if (!foreground) return [];
    const done = [];
    let dwelling = !armed; // true once the one dwelling slot is taken (or nothing may dwell)
    for (const it of items) {
      this.need.set(it.id, dwellNeededMs(it.words));
      if (!it.speaking) {
        if (dwelling) continue;
        dwelling = true;
      }
      const a = (this.acc.get(it.id) || 0) + dt;
      this.acc.set(it.id, a);
      if (a >= this.need.get(it.id)) done.push(it.id);
    }
    return done;
  }
}

/** The caught-up marker: in each session only replies that arrived
 * AFTER the user's newest message to that session (voice, typed, relayed or a follow-up) may be
 * spoken as unheard. An unheard reply older than the user's last message is never auto-spoken
 * (load, reconnect, reload, relaunch, switch, voice on); a tap still plays it. at and
 * marker are ms; an unknown arrival time (null) is not held back. */
export const afterMarker = (at, marker) => at == null || !marker || Number(at) > marker;

/** The arrival time the marker judges a held item by ({text, meta} or {at}). A reply held
 * because the user was talking when it came (meta.whileTalking: a reply that came during a
 * recording must still be played) is never held back:
 * the user's own message moved the marker past it before it could be heard. It is said after that
 * message, led by "From earlier:" (unheard.js heldPlan). */
// Same for one caught up after the link came back (meta.outage, catchup.js): it came
// while the user was out of reach, so a message queued meanwhile (sent on the way back, newer) does
// not count as caught up; catchUpPlan judged it by the last message as it was at the drop.
export const markerAt = (x) => (x?.meta?.whileTalking || x?.meta?.outage ? null : x?.at ?? x?.meta?.at ?? null);

/** Split replies into the ones that may be auto-spoken and the ones skipped by the marker. */
export function splitByMarker(items, marker, atOf = (x) => x.at) {
  const speak = [], skip = [];
  for (const x of items || []) (afterMarker(atOf(x), marker) ? speak : skip).push(x);
  return { speak, skip };
}

/** A timestamp (seconds, ms, ISO string) as ms, or null. */
export function toMs(ts) {
  if (ts == null || ts === "") return null;
  const n = typeof ts === "number" ? (ts < 1e12 ? ts * 1000 : ts) : Date.parse(ts);
  return Number.isFinite(n) ? n : null;
}

/** Per-session read keys: {baseline, keys, sent}. sent is the caught-up marker (ms of the owner's
 * newest message to the session, see afterMarker). Replies older than the baseline (the moment
 * this store was first created for the session) count as read, so an upgrade does not
 * light up every old bubble. Pruned to the newest READ_MAX_KEYS keys. */
export class ReadStore {
  constructor(storage, now = () => Date.now(), max = READ_MAX_KEYS) {
    this.storage = storage; // {get(k, d), set(k, v)}
    this.now = now;
    this.max = max;
    this.cache = {};
  }

  _load(sid) {
    if (!this.cache[sid]) {
      const raw = this.storage.get(`read.${sid}`, null);
      const rec = raw && Array.isArray(raw.keys) ? raw : { baseline: this.now(), keys: [] };
      this.cache[sid] = rec;
      if (!raw) this.storage.set(`read.${sid}`, rec);
    }
    return this.cache[sid];
  }

  /** The session id changed (/clear in the operator pane): carry the read state over,
   * merged with whatever the new id already has. */
  rename(old, nw) {
    if (!old || !nw || old === nw) return;
    const a = this._load(old);
    const b = this._load(nw);
    b.baseline = Math.min(a.baseline, b.baseline);
    b.keys = [...new Set([...a.keys, ...b.keys])].slice(-this.max);
    b.sent = Math.max(a.sent || 0, b.sent || 0);
    this.storage.set(`read.${nw}`, b);
  }

  baseline(sid) {
    return this._load(sid).baseline;
  }

  /** The owner's newest message to this session (ms), or 0 when none is known. */
  sentAt(sid) {
    return (sid && this._load(sid).sent) || 0;
  }

  /** The owner sent a message to this session at tsMs (live, or found in its transcript): the
   * marker only moves forward. Returns true if it moved. */
  noteSent(sid, tsMs = this.now()) {
    const t = toMs(tsMs);
    if (!sid || t == null) return false;
    const rec = this._load(sid);
    if (t <= (rec.sent || 0)) return false;
    rec.sent = t;
    this.storage.set(`read.${sid}`, rec);
    return true;
  }

  /** May a reply that arrived at `at` (ms) be spoken by itself as unheard? */
  autoSpeakable(sid, at) {
    return afterMarker(at, this.sentAt(sid));
  }

  /** True if any of the keys is stored, or the reply (ts ms) predates the baseline. */
  isRead(sid, keys, tsMs = null) {
    const rec = this._load(sid);
    if (tsMs != null && tsMs < rec.baseline) return true;
    return keys.some((k) => rec.keys.includes(k));
  }

  /** Returns true if this was news (not already read). */
  mark(sid, keys) {
    const rec = this._load(sid);
    const fresh = keys.filter((k) => !rec.keys.includes(k));
    if (!fresh.length) return false;
    rec.keys.push(...fresh);
    if (rec.keys.length > this.max) rec.keys.splice(0, rec.keys.length - this.max);
    this.storage.set(`read.${sid}`, rec);
    return true;
  }

  /** Unread count among held items {turn_id, text}: distinct turns not read. Replies that
   * arrived before the owner's newest message to the session do not count (afterMarker). */
  unreadHeld(sid, items) {
    const seen = new Set();
    for (const it of items || []) {
      if (!this.autoSpeakable(sid, it.meta?.at ?? it.at)) continue;
      const id = it.meta?.turn_id ?? it.turn_id;
      const keys = id != null ? [`t:${id}`] : replyKeys(null, it.text);
      if (!this.isRead(sid, keys)) seen.add(keys[0]);
    }
    return seen.size;
  }
}
