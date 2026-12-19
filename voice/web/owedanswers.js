// owedanswers.js: every reply that answers a message he sent is owed to his ears (the owner, Dec 6,
// Earlier the same
//
// What happened (his phone's client.log, Dec 6): he sent OperatorLab (5f690d79) a message at
// 3:01:22; at 3:02:29 the Lightning round moved him to 787c2c0a while OperatorLab was still working
// (thinking-stop why switch, watch-away turns 2 pending 0). The answer to HIS message (turn
// c194ce85b698, 14 sentences, declared [news]) came at 3:02:34 to 3:02:38: a news notice, last in
// the rotation, not counted. At 3:03:42 a newer turn of the same session (ext-ead7faf34e, a task
// notification) superseded it, and the arrival at 3:03:45 left it ("rapid-older-left n 8"). He had
// heard only its headline.
//
// The rule (pure here; app.js and rapidfire.js wire it; tests/owedanswers.test.mjs):
//  - Owed: the reply of a turn his own message started from this phone or app (the page delivered
//    it: onDelivered gives its turn id; the bridge's facts agree: such a turn has no origin, or
//    "him", and a bridge turn id, never ext-, auto-, say- or handoff-). Whatever kind the agent
//    declared: needs, news, ack, unmarked, even [quiet]. Later turns the session started itself
//    (task notifications, fleet messages, timers) follow their declared kind as before.
//  - Not owed: a confirm-only send (he asked for no speech) and a "Briefly X" (its one line is said
//    where he is).
//  - Its kind in the open list is "answer": ranked with replies that need him (above news), counted
//    on the bolt, a notice; in the Lightning round it brings him back and plays from its first
//    sentence after the agent's name; outside it, the notice waits and it plays when he enters.
//    Only once something of it he has not heard has come: a headline he heard while the agent goes
//    on working is not a reason to bring him back (the round may still move him away meanwhile).
//  - Closed only when: heard (every sentence of it played to its end, here or on any device: the
//    bridge's receipts), a summary covering it heard to its end (the pile, V-134: receipts
//    summary_heard), answered (it was the reply playing or paused when he sent: his rule of Nov 22,
//    a sent message ends the interrupted reply, for that reply only), or skipped (his own next,
//    skip or a notice's dismiss on it). Also: the turn ended with no words, or a short declared
//    [ack] (below), or after OWED_MAX_AGE_MS.
//  - A declared [ack] that is the whole answer stays silent (shown) only when it is a bare
//    acknowledgement: at most ACK_MAX_WORDS words, one sentence, no question to him ("Got it.",
//    "Noted, will do.", "Okay, done."). Anything more is content and spoken (logged ack-overridden).
//    When unsure,
//    it is spoken. (Dec 6 to Dec 15 the cap was 12 words, any number of sentences.)

import { asksHim, roundAck } from "./replykind.js";
import { startedElsewhere, elsewhereRead, replyEndedAt, WAIT_MS } from "./elsewhere.js";

export const KIND = "answer";
export const ACK_MAX_WORDS = 5;
/** How many sentences: pieces ended by . ! ? (or the end) that have a word. */
const sentences = (texts) => (Array.isArray(texts) ? texts : [texts]).filter(Boolean).join(" ").split(/[.!?;:\u2026]+(?=\s|$)|\n+/).filter((x) => /\w/.test(x)).length;
export const OWED_MAX_AGE_MS = 48 * 3600 * 1000; // the backlog's reach (rapidfire.js BACKLOG_MS)
/** Turn ids that are never his own message's turn: Mac-side turns (ext-: the terminal, the fleet,
 *  task notifications), the bridge's own (auto-), the app's lines (say-) and handoff openings. */
const NOT_HIS_IDS = ["ext-", "auto-", "say-", "handoff-", "latest-"];

/** Did his own message from the phone or the app start this turn? r: {turn_id, origin} (a
 *  receipt row or a turn_start event). The bridge marks every turn it did not start itself with an
 *  ext- id and who started it (relay.Follower origin: "him" at the Mac, "agent", "routine",
 *  "answer", "result"); the app's own sends have a bridge id and no origin. */
export function isHisTurn(r = {}) {
  const id = String(r?.turn_id ?? "");
  if (!id || NOT_HIS_IDS.some((p) => id.startsWith(p))) return false;
  const o = r?.origin;
  return o == null || o === "" || o === "him";
}

/** Owe this delivery's reply? it: the delivery ({turnId, confirmOnly, brief}). */
export function owesReply(it = {}) {
  return Boolean(it && it.turnId != null && it.turnId !== "" && !it.confirmOnly && !it.brief && isHisTurn({ turn_id: it.turnId }));
}

const words = (texts) => (Array.isArray(texts) ? texts : [texts]).filter(Boolean).join(" ").replace(/[*_`#>]+/g, " ").split(/\s+/).filter((w) => /\w/.test(w)).length;

/** A declared [ack] answering his message: "silent" when bare (at most ACK_MAX_WORDS words, one
 *  sentence, no question to him), else "overridden" (content: spoken, logged ack-overridden). Not a
 *  declared ack: null. texts: the reply's sentences marked [ack] (the headline before it is not counted). */
export function ackVerdict({ texts = [], declared = null, name = "" } = {}) {
  if (String(declared || "").toLowerCase() !== "ack") return null;
  const n = words(texts);
  const k = sentences(texts);
  const asks = asksHim((texts || []).filter(Boolean), name);
  return { verdict: n <= ACK_MAX_WORDS && k <= 1 && !asks ? "silent" : "overridden", words: n, sentences: k, question: asks };
}
/** While a declared [ack]'s sentences still come: may it still be silent (so its sentences wait)? */
export const ackMayBeSilent = (texts = [], name = "") => ackVerdict({ texts, declared: "ack", name }).verdict === "silent";

/** The indexes of the sentences of a reply that have words. */
export const spokenIdx = (texts = []) => (texts || []).map((t, i) => (t && String(t).trim() ? i : -1)).filter((i) => i >= 0);

/** Has every sentence of the entry been heard (e: {texts, heard: [index], ended})? Only once the
 *  turn ended (more may come) and it has words. */
export function heardAll(e = {}) {
  if (!e.ended) return false;
  const idx = spokenIdx(e.texts);
  if (!idx.length) return false;
  const h = new Set((e.heard || []).map(Number));
  return idx.every((i) => h.has(i));
}

/** Is there something of it he has not heard (a reason to bring him to it)? */
export function hasUnheard(e = {}) {
  const h = new Set((e.heard || []).map(Number));
  return spokenIdx(e.texts).some((i) => !h.has(i));
}

/** What the bridge's receipt row of the entry's turn closes it with, or null: "summary" (a pile
 *  summary that covered it was heard to its end), "heard" (every sentence heard on some device),
 *  "none" (the turn ended with no words), "not-his" (another client started it after all). */
export function receiptClose(e = {}, row = null) {
  if (!row) return null;
  if (row.origin != null && row.origin !== "" && row.origin !== "him") return "not-his";
  if (row.summary_heard) return "summary";
  const total = Number(row.sentences) || 0;
  if (row.ended && !row.quiet && total > 0 && (Number(row.heard) || 0) >= total) return "heard";
  // A quiet reply ([quiet]) has no sentences in the receipts: its words are the page's own.
  if (row.ended && !row.quiet && total === 0 && !(e.texts || []).some(Boolean)) return "none";
  return null;
}

/** At his send in a session: which owed turns it closes ("answered"). Only the reply that was
 *  playing or paused (cut by the send: the Nov 22 rule); every other owed reply stays owed.
 *  entries: the session's owed entries; cutTurn: the turn playing or paused at the send. */
export function closedBySend(entries = [], cutTurn = null) {
  if (cutTurn == null) return [];
  return (entries || []).filter((e) => e?.owed && String(e.turn) === String(cutTurn)).map((e) => String(e.turn));
}

/** watch-away's pending: the owed answers of a session not closed yet (still being written
 *  included). entries: the session's kept entries. */
export const pendingCount = (entries = []) => (entries || []).filter((e) => e?.owed).length;

// MAC-TYPED (approved Dec 6, the "Mac-typed" item): a message he typed at the Mac in the Claude app is
// his too. The bridge tells such a turn from the rest (receipts: an ext- turn of origin "him", from
// Claude Code's own turnOrigin "human"; a fleet message is typed into the pane the same way and is
// told apart only by its "[fleet"/"[operator" prefix: transcript.py prompt_origin). What no one can
// tell is whether he read the reply on the Mac's screen, so the elsewhere rule (elsewhere.js) stands
// in: for WAIT_MS after it ended it counts as read there; seen or half heard on a device of his,
// read on this page, or answered (a message of his after it) also count. After that the reply is
// owed like one sent from the phone (kind "answer", whatever its declared kind). Only turns that
// ended after this page began to track them (since): no flood of old Mac replies at the first run.
/** Why the reply of a turn he started at the Mac is owed now ("owe"), or why not: "not-mac", "open"
 *  (not ended, no words), "quiet" (no words in the receipts), "before" (ended before since), "old",
 *  "summary", elsewhereRead's "seen" | "heard" | "read" | "answered" | "waiting", "ack" (an
 *  acknowledgement: replykind.js roundAck). r: a receipt row. */
export function macOwed(r, { now = Date.now(), answeredAt = 0, read = () => false, waitMs = WAIT_MS, since = 0, maxAgeMs = OWED_MAX_AGE_MS, name = "" } = {}) {
  if (!startedElsewhere(r)) return "not-mac";
  const why = elsewhereRead(r, { now, answeredAt, read, waitMs });
  if (why === "open") return r?.quiet ? "quiet" : "open";
  if (r.quiet) return "quiet";
  const end = replyEndedAt(r) || 0;
  if (end < (since || 0)) return "before";
  if (now - end > maxAgeMs) return "old";
  if (r.summary_heard) return "summary";
  if (why) return why;
  // An acknowledgement is never owed (the owner, Dec 6, 10:45 PM)
  // declared [ack] of any length, or one
  // that only confirms (replykind.js roundAck).
  if (roundAck({ texts: (r.texts || []).filter(Boolean), declared: r.declared, name }).ack) return "ack";
  return "owe";
}
/** What closes a Mac-typed owed answer that is already open (beyond receiptClose): he saw it, heard
 *  half of it, read it here or answered it. */
export const MAC_CLOSES = new Set(["seen", "heard", "read", "answered", "summary"]);

/** The order owed replies play in: oldest first. */
export const oldestFirst = (entries = []) => [...(entries || [])].sort((a, b) => (a.at || 0) - (b.at || 0));
