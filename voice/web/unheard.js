// unheard.js: which replies the user has not heard and has not visibly read.
// Pure helpers (tested in tests/unheard.test.mjs); app.js wires them up.
import { quietReceipt, receiptRuns } from "./routine.js";

export const UNHEARD_MAX_AGE_S = 24 * 3600; // a night away still counts
export const DWELL_MS = 3000; // a reply is "read" after this long on screen in the foreground

/** Receipt turns (bridge rows) that were never heard, were not muted, and that the owner did
 * not read: replies newer than readUpTo (seconds) are the candidates. Replies to turns the owner did
 * not start (origin "agent" or "routine") are only when real (routine.js quietReceipt). */
export function pickUnheard(rec, { now = Date.now() / 1000, readUpTo = 0, announced = null, spokenHere = () => false, maxAgeS = UNHEARD_MAX_AGE_S } = {}) {
  const runs = receiptRuns(rec);
  return (rec || []).filter((t) => (t.sentences > 0 || (t.texts || []).some(Boolean))
    && t.heard === 0 && !t.muted && t.ended !== false
    && !String(t.turn_id).startsWith("say-")
    && !quietReceipt(t, runs) // a no-op reply to a turn the owner did not start (routine.js)
    && now - (t.ts || 0) < maxAgeS
    && (t.ts || 0) > readUpTo
    && !announced?.has(t.turn_id)
    && !spokenHere(t.turn_id));
}

/** On load, reload or relaunch: speak the unheard replies by themselves when talk-back is
 * on, the page is visible and the owner is not away; otherwise hold them for their next tap or
 * voice-on. */
export function unheardAutoplay({ talkback = true, visible = true, away = false } = {}) {
  return talkback && visible && !away ? "speak" : "hold";
}

/** Tracks the newest reply the owner has visibly read: it must stay inside the transcript view
 * for DWELL_MS with the page in the foreground. readUpTo is a timestamp in ms. */
export class DwellTracker {
  constructor(dwellMs = DWELL_MS) {
    this.dwellMs = dwellMs;
    this.since = new Map(); // bubble ts (ms) -> when it came into view
    this.readUpTo = 0;
  }

  /** visibleTs: timestamps (ms) of the reply bubbles fully on screen right now. */
  tick(visibleTs, now, foreground) {
    if (!foreground) {
      this.since.clear();
      return this.readUpTo;
    }
    const cur = new Set(visibleTs);
    for (const k of [...this.since.keys()]) if (!cur.has(k)) this.since.delete(k);
    for (const ts of cur) {
      if (!this.since.has(ts)) this.since.set(ts, now);
      else if (now - this.since.get(ts) >= this.dwellMs && ts > this.readUpTo) this.readUpTo = ts;
    }
    return this.readUpTo;
  }
}

/** The two spoken prefaces: said in the agent's own voice, as the start of
 * the reply's first clip, never shown as text. */
export const PREFACE_TEXT = { earlier: "From earlier:", latest: "To your latest:" };

/** Which replies of an ordered playback get a preface (pure). A reply is "earlier" when it was
 * produced before the owner's newest message to the session (lastSentMs; their own messages only), so it
 * answers an older message. "earlier" is said once per run of consecutive earlier replies;
 * "latest" only once, before the first reply after the owner's message, and only if "earlier" was said
 * in this same playback. Without a message of the owner's since, nothing is prefaced. Returns one entry
 * per item: "earlier", "latest" or null. */
export function prefacePlan(items, lastSentMs, atOf = (x) => x.at) {
  let earlierSaid = false, latestSaid = false, prev = false;
  return (items || []).map((x) => {
    const at = atOf(x);
    const earlier = Boolean(lastSentMs) && at != null && Number(at) < lastSentMs;
    let p = null;
    if (earlier && !prev) (p = "earlier"), (earlierSaid = true);
    else if (!earlier && earlierSaid && !latestSaid) (p = "latest"), (latestSaid = true);
    prev = earlier;
    return p;
  });
}

/** Replies held while the owner was talking (a hold, a button or lock screen talk, hands-free speech,
 * the message still being transcribed and sent), released once the owner is done (pure). In arrival
 * order, each marked so it is said even though the owner's message is now newer (readstate.js
 * markerAt). The ones that came before the owner's message (the owner sent it) are led by "From earlier:",
 * once per run; one that came after it gets "To your latest:" (prefacePlan). Nothing of the owner's
 * sent (cancelled, dropped into the text field): no preface. Returns {items, earlier, latest}:
 * earlier/latest say whether those prefaces were planned, so a live reply to the owner's message that
 * starts while these play is led by "To your latest:" (app.js liveLead). */
export function heldPlan(items, lastSentMs) {
  const list = items || [];
  const leads = prefacePlan(list, lastSentMs, (x) => x.meta?.at);
  return {
    items: list.map((x, i) => ({ ...x, meta: { ...x.meta, whileTalking: true, earlier: true, ...(leads[i] ? { lead: PREFACE_TEXT[leads[i]] } : {}) } })),
    earlier: leads.includes("earlier"),
    latest: leads.includes("latest"),
  };
}
