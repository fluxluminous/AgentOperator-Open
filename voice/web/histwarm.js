// histwarm.js: the phone's kept history of the sessions the user may switch to, kept up to date
// while elsewhere, so a switch shows their new messages at once (new messages are already on the
// device even for sessions not on screen). histcache.js keeps each session's history; before
// this it was only brought up to date when that session was opened.
//
// Load on the Mac comes first. Nothing here polls: it rides the roster load the app already does
// (every 20 s), and asks for one session's history only when the roster says that session wrote
// something since it was last brought up to date (its last_active moved) and its turn is over
// (not busy: a working session writes on every tool call). Then only what is new (?since=).
//   - which: pinned agents first, then the ones the owner talked to most recently, at most WARM_MAX
//   - how often: at most WARM_PER_TICK asks per roster load, one at a time, WARM_GAP_MS apart,
//     and a round at most every MIN_TICK_MS (a hard cap of 10 asks a minute, nearly always 0 to 2)
//   - a session busy for long is brought up to date at most every BUSY_EVERY_MS
//   - never while the page is hidden, the Mac is unreachable, or the owner is talking or listening
//     (canRun), and never for the session on screen (its own stream and load have it)
// What a refresh writes is the same kept history a switch writes (histcache.js, on the phone
// only); heard, unheard and held replies are not touched here. Pure apart from what it is
// given: node tests run it with fakes.

import { lastStamp, mergeHistory, sameHistory } from "./histcache.js";

export const WARM_MAX = 12;
export const WARM_PER_TICK = 3;
export const WARM_GAP_MS = 1500;
export const MIN_TICK_MS = 18000;
export const BUSY_EVERY_MS = 5 * 60 * 1000;
export const PAGE = 50;

/** The sessions worth keeping warm, in order: pinned first, then recent, attachable, not the open
 * one, at most max. `pinned` and `recent` are session id lists (newest or first first). */
export function warmTargets({ sessions = [], activeId = null, pinned = [], recent = [], max = WARM_MAX } = {}) {
  const byId = new Map(sessions.filter((s) => s?.session_id && s.attachable !== false).map((s) => [s.session_id, s]));
  const out = [];
  for (const sid of [...pinned, ...recent]) {
    if (out.length >= max) break;
    if (!sid || sid === activeId || !byId.has(sid) || out.includes(sid)) continue;
    out.push(sid);
  }
  return out;
}

export class HistoryWarmer {
  /** cache: a HistoryCache. fetch(sid, limit, since): the bridge's history. canRun(): false while
   * the page is hidden, the Mac is unreachable, or speech or dictation is under way. skip(sid):
   * true for the session on screen. synced: {get, set} storage for what each session's
   * last_active was when it was last brought up to date (so a reload does not ask again). */
  constructor({ cache, fetch, canRun = () => true, skip = () => false, synced = null, now = () => Date.now(),
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {}, page = PAGE,
    perTick = WARM_PER_TICK, gapMs = WARM_GAP_MS, minTickMs = MIN_TICK_MS, busyEveryMs = BUSY_EVERY_MS } = {}) {
    Object.assign(this, { cache, fetch, canRun, skip, store: synced, now, sleep, log, page, perTick, gapMs, minTickMs, busyEveryMs });
    this.synced = this._load(); // sid -> last_active when last brought up to date
    this.tried = new Map(); // sid -> when last asked (a busy session, a failure)
    this.poked = new Set(); // sessions whose turn just ended (their reply came in the background)
    this.running = false;
    this.lastTick = 0;
    this.asks = 0; // every history ask it made (tests, the client log)
  }

  _load() {
    try {
      const v = this.store?.get("histWarm", {});
      return new Map(Object.entries(v && typeof v === "object" ? v : {}).filter(([, n]) => Number.isFinite(n)));
    } catch {
      return new Map();
    }
  }

  _save(keep) {
    for (const sid of [...this.synced.keys()]) if (!keep.has(sid)) this.synced.delete(sid); // only what is kept warm
    try {
      this.store?.set("histWarm", Object.fromEntries(this.synced));
    } catch {}
  }

  /** A reply of sid came in the background: ask on the next round, even if the roster still
   * says it is busy. */
  poke(sid) {
    if (sid) this.poked.add(sid);
  }

  /** Which of `targets` need asking now, from the roster rows. */
  due(targets, rows) {
    const byId = new Map((rows || []).map((s) => [s.session_id, s]));
    const now = this.now();
    return targets.filter((sid) => {
      const s = byId.get(sid);
      if (!s || this.skip(sid)) return false;
      const la = Number(s.last_active) || 0;
      const seen = this.synced.get(sid);
      if (this.poked.has(sid)) return true;
      if (seen !== undefined && la <= seen) return false; // nothing written since
      if (s.status === "busy") return now - (this.tried.get(sid) || 0) >= this.busyEveryMs;
      return true;
    });
  }

  /** One round, after a roster load: bring the due sessions up to date, a few, one at a time. */
  async tick(targets, rows) {
    if (this.running || !this.canRun()) return 0;
    const now = this.now();
    if (now - this.lastTick < this.minTickMs) return 0;
    this.lastTick = now;
    this.running = true;
    let n = 0;
    try {
      const byId = new Map((rows || []).map((s) => [s.session_id, s]));
      for (const sid of this.due(targets, rows).slice(0, this.perTick)) {
        if (n && (await this.sleep(this.gapMs), !this.canRun())) break;
        if (this.skip(sid)) continue;
        n++;
        if (await this.refresh(sid)) this.synced.set(sid, Number(byId.get(sid)?.last_active) || 0);
        this.poked.delete(sid);
      }
      this._save(new Set(targets));
    } finally {
      this.running = false;
    }
    return n;
  }

  /** sid's kept history brought up to date from the bridge (only what is new when it keeps a
   * page of it). True when it is up to date. */
  async refresh(sid) {
    this.tried.set(sid, this.now());
    let cached = null;
    try {
      cached = await this.cache.get(sid);
    } catch {}
    try {
      const since = cached?.length >= this.page ? lastStamp(cached) : null;
      let items;
      this.asks++;
      if (since) {
        const m = mergeHistory(cached, await this.fetch(sid, this.page, since));
        if (!m.ok) this.asks++;
        items = m.ok ? m.items : await this.fetch(sid, this.page);
      } else items = await this.fetch(sid, this.page);
      if (!Array.isArray(items) || this.skip(sid)) return false; // the owner opened it meanwhile: its load writes it
      const changed = !cached || !sameHistory(cached, items);
      if (changed) await this.cache.put(sid, items, { touch: false });
      this.log("history-warmed", { sid, n: items.length, changed });
      return true;
    } catch (err) {
      this.log("history-warm-failed", { sid, err: String(err?.message || err).slice(0, 120) });
      return false;
    }
  }
}
