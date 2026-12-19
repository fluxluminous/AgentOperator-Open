// promptannounce.js: a prompt that stands in his way announces itself (the owner, Dec 6, 10:32 AM:
//
// What happened (client.log, Dec 6): the prompt came up in OperatorLab's terminal at 10:13 while
// he was on another session; the blocked line (blockedvoice.js) was said once, with the page
// hidden, and the shell cut it as not heard. At 10:30 he was on that session and spoke a message:
// the card came up for the session he was in (needsyou.js: "No sound, no voice"), his message
// waited on the menu (delivery code "menu": one knock 5 s later, nothing spoken), and the
// blocked line was not said again because it counts once per block. 78 s went by before he saw it.
//
// Which prompts announce themselves here:
//  - the session he is in: its card comes up, or its roster row turns blocked (needs_attention);
//  - any prompt that holds a message of his (the bridge's wait code "menu"), unless
//    that send was left behind (app.js bgSends: the owner, Dec 6, 2:05 AM, it never interrupts the
//    agent he is with now; the blocked line in a gap and the pop-up card still tell him).
// Prompts of other sessions keep the blocked line in a gap (blockedvoice.js). Text left in a
// terminal's box ("unsent_text") is not a prompt: its note and its 5 s bell stay as they were.
//
// How: the existing "needs" knock (palette.js) at once, then the existing words: the blocked line
// ("X needs you: it wants to ..." or "X is blocked and needs you."), and for a held message the
// bubble's own wait line first ("Waiting: X's terminal is showing a menu or a question."). Never
// over his voice: while he holds the talk or dictates, the knock plays at once and the words wait
// for his release. Muted (talk-back off): nothing, as the needs-you bell.
// Once: per prompt (the card's fingerprint "fp:", or the roster's need_at "at:"). The other kind
// of key for the same session counts for FRESH_MS, so the card and the roster never say it twice;
// an older line (17 minutes before, unheard) does not count. A card fingerprint that keeps moving
// (the same unanswered menu read anew) stays the same block (SAME_BLOCK_MS, Dec 12). A held
// message always gets its own wait line, once per message.
// Pure (clock injected); node tested (tests/promptannounce.test.mjs).

export const FRESH_MS = 60000; // a line said for this session this recently covers the other kind of key
export const SAME_BLOCK_MS = 60000; // another fingerprint this soon after the last one, unsettled, is the same block
export const HELD_FRESH_MS = 2 * 60 * 1000; // a held message older than this when first seen here says nothing

// client.log: a
// dictation of his to FitBot from 28 hours before (dict:e9b24c91, ageMs 103240731) was still held
// by FitBot's menu; every page load restored it from the outbox, this announcer started empty, and
// its wait line was said again (2:29:36, 2:32:15, 2:32:53) and shown in The Surveyor's chat. A held
// message says its line once, when it is new: one restored by a reload, or older than HELD_FRESH_MS
// when this page first sees it, was said before (or is no news); its card and the bolt still tell him.
/** Does this held message (a delivery item) get its spoken wait line now? */
export function heldSpeaks(it = {}, now = Date.now()) {
  if (!it || it.restored) return false;
  const born = it.order ?? it.created;
  return born == null || now - born <= HELD_FRESH_MS;
}
// spoken log 9:26:20 to 9:26:29 AM: the line three
// times in nine seconds. A Lightning round stop said it on its own (rapidArrivePlanned) right after
// the open session's announcement (promptOnce) had said it, and both were about a menu he had
// answered on its card 1.5 s before (the roster row lagged). Now every prompt line, the round's too,
// asks due() and marks what it says, and a roster key ("at:<need_at>") from before his last answer
// on that session is a prompt he answered: never said. JUST_SAID_MS: a line queued this recently
// still counts as the stop's words (it is playing).
export const JUST_SAID_MS = 5000;
export const KNOCK_GAP_MS = 15000; // no second knock this soon (the send's own needs-you bell included)
const DONE_MAX = 100;

const kindOf = (key) => String(key || "").split(":")[0];

/** The spoken words for a held message: its wait line, then the prompt's line when it is due. */
export function heldWords(waitLine = "", promptLine = "") {
  return [waitLine, promptLine].map((s) => String(s || "").trim()).filter(Boolean).join(" ");
}

/** How to announce now. f: { talking (he holds the talk or dictates), muted, knocked (a knock
 *  played less than KNOCK_GAP_MS ago) }. */
export function announcePlan(f = {}) {
  if (f.muted) return { sound: false, speak: false, defer: false, how: "muted" };
  const sound = !f.knocked;
  if (f.talking) return { sound, speak: false, defer: true, how: sound ? "sound,deferred-until-release" : "deferred-until-release" };
  return { sound, speak: true, defer: false, how: sound ? "sound,spoken" : "spoken" };
}

export class PromptAnnouncer {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.done = new Map(); // sid -> { keys: Set, at }: what was said for it
    this.deferred = []; // { sid, key, text, why, id, at }: words waiting for his release
    this.held = new Map(); // delivery id -> { sid, code, at, said }
    this.knockAt = -Infinity;
    this.answeredAt = new Map(); // sid -> when he last answered or closed its card
  }

  /** Is this prompt still to be announced? key: "fp:<fingerprint>" or "at:<need_at>". */
  due(sid, key) {
    if (this.answeredBefore(sid, key)) return false;
    const d = this.done.get(sid);
    if (!d) return true;
    if (d.keys.has(key)) return false;
    // A key of a kind this session has no key of yet, moments after a line: the same prompt seen
    // by the other path. One of a kind already known (another fingerprint): a new prompt, unless
    // the screen of the prompt just said is still moving (below).
    const kind = kindOf(key);
    if (![...d.keys].some((k) => kindOf(k) === kind)) return !(this.now() - d.at < FRESH_MS);
    // client.log 16:45:40 to
    // 16:45:54: one menu in ZestStuff's terminal, never answered, gone by itself at 16:46:00, read
    // with four fingerprints in 14 s (choice, keys, choice, choice); each one was "a new prompt", so
    // the card's blocked line was said and shown four times. Another fingerprint is the same block
    // while it comes less than SAME_BLOCK_MS after the last one seen for this session and nothing
    // settled it (his answer or close on the card); after a settle, or a quiet minute, it is new.
    // The roster's need_at ("at:") changes only for a new ask: a new one is always said.
    if (kind !== "fp") return true;
    return d.settled || !(this.now() - (d.seen ?? d.at) < SAME_BLOCK_MS);
  }

  /** His answer or close on this session's card settled its prompt: the next one is new. */
  settle(sid) {
    const d = this.done.get(sid);
    if (d) d.settled = true;
    if (sid) this.answeredAt.set(sid, this.now());
    if (this.answeredAt.size > DONE_MAX) this.answeredAt.delete(this.answeredAt.keys().next().value);
  }

  /** A roster key ("at:<need_at>", seconds) for a prompt that came before his last answer there. */
  answeredBefore(sid, key) {
    const a = this.answeredAt.get(sid);
    if (a == null || kindOf(key) !== "at") return false;
    const need = Number(String(key).slice(3)) * 1000;
    return Number.isFinite(need) && need <= a;
  }

  /** Was a line marked for this session in the last ms (it is still being said)? */
  saidWithin(sid, ms = JUST_SAID_MS) {
    const d = this.done.get(sid);
    return Boolean(d && this.now() - d.at < ms);
  }

  /** This prompt was announced (here, or by another path: the blocked line, Lightning round). */
  mark(sid, key) {
    if (!sid || !key) return;
    const d = this.done.get(sid) || { keys: new Set() };
    d.keys.add(key);
    if (d.keys.size > 20) d.keys.delete(d.keys.values().next().value);
    d.at = this.now();
    d.seen = d.at;
    d.settled = false;
    this.done.delete(sid);
    this.done.set(sid, d);
    if (this.done.size > DONE_MAX) this.done.delete(this.done.keys().next().value);
  }

  /** Known from before this page loaded (blockedvoice.js keeps the blocks it saw across a
   *  reload): that key is not said again, and it covers no other key. */
  seed(sid, key) {
    if (!sid || !key || this.done.has(sid)) return;
    this.done.set(sid, { keys: new Set([key]), at: -Infinity });
  }

  /** The same prompt under another key (the card's fingerprint and the roster's need_at of one
   *  prompt): known as said, without moving its time. */
  alias(sid, key) {
    const d = this.done.get(sid);
    if (!d || !key) return;
    if (!d.keys.has(key)) d.seen = this.now(); // its screen moved on: the same block, seen now
    d.keys.add(key);
    if (d.keys.size > 20) d.keys.delete(d.keys.values().next().value);
  }

  /** The plan for now (announcePlan with the knock's own clock). */
  plan({ talking = false, muted = false } = {}) {
    return announcePlan({ talking, muted, knocked: this.now() - this.knockAt < KNOCK_GAP_MS });
  }

  knocked() {
    this.knockAt = this.now();
  }

  /** May the send's own needs-you bell knock now (no knock of ours just before)? */
  mayKnock() {
    return this.now() - this.knockAt >= KNOCK_GAP_MS;
  }

  defer(item) {
    this.deferred.push({ ...item, at: this.now() });
    if (this.deferred.length > 10) this.deferred.shift();
  }

  /** The words that waited, once he no longer talks (they leave the list); [] otherwise. */
  takeDeferred(talking) {
    if (talking || !this.deferred.length) return [];
    const out = this.deferred;
    this.deferred = [];
    return out;
  }

  /** The prompt of this session was answered or closed: its waiting words are not said. */
  cancel(sid) {
    const n = this.deferred.length;
    this.deferred = this.deferred.filter((d) => d.sid !== sid);
    return n - this.deferred.length;
  }

  /** A message of his waits on a prompt. True the first time for this message. */
  hold(id, sid, code) {
    if (!id || this.held.has(id)) return false;
    this.held.set(id, { sid, code, at: this.now(), said: false });
    if (this.held.size > 50) this.held.delete(this.held.keys().next().value);
    return true;
  }

  /** A held message of this session is still being announced (the card's own line waits for it). */
  holding(sid) {
    for (const h of this.held.values()) if (h.sid === sid && !h.said) return true;
    return false;
  }

  /** Delivered: the held entry (with how long it waited), or null when it never waited. */
  release(id) {
    const h = this.held.get(id);
    if (!h) return null;
    this.held.delete(id);
    return { ...h, waitedMs: Math.max(0, this.now() - h.at) };
  }

  /** Failed or withdrawn: forgotten. */
  drop(id) {
    this.held.delete(id);
  }
}
