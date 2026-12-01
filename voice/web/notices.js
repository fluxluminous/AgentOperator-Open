// Notices that another session has something (the held-reply chips) can be put away: an X in
// the corner, or a sideways swipe. Putting one away only hides it. The replies stay held,
// unheard and unread; a new reply from that session shows a new notice.
// Pure helpers, node tested (tests/notices.test.mjs).
import { START_PX, MAX_SLOPE, FLICK_V, FLICK_MIN_PX } from "./edgeswipe.js";

export const DISMISS_MAX = 400; // remembered dismissed replies, oldest dropped first
export const DISMISS_FRAC = 0.35; // release past this share of the notice's width: it goes

/** The id of one held reply: its turn, or (no turn id) its words. */
export function replyId(item) {
  const id = item?.meta?.turn_id ?? item?.turn_id;
  return id != null ? `t:${id}` : `x:${String(item?.text || "").slice(0, 80)}`;
}

/** Which replies of which session have had their notice dismissed. storage: {get(k, d), set(k, v)}. */
export class DismissStore {
  constructor(storage, max = DISMISS_MAX) {
    this.storage = storage;
    this.max = max;
    this.keys = null;
  }
  _load() {
    if (!this.keys) {
      const raw = this.storage.get("noticeDismissed", []);
      this.keys = Array.isArray(raw) ? raw.filter((k) => typeof k === "string") : [];
    }
    return this.keys;
  }
  isDismissed(sid, item) {
    return this._load().includes(`${sid}|${replyId(item)}`);
  }
  /** Dismiss the notice for these replies of sid. */
  dismiss(sid, items) {
    const keys = this._load();
    for (const it of items || []) {
      const k = `${sid}|${replyId(it)}`;
      if (!keys.includes(k)) keys.push(k);
    }
    if (keys.length > this.max) keys.splice(0, keys.length - this.max);
    this.storage.set("noticeDismissed", keys);
  }
  /** The replies whose notice still shows. */
  visible(sid, items) {
    return (items || []).filter((it) => !this.isDismissed(sid, it));
  }
}

/** A drag in progress on a notice: "x" (a sideways swipe: the notice follows), "y" (a scroll:
 * let it go), or null (too small to tell yet). */
export function dragAxis(dx, dy) {
  const ax = Math.abs(dx), ay = Math.abs(dy);
  if (ax < START_PX && ay < START_PX) return null;
  return ay > ax * MAX_SLOPE ? "y" : "x";
}

/** Release decision: true = the notice goes. dx px travelled, v px/ms at release, width of the notice. */
export function dismissDecision({ dx, v = 0, width }) {
  if (!(width > 0)) return false;
  const d = Math.abs(dx);
  if (d >= width * DISMISS_FRAC) return true;
  return Math.abs(v) >= FLICK_V && d >= FLICK_MIN_PX && Math.sign(v) === Math.sign(dx);
}
