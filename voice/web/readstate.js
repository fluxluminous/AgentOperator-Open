// readstate.js: which replies count as READ (everything else is UNREAD).
// Pure helpers (tested in tests/readstate.test.mjs); app.js wires them to the page.
// A reply is read when: played to the end; at least half its sentences played and then
// stop or next; it stayed mostly in view long enough to read it (scaled to its length);
// he replied to it; or he tapped it. The state is kept per session in localStorage, with
// the caught-up marker: his newest message to the session; only replies after it are ever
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
 * reply; ended says the reply is complete (so total is final); stopped says he hit stop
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
 * when he scrolls away or the page goes to the background (it resumes, never resets).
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

/** The caught-up marker (the owner, 2026-11-10): in each session only replies that arrived
 * AFTER his newest message to that session (voice, typed, relayed or a follow-up) may be
 * spoken as unheard. An unheard reply older than his last message is never auto-spoken
 * (load, reconnect, reload, relaunch, switch, voice on); a tap still plays it. at and
 * marker are ms; an unknown arrival time (null) is not held back. */
export const afterMarker = (at, marker) => at == null || !marker || Number(at) > marker;

/** The arrival time the marker judges a held item by ({text, meta} or {at}). A reply caught up
 * after the link came back (meta.outage, catchup.js) is judged there, by his messages at the drop
 * and sent while away (catchUpPlan sentDuring), on this phone's clock: the marker here may have
 * moved to the bridge's delivery time of a message he queued. A reply held while he talked
 * (meta.whileTalking) is judged by when it came, with the named exception below
 * (heldNeverHeard). */
export const markerAt = (x) => (x?.meta?.outage ? null : x?.at ?? x?.meta?.at ?? null);

/** The named exception to mayPlayGeneral, on a held item ({meta}). Set by app.js only on a reply
 * that first came while he was recording and of which nothing had played here (heldNeverHeardNow). */
export const heldNeverHeardOf = (x) => Boolean(x?.meta?.heldNeverHeard);

/** THE rule for every control and path that is not a reply's own play button (the owner,
 * 2026-12-03): once he has sent a message in a session, every reply of that agent from before it
 * is old, and old replies are never played or resumed by Play, a tap or press, the lock screen,
 * CarPlay, a hey-word, auto-play, a catch-up or a reopen; only replies newer than his last sent
 * message are. r is what is known of the reply:
 *   userAfter  one of his messages sits after it in the conversation on screen (true or false), or
 *              null when it is not on screen. When known it decides: the page's order is the
 *              conversation's own (order.js keeps a reply below the message it answers even when
 *              a Mac's clock runs fast), so it never depends on two clocks agreeing.
 *   at         otherwise: when it came, or for a paused reply when it started playing (ms; null
 *              unknown: never held back).
 *   heldNeverHeard  THE ONE EXCEPTION, for two automatic paths only (the owner, 2026-11-12, kept on
 *              2026-12-03 until he decides): a reply he has not heard at all (nothing of it
 *              started playing) that came while he was recording (after his talk began, before
 *              his message went: app.js releaseHeld, said once after it, led by "From earlier:")
 *              or while the link was down (catchup.js catchUpPlan). It may play although his
 *              message is newer. A reply on screen before his talk began, or one that had started
 *              playing (paused or interrupted), never has it. General controls never pass it.
 * marker: his newest message to its session (ms, 0: none; ReadStore.sentAt). */
export function mayPlayGeneral({ userAfter = null, at = null, heldNeverHeard = false } = {}, marker = 0) {
  if (heldNeverHeard) return true;
  if (userAfter != null) return !userAfter;
  return afterMarker(at, marker);
}

/** Split replies into the ones that may be auto-spoken and the ones skipped by the marker. */
export function splitByMarker(items, marker, atOf = (x) => x.at) {
  const speak = [], skip = [];
  for (const x of items || []) (mayPlayGeneral({ at: atOf(x), heldNeverHeard: heldNeverHeardOf(x) }, marker) ? speak : skip).push(x);
  return { speak, skip };
}

/** A timestamp (seconds, ms, ISO string) as ms, or null. */
export function toMs(ts) {
  if (ts == null || ts === "") return null;
  const n = typeof ts === "number" ? (ts < 1e12 ? ts * 1000 : ts) : Date.parse(ts);
  return Number.isFinite(n) ? n : null;
}

/** Per-session read keys: {baseline, keys, sent}. sent is the caught-up marker (ms of his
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

  /** His newest message to this session (ms), or 0 when none is known. */
  sentAt(sid) {
    return (sid && this._load(sid).sent) || 0;
  }

  /** He sent a message to this session at tsMs (live, or found in its transcript): the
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

  /** May a reply that arrived at `at` (ms) be spoken by itself as unheard? heldNeverHeard: the
   * exception of mayPlayGeneral (a held reply never heard, app.js speak's backstop). */
  autoSpeakable(sid, at, heldNeverHeard = false) {
    return mayPlayGeneral({ at, heldNeverHeard }, this.sentAt(sid));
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
   * arrived before his newest message to the session do not count (afterMarker). */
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
