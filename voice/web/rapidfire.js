// PURPOSE OF LIGHTNING ROUND (read this first; it is the test for every branch of decide). It exists
// to jump him from question to question to question with no delay. Agents cannot think fast enough to
// answer him live, so their questions are prepared ahead of time; he answers one, and the moment his
// send is done he is at the next question that is already waiting. Nothing may keep him at a stop
// after his send while another stop is ready: no settle wait, no waiting for the agent's reply, no
// thinking-time hold, no acknowledgement played first. Waiting is only acceptable when nothing else
// is ready. The agent's reply to his answer waits in its session and comes back on a later pass
// only if it asks him something.
//
// rapidfire.js: Lightning round (first called rapid fire mode), the page's queue of agents that
// need him (H-023, 2026-12-05). Internal names (this file, the setting "rapidFire", the rapid-*
// log events) keep the first name; everything he sees says Lightning round.
//
//
// The app runs the queue itself: no operator in the middle, no model call, no tokens. With the
// mode on (setting "rapidFire", the lightning bolt in the header) the page puts him with the
// first agent that has a real question for him: its name is said, then its question is heard. He
// answers; the moment that agent starts working on his answer (his message delivered: the page's
// thinking signal, app.js onDelivered), he goes to the next one waiting. Nobody waiting: he stays
// where he is, silent, the mode still on; a new question takes him to it.
//
// Pure: what counts as a question (questions), and whether to move now (decide). app.js gives
// the facts and does the move. Node tested (tests/rapidfire.test.mjs).

import { markedOut, skipStays } from "./nextmark.js";
import { asksHim, replyKind, roundAck } from "./replykind.js";
import { latestForHimAnywhere, startedElsewhere, elsewhereRead } from "./elsewhere.js";
import { hasUnheard, receiptClose as owedReceiptClose } from "./owedanswers.js";

export { asksHim }; // the question test lives in replykind.js (the reply kinds use it too)
export const SETTING = "rapidFire";

/** His own switch (a tap, a row, a button, his voice, a back swipe ...) is his choice: the app does
 *  not take him away before he has sent a message there, or for this long with nothing happening
 *  (nothing playing, not talking, no unsent text, hands off the screen). Once he has sent, he goes
 *  on like from any agent (the owner, Dec 5 9:20 PM)
 *  the agent's reply comes back to him in turn as unseen news, name first.
 *  Retired Dec 6 about 5:40 PM (no stop is left by itself any more, idle included): kept for callers. */
export const MANUAL_HOLD_MS = 2 * 60 * 1000;
/** His finger on the screen this recently (or the agents list open) holds a move. */
export const TOUCH_HOLD_MS = 3000;
/** Quiet this long after a reply sentence, speech or his own talk before a move (as the
 *  blocked and attention lines). */
export const SETTLE_MS = 2500;
/** How many offered questions are remembered (so one he walked away from is not offered again). */
export const DONE_MAX = 300;
/** The backlog reaches this far back: a reply for him older than this is not brought up. */
export const BACKLOG_MS = 48 * 3600 * 1000;
/** Retired Dec 5, 10:55 PM (the 4 s wait for a quick reply after his answer): he goes at his send.
 *  Kept at 0 for callers that still subtract it. */
export const ANSWER_GRACE_MS = 0;
/** His send commits the move for this long (transcription and delivery included); after it, or once
 *  anything played there after the send (nobody else needed him, so he stayed and heard the reply),
 *  the usual rules apply again, so a later arrival in the queue never cuts that reply. */
export const COMMIT_MS = 20000;
/** Brought to an agent for news (a reply that asks nothing): once it has been heard to the end and
 *  this long has passed with nothing playing (time for him to start talking), it counts as dealt with. */
export const NEWS_PAUSE_MS = 6000;
/** The cycle guard (Dec 6, 5:40 PM): a stop visited twice in this long, with no action of his since,
 *  is not visited a third time; the round holds where it is and logs rapid-cycle-guard. */
export const CYCLE_MS = 2 * 60 * 1000;
export const CYCLE_MAX = 2;
/** The receipts of a session are read again after this long even when its roster row is unchanged. */
export const REC_MS = 2 * 60 * 1000;

// What decides a question, best first. 0: the agent cannot go on without him (a permission
// prompt or menu on its terminal, a hard block from blocked_on_owner). 1: it asked him
// (ask_owner), or the fleet's own turn-end check says it is blocked on him. 2: its last reply to
// him needs him (replykind.js "needs": it asks him something, or says [needs you]) and he has not
// answered. 3 ("unseen"): its last reply to him is news he has not seen, heard or answered: in the
// rotation again, at the very bottom, after every agent that needs him (the owner, Dec 6, 12:10 AM:
// from Dec 5,
// It is presented, not owed: the bolt counts only the ones that need him. Heard to the
// end (or skipped) it is done. An acknowledgement ([ack], or a short reply with no question) is
// never a reason and never rides.
// "answer" (Dec 6, 3:10 AM, owedanswers.js): the reply to a message he sent, owed to his ears
// whatever kind its agent declared; ranked with the replies that need him, counted on the bolt.
// Except an acknowledgement (Dec 6, 10:45 PM, replykind.js roundAck): never owed, never a stop.
export const RANK = { prompt: 0, block: 0, ask: 1, verdict: 1, reply: 2, answer: 2, unseen: 3 };
/** The kinds that need him (counted on the bolt); an agent with only "unseen" (news) is presented
 *  last, not counted. */
const ROTATES = new Set(["prompt", "block", "ask", "verdict", "reply", "answer"]);

/** A reply's queue kind from its reply kind (replykind.js): "reply" (needs him), "unseen" (news),
 *  or null (an acknowledgement or a quiet note: never a reason, never said on arrival). */
export function queueKind(texts = [], declared = null, name = "", quiet = false) {
  const k = replyKind({ texts, declared, quiet, name }).kind;
  // A [news] reply that only confirms (short, no question, no new fact: roundAck) is an
  // acknowledgement for the round (the owner, Dec 6, 10:45 PM)
  if (k === "news" && roundAck({ texts, declared, name }).ack) return null;
  return k === "needs" ? "reply" : k === "news" ? "unseen" : null;
}

/** The held replies of one session (state.sessionHeld[sid]) as turns, oldest first:
 *  [{turn, at, sentences, declared}] with only the sentences he has not heard. */
export function heldTurns(list = []) {
  const by = new Map();
  for (const x of list || []) {
    const m = x?.meta || {};
    if (m.turn_id == null || x.heard) continue;
    const t = by.get(m.turn_id) || { turn: m.turn_id, at: m.at || 0, sentences: [], declared: null };
    t.sentences[m.index ?? t.sentences.length] = x.text;
    if (m.declared) t.declared = m.declared; // the kind its agent declared (replykind.js)
    t.at = Math.min(t.at || Infinity, m.at || Infinity);
    if (!Number.isFinite(t.at)) t.at = 0;
    by.set(m.turn_id, t);
  }
  return [...by.values()].sort((a, b) => a.at - b.at);
}

// ---- The backlog: what already waits for him (the owner, Dec 5, after trying it)
// The bridge's receipts (GET api/sessions/{sid}/receipts: the last turns of
// every session the bridge follows, on any Mac, with what was heard and seen of each) say it.

const msOf = (t) => {
  if (t == null || t === "") return null;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : null;
};
const textOf = (r) => (r?.texts || []).filter(Boolean);

/** The reply that speaks for a session now: its newest finished reply with words, not quiet (a
 *  [quiet] or no-op turn: quiet(r)), not a line the app said (say-, handoff-). A turn he started at
 *  another client (the terminal, the Claude app: an ext- turn of origin "him") was read there, so
 *  nothing before it counts and it is not one either. An acknowledgement still speaks for it (a
 *  later reply that asks nothing ends an earlier question, as before); backlogEntry then finds
 *  nothing to bring him for. rec: the receipts, any order. */
export function latestForHim(rec = [], quiet = () => false) {
  let last = null;
  const rows = [...(rec || [])].sort((a, b) => (msOf(a?.t0 ?? a?.ts) || 0) - (msOf(b?.t0 ?? b?.ts) || 0));
  for (const r of rows) {
    const turn = String(r?.turn_id ?? "");
    if (!turn) continue;
    if (turn.startsWith("ext-") && r.origin === "him") {
      last = null;
      continue;
    }
    if (r.ended === false || r.quiet === true || !textOf(r).length) continue;
    if (turn.startsWith("say-") || turn.startsWith("handoff-") || quiet(r)) continue;
    last = r;
  }
  return last;
}

/** Is this reply of a session still waiting for him? r: latestForHim's row. No when: older than
 *  maxAgeMs; he wrote to the session since it began (answeredAt: his newest message there, ms,
 *  from the roster's last_user_active and this device's caught-up marker); it was seen on a screen
 *  (seen true); at least half of it was heard (the read rule of readstate.js); or this device
 *  counts it read (read(r): played, dwelt on, tapped); an acknowledgement. Yes: a candidate,
 *  "reply" when it needs him (replykind.js), else "unseen" (news: rides along, never a reason). */
export function backlogEntry(sid, r, { now = Date.now(), maxAgeMs = BACKLOG_MS, answeredAt = 0, read = () => false, name = "" } = {}) {
  if (!sid || !r) return null;
  const at = msOf(r.t0 ?? r.ts);
  if (at == null || now - at > maxAgeMs) return null;
  if ((answeredAt || 0) >= at) return null;
  if (r.seen === true) return null;
  const n = Number(r.sentences) || textOf(r).length;
  const heard = Number(r.heard) || 0;
  if (heard > 0 && heard * 2 >= n) return null;
  if (read(r)) return null;
  const texts = textOf(r);
  const kind = queueKind(texts, r.declared, name);
  if (!kind) return null;
  return { sid, kind, key: `reply:${sid}:${r.turn_id}`, at, text: texts.slice(-1)[0] || "", turn: r.turn_id, texts: r.texts || [] };
}

/** Every agent with something for him now, best first, one entry per session:
 *  [{sid, kind, rank, key, keys, kinds, at, text, urgent, turn, texts}].
 *   rows: the roster (state "needs_attention": a prompt or menu on its terminal; "blocked": the
 *     fleet's turn-end check says it waits on him; need: what it needs, need_at: since when;
 *     last_user_active: his newest message there, ms, on any Mac).
 *   attention: GET api/attention's items (the ask ledger: ask_owner and hard blocks), not done
 *     (or only "folded": never said aloud, still open).
 *   receipts: {sid: rows} of GET api/sessions/{sid}/receipts (the backlog: latestForHim,
 *     backlogEntry); a session missing here is not known yet.
 *   held: state.sessionHeld (replies of sessions he is not on that came to this page), used for a
 *     session whose receipts are not known yet or do not have that reply yet.
 *   activeId: the session on screen (never a candidate: he is there).
 *   done: keys already offered (or answered): never again.
 *   canGo(sid): he can be put there (listed, attachable).
 *   fresh(sid, at): a reply from after his last message there (the caught-up marker).
 *   sentAt(sid): his newest message there known to this device (ms).
 *   quiet(turn): a [quiet] or confirm-only reply: never a question.
 *   quietRow(r, rec): a receipt row that is quiet (routine.js quietReceipt).
 *   read(sid, r): this device counts that reply read.
 *   name: his name, for the third person test. */
export function questions(args = {}) {
  return openItems(args);
}

/** THE one answer to "what is still open for him", per session (Dec 5, 11:10 PM, the owner)
 *  Both the notices at the top ("X has something")
 *  and the Lightning round queue (and the bolt's count) are read from it, so they cannot disagree:
 *  needs: true (it needs him: counted on the bolt) or false (news: a reply he has not heard or seen
 *  that asks nothing; presented last in the rotation, not counted). The queue is the whole list.
 *  Open: a permission prompt or menu; a hard block or ask_owner ask not answered; the fleet's
 *  blocked verdict newer than his last message there; the agent's newest reply to him (not quiet,
 *  not an acknowledgement) that he has not answered (any message of his there after it, from any
 *  client: the roster's last_user_active, this device's marker, a turn he typed at the terminal),
 *  not seen on a screen, not heard (half of it, the read rule), not read here.
 *  Closed: all else. A later reply of the agent speaks for it (an [ack] ends an earlier question,
 *  a newer reply supersedes an older one). Same arguments as questions; each entry also has
 *  n: how many replies of the open run are waiting (the newest one speaks). */
export function openItems({ rows = [], attention = [], held = {}, receipts = {}, kept = {}, activeId = "", done = new Set(), retired = new Set(), canGo = () => true, fresh = () => true, sentAt = () => 0, quiet = () => false, quietRow = () => false, read = () => false, settled = () => false, name = "", now = Date.now(), maxAgeMs = BACKLOG_MS, marked = null, heardOpen = false } = {}) {
  const all = [];
  const heard = []; // heardOpen: questions he heard that are still open on him (below)
  // An owed answer is never "done" by his answering the session (only heard, a summary, cut by his
  // send or skipped close it: owedanswers.js), so the offered keys do not drop it.
  // A reply a stop presented and he left by his own action (settled(sid, turn): his next, his send,
  // his switch) is never a reason again (the owner, Dec 6, 10:36 PM)
  // only a new reply or question brings it back.
  // marked: his next marked these read (nextmark.js markView, V-176): out whatever the kind, until a new key.
  // A blocked agent (a prompt, a hard block) or an open ask his next passed is not hidden (Dec 17, the
  // follow-up): it stays in the pool flagged skipped (its pill, its row's word and the count keep it);
  // only the round's automatic return to it is held (app.js rapidQueue: reach, once) until a new key.
  const add = (c) => {
    if (!c.sid || c.sid === activeId || !(c.kind === "answer" || c.ledger || !done.has(c.key)) || (c.turn != null && settled(c.sid, c.turn)) || !canGo(c.sid)) return;
    const out = markedOut(c, marked);
    if (out && !skipStays(c)) return;
    all.push({ ...c, rank: RANK[c.kind], ...(out ? { skipped: true } : {}) });
  };
  const rowOf = new Map((rows || []).filter((r) => r?.session_id).map((r) => [r.session_id, r]));
  const answeredAt = (sid) => Math.max(msOf(rowOf.get(sid)?.last_user_active) || 0, sentAt(sid) || 0);
  for (const r of rows || []) {
    const sid = r?.session_id;
    if (!sid) continue;
    if (r.state === "needs_attention") {
      const k = r.need_at != null && r.need_at !== "" ? String(r.need_at) : "on";
      add({ sid, kind: "prompt", key: `prompt:${sid}:${k}`, at: Number(r.need_at) * 1000 || r.last_active || 0, text: r.need || "" });
    } else if (verdictForHim(r, answeredAt(sid))) {
      // Keyed by what it needs, not by the row's last activity (which changes with anything the
      // agent does): the same need he answered is not offered again. A verdict he has visited
      // the session for once is retired (retired, verdictRetire): only a new need brings it back.
      const v = { sid, kind: "verdict", key: verdictKey(r), at: msOf(r.status_at) || r.last_active || 0, text: String(r.need).trim() };
      if (!retired.has(v.key)) add(v);
      else if (heardOpen) heard.push({ ...v, heard: true });
    }
    // An ask open in the fleet's ledger (bridge sessions.py ledger_open; Dec 17, 5:07 PM, L-299): its
    // agent needs him whatever its later replies said, until the ledger closes it (no page mark ends it).
    if (r.ledger_ask?.id && r.state !== "closed") add({ sid, kind: "ask", key: `ask:${r.ledger_ask.id}`, at: msOf(r.ledger_ask.at), text: String(r.ledger_ask.text || "").trim(), ledger: true });
  }
  for (const it of attention || []) {
    if (!it?.sid || !it.id || (it.done && it.done !== "folded")) continue;
    add({ sid: it.sid, kind: it.hard_block ? "block" : "ask", key: `ask:${it.id}`, at: 0, text: it.headline || "", urgent: it.tier === "urgent" });
  }
  for (const [sid, rec] of Object.entries(receipts || {})) {
    if (!Array.isArray(rec)) continue;
    const isQuiet = (x) => quiet(x.turn_id) || quietRow(x, rec);
    const opts = { now, maxAgeMs, answeredAt: answeredAt(sid), read: (x) => read(sid, x), name };
    // A turn he started from the Mac (an ext- turn of origin "him") counts as read there only once
    // shown, heard or answered, or for WAIT_MS after it ended (elsewhere.js; Dec 5, 10:37 PM).
    const r = latestForHimAnywhere(rec, isQuiet, opts);
    const c = backlogEntry(sid, r, opts);
    if (c) add({ ...c, n: openRun(rec, isQuiet, opts) });
  }
  // When each held reply reached this page (its first sentence, the page's clock): a reply the
  // receipts also know keeps that arrival time for the notices' freshness (keyAt below), since
  // the receipts date a turn by its start.
  const heldAt = new Map();
  for (const [sid, list] of Object.entries(held || {})) {
    const turns = heldTurns(list).filter((t) => !quiet(t.turn) && fresh(sid, t.at) && !(t.at && t.at <= answeredAt(sid)));
    for (const t of turns) if (t.at) heldAt.set(`reply:${sid}:${t.turn}`, t.at);
    const last = turns[turns.length - 1];
    if (!last) continue;
    const rec = receipts?.[sid];
    // The receipts decide what they know; a held reply newer than them speaks for itself.
    if (Array.isArray(rec) && rec.some((x) => String(x?.turn_id) === String(last.turn))) continue;
    const kind = queueKind(last.sentences, last.declared, name);
    if (!kind) continue; // an acknowledgement: shown only, never a reason (and it ends an earlier question)
    const texts = last.sentences.filter(Boolean);
    add({ sid, kind, key: `reply:${sid}:${last.turn}`, at: last.at, text: texts.slice(-1)[0] || "", turn: last.turn, texts: last.sentences, n: turns.length });
  }
  // Replies kept unheard at his send (keptunheard.js; Dec 6, 2:07 AM, the loops feed reply he never
  // heard): they came while he was holding to talk or typing there, and nothing of them was heard or
  // seen. His message, the roster's last_user_active, the receipts' seen flag and this device's read
  // record do not close them; being heard, seen or answered after hearing does (app.js closes the
  // entry). A newer reply does not supersede one that needs him. kept: {sid: [{turn, at, texts, declared}]}.
  // Owed answers (owedanswers.js; Dec 6, 3:10 AM)
  // kept entries flagged owed, kind "answer" whatever
  // their declared kind (quiet included), once something of them he has not heard has come; a
  // summary heard (summary_heard) or every sentence heard on any device ends them.
  const keptNeeds = new Map(); // sid -> [{turn, at, texts}] that need him, oldest first
  for (const [sid, list] of Object.entries(kept || {})) {
    for (const k of [...(list || [])].sort((a, b) => (a.at || 0) - (b.at || 0))) {
      const row = Array.isArray(receipts?.[sid]) ? receipts[sid].find((x) => String(x?.turn_id) === String(k.turn)) : null;
      if (settled(sid, k.turn)) continue; // a stop he left presented it (above)
      if (k.owed) {
        const texts = textOf(row).length ? row.texts : k.texts || [];
        if (!hasUnheard({ ...k, texts }) || owedReceiptClose(k, row)) continue;
        // Still being written: not a stop yet (Dec 6, 10:34 PM: the round came for a 7-word headline of
        // a 198-word answer still in progress, then the rest arrived through the kept offer).
        if (!k.ended && !(row && row.ended)) continue;
        // An acknowledgement is never owed and never a stop, also when it answers his own send
        // (the owner, Dec 6, 10:45 PM): declared [ack] whatever its length, or one that only confirms.
        if (roundAck({ texts: texts.filter(Boolean), declared: row?.declared ?? k.declared ?? null, name }).ack) continue;
        const asks = asksHim(texts.filter(Boolean), name);
        (keptNeeds.get(sid) || keptNeeds.set(sid, []).get(sid)).push({ turn: k.turn, at: k.at || 0, texts, owed: true });
        add({ sid, kind: "answer", key: `answer:${sid}:${k.turn}`, at: k.at || 0, text: texts.filter(Boolean).slice(-1)[0] || "", turn: k.turn, texts, n: 1, kept: true, asks });
        continue;
      }
      const texts = textOf(row).length ? row.texts : k.texts || [];
      const kind = queueKind(texts.filter(Boolean), row?.declared ?? k.declared ?? null, name);
      if (!kind || quiet(k.turn)) continue; // an acknowledgement: never a reason
      const total = Number(row?.sentences) || textOf(row).length;
      if (row && total > 0 && (Number(row.heard) || 0) >= total) continue; // heard to its end on another device
      if (kind === "reply") (keptNeeds.get(sid) || keptNeeds.set(sid, []).get(sid)).push({ turn: k.turn, at: k.at || 0, texts });
      add({ sid, kind, key: `reply:${sid}:${k.turn}`, at: k.at || 0, text: texts.filter(Boolean).slice(-1)[0] || "", turn: k.turn, texts, n: 1, kept: true });
    }
  }
  // A question he has heard that is still open on him (Dec 18, next-misses; his words Dec 17, 1:23 PM,
  // in docs/private/quotes): a verdict retired by his visit stays in his line while the agent still waits
  // on him (no message of his there since: verdictForHim), flagged heard. Only when nothing else of the
  // agent is open; the page's done marks never end it; his next marking it read (marked) or his answer
  // does. The queue offers it to his own next only, at the back, never by the round's own move.
  const heardSids = new Set();
  for (const c of heard) {
    if (heardSids.has(c.sid) || all.some((x) => x.sid === c.sid)) continue;
    if (c.sid === activeId || !canGo(c.sid) || markedOut(c, marked)) continue;
    heardSids.add(c.sid);
    all.push({ ...c, rank: RANK[c.kind] });
  }
  // One entry per session: its best reason (the others go with it: he is there for all). The
  // reply he will hear (turn, texts) rides along whichever reason ranks first. An agent whose only
  // reason is news (kind "unseen") comes after every one that needs him.
  // keyAt: each reason's key and when it came (ms; 0 when unknown, such as an ask), for the
  // notices' "fresh on top" (noticemotion.js FreshClock): a key not seen before is a new event.
  const best = new Map();
  const freshSaid = new Map(); // sid -> its best reason with a reply that is not a kept one
  for (const c of all) {
    if (c.turn != null && !c.kept) {
      const f = freshSaid.get(c.sid);
      if (!f || better(c, f) < 0) freshSaid.set(c.sid, c);
    }
    const came = Math.max(Number(c.at) || 0, heldAt.get(c.key) || 0);
    const had = best.get(c.sid);
    if (!had) best.set(c.sid, { ...c, keys: [c.key], kinds: [c.kind], keyAt: { [c.key]: came } });
    else {
      const keys = [...new Set([...had.keys, c.key])];
      const kinds = [...had.kinds, c.kind];
      const keyAt = { ...had.keyAt, [c.key]: Math.max(had.keyAt[c.key] || 0, came) };
      const [top, other] = better(c, had) < 0 ? [c, had] : [had, c];
      const said = top.turn != null ? top : other;
      const skipped = Boolean(had.skipped && c.skipped) || undefined; // skipped only when every reason is
      best.set(c.sid, { ...top, keys, kinds, keyAt, turn: said.turn, texts: said.texts, n: said.n, skipped });
    }
  }
  // Kept replies that need him ride along (keptNeeds, oldest first): the arrival says them first,
  // after the name, then the reply that speaks for the session now (a newer one when there is one).
  for (const [sid, list] of keptNeeds) {
    const c = best.get(sid);
    if (!c) continue;
    const f = freshSaid.get(sid);
    const said = f && list.some((k) => String(k.turn) === String(c.turn)) ? f : c;
    const extra = list.filter((k) => String(k.turn) !== String(said.turn)).length;
    best.set(sid, { ...c, turn: said.turn, texts: said.texts, n: (said.n || 1) + extra, keptNeeds: list });
  }
  // Needs him: a reason that rotates, and something to say after the name (never a silent
  // arrival: one with nothing to say does not qualify). Ordered by priority (the owner, Dec 5, 11:50
  // PM: "most important things or most urgent things listed at the very top"): the queue's own
  // ranking (a prompt or hard block, then asks and verdicts, then replies that need him; urgent
  // first, then the one waiting longest), then news, the newest first.
  const out = [...best.values()].filter((c) => arrivalSpeech(c).how !== "none").map((c) => ({ ...c, needs: c.kinds.some((k) => ROTATES.has(k)) }));
  return out.sort(byPriority);
}
/** The notices' order: needs by the queue's ranking, then news, the newest first. */
export const byPriority = (a, b) => (a.needs !== b.needs ? (a.needs ? -1 : 1) : a.needs ? better(a, b) : (b.at || 0) - (a.at || 0));

/** How many of a session's replies to him wait in the open run that ends with its newest one: the
 *  newest open reply and the ones just before it that are open too (no message of his, no reply
 *  seen, heard or read between them). 0 when the newest is closed. rec: receipts; quiet(r). */
export function openRun(rec = [], quiet = () => false, { now = Date.now(), maxAgeMs = BACKLOG_MS, answeredAt = 0, read = () => false, name = "" } = {}) {
  const rows = [...(rec || [])].sort((a, b) => (msOf(a?.t0 ?? a?.ts) || 0) - (msOf(b?.t0 ?? b?.ts) || 0));
  let run = [];
  for (const r of rows) {
    const turn = String(r?.turn_id ?? "");
    if (!turn) continue;
    if (startedElsewhere(r)) {
      // His own turn from the Mac: what came before it is answered; its reply counts once it no
      // longer counts as read there (elsewhere.js).
      run = !r.quiet && !quiet(r) && !elsewhereRead(r, { now, answeredAt, read }) && queueKind(textOf(r), r.declared, name) ? [r] : [];
      continue;
    }
    if (r.ended === false || r.quiet === true || !textOf(r).length) continue;
    if (turn.startsWith("say-") || turn.startsWith("handoff-") || quiet(r)) continue;
    const at = msOf(r.t0 ?? r.ts);
    const n = Number(r.sentences) || textOf(r).length;
    const heard = Number(r.heard) || 0;
    // An acknowledgement closes what came before it and does not count itself.
    const ack = !queueKind(textOf(r), r.declared, name);
    const closed = ack || at == null || now - at > maxAgeMs || (answeredAt || 0) >= at || r.seen === true || (heard > 0 && heard * 2 >= n) || read(r);
    run = closed ? [] : [...run, r];
  }
  return run.length;
}

/** The fleet's turn-end verdict (roster state "blocked") counts only when it is a need of his
 *  (the owner, Dec 5, 8:58 PM):
 *  it says what is needed (need), the need is not another agent's (the classifier starts those with
 *  "agent:"), and it came after his last message there (answeredAt, ms: he has not answered it).
 *  The CLI's busy flag does not hide it (A7, the owner, Dec 5, 8:42 PM)
 *  OperatorLab, PromoBot and
 *  AntiChat said busy all evening because of their background sub-agents). The bridge's row is
 *  "blocked" only while the fleet hook's last word is that turn's Stop: a new turn of his (or of
 *  anyone) makes it "working". So busy beside "blocked" is background work, never his answer being
 *  worked on (that one is caught by answeredAt). Returns the same boolean; why: verdictWhy. */
export function verdictForHim(r, answeredAt = 0) {
  return verdictWhy(r, answeredAt) === "for-him";
}
/** Why a roster row's verdict counts or not (logged): "for-him", "not-blocked", "no-words",
 *  "another-agent", "answered" (his message after it). */
export function verdictWhy(r, answeredAt = 0) {
  const need = String(r?.need || "").trim();
  if (r?.state !== "blocked") return "not-blocked";
  if (!need) return "no-words";
  if (/^agent\s*:/i.test(need)) return "another-agent";
  return !answeredAt || verdictAt(r) > answeredAt ? "for-him" : "answered";
}
/** When the verdict came, ms: the bridge's verdict_at (its turn's Stop hook), else the CLI flag's
 *  time when it is not busy (busy: that time is when background work began, not the verdict), else
 *  the row's last activity. */
export function verdictAt(r) {
  const busy = String(r?.status || "").toLowerCase() === "busy";
  return msOf(r?.verdict_at) || (busy ? 0 : msOf(r?.status_at)) || msOf(r?.last_active) || 0;
}
/** A verdict's key: the session and the words of what it needs (the same words are the same need). */
export const verdictKey = (r) => `verdict:${r?.session_id}:${String(r?.need || "").trim().slice(0, 120)}`;

/** A verdict stops pulling him once he has been in its session for it (the owner, Dec 6, 1:12 AM)
 *  the fleet's verdict stood for over an hour, and every
 *  Lightning round pass and notice took him back to it). The fleet judges a session once per turn
 *  end and never again while it sits idle, so the same verdict can stand for hours after its
 *  subject moved on. One visit (by any route, or the verdict arriving while he is there) retires
 *  it: out of the rotation, its notice put away. It returns only as a new verdict (other words).
 *  Returns {key, list} when rows has a verdict for him in sid not yet retired (list: retired with
 *  it added, oldest dropped past max), else null. */
export function verdictRetire(rows = [], sid, retired = [], { answeredAt = 0, max = 200 } = {}) {
  const r = (rows || []).find((x) => x?.session_id === sid);
  if (!r || !verdictForHim(r, answeredAt)) return null;
  const key = verdictKey(r);
  if ((retired || []).includes(key)) return null;
  return { key, list: [...(retired || []), key].slice(-max) };
}
const when = (c) => (c.at > 0 ? c.at : Number.MAX_SAFE_INTEGER); // an unknown time waits behind known ones
const better = (a, b) => a.rank - b.rank || (b.urgent ? 1 : 0) - (a.urgent ? 1 : 0) || when(a) - when(b);

/** Skip (the owner, Dec 5)
 *  skipped: [{sid, keys, seq}] oldest
 *  skip first; seq: the move count when it was skipped. moveSeq: moves made so far. A skipped
 *  agent waits behind every other one (whatever their rank), in the order skipped, and only after
 *  he has been moved at least once since the skip (so the only one waiting is not offered right
 *  back). Anything new from it (a key it did not have when skipped) ends the skip.
 *  Forced (the owner, Dec 7, 2026)
 *  his own skip of the agent (forced: true) holds
 *  for the whole agent, whatever it has or brings later (new replies, a prompt, a loop) and however
 *  the round re-sorts, until its turn comes round, he answers it, goes back to it himself, or the
 *  round starts again. Forced skips wait behind every other one, the bottom ones included. */
export function rotate(queue = [], skipped = [], moveSeq = 0, visited = []) {
  const skip = new Map((skipped || []).map((s, i) => [s.sid, { ...s, i }]));
  const isSkipped = (c) => {
    const s = skip.get(c.sid);
    return Boolean(s && (s.forced || (c.keys || [c.key]).every((k) => (s.keys || []).includes(k))));
  };
  // One pass (the owner's evening of Dec 5: OperatorLab and AntiChat bounced him 5 times in 3 minutes):
  // an agent he has already dealt with in this round waits behind the ones he has not been to yet,
  // even with something new, unless it is blocked (a prompt or a hard block); oldest visit first.
  const seen = new Map((visited || []).map((sid, i) => [sid, i]));
  // The next loop of the agent he has just answered there (loopround.js follow) is not sent back.
  const isSeen = (c) => seen.has(c.sid) && c.rank > 0 && !c.follow;
  const live = queue.filter((c) => !isSkipped(c));
  const front = live.filter((c) => !isSeen(c));
  const again = live.filter(isSeen).sort((a, b) => seen.get(a.sid) - seen.get(b.sid));
  const order = (c) => (skip.get(c.sid).forced ? 1e6 : 0) + skip.get(c.sid).i;
  const back = queue.filter((c) => isSkipped(c) && skip.get(c.sid).seq < moveSeq).sort((a, b) => order(a) - order(b));
  return [...front, ...again, ...back];
}

/** The agents he has dealt with this round, oldest first (one he dealt with again goes last). */
export const visitedAdd = (visited = [], sid) => (sid ? [...visited.filter((x) => x !== sid), sid].slice(-60) : [...visited]);

/** Record a skip of sid (its keys now): to the bottom, replacing an earlier skip of it.
 *  forced: his own skip of the agent (Dec 7): the whole agent, new things too (rotate). */
export function skipOf(skipped = [], sid, keys = [], seq = 0, forced = false) {
  return [...(skipped || []).filter((s) => s.sid !== sid), { sid, keys: [...keys], seq, ...(forced ? { forced: true } : {}) }];
}

/** After an update reload the move count starts again at 0: a restored skip counts as one he has
 *  already been moved past (else it would be left out of the round until the count caught up). */
export const skippedRestored = (skipped = []) => (skipped || []).filter((s) => s?.sid).map((s) => ({ ...s, seq: -1 }));

/** Back (his right swipe from the left edge): the agent he was with before this one, from the
 *  trail of agents he has been with (oldest first). Returns {to, trail} (to: null when none). */
export function backFrom(trail = [], activeId = "", ok = () => true) {
  const t = [...(trail || [])];
  while (t.length && t[t.length - 1] === activeId) t.pop();
  while (t.length && !ok(t[t.length - 1])) t.pop();
  return { to: t.length ? t[t.length - 1] : null, trail: t };
}

/** The trail after he arrives at sid (no repeat of the one he is on, at most 30). */
export const trailAdd = (trail = [], sid) => (!sid || trail[trail.length - 1] === sid ? [...trail] : [...trail, sid].slice(-30));

/** Stop kinds whose line (c.text) is not the agent's reply but words the fleet keeps about it: a
 *  verdict (the fleet triage's one-line paraphrase of its last turn, the row's need line), an ask or
 *  a hard block (the ask ledger's headline, written ahead and cut to 8 words). In a Lightning round
 *  none of them is ever said or shown as the stop (Dec 9, 2026, 9:03 PM: the round said
 *  "Approve or change the Omi order that keeps one unit.", the fleet's verdict on a quiet reply, in
 *  the agent's voice;
 *  They still order the round and say that an agent needs him; the stop
 *  itself plays the agent's own reply (app.js rapidArrivePlanned, roundOwnWords). A tapped notice
 *  (outside the round) keeps its line. */
export const FLEET_LINE_KINDS = new Set(["verdict", "ask", "block"]);

/** What a round stop of a FLEET_LINE_KINDS kind presents when the arrival's plan has nothing of the
 *  agent's (no reply, no bubble): a verdict plays the reply its turn ended with, from its first
 *  sentence, found in the conversation (a quiet background reply too: the 9:03 PM case); an ask or a
 *  hard block presents nothing (it is no stop: the agent comes through its own opening). Anything
 *  else: "line" (its own words: a live opening, a prompt, a failed send). */
export function roundOwnWords(kind) {
  if (!FLEET_LINE_KINDS.has(kind)) return "line";
  return kind === "verdict" ? "verdict-reply" : "none";
}

/** The round's ask and hard block entries that are no stop (Dec 9, 2026, late evening): q0, the queue
 *  before the presents filter; q, after it. An ask or a block with no reply of the agent's to play
 *  presents nothing in a round since 9:45 PM (roundOwnWords "none"), so it left the queue, and with it
 *  the bolt's count and the row's number, although it is still open on him. Returned so the count keeps
 *  it as it did before 9:45 PM (app.js rapidCountItems); its agent reaches him through its own opening
 *  (liveround.js attnStops). */
export function attnUnpresented(q0 = [], q = []) {
  const kept = new Set((q || []).map((c) => c?.key));
  return (q0 || []).filter((c) => c?.sid && (c.kind === "ask" || c.kind === "block" || (c.skipped && c.kind === "prompt")) && !kept.has(c.key)); // a prompt his next passed: still open on him
}

/** What he hears on arriving, after the agent's name (the owner, Dec 5)
 *  never nothing. c: the queue entry. held: its unheard held
 *  sentences of c.turn (items). Returns {how, ...}: "held" (those sentences), "reply" (c.texts,
 *  the unheard reply from the receipts), "prompt" (the app's blocked line), "text" (the ask's or
 *  the fleet's own words for what it needs, read in the agent's voice), or "none" when nothing at
 *  all is known (shown only).
 *  round: a Lightning round stop (not a tapped notice). There a line of FLEET_LINE_KINDS is never
 *  the stop's words (the owner, Dec 9, 2026: nothing pre-written read to him in a round, no variant):
 *  without a reply of the agent's own the answer is "none" (ownWordsOnly). */
export function arrivalSpeech(c = {}, held = [], { round = false } = {}) {
  if (held?.length) return { how: "held", items: held };
  if (c.kind === "prompt") return { how: "prompt" };
  const texts = (c.texts || []).filter(Boolean);
  if (c.turn != null && texts.length) return { how: "reply", turn: c.turn, texts: c.texts };
  if (round && FLEET_LINE_KINDS.has(c.kind)) return { how: "none", why: "fleet-line" };
  const t = wholeSentence(c.text);
  if (t) return { how: "text", text: t };
  return { how: "none" };
}

/** A line read by itself (the fleet's one-line summary of what an agent needs, often a lowercase
 *  fragment: "should "Looked at" mark a charge reviewed, or stay separate?") as a whole sentence:
 *  a capital first letter and an end mark. No words are added. */
export function wholeSentence(text) {
  let t = String(text || "").trim();
  if (!t) return "";
  t = t[0].toUpperCase() + t.slice(1);
  return /[.!?…"')\]]$/.test(t) ? t : `${t}.`;
}

/** What the arrival plays (rapidSayQuestion, with the receipts read again on arrival): the agent's
 *  newest reply to him, from its first sentence, whenever he has not answered it since (no message
 *  of his to that session after it), whatever its seen or heard marks say (Dec 5, 10:41 and 10:43 PM,
 *  CoinBot and DeskBot: a verdict arrival whose reply counted as seen or heard said only the fleet's
 *  one-line summary, "a random point in its message", and he tapped replay each time to hear the
 *  reply). latest: the newest reply row for him (latestForHim); entry: its backlog entry, or null;
 *  answeredAt: his newest message there (ms). No such reply: none (the summary line is said). A
 *  prompt or a failed send keeps its own words. Returns {turn, texts} for c. */
export function arrivalReply(c = {}, latest = null, entry = null, answeredAt = 0) {
  // A loop item (loopround.js) says its own line, never a reply of the agent.
  if (c.kind === "prompt" || c.kind === "failed" || c.kind === "loop") return { turn: c.turn ?? null, texts: c.texts || [] };
  if (entry) return { turn: entry.turn, texts: entry.texts || [] };
  const texts = latest?.texts || [];
  const at = msOf(latest?.t0 ?? latest?.ts) || 0;
  if (latest && texts.some(Boolean) && at > (answeredAt || 0)) return { turn: latest.turn_id, texts };
  return { turn: null, texts: [] };
}

/** The replies of a session older than `turn` (its receipt rows, by when each began): once the
 *  arrival has played `turn`, the newest reply for him, these are not played by themselves after
 *  it (the owner, Dec 5, 9:58 PM, FitBot)
 *  an older unheard reply on the same topic, played by the
 *  unheard catch-up right after). app.js marks them announced: still unread and outlined, one
 *  Previous or a tap away. Unknown turn: none. */
export function olderTurns(rows = [], turn) {
  const list = [...(rows || [])].filter((r) => r && r.turn_id != null);
  const at = (r) => msOf(r.t0 ?? r.ts);
  const me = list.find((r) => String(r.turn_id) === String(turn));
  if (turn == null || !me) return [];
  const t = at(me);
  const pos = list.indexOf(me);
  return list
    .filter((r, i) => r !== me && (t != null && at(r) != null ? at(r) < t : i < pos))
    .map((r) => String(r.turn_id));
}

/** The one batched receipts read failed `fails` times in a row: wait this long before the next
 *  (2 s, 4 s, 8 s ... at most a minute), so a bad link is not hammered. */
export const recBackoffMs = (fails = 0) => (fails > 0 ? Math.min(60000, 2000 * 2 ** (fails - 1)) : 0);

/** Where he is in the mode: the visit to the session on screen. by: "rapid" (the app put him
 *  there for a question), "manual" (he went there himself, or an agent's switch), "free" (the
 *  mode was just turned on, or he answered: nothing holds him). answeredAt: his message there
 *  was delivered (its turn began). */
export function visitAfterSwitch(sid, by, now = Date.now()) {
  if (by === "rapid") return { sid, by: "rapid", at: now, answeredAt: 0 };
  if (by === "restore") return { sid, by: "free", at: now, answeredAt: 0 };
  return { sid, by: "manual", at: now, answeredAt: 0 };
}

/** Move now? f: the page's facts this moment:
 *   on, visible (page in front), here (this device is the one he uses), handoff (a live handoff
 *   is on: the agents run it), agentRound (a round for one agent runs: agentround.js), tapWindow
 *   (within 2 s of the tap that turned the mode on), quiet (the page came back while he was away and says nothing
 *   until his first touch: a move would be silent), firstAction (the app opened or came back from
 *   the background and he has not pressed, tapped or sent yet: A4), talking (a talk open, a hold, the mic starting, hands-free speech,
 *   or his words still on their way), pressing (a new talk: open, a hold, the mic starting, a release
 *   window still deciding), committed (his send here is committed: within COMMIT_MS of it, nothing
 *   played since), sending (words being transcribed or sent), unsent (text he typed into the field
 *   since he came, or files in the tray: a stored draft from before is not his turn),
 *   busy (the agents list open, or a touch in the last TOUCH_HOLD_MS),
 *   playing: null, or {kind: "line"} (an app line: a name, a notice) or {kind: "reply"} (a
 *   reply playing, or queued to play, here), settled (SETTLE_MS of quiet after reply text,
 *   speech and his talk), visit: visitAfterSwitch(...) with answeredAt, gone (the question here
 *   was answered another way: its prompt went), heard (the news he was brought for was heard:
 *   newsHeard), queue: questions(...), now; the live round (L-240): liveStop (he is at an agent's
 *   own opening), liveDone (its reply after his last send ended and asks him nothing back),
 *   preparing (agents still preparing their openings: roundComplete only); bgFollow (the page is
 *   hidden and the shell's background voice holds the turn: it can follow him to the next stop).
 *  Returns {act: "move", to} | {act: "stay", why}. */
export function decide(f = {}) {
  const now = f.now ?? Date.now();
  if (!f.on) return { act: "stay", why: "off" };
  // Away (the page hidden): nobody moves him, except his own send made there while the shell's
  // background voice can follow him (bgFollow): he sent with the button, the phone in his pocket, and
  // goes to the next ready question at once (the owner, Dec 12, 2026; before,
  // the round stayed "hidden" until he came back and tapped).
  if (!f.visible && !(f.bgFollow && f.committed && !f.pressing)) return { act: "stay", why: "hidden" };
  if (!f.here) return { act: "stay", why: "elsewhere" };
  if (f.handoff) return { act: "stay", why: "handoff" };
  if (f.listRound) return { act: "stay", why: "list-round" }; // the list round is on (listroundrun.js): nobody takes him away
  // A round for one agent (agentround.js, Dec 6): he stays with that agent the whole time; the other
  // agents' items keep counting on the bolt and wait. His own next-agent control leaves it (app.js).
  if (f.agentRound) return { act: "stay", why: "agent-round" };
  // The 2 s after the tap that turned the mode on: a second tap there means one agent only (the one
  // he is with), so nobody moves him before it could land (the owner, Dec 6 about 11:15 AM).
  if (f.tapWindow) return { act: "stay", why: "second-tap-window" };
  if (f.quiet) return { act: "stay", why: "quiet" }; // back after a reload while away: nothing is said until his touch
  // The app just opened, or came back from the background (A4, the design he approved Dec 5: "That
  // sounds perfect."): the session it opened on is his until his first action (a press, a tap, a sent
  // message). Arrivals are listed and counted meanwhile; nobody moves him (study 2: four moves on
  // open, one 0.8 s after a relaunch at 12:18 AM, Dec 6).
  if (f.firstAction) return { act: "stay", why: "first-action" };
  // His send here is committed (a release window said "send", a hold let go, Send typed): he goes
  // now (the owner, Dec 5, 10:55 PM)
  // Nothing of this session holds
  // him after that: not its upload, transcription or delivery (all pinned to it), not a stored
  // draft, not his touch, not a reply here (his press already stopped it), no grace for a quick
  // answer. Only a new press (pressing: the talk open again, a release window still deciding) waits.
  // (Dec 6, 9:47 AM to Dec 9, 9:05 PM one exception, "loop-answer": his answer to a loop still on its
  // way and that agent with another loop kept him for it. Removed, see below.)
  // A live stop (L-240, the agent's own opening, liveround.js): his send done, he is at the next
  // prepared question at once (the purpose, at the top; Dec 9, 7:50 PM)
  // Nothing of this agent holds him: not
  // its reply (it waits in that session; one that asks him back is a stop on a later pass), not his
  // words still on their way (pinned to this session), not another loop of its own. Only a new press
  // waits. With nobody else ready he stays. (Dec 9, about 4 PM to 7:50 PM: he stayed while the agent
  // answered, liveDone; removed.)
  // At every stop, not only a live one (Dec 9, 9:04 PM: at The Surveyor's reply stop his send was
  // held "own-words" because the next stop was that same agent's opening; then "empty"): his send done,
  // he goes to the first stop of ANOTHER agent at once. A stop of the agent he is at is never the next
  // one after his send (its words are still on their way there, its reply waits there); with nobody
  // else ready he stays ("empty"), and the round waits calmly or says it is caught up (app.js). Removed
  // the same evening: "loop-answer" (his answer to a stored loop on its way, that agent's next stored
  // loop following) and "own-words" (that agent's next loop asked in place): both held him for the
  // agent he had just answered, and no stored loop is a stop any more.
  if (f.committed && !f.pressing) {
    const next = (f.queue || []).find((c) => c.sid && c.sid !== f.activeId);
    return next ? { act: "move", to: next.sid } : { act: "stay", why: "empty" };
  }
  if (f.talking || f.pressing) return { act: "stay", why: "talking" };
  if (f.sending) return { act: "stay", why: "sending" };
  if (f.unsent) return { act: "stay", why: "unsent" };
  if (f.busy) return { act: "stay", why: "busy" };
  const q = f.queue || [];
  if (!q.length) return { act: "stay", why: "empty" };
  const v = f.visit || { by: "free" };
  // Every stop waits for him, whatever its kind (the owner, Dec 6 about 5:40 PM)
  // Only his response leaves: his message there delivered (answeredAt), its
  // prompt answered on the card (gone), or his own next/skip/switch (those move him directly, not
  // here). News heard (f.heard) no longer counts: on Dec 6, 5:36 to 5:39 PM, eight stops in a row
  // (news, and owed answers that ask nothing) left by themselves 6 s after their speech ended, and a
  // muted Mac counted two stops as heard 0.5 and 1.0 s after arriving with nothing played.
  // An arrival with nothing at all to present (empty: no words, no line) is not a stop: it goes on.
  // A wait stop (Dec 10, the round never stuck: he was brought to an agent whose opening is not ready yet,
  // app.js rapidWaitStop) asks him nothing of its own: the moment a prepared stop is ready (that agent's
  // opening, or another agent's) he goes, with no settle wait; a reply playing there still plays to its end.
  const answered = Boolean(v.answeredAt) || Boolean(f.gone) || Boolean(v.empty) || Boolean(v.waitFor);
  if (v.by === "rapid" && !answered) return { act: "stay", why: "waiting-answer" };
  // His own visit: held until he sends there (then on, as from any agent: the owner, Dec 5 9:20 PM). The
  // two-minute idle release (MANUAL_HOLD_MS) is gone with the rule above: idle is not a response.
  if (v.by === "manual" && !answered) return { act: "stay", why: "his-choice" };
  const to = q[0].sid;
  // A reply he is listening to is never cut (the owner, Dec 5, 9:00 PM)
  // it plays to its end, whatever it
  // is (the agent's answer to him, a question being read, an app line). He can skip or stop it.
  if (f.playing) return { act: "stay", why: "playing" };
  // (Until Dec 5, 10:55 PM a 4 s grace after his answer reached the agent waited for a quick reply
  // here; he wants the move at once: the reply waits in that session or comes back in the rotation.)
  // A stop he sent at and stayed at (nobody else was ready then): the moment another stop is ready he
  // goes, with no settle wait (the purpose); a reply he is listening to still plays to its end. Until
  // Dec 9, 9:05 PM only at a live stop; at a reply stop (his 9:05 PM send at The Surveyor's) the
  // settle wait still applied.
  if (!f.settled && !(answered && (f.liveStop || v.sentAt || v.waitFor))) return { act: "stay", why: "settling" };
  return { act: "move", to };
}

/** The round is complete now (the owner, Dec 5, 11:40 PM)
 *  the queue had someone in it (needs or news) since the mode came on or since the last
 *  time this said so (armed), nobody waits now, and the one he is with is dealt with (his send
 *  committed, his answer delivered, the news heard, its prompt answered). Never over a reply he is
 *  listening to (a committed send already stopped it), a talk, or words on their way. f: decide's
 *  facts. */
export function roundComplete(f = {}, armed = false) {
  if (!f.on || !armed || (f.queue || []).length) return false;
  // Loops of the agent he is on held only while it is still on his message (thinkingHeld, at most
  // the talk hold's limit): not complete, he waits there with its thinking sound and is asked its
  // next loop when the hold ends (the owner, Dec 9, about 12:45 PM)
  if (f.thinkingHeld) return false;
  // The live round (L-240): agents still preparing their openings (or the start on its way) keep it
  // open, he waits with the thinking sound; and a live stop he is talking at is never "complete".
  if (f.preparing) return false;
  // Stops the round still counts (left: the bolt's own number, the agent he is on included, e.g. an
  // agent's loops whose next opening is not asked or ready yet) keep it open: complete means nothing
  // is left, not "nothing ready this second" (the owner, Dec 10, about 12:15 PM)
  // the bolt said 3 at that send).
  if (f.left > 0) return false;
  if (f.liveStop && !f.liveDone) return false;
  if (!f.visible || !f.here || f.handoff || f.listRound || f.agentRound || f.tapWindow || f.quiet || f.firstAction || f.pressing) return false;
  const v = f.visit || {};
  if (f.loopWait && f.sending) return false; // that agent's next loop comes once his answer is in
  if (f.committed) return true;
  // He turned the round on and nothing waits (L-217, Dec 9): said at once, unless his words are on their way.
  if (f.entered) return !(f.talking || f.sending || f.unsent);
  if (!(v.answeredAt || v.heardAt || f.gone || f.heard)) return false; // the line only: it never moves him
  return !(f.talking || f.sending || f.unsent || f.playing || f.settled === false);
}
export const COMPLETE_LINE = "Lightning round complete.";

/** A hold let go in Lightning round: does the release itself commit the move (A3, the design he
 *  approved Dec 5: "That sounds perfect.", "never moves him while he talks"; only a real sent
 *  message, his own next, or an answered item advances)? Only when its live words so far are surely
 *  a message: there are some (a hold with none may be noise, a cough, an empty clip), they do not
 *  start with "hey" (a wake: "Hey FitBot" switches him himself, "Hey Command" is a command) and
 *  they are not one of the app's own phrases (isApp: a command, leaving, a cancel, an end phrase
 *  alone). Otherwise the move waits for the transcript: a message there commits it (app.js, after
 *  outcome "sent"); a wake, a command, a cancel or nothing never does. Keeps the fast move of Dec 5,
 *  10:55 PM whenever the live words show it.
 *  Returns {commit, why}: why "message" | "no-words" | "wake" | "command". */
export function releaseCommits(live, { isApp = () => false } = {}) {
  const t = String(live || "").trim();
  if (!t) return { commit: false, why: "no-words" };
  if (/^[^A-Za-z0-9]*hey\b/i.test(t)) return { commit: false, why: "wake" };
  // "Go to FitBot" / "Show FitBot" (switch only, 2026-12-09) is his own switch too: a short
  // one waits for the transcript then moves him once it is sent).
  if (/^[^A-Za-z0-9]*(?:go\s*to|show)\b/i.test(t) && t.split(/\s+/).length <= 6) return { commit: false, why: "wake" };
  if (isApp(t)) return { commit: false, why: "command" };
  return { commit: true, why: "message" };
}

/** Is this detector segment a new talk of his (decide's pressing)? Open, and not the hold's own audio:
 *  during a hold the detector opens a segment of the same speech (app.js onVadFrame overlappedHold),
 *  which ends only after the detector's pause, 0.03 to 1 s after his release, and is never sent. Until
 *  Dec 10, 2026 it held his committed send at the stop (33 of 72 round answers that day, a median 0.5 s
 *  */
export function newTalkSeg(seg) {
  return Boolean(seg && !seg.ended && !seg.overlappedHold);
}

/** His send in this visit commits the move (decide's committed): sent, not COMMIT_MS ago, and
 *  nothing played there since (then he stayed, nobody else needing him, and heard the reply). */
export function committedNow(v, now = Date.now()) {
  return Boolean(v && v.sentAt && now - v.sentAt < COMMIT_MS && !v.playedAfterSend);
}

/** Back in front after a send he made while away (Dec 12, 2026, approved: "Yeah, that sounds good."):
 *  that send was his action, so the first-action hold (A4) is not armed again on return; the round
 *  goes on as after any send of his. True: hold him until his first action, as before.
 *  visit: the round's visit; hiddenAt: when the page last went hidden. */
export function holdOnReturn(visit, hiddenAt = 0) {
  return !(visit && visit.sentAt && hiddenAt && visit.sentAt >= hiddenAt);
}

/** Unsent words hold him only if he typed them in this visit: the field differs from what it held
 *  when he came (a draft stored from before, swapped in on arrival, is not his turn: on Dec 5 most
 *  "unsent" holds after a send were such a draft), or the tray has more files than then. */
export function unsentNow({ text = "", draft0 = "", files = 0, files0 = 0 } = {}) {
  const t = String(text || "").trim();
  return Boolean((t && t !== String(draft0 || "").trim()) || files > files0);
}

/** A send that failed in a session he was moved on from (his words kept there): it comes first in
 *  the queue, so the next move takes him back to it with its failure state (Dec 5, 10:55 PM: "he
 *  must learn of it without being left stranded"). failed: [{sid, text}]; the one he is on is not. */
export function withFailed(queue = [], failed = [], activeId = "") {
  const front = (failed || []).filter((x) => x?.sid && x.sid !== activeId).map((x) => ({ sid: x.sid, key: `failed:${x.sid}`, keys: [`failed:${x.sid}`], kind: "failed", rank: -1, text: x.text || "" }));
  if (!front.length) return queue;
  const ids = new Set(front.map((x) => x.sid));
  return [...front, ...(queue || []).filter((c) => !ids.has(c.sid))];
}

/** Brought there for news (kind "unseen": a reply that asks him nothing), he has heard it: it was
 *  said (said), nothing plays now, and NEWS_PAUSE_MS have passed since the last sound. Since Dec 6
 *  about 5:40 PM this only marks the news done (it is not offered again) and logs rapid-news-heard:
 *  it never moves him (decide). since: when it was said here; a sound must have ended after it
 *  (lastEnd >= since), so nothing played (muted, refused, the floor on another device) is not heard. */
export function newsHeard({ kind = "", asks = false, said = false, playing = false, lastEnd = 0, since = 0, now = Date.now(), sounded = true } = {}) {
  // Brought back for an owed answer that asks him nothing (owedanswers.js): heard, it is dealt with too.
  // sounded: a clip of the stop's own words actually played (Dec 6, 6:04 PM: every clip refused by a
  // guard, yet "heard"; roundreason.js). The app passes it; false is never heard.
  const told = kind === "unseen" || (kind === "answer" && !asks);
  return told && said && sounded && !playing && (lastEnd || 0) >= (since || 0) && now - (lastEnd || 0) >= NEWS_PAUSE_MS;
}

/** Why the round may leave the stop he is on (decide said move): his response, for the leave log.
 *  "sent" (his send committed), "answered" (his message delivered), "prompt-answered" (its prompt
 *  went), "nothing-to-present" (an empty arrival), "mode-on" (the mode was just turned on, or a
 *  restore: no stop yet). */
/** The send-to-move measurement (app.js rapidLatency) as he arrives at `to` (by: who moved him;
 *  left: the visit he leaves). Stamped only when the round moves him away from the visit he sent
 *  in; any other move (his own row, a move after the round ended or was switched on again) drops
 *  it, so a later unrelated move is never logged as a slow one (L-217, Dec 9: "166 s" at 6:24 AM
 *  measured from a send 2 min 46 s before that had ended in round complete). Logging only. */
export function latencyAfterMove(lat, { left = null, to = "", by = "", now = Date.now() } = {}) {
  if (!lat || lat.movedAt || lat.from === to) return lat || null;
  if (by !== "rapid" || !left || left.sid !== lat.from || left.sentAt !== lat.at) return null;
  return { ...lat, movedAt: now, to, by };
}

export function leaveWhy(f = {}) {
  const v = f.visit || {};
  if (f.committed) return "sent";
  if (v.answeredAt) return "answered";
  if (f.gone) return "prompt-answered";
  if (v.empty) return "nothing-to-present";
  return v.by === "free" ? "mode-on" : v.by || "unknown";
}

/** The cycle guard: may the round visit sid now? visits: [{sid, at}] (rapid moves, newest last);
 *  actedAt: his last action (a send, a press, a touch, his own switch or skip). A third visit to the
 *  same stop within CYCLE_MS with no action of his since the first of those visits is refused. */
export function cycleRefuses(visits = [], sid = "", { now = Date.now(), actedAt = 0 } = {}) {
  const recent = (visits || []).filter((x) => x?.sid === sid && now - x.at < CYCLE_MS && x.at > (actedAt || 0));
  return recent.length >= CYCLE_MAX;
}
/** A rapid visit to sid at now, kept for the cycle guard (only the last CYCLE_MS). */
export function cycleAdd(visits = [], sid = "", now = Date.now()) {
  return [...(visits || []).filter((x) => now - x.at < CYCLE_MS), { sid, at: now }];
}

/** A move is coming, so the app's own spoken notices of an agent waiting (the attention line,
 *  the blocked line) would only repeat what the move says: they hold back meanwhile. */
export function movePending(d) {
  return Boolean(d && (d.act === "move" || d.why === "playing" || d.why === "settling" || d.why === "grace"));
}

/** The keys kept as offered, newest last, at most DONE_MAX. */
export function remember(list = [], keys = []) {
  const out = [...(list || []).filter((k) => !keys.includes(k)), ...keys];
  return out.slice(-DONE_MAX);
}

/** The toggle's words (title and label): what it is and whether it is on. */
export const toggleLabel = (on) => `Lightning round: ${on ? "on" : "off"}. Takes you to each agent that has something for you.`;
/** The small count on the bolt: how many agents need him (the rotation: needs only, never news or
 *  an ack). Shown with the mode off too (the owner, Dec 5, 10:50 PM)
 *  off, it only counts: nobody is moved, nothing is said. None: no count. */
// The real number (Dec 6, 9:47 AM: the count is never capped; it is agents, about 19 at most, as
// wide as the old "9+"); past 99 only, "99+".
export const countLabel = (_on, n) => (n > 0 ? String(n > 99 ? "99+" : n) : "");

/** May the bolt's number be shown yet (A6; the owner, Dec 5, 11:49 PM)
 *  Only once every source of the one open list (openItems: the bolt and
 *  the notices both read it) has been read since the page loaded: the roster, the receipts (the
 *  batched read, or the per-session reads of an older bridge), the attention list (or attention
 *  off), and the session he is on restored (the list leaves it out). Before that the number would
 *  come from what this page kept before the reload (held replies, kept entries) with nothing yet to
 *  close them: Dec 6, 12:46 AM, the bolt said 2 right after a reload, then 1. Returns {ready,
 *  missing: [...]}. */
export function countReady({ roster = false, receipts = false, attention = false, restored = false, loops = true } = {}) {
  const missing = Object.entries({ roster, receipts, attention, restored, loops }).filter(([, v]) => !v).map(([k]) => k);
  return { ready: !missing.length, missing };
}

/** How many distinct agents the items that need him belong to (the bolt's number; the owner, Dec 6
 *  about 3 AM: "the number of agents that currently need your attention"). An agent is its persona
 *  (or its name, else the session) on its Mac: two sessions of one agent count once. needs: the
 *  queue entries that need him and, since Dec 6, 9:47 AM, the agents with a loop on him (loopround.js
 *  loopAgents: {sid, who}; who "<agent>@<mac>" counts an agent with no session he can be put in);
 *  never news, to-dos or messages; rows: the roster. */
export function agentCount(needs = [], rows = []) {
  const by = new Map((rows || []).filter((r) => r?.session_id).map((r) => [r.session_id, r]));
  const keys = new Set();
  for (const c of needs || []) {
    if (!c?.sid && !c?.who) continue;
    const r = c.sid ? by.get(c.sid) : null;
    const who = String(r?.persona || r?.name || "").trim().toLowerCase();
    keys.add(who ? `${who}@${String(r?.machine || "").toLowerCase()}` : c.sid ? `sid:${c.sid}` : String(c.who).toLowerCase());
  }
  return keys.size;
}

/** The operator in his line (the owner, Dec 17, 6:10 PM, L-299; docs/features/operator.md). The
 *  operator no longer carries other agents' needs: it pokes each agent to ask him itself, so those
 *  needs are already in the line under the asking agent. Its OWN content counts like any agent's:
 *  what it registered itself (OPERATOR_OWN_KINDS: its own ledger ask through ask_owner, its own hard
 *  block, its own terminal prompt, an attention item of its own) and its own loops (operatorLoop).
 *  A stop of the operator made only of its replies or the fleet's verdict on them (reply, verdict,
 *  unseen, answer) is left out: a reply is where a relay shows, and its own questions go through
 *  ask_owner. all (setting rapidExcludeOperator, off by default since Dec 17): leave the operator out
 *  entirely, as from Dec 6 to Dec 17 ("Operator should not be in the running for lightning round
 *  since it is an aggregator of other people's needs"). Only the round's list and the count: its
 *  notices, row badges, prompt card, owed answers, its loops in the open loops list and a round for
 *  one agent on it stay. list: queue entries {sid, kind, kinds} or the bolt's loop agents
 *  {sid, who: "<agent>@<mac>"} (a loop agent entry is its own loops: kept unless all); rows: the
 *  roster; isOp(row): the operator (wake.js isOperator). Returns {list, skipped}. */
export const OPERATOR_OWN_KINDS = new Set(["ask", "block", "prompt"]);
export function operatorOwn(c) {
  if (!c) return false;
  if (!c.kind && !c.kinds) return true; // a loop agent entry: its own loops
  return [c.kind, ...(c.kinds || [])].some((k) => OPERATOR_OWN_KINDS.has(k));
}
export function withoutOperator(list = [], rows = [], isOp = () => false, { all = false } = {}) {
  const op = operatorMatch(rows, isOp);
  if (!op) return { list: [...(list || [])], skipped: [] };
  const keep = [];
  const skipped = [];
  for (const c of list || []) (op(c?.sid, c?.who) && (all || !operatorOwn(c)) ? skipped : keep).push(c);
  return { list: keep, skipped };
}

/** (sid, "<agent>@<mac>") => the operator's, or null when the roster has no operator. */
function operatorMatch(rows = [], isOp = () => false) {
  const ops = (rows || []).filter((r) => r?.session_id && isOp(r));
  if (!ops.length) return null;
  const sids = new Set(ops.map((r) => r.session_id));
  const whos = new Set(ops.map((r) => `${String(r.persona || r.name || "").trim().toLowerCase()}@${String(r.machine || "").toLowerCase()}`));
  return (sid, who) => (sid ? sids.has(sid) : whos.has(String(who || "").toLowerCase()));
}

/** The loop feed's items Lightning round leaves out (loopfeed.js skip): the operator's own loops,
 *  taken out before the flood guard picks its batch and before the bolt and the rows count, so the
 *  count never holds a loop the round will not offer (Dec 7, 7:00 and 8:48 PM: batches of five
 *  operator loops the round then dropped). it: a feed item {sid, agent, machine}. */
export function operatorLoop(rows = [], isOp = () => false) {
  const op = operatorMatch(rows, isOp);
  return (it) => Boolean(op && it && (op(it.sid, "") || op("", `${String(it.agent || "").trim().toLowerCase()}@${String(it.machine || "").toLowerCase()}`)));
}
