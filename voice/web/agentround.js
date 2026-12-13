// agentround.js: a round for one agent (single-agent Lightning round, Dec 6 2026, H-034), pure.
//
// The owner, Dec 6 about 11:00 AM: [the owner's words, omitted]
//
//
// . The design he engaged with: the app's queue
// plays the asker (reads the agent's prepared questions, its loops' Question: lines, at once, no
// model call), each answer goes to the agent in the background, and the agent's follow-ups join the
// queue. His correction: [the owner's words, omitted]
// 
// About 11:15 AM, the way in: [the owner's words, omitted]
//
//
// And: a loop whose Kind: is conversation is not asked as a quick question;
// he takes it now (the round pauses, he talks normally, "next" resumes) or skips it.
//
// Here, pure: the bolt's tap rule (boltTap), which loops belong to the agent (agentItems), what a
// reply of the agent is during the round (classify), the spoken next/skip (nextWord), the loop tag
// of a message (loopIdOf), and the round itself (createAgentRound): its queue (follow-ups first,
// oldest first, then the loops in the standard order), the tag of each committed answer (by
// utterance, so his late words never land on the next loop), the agent's replies held while he is
// asked, and the end. app.js speaks, sends and logs. Node tested (tests/agentround.test.mjs).

import { orderItems, pendingHas, ctxHeld } from "./loopround.js";
import { queueKind, asksHim } from "./rapidfire.js";

/** The synced setting: the session the round is for, or "off" (bridge settings.py rapidAgent). */
export const SETTING = "rapidAgent";
export const OFF = "off";
/** After the tap that turned Lightning round on, no move for this long (a second tap may come). */
export const SECOND_TAP_MS = 2000;
/** A press on the bolt more than this long after the round last changed mode by his own press
 *  (turned on, or stepped to the group) turns the round off instead of stepping on (the owner, Dec 9,
 *  about 1:20 PM: [the owner's words, omitted]
 ). */
export const BOLT_OFF_AFTER_MS = 10000;
/** The pill under the bolt (the count keeps its top right): how many agents the round is for, the
 *  digits, a thin space and a robot emoji: "2 🤖", over 99 "99+ 🤖" (the owner, Dec 9 about 12:50 PM:
 *  [the owner's words, omitted]; from
 *  about 7:10 AM until then "2 agents", and the digit alone before that). The pill is aria-hidden:
 *  the bolt's label keeps the words ("Selected agents: 2.", badgeLabel). */
export const BOT = "\u{1F916}";
export const BADGE_GAP = "\u2009"; // a thin space: the emoji's own side bearing adds the rest
export const badgeCount = (n) => {
  const k = Math.max(0, Math.floor(Number(n) || 0));
  return k > 99 ? "99+" : String(k);
};
export const badgeText = (n) => `${badgeCount(n)}${BADGE_GAP}${BOT}`;
export const BADGE = badgeText(1);
/** NEW wording, awaiting his yes: the bolt's accessibility label in this mode ("One agent: DeskBot."). */
export const badgeLabel = (name) => `One agent: ${String(name || "").trim() || "this agent"}.`;
/** NEW wording, awaiting his yes, NOT spoken yet: said before a conversation loop's Question line.
 *  Until he says yes the line alone is said (his words: "speak the loop's own Question line"). */
export const CONVERSATION_LINE_PROPOSED = "This one needs a conversation.";

/** The bolt tapped. Three states in turn (the owner, Dec 8 about 5:40 PM: [the owner's words, omitted]



 ). on: Lightning round on; selected: the selected agents' round (a round for one agent
 *  is one). Until Dec 8 the second tap had to come within 2 s of the first (H-034), later it turned
 *  the round off. sinceMs: how long since the round last changed mode by his press (Infinity when
 *  not by his press on this page: a reload, another device, an agent). Since Dec 9, about 1:20 PM,
 *  past BOLT_OFF_AFTER_MS a press turns it off whatever the state; within it, the cycle above.
 *  Returns {mode: "regular" | "select" | "off", how, why: "cycle" | "past-10s"}. */
export function boltTap({ on = false, selected = false, sinceMs = 0 } = {}) {
  if (!on) return { mode: "regular", how: "tap", why: "cycle" };
  if (sinceMs > BOLT_OFF_AFTER_MS) return { mode: "off", how: "tap", why: "past-10s" };
  if (!selected) return { mode: "select", how: "tap", why: "cycle" };
  return { mode: "off", how: "tap", why: "cycle" };
}

/** Within the window after the tap that turned it on: no move yet (the second tap must land here). */
export const inTapWindow = (onAt = 0, now = Date.now()) => Boolean(onAt && now - onAt >= 0 && now - onAt < SECOND_TAP_MS);

const low = (s) => String(s || "").trim().toLowerCase();

/** The loops of one agent that wait on him, in the standard order (overdue, today, tomorrow, within
 *  the window, then the pool by priority, then oldest: loopround.js orderItems), with no batch limit
 *  (he chose this agent). An item is the agent's by its session, or by its name and Mac. Answered
 *  here less than 24 h ago (pending), listed in skip, or held for where he is (loopround.js ctxHeld,
 *  GTD pass 1b): left out. */
export function agentItems(items = [], { sid = "", agent = "", machine = "", pending = {}, skip = new Set(), now = Date.now() } = {}) {
  const mine = (it) => (sid && it.sid === sid) || (agent && low(it.agent) === low(agent) && (!machine || !it.machine || low(it.machine) === low(machine)));
  return orderItems((items || []).filter((it) => it?.ref && mine(it) && !pendingHas(pending, it.ref, it.sig, now) && !skip.has(it.ref) && !ctxHeld(it)), now);
}

/** A loop to be talked through, not asked as a quick question (its Kind: line). */
export const isConversation = (it) => low(it?.loop_kind || it?.kind) === "conversation";

/** His whole utterance is "next" or "skip": the round goes on, nothing is sent. */
export const nextWord = (text) => /^\s*(?:next|skip)[\s.!?,]*$/i.test(String(text || ""));

/** The loop a message of his was about: "[loop L-12] ..." gives "L-12", else null. */
export function loopIdOf(text) {
  const m = String(text || "").match(/^\s*\[loop (L-\d+)\]/i);
  return m ? m[1] : null;
}

/** What a reply of the agent is during the round: "followup" (it needs him: a question to him or a
 *  declared [needs you]), "news" (it answers his message but asks nothing: owed, said at the end),
 *  or "ack" (a declared [ack]: shown, never said, as today). */
export function classify(texts = [], { declared = null, name = "", overridden = false, quiet = false } = {}) {
  const t = (texts || []).filter(Boolean);
  if (!t.length) return "ack";
  if (low(declared) === "quiet") quiet = true; // a [quiet] reply to his own message is still his answer
  if (queueKind(t, quiet ? null : declared, name) === "reply") return "followup"; // a question to him, or [needs you]
  // A declared [ack] stays silent as today (owedanswers.js: short ones never reach the round's hold;
  // one that grew past the cap is overridden). Anything else answers his message: owed to his ears
  // (an unlabeled short reply too, as today), said at the end of the round.
  if (low(declared) === "ack" && !overridden && !quiet) return "ack";
  return asksHim(t, name) ? "followup" : "news";
}

/** The round. log(event, fields): ids and counts, never words. held(item): a queued loop is held for
 *  where he is now (the feed's latest ctx_held; GTD pass 1b): passed by when its turn comes
 *  (agent-round-context-held), never the one he is on. name(): his configured name, for the third
 *  person test of an owed answer (replykind.js asksHim). */
export function createAgentRound({ now = () => Date.now(), log = () => {}, held = () => false, name: nameOf = () => "" } = {}) {
  const s = {
    on: false, sid: "", agent: "", machine: "", how: "",
    queue: [], // the loops still to ask, in order
    seen: new Set(), // refs offered or queued this round (a loop that comes back is not asked twice)
    followups: [], // replies that need him, oldest first: asked right after the current item
    news: [], // replies that answer but ask nothing: said at the end
    cur: null, // what he hears or answers now: {type: "loop", item} | {type: "followup", turn, texts, loopId, at}
    paused: false, // a conversation loop he is taking now: no holds, no advance until next
    tags: new Map(), // utterance id -> the tag of the item it answered
    typed: null, // the tag of a typed answer (sent at once)
    turnLoop: new Map(), // the agent's turn id -> the loop of the message it answers
    held: new Map(), // turn -> {texts: [], declared, at}: replies held while he is asked
    presented: 0, answered: 0, passed: 0, startedAt: 0,
  };

  const refOf = (c) => (c?.type === "loop" ? c.item.ref : c?.type === "followup" ? `turn:${c.turn}` : null);
  const tagOf = (c) => (c?.type === "loop" ? { kind: "loop", loop: { ref: c.item.ref, id: c.item.id, sig: c.item.sig, agent: c.item.agent, line: c.item.line || "", ...(c.item.title ? { title: String(c.item.title) } : {}), ...(c.item.note ? { note: String(c.item.note) } : {}), ...(String(c.item.shape || "").toLowerCase() === "quick" ? { quick: true } : {}), ...(c.item.live ? { live: true, n: Number(c.item.live_n) || 1, rid: String(c.item.rid || "") } : {}) }, conversation: isConversation(c.item) } : c?.type === "followup" ? { kind: "followup", loopId: c.loopId || null, turn: c.turn } : null);

  /** Begin for sid. items: agentItems(...) (ordered); owed: answers to his messages he has not heard
   *  [{turn, texts, at}], asked first, oldest first. Returns how many items wait. */
  function start({ sid, agent = "", machine = "", items = [], owed = [], how = "" } = {}) {
    Object.assign(s, { on: true, sid, agent, machine, how, queue: [...items], seen: new Set(items.map((it) => it.ref)), followups: [], news: [], cur: null, paused: false, tags: new Map(), typed: null, held: new Map(), presented: 0, answered: 0, passed: 0, startedAt: now() });
    // Owed answers: one that needs him is asked first (oldest first); news waits for the end, as news
    // that comes during the round does; an [ack] stays silent.
    for (const o of [...(owed || [])].sort((a, b) => (a.at || 0) - (b.at || 0))) {
      const e = { type: "followup", turn: o.turn, texts: o.texts || [], loopId: o.loopId || s.turnLoop.get(String(o.turn)) || null, at: o.at || 0, owed: true };
      const k = classify(e.texts, { declared: o.declared || null, name: nameOf() });
      if (k === "followup") s.followups.push(e);
      else if (k === "news") s.news.push(e);
    }
    const n = s.queue.length + s.followups.length + s.news.length;
    log("agent-round-start", { sid: String(sid).slice(0, 8), agent, how, loops: s.queue.length, owed: s.followups.length, news: s.news.length || undefined, refs: s.queue.map((it) => it.ref) });
    if (!n) log("agent-round-empty", { sid: String(sid).slice(0, 8), agent, how });
    return n;
  }

  /** New loops of the agent that came while the round runs (the feed read again): asked after the
   *  ones already waiting. Returns how many were added. */
  function refresh(items = []) {
    if (!s.on) return 0;
    let n = 0;
    for (const it of items || []) {
      if (!it?.ref || s.seen.has(it.ref)) continue;
      s.seen.add(it.ref);
      s.queue.push(it);
      n++;
    }
    if (n) log("agent-round-added", { sid: s.sid.slice(0, 8), n, waiting: s.queue.length });
    return n;
  }

  /** The next item: a follow-up first (oldest first), else the next loop; null when none is left.
   *  how: start, answer, pass, arrived. */
  function advance(how = "answer") {
    if (!s.on) return null;
    s.paused = false;
    if (!s.followups.length) {
      while (s.queue.length && held(s.queue[0])) {
        const it = s.queue.shift();
        log("agent-round-context-held", { sid: s.sid.slice(0, 8), ref: it.ref, loopsLeft: s.queue.length });
      }
    }
    const c = s.followups.length ? s.followups.shift() : s.queue.length ? { type: "loop", item: s.queue.shift() } : null;
    s.cur = c;
    if (!c) return null;
    s.presented++;
    log("agent-round-item", { sid: s.sid.slice(0, 8), type: c.type, ref: c.type === "loop" ? c.item.ref : undefined, turn: c.type === "followup" ? c.turn : undefined, loop: c.type === "followup" ? c.loopId || undefined : undefined, conversation: c.type === "loop" && isConversation(c.item) ? true : undefined, how, loopsLeft: s.queue.length, followupsLeft: s.followups.length });
    return c;
  }

  /** His answer to the current item is committed (a hold let go, Send, a hands-free message).
   *  uid: the utterance (null for typed); words: what is known of it now (a pass when it is next or
   *  skip). Its tag is kept for the send; the round goes on at once, unless the item is a
   *  conversation he is taking now (paused: his messages go there tagged, "next" resumes).
   *  Returns {tag, pass, advance} or null when the round is not on or nothing is current. */
  function commit({ uid = null, words = "", how = "" } = {}) {
    if (!s.on || !s.cur) return null;
    const pass = nextWord(words);
    const tag = tagOf(s.cur);
    if (!pass) {
      if (uid) s.tags.set(String(uid), tag);
      else s.typed = tag;
    }
    if (!pass && tag?.conversation) {
      if (!s.paused) log("agent-round-conversation", { sid: s.sid.slice(0, 8), ref: tag.loop.ref, how });
      s.paused = true;
      return { tag, pass: false, advance: false };
    }
    if (pass) s.passed++;
    else s.answered++;
    log(pass ? "agent-round-pass" : "agent-round-answer", { sid: s.sid.slice(0, 8), ref: refOf(s.cur), how, uid: uid ? String(uid).slice(0, 12) : undefined });
    return { tag, pass, advance: true };
  }

  /** The tag for a send of his to sid (uid: its utterance; none: a typed send), taken once. */
  function takeTag(sid, uid = null) {
    if (!sid || sid !== s.sid) return null;
    if (uid && s.tags.has(String(uid))) {
      const t = s.tags.get(String(uid));
      s.tags.delete(String(uid));
      return t;
    }
    if (!uid && s.typed) {
      const t = s.typed;
      s.typed = null;
      return t;
    }
    return null;
  }

  /** His transcript turned out to be next or skip after its commit took an answer tag: no answer. */
  function dropTag(uid) {
    if (!uid || !s.tags.has(String(uid))) return false;
    s.tags.delete(String(uid));
    s.answered = Math.max(0, s.answered - 1);
    s.passed++;
    log("agent-round-pass", { sid: s.sid.slice(0, 8), uid: String(uid).slice(0, 12), how: "transcript" });
    return true;
  }

  /** His message reached the agent (its turn id): the agent's reply to it is about this loop. */
  function delivered(turn, text) {
    const id = loopIdOf(text);
    if (turn == null || !id) return;
    s.turnLoop.set(String(turn), id);
    if (s.turnLoop.size > 200) s.turnLoop.delete(s.turnLoop.keys().next().value);
  }

  /** Is a reply sentence of sid held now (the round asks him; it waits for its place)? */
  const holds = (sid) => Boolean(s.on && sid === s.sid && s.cur && !s.paused);

  function hold(turn, index, text, declared = null) {
    const k = String(turn);
    const h = s.held.get(k) || { texts: [], declared: null, at: now() };
    h.texts[index ?? h.texts.length] = text;
    if (declared) h.declared = declared;
    s.held.set(k, h);
  }
  const isHeld = (turn) => s.held.has(String(turn));
  /** A reply the round has (held, or waiting as a follow-up or news): only the round says it. */
  const owns = (turn) => s.on && turn != null && (s.held.has(String(turn)) || [...s.followups, ...s.news].some((e) => String(e.turn) === String(turn)));

  /** A held reply ended: placed by its kind. texts: its sentences as known now (overrides the held
   *  ones where given). Returns {kind, position} or null when it was not held. position: where a
   *  follow-up went (0: the very next thing he hears). */
  function turnEnded(turn, { texts = null, declared = null, name = "", overridden = false, quiet = false } = {}) {
    const k = String(turn);
    const h = s.held.get(k);
    if (!h) return null;
    s.held.delete(k);
    const all = Array.from({ length: Math.max(h.texts.length, (texts || []).length) }, (_, i) => (texts && texts[i]) || h.texts[i] || "");
    const kind = classify(all, { declared: declared ?? h.declared, name, overridden, quiet });
    const loopId = s.turnLoop.get(k) || null;
    const entry = { type: "followup", turn, texts: all, loopId, at: h.at };
    if (kind === "followup") {
      s.followups.push(entry);
      const position = s.followups.length - 1;
      log("agent-round-followup", { sid: s.sid.slice(0, 8), turn, loop: loopId || undefined, inserted: "next", position, after: refOf(s.cur), loopsBehind: s.queue.length });
      return { kind, position, entry };
    }
    if (kind === "news") s.news.push(entry);
    log("agent-round-reply", { sid: s.sid.slice(0, 8), turn, loop: loopId || undefined, kind, news: s.news.length });
    return { kind, entry };
  }

  /** Nothing left to ask: no current item, no follow-up, no loop. */
  const empty = () => !s.cur && !s.followups.length && !s.queue.length;

  /** The round ends (why: done, off, next-agent, left, synced). Returns what it still held:
   *  news [{turn, texts, loopId}] and open [{turn, texts}] (replies not ended yet: said as they are). */
  function end(why = "done") {
    if (!s.on) return null;
    const out = { news: s.news, open: [...s.held.entries()].map(([turn, h]) => ({ turn, texts: h.texts })), followups: s.followups };
    log("agent-round-end", { sid: s.sid.slice(0, 8), agent: s.agent, why, presented: s.presented, answered: s.answered, passed: s.passed, news: out.news.length, open: out.open.length, followupsLeft: out.followups.length, loopsLeft: s.queue.length, ms: now() - s.startedAt });
    Object.assign(s, { on: false, cur: null, paused: false, queue: [], followups: [], news: [], held: new Map() });
    return out;
  }

  return { state: s, start, refresh, advance, commit, takeTag, dropTag, delivered, holds, hold, isHeld, owns, turnEnded, empty, end, on: () => s.on, sid: () => s.sid };
}
