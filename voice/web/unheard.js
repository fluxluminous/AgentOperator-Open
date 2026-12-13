// unheard.js: which replies the owner has not heard and has not visibly read.
// Pure helpers (tested in tests/unheard.test.mjs); app.js wires them up.
import { quietReceipt, receiptRuns } from "./routine.js";
import { ackSilence, toHisMessage } from "./acksilent.js";
import { replyKind } from "./replykind.js";

export const UNHEARD_MAX_AGE_S = 24 * 3600; // a night away still counts
export const DWELL_MS = 3000; // a reply is "read" after this long on screen in the foreground

/** Receipt turns (bridge rows) that were never heard, were not muted, and that he did
 * not read: replies newer than readUpTo (seconds) are the candidates. Replies to turns he did
 * not start (origin "agent" or "routine") are only when real (routine.js quietReceipt). name: his
 * configured name, for the third person test (replykind.js asksHim). */
export function pickUnheard(rec, { now = Date.now() / 1000, readUpTo = 0, announced = null, spokenHere = () => false, maxAgeS = UNHEARD_MAX_AGE_S, name = "" } = {}) {
  const runs = receiptRuns(rec);
  return (rec || []).filter((t) => (t.sentences > 0 || (t.texts || []).some(Boolean))
    && t.heard === 0 && !t.muted && t.ended !== false
    && !String(t.turn_id).startsWith("say-")
    && !quietReceipt(t, runs) // a no-op reply to a turn he did not start (routine.js)
    && !ackReceipt(t, name) // an acknowledgement kept silent (acksilent.js, Dec 6)
    && now - (t.ts || 0) < maxAgeS
    && (t.ts || 0) > readUpTo
    && !announced?.has(t.turn_id)
    && !spokenHere(t.turn_id));
}

/** A receipt row of an acknowledgement that is never spoken (acksilent.js): a declared [ack], or a
 *  guessed one (short, no question) in a turn his own message did not start. */
export function ackReceipt(t, name = "") {
  const texts = (t?.texts || []).filter(Boolean);
  const kind = texts.length ? replyKind({ texts, declared: t?.declared, name }).kind : null; // no words kept: only a label decides
  return ackSilence({ kind, declared: t?.declared, toHim: toHisMessage(t?.origin, Boolean(t?.voice)) }).silent;
}

/** A reply he had started hearing and that was cut (started, still unheard) does not play or
 * resume when a newer reply of the session is waiting to play: the newer one plays, the cut one
 * stays outlined, one Previous or a tap away (the owner, Dec 5: [the owner's words, omitted]
 ). Nothing newer: kept, and
 * it plays from its first sentence (fromStart; Dec 5, 10:45 PM). Two or more never started: all kept, oldest first
 * (his answer the same day: "If it has two unheard replies, then yeah, go ahead and start with
 * an earlier one."). items: the replies about to play; started(x); atOf(x): when it began (ms),
 * else the list order decides. Returns {items, left}: left are the cut ones taken out. */
export function leaveCutForNewer(items, started = () => false, atOf = (x) => x.at) {
  const list = Array.isArray(items) ? items : [];
  const left = [];
  const newer = (x, i) => list.some((y, j) => {
    if (j === i) return false;
    const a = atOf(x), b = atOf(y);
    return a != null && b != null ? Number(b) > Number(a) : j > i;
  });
  const kept = list.filter((x, i) => {
    if (!started(x) || !newer(x, i)) return true;
    left.push(x);
    return false;
  });
  return { items: kept, left };
}

/** A reply he comes back to (a session reopened, an arrival, a return after being elsewhere) plays
 *  from its first sentence, never from where it was cut (the owner, Dec 5, 10:45 PM: [the owner's words, omitted]
 ). Going on from the sentence where
 *  it stopped is only for his own pause, mute or press in the same visit. known: the sentences in
 *  hand, by index (a parked reply's are its rest: index 0 empty); full: other copies of the whole
 *  reply (the receipts' texts, the page's own). The first copy that has its first sentence and at
 *  least as many sentences wins; none: known as it is. */
export function fromStart(known = [], ...full) {
  const k = Array.isArray(known) ? known : [];
  for (const f of full) if (Array.isArray(f) && f[0] && f.length >= k.length) return f;
  return k;
}

/** On load, reload or relaunch: speak the unheard replies by themselves when talk-back is
 * on, the page is visible and he is not away; otherwise hold them for his next tap or
 * voice-on. */
export function unheardAutoplay({ talkback = true, visible = true, away = false } = {}) {
  return talkback && visible && !away ? "speak" : "hold";
}

/** Tracks the newest reply he has visibly read: it must stay inside the transcript view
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

/** The two spoken prefaces (the owner, 2026-11-11): said in the agent's own voice, as the start of
 * the reply's first clip, never shown as text. */
export const PREFACE_TEXT = { earlier: "From earlier:", latest: "To your latest:" };

/** Which replies of an ordered playback get a preface (pure). A reply is "earlier" when it was
 * produced before his newest message to the session (lastSentMs; his own messages only), so it
 * answers an older message. "earlier" is said once per run of consecutive earlier replies;
 * "latest" only once, before the first reply after his message, and only if "earlier" was said
 * in this same playback. Without a message of his since, nothing is prefaced. Returns one entry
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

/** Replies held while he was talking (a hold, a button or lock screen talk, hands-free speech,
 * the message still being transcribed and sent), released once he is done (pure). In arrival
 * order, each marked so it is said even though his message is now newer (readstate.js
 * markerAt). The ones that came before his message (he sent it) are led by "From earlier:",
 * once per run; one that came after it gets "To your latest:" (prefacePlan). Nothing of his
 * sent (cancelled, dropped into the text field): no preface. Returns {items, earlier, latest}:
 * earlier/latest say whether those prefaces were planned, so a live reply to his message that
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
