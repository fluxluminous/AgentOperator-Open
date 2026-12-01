// order.js: the transcript is always in time order (every item is time stamped, so the
// stamps decide).
//
// Every item in the conversation (the user's messages in any state, replies, notes, chips, the activity
// line) carries one time, data-at (ms), and the time its bubble shows is that same value, so what
// the user reads is what orders it. Ties keep arrival order (data-seq). Every path that puts an item in
// the transcript (history load, the live stream, the user's own bubbles while they send, a reconnect, a
// reload, a redraw) goes through place(): nothing is appended, prepended or redrawn anywhere else.
//
// The one exception: a reply never sorts above the user's message it answers. Each Mac stamps
// its own replies, and a Mac's clock can run fast (one ran about 100 s fast), so a
// reply can carry a time before that message. historyTimes() clamps such a reply to the message's
// time plus 1 ms, and the bubble shows that clamped time too.
//
// Before this, a history load put the bubbles drawn while it loaded after the history, then
// redrew a delivered message below them, so a newer message could sit above an older one.
// Pure (no page globals): node tests run it on a small fake DOM.

let seqNo = 0;

/** An element's time (ms), or NaN when it has none. */
export function atOf(el) {
  const v = el?.dataset?.at;
  return v === undefined || v === "" ? NaN : Number(v);
}

function seqOf(el) {
  return Number(el?.dataset?.seq) || 0;
}

/** Give an element its time and a new arrival number (for ties): a new time is a new arrival,
 * so an item moved to "now" goes after one made in the same millisecond before it (the activity
 * line under the reply that just started). */
export function stamp(el, at) {
  const ms = toMs(at);
  el.dataset.at = String(Number.isFinite(ms) ? ms : Date.now());
  el.dataset.seq = String(++seqNo);
  return el;
}

/** A time from ms, seconds, or an ISO string; NaN when it is none of these. */
export function toMs(t) {
  if (t == null || t === "") return NaN;
  if (typeof t === "number") return t < 1e12 ? t * 1000 : t;
  const n = Number(t);
  if (Number.isFinite(n)) return n < 1e12 ? n * 1000 : n;
  const d = Date.parse(t);
  return Number.isFinite(d) ? d : NaN;
}

/** a sorts after b. An element with no time never has anything placed above it (a stop). */
function after(a, b) {
  const x = atOf(a);
  const y = atOf(b);
  if (!Number.isFinite(y)) return true;
  if (x !== y) return x > y;
  return seqOf(a) > seqOf(b);
}

/** Where el belongs among the container's children: the child it goes before (null: last). */
export function slotFor(container, el) {
  let n = container.lastElementChild;
  while (n && (n === el || !after(el, n))) n = n.previousElementSibling;
  // n is the last child that el sorts after (or none): el goes right after it
  let next = n ? n.nextElementSibling : container.firstElementChild;
  if (next === el) next = el.nextElementSibling;
  return next;
}

/** Put el (new, or already in the container) where its time puts it. Unstamped elements get the
 * time now. `keep(fn)` runs the move so the caller can hold the reader's place while an item goes
 * in above the bottom. Returns el. */
export function place(container, el, { at, keep } = {}) {
  if (at !== undefined || !Number.isFinite(atOf(el))) stamp(el, at === undefined ? Date.now() : at);
  else if (!el.dataset.seq) el.dataset.seq = String(++seqNo);
  const next = slotFor(container, el);
  if (el.parentNode === container && el.nextElementSibling === next) return el; // already there
  const move = () => container.insertBefore(el, next);
  if (next && keep) keep(move);
  else move();
  return el;
}

/** True when the container's stamped children are in time order (checks and tests). */
export function inOrder(container) {
  let prev = null;
  for (let n = container.firstElementChild; n; n = n.nextElementSibling) {
    if (!Number.isFinite(atOf(n))) continue;
    if (prev && after(prev, n)) return false;
    prev = n;
  }
  return true;
}

/** The time of every history item, in the history's order: the owner's messages at the time the owner sent them
 * on the phone when this phone sent them (`sentAt(item)`, else the item's own time), compactions
 * and replies at their own time, a reply never before the message of the owner's it follows (+1 ms).
 * `at` on an item (the bridge's time corrected for that Mac's clock) wins over its raw `ts`. */
export function historyTimes(items, sentAt = () => NaN) {
  let lastUser = -Infinity;
  return (items || []).map((m) => {
    const own = toMs(m.at ?? m.ts);
    if (m.role === "user") {
      const phone = sentAt(m);
      const t = Number.isFinite(phone) ? phone : own;
      if (Number.isFinite(t)) lastUser = t;
      return t;
    }
    if (m.role === "assistant" && Number.isFinite(lastUser) && !(own > lastUser)) return lastUser + 1;
    return own;
  });
}

/** Phone send times of the owner's messages, per session, so history shows (and orders) their message at
 * the moment the owner sent it, not when the terminal wrote it down. Kept small: the newest 80 per
 * session, three days. Each record matches one history message (same words, written after it
 * was sent, within the window). */
export class SentTimes {
  constructor(storage, { now = () => Date.now(), keepMs = 3 * 86400000, max = 80, key = "fleetvoice.sentTimes" } = {}) {
    this.storage = storage;
    this.now = now;
    this.keepMs = keepMs;
    this.max = max;
    this.key = key;
    this.map = {};
    try {
      this.map = JSON.parse(storage?.getItem(key) || "{}") || {};
    } catch {
      this.map = {};
    }
  }

  save() {
    try {
      this.storage?.setItem(this.key, JSON.stringify(this.map));
    } catch {}
  }

  /** The owner sent `text` to sid at `at` (ms, the time on their bubble). */
  note(sid, text, at) {
    const n = normWords(text);
    if (!sid || !n || !Number.isFinite(at)) return;
    const list = (this.map[sid] ||= []);
    if (list.some((r) => r.n === n && r.at === at)) return;
    list.push({ n, at });
    const cut = this.now() - this.keepMs;
    this.map[sid] = list.filter((r) => r.at > cut).slice(-this.max);
    this.save();
  }

  /** A function for historyTimes: each history message of the owner's to its phone send time (NaN when
   * this phone did not send it). Matched in order, each record once, the record sent at most
   * `before` ms after the transcript wrote the message (clock skew) and at most `within` ms before. */
  matcher(sid, { before = 120000, within = 30 * 60000 } = {}) {
    const recs = [...(this.map[sid] || [])].sort((a, b) => a.at - b.at);
    const used = new Set();
    return (m) => {
      const n = normWords(stripNote(m.text));
      const ts = toMs(m.at ?? m.ts);
      if (!n || !Number.isFinite(ts)) return NaN;
      const i = recs.findIndex((r, k) => !used.has(k) && (r.n === n || (n.length >= 8 && n.includes(r.n) && r.n.length >= 8)) && r.at <= ts + before && r.at >= ts - within);
      if (i < 0) return NaN;
      used.add(i);
      return recs[i].at;
    };
  }
}

export function normWords(t) {
  return String(t || "").toLowerCase().replace(/[^\w\s]/g, " ").split(/\s+/).filter(Boolean).join(" ");
}

// The bridge's voice note ("[voice] ...") and similar bookkeeping is not part of what the user said.
function stripNote(t) {
  return String(t || "").replace(/^\s*\[[^\]]{1,40}\]\s*/, "");
}
