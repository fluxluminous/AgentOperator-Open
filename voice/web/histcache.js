// histcache.js: each session's history kept on the phone, so a switch shows it at once.
//
// Message history is cached (it is only text, so small) instead of reloaded on every switch.
// Before this every switch blanked the conversation and waited for the bridge (a large
// session: 11 to 24 s). Now the page draws the kept history at once, then asks the bridge only for what
// came after its newest item (?since=), and merges it in through order.js like everything else.
//
// Keyed by session id only (a /clear is a new id: it never shows the old conversation). Kept in
// IndexedDB (survives a reload and a relaunch), mirrored in memory; every access is wrapped, and
// the page works the same without it. At most MAX_ITEMS per session and MAX_SESSIONS /
// MAX_BYTES in all, the least recently used session dropped first. Text never leaves the phone.
// Pure apart from the storage it is given: node tests run it with a fake.

export const MAX_ITEMS = 200;
export const MAX_SESSIONS = 40;
export const MAX_BYTES = 4_000_000;

/** One history item's identity: its role and its transcript time (a reply that grew keeps it). */
export function historyKey(m) {
  return `${m?.role}|${m?.ts ?? ""}`;
}

/** The time to ask from: the newest item that has one. */
export function lastStamp(items) {
  for (let i = (items?.length || 0) - 1; i >= 0; i--) if (items[i]?.ts) return items[i].ts;
  return null;
}

/** The kept history with what the bridge sent after `since` (which starts with the newest item
 * kept). ok: false when the bridge's history no longer ends the way the kept one does (the
 * transcript was cut, rewritten, or that item is gone): then ask for all of it. */
export function mergeHistory(cached, got, max = MAX_ITEMS) {
  let at = -1;
  for (let i = (cached?.length || 0) - 1; i >= 0; i--) if (cached[i]?.ts) {
    at = i;
    break;
  }
  if (at < 0 || !got?.length || historyKey(got[0]) !== historyKey(cached[at])) return { ok: false, items: got || [] };
  const items = [...cached.slice(0, at), ...got].slice(-max);
  return { ok: true, items, changed: !sameHistory(cached, items) };
}

/** Same items with the same words (and images, origin, at). */
export function sameHistory(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) return false;
  return true;
}

const DB = "fleetvoice-history";
const STORE = "sessions";

export class HistoryCache {
  constructor({ idb = globalThis.indexedDB, now = () => Date.now(), maxItems = MAX_ITEMS, maxSessions = MAX_SESSIONS, maxBytes = MAX_BYTES } = {}) {
    this.idb = idb;
    this.now = now;
    this.maxItems = maxItems;
    this.maxSessions = maxSessions;
    this.maxBytes = maxBytes;
    this.mem = new Map(); // sid -> { sid, items, used, bytes }
    this.dbp = null;
  }

  _db() {
    if (!this.idb) return Promise.resolve(null);
    this.dbp ||= new Promise((ok) => {
      try {
        const r = this.idb.open(DB, 1);
        r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: "sid" });
        r.onsuccess = () => ok(r.result);
        r.onerror = () => ok(null);
        r.onblocked = () => ok(null);
      } catch {
        ok(null);
      }
    });
    return this.dbp;
  }

  async _tx(mode, fn) {
    const db = await this._db();
    if (!db) return null;
    return new Promise((ok) => {
      const timer = setTimeout(() => ok(null), 4000); // an aborted transaction (iOS, backgrounded) never hangs a switch
      try {
        const t = db.transaction(STORE, mode);
        const req = fn(t.objectStore(STORE));
        t.oncomplete = () => (clearTimeout(timer), ok(req?.result ?? true));
        t.onerror = t.onabort = () => (clearTimeout(timer), ok(null));
      } catch {
        clearTimeout(timer);
        ok(null);
      }
    });
  }

  /** The kept history of sid (memory, else IndexedDB), or null. */
  async get(sid) {
    if (!sid) return null;
    let rec = this.mem.get(sid);
    if (!rec) {
      try {
        rec = await this._tx("readonly", (s) => s.get(sid));
      } catch {
        rec = null;
      }
      if (rec && Array.isArray(rec.items)) this.mem.set(sid, rec);
      else rec = null;
    }
    return rec ? rec.items : null;
  }

  /** Keep sid's history (its newest maxItems), then drop the least recently used sessions over the caps.
   * touch: false (a background refresh, histwarm.js) keeps when the owner last used it, so it never
   * pushes out a session the owner opened. */
  async put(sid, items, { touch = true } = {}) {
    if (!sid || !Array.isArray(items)) return;
    const kept = items.slice(-this.maxItems);
    const used = touch ? this.now() : this.mem.get(sid)?.used ?? this.now();
    const rec = { sid, items: kept, used, bytes: JSON.stringify(kept).length };
    this.mem.set(sid, rec);
    try {
      await this._tx("readwrite", (s) => s.put(rec));
    } catch {}
    await this._evict();
  }

  async forget(sid) {
    this.mem.delete(sid);
    try {
      await this._tx("readwrite", (s) => s.delete(sid));
    } catch {}
  }

  async _evict() {
    let all = null;
    try {
      all = await this._tx("readonly", (s) => s.getAll());
    } catch {}
    const recs = new Map((all || []).map((r) => [r.sid, r]));
    for (const [sid, r] of this.mem) recs.set(sid, r); // memory only (no IndexedDB): the same caps
    const list = [...recs.values()].sort((a, b) => (a.used || 0) - (b.used || 0));
    let total = list.reduce((n, r) => n + (r.bytes || 0), 0);
    let count = list.length;
    for (const r of list) {
      if (count <= this.maxSessions && total <= this.maxBytes) break;
      await this.forget(r.sid);
      total -= r.bytes || 0;
      count--;
    }
  }
}
