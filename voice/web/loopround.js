// loopround.js: open loops that wait on him, as Lightning round items (2026-12-06, setting
// "rapidLoops": off, due, all; default all since Dec 6, 9:47 AM).
//
// The owner, Dec 6: [the owner's words, omitted]
// 
// Agreed the same night ([the owner's words, omitted]): every loop waiting on him, from any agent,
// becomes an item stated as one line he can answer cold; his answer closes or advances it. Not
// his life to-dos or messages (a separate round, L-154). Dec 6, about 9:50 AM: [the owner's words, omitted]
//
// and, of the
// empty bolt: [the owner's words, omitted]
// : the agents with loops on him count on the bolt (distinct agents, never loops).
//
// The bridge (bridge loopfeed.py, from the fleet's own `loop-feed`) gives the items, each with
// the session he is put in, its line and where the line came from. Here, pure:
//   orderItems   the round's order: overdue, today, tomorrow, due within dueSoonDays, then the rest
//                (no date or a far one) by the loop's priority, then oldest (loopslist.js
//                priorityOrder, the list's Priority sort), each agent's loops together
//   isDue        "due" for the round: overdue to within the window (Dec 6, about 10:20 AM: [the owner's words, omitted]
//                ; a year out is not)
//   loopEntries  which items join the round now, and why the others do not (the page's reasons);
//                follow: after his answer to one loop is sent (or his next), that agent's next loop
//                comes there, before anyone else (no bouncing between agents per loop)
//   withLoops    where they go: the follow-on first, then everything that needs him, then loops
//                with a due date, then news, then loops with none (the batch guard: batchPick)
//   loopAgents   the agents with a loop on him, for the bolt's count (never capped by the batch)
//   batchPick    with the round on, loops with no due date come only when nothing else is left,
//                BATCH at a time, one batch per round; the rest stay in the count and the list
//   answerText   his answer goes to the agent as "[loop L-n] <his words>" with the app note (loopNote:
//                the question as asked, the loop's title and latest note; Dec 9) on its own line
//   isQuestionBack  his words end with "?": a question back to the agent, never his answer (Dec 9)
//   pendingHas / pendingAdd   an answered item is not offered again for 24 hours unless its text
//                (sig) changes; only the agent closes its own loop
//   armFor / armTakes          which send is his answer: the first one to that agent after the
//                arrival, while he is there or just after his committed send moved him on.
//   refreshPick  the round's refresh (H-039, Dec 7): the stops the round would bring (every due loop
//                and the first batch without a due date), whose agents are asked to refresh them;
//                a loop its agent refreshed (refreshed) comes before a stored one of the same due
//                tier (orderItems), and a refresh's rewrite of a loop he answered after the request
//                is not offered again (refreshHeld).
//   ctxHeld      where he is (GTD pass 1b, the owner, Dec 8): the bridge marks a loop whose Context: tag
//                is outside his current contexts (ctx_held, bridge herenow.py, setting contextFilter);
//                it is not brought to him now (loopEntries "context", never in a batch or a refresh)
//                but stays in every count (loopAgents), and the stop he is on is never pulled.
//   talkHeld     he has just talked to that agent outside a loop stop (Dec 8, 1:59 AM, AntiChat
//                L-21: answered in plain chat, rewritten by the agent, read to him again from a read
//                made before): the bridge's talk_held mark (loopfeed.py talk_sids), and this page's
//                own after such a send (loopfeed.js), only while that agent may still be on his
//                message and at most TALK_HOLD_S (Dec 9: 60 s; it was 10 minutes); loopEntries
//                "talking", the stop he is on never pulled.
//   loopHold     the one eligibility rule (Dec 9, 12:36 PM, the owner: [the owner's words, omitted]
//
//                ): a loop is
//                offered by the round and counted on the bolt only when loopHold says "" (no session,
//                answered, passed, held for where he is, held while its agent is on his message are
//                neither). loopEntries and loopAgents both use it, so the number and the round's walk
//                cannot disagree. The agent he is on is no longer left out: its loops are asked in
//                place (app.js rapidLoopHere).
// Node tested (tests/loopround.test.mjs).

import { priorityOrder, dueNear, dueTier } from "./loopslist.js";

/** "Due" for the round (loopslist.js dueTier, Dec 6 about 10:20 AM): overdue, today, tomorrow or
 *  within the window dueSoonDays. A loop due later rides with the ones without a date. */
export const isDue = (it, now = Date.now()) => dueNear(it?.due, { now });

export const SETTING = "rapidLoops";
/** An answered item waits this long before it is offered again (text unchanged). */
export const HOLD_MS = 24 * 3600 * 1000;
/** After his committed send moved him on, the words still on their way (transcription) count as
 *  the answer this long. */
export const ARM_MS = 2 * 60 * 1000;
/** The page asks the bridge at most this often with Lightning round on: its roster round. */
export const FETCH_MS = 20000;
/** And with it off (the bolt's count only). The bridge reads the fleet at most once a minute anyway. */
export const FETCH_OFF_MS = 120000;
/** Loops with no due date come into the round this many at a time, one batch per round (the flood
 *  guard: about 140 of them on Dec 6). */
export const BATCH = 5;
/** Between replies that need him (2) and news (3). */
export const RANK = 2.5;

const msOf = (t) => {
  if (t == null || t === "") return null;
  if (typeof t === "string" && /^\d{4}-\d{2}-\d{2}/.test(t)) {
    const d = Date.parse(t.slice(0, 10) + "T00:00:00");
    return Number.isFinite(d) ? d : null;
  }
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : null;
};

/** The queue key of an item: the loop and its text (a changed loop is a new item). */
export const loopKey = (it) => `loop:${it?.ref}:${it?.sig}${it?.live ? `:live${it.live_n || 1}` : ""}`; // a live opening (liveround.js): each one its own stop

/** Answered here less than HOLD_MS ago with the same text. pending: {ref: {sig, at}}. */
export function pendingHas(pending = {}, ref, sig, now = Date.now()) {
  const p = pending?.[ref];
  return Boolean(p && p.sig === sig && now - (p.at || 0) < HOLD_MS);
}

/** pending with this answer, rows older than HOLD_MS dropped. */
export function pendingAdd(pending = {}, ref, sig, now = Date.now()) {
  const out = {};
  for (const [k, v] of Object.entries(pending || {})) if (v && now - (v.at || 0) < HOLD_MS) out[k] = v;
  out[ref] = { sig, at: now };
  return out;
}

/** The bridge's items in the round's order: overdue, today, tomorrow, within the window (soonest
 *  first), then the rest by the loop's own priority, then the oldest (loopslist.js priorityOrder, the
 *  list's Priority sort); then each agent's loops together, the agent of the most urgent loop first.
 *  Within one due tier a loop its agent refreshed for this round (refreshed, H-039) comes first: the
 *  due tiers stay his order (Dec 6), freshness goes before the agents' own Priority lines. */
export function orderItems(items = [], now = Date.now()) {
  const groups = new Map();
  const base = priorityOrder({ now });
  const tier = (it) => dueTier(it.due, { now }).tier;
  const stale = (it) => (it.refreshed ? 0 : 1);
  const cmp = (a, b) => tier(a) - tier(b) || stale(a) - stale(b) || base(a, b);
  for (const it of [...(items || [])].filter((x) => x?.ref).sort(cmp)) {
    const k = it.sid || `${it.agent}@${it.machine || ""}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  }
  return [...groups.values()].flat();
}

/** He answered this loop after the round's refresh asked its agent about it, and the rewrite came
 *  from that refresh (H-039): the rewrite does not bring the stop back (he is never asked twice, and
 *  a stop he is on is not changed under him). Until the next refresh request or HOLD_MS. */
export function refreshHeld(it, pending = {}, now = Date.now()) {
  const p = pending?.[it?.ref];
  const asked = Number(it?.refresh_asked || 0) * 1000;
  return Boolean(p && it?.refreshed && asked > 0 && (p.at || 0) >= asked && now - (p.at || 0) < HOLD_MS);
}

/** Held for where he is (GTD pass 1b): the bridge's ctx_held mark, never the stop he is on (current:
 *  its ref). The owner, Dec 8, about 12:10 AM, of the plan [the owner's words, omitted]:
 *  "Yes, go ahead and build it all, please." */
export const ctxHeld = (it, current = "") => Boolean(it?.ctx_held) && !(current && it?.ref === current);

/** Held because he has just talked to its agent outside a loop stop (talk_held: the bridge's
 *  talk_sids, or this page's own mark after his send): its stored question may be from before
 *  that talk. Never the stop he is on. */
export const talkHeld = (it, current = "") => Boolean(it?.talk_held) && !(current && it?.ref === current);

/** The talk hold's limit in seconds (Dec 9; on Dec 8 it was 600): a loop of an agent he has just sent
 *  a plain message is held while that agent may still be on it, never longer than this. 0: no hold.
 *  The bridge sends its own value (loopfeed.py TALK_HOLD_S, as talk_hold_s); this is the default. */
export const TALK_HOLD_S = 60;

/** How long an agent he has just talked to in plain chat waits behind every other agent's loops
 *  (seconds; talkBehind). Dec 9, 3:12 PM, TideOS L-37: at 3:11:06 he told TideOS [the owner's words, omitted]
 (one of them answered L-37), the 60 s talk hold ran out at 3:12:06, and at 3:12:07
 *  the round put him back at TideOS and read L-37 again, while ten other agents had loops waiting.
 *  TideOS rewrote L-37 at 3:13:33. The owner: [the owner's words, omitted]

 Its thinking time is only waited out when nobody else has
 *  anything (12:45 PM: [the owner's words, omitted]
 ). */
export const TALK_BEHIND_S = 600;

/** The round's queue with the loop stops of agents he talked to in plain chat less than windowS ago
 *  moved behind everything else (their order kept), so the round goes to the other agents first and
 *  comes back to them only when nothing else is left. talkedAt: {sid: ms of his last plain message to
 *  it}. A follow-on (that agent's next loop after his loop answer there) is never moved. Returns
 *  {queue, moved: the sids moved back}; with nothing else in the queue it is unchanged. */
export function talkBehind(queue = [], talkedAt = {}, now = Date.now(), windowS = TALK_BEHIND_S) {
  const list = queue || [];
  const recent = (sid) => Boolean(sid) && Number(talkedAt?.[sid]) > 0 && now - Number(talkedAt[sid]) < windowS * 1000;
  const back = (c) => c?.kind === "loop" && !c.follow && recent(c.sid);
  const rest = list.filter((c) => !back(c));
  if (!rest.length || rest.length === list.length) return { queue: list, moved: [] };
  const moved = list.filter(back);
  return { queue: [...rest, ...moved], moved: [...new Set(moved.map((c) => c.sid))] };
}

/** The refs held for where he is now (the round-entry log, ids only). */
export const ctxHeldRefs = (items = [], current = "") => (items || []).filter((it) => it?.ref && ctxHeld(it, current)).map((it) => it.ref);

const answered = (it, pending, armed, now) => pendingHas(pending, it.ref, it.sig, now) || refreshHeld(it, pending, now) || Boolean(armed && armed.ref === it.ref);

/** Why the round cannot ask this loop now, or "" (it may be asked, and it counts on the bolt): the one
 *  rule for the round's walk (loopEntries) and the bolt's number (loopAgents). no-session (no session
 *  of its agent he can be put in), answered-pending (answered here less than 24 h ago, or his answer
 *  is on its way), passed (he said next on it this round), context (tagged for a context he is not
 *  in: ctxHeld), talking (its agent may still be on his plain message: talkHeld). current: the ref of
 *  the loop stop he is on (never held for context or talk). */
export function loopHold(it, { canGo = () => true, pending = {}, armed = null, now = Date.now(), passed = null, current = "" } = {}) {
  if (!it?.ref) return "no-ref";
  if (!it.sid || !canGo(it.sid)) return "no-session";
  // A live opening (liveround.js) is the agent's own, made just now: an earlier answer to the stored
  // loop never holds it; only his answer to this very opening (armed) does.
  if (it.live ? Boolean(armed && armed.ref === it.ref && armed.live) : answered(it, pending, armed, now)) return "answered-pending";
  if (passed?.[it.ref]) return "passed";
  if (ctxHeld(it, current)) return "context";
  // The talk hold is for a stored line written before his talk. A live opening is never held by it
  // (Dec 9, 9:04 PM: The Surveyor's ready opening was held "talking" for 60 s after his plain message
  // there, so its reply to that message stood in as the stop, kind answer, and the opening never
  // came). An agent he talked to in chat still waits behind the others (talkBehind).
  if (talkHeld(it, current) && !it.live) return "talking";
  return "";
}

/** The items that join the round now, one per agent (its first in orderItems; its other loops come
 *  after he has answered that one), and the page's reasons for the rest:
 *  no-session (no session of that agent he can be put in), here (the loop stop he is on), in-round (the agent
 *  is already in the round for something that needs him or for news: one item per agent at a
 *  time), answered-pending (answered here less than 24 h ago, or his send is on its way: armed),
 *  passed (he said next on it this round), context (tagged for a context he is not in now: ctxHeld),
 *  talking (he has just talked to its agent outside a loop stop: talkHeld),
 *  held (no due date and not in this round's batch: batchPick), same-agent (another loop of that
 *  agent is offered first). current: the ref of the loop stop he is on (never held for context).
 *  follow: {sid, ref}, the loop he has just answered or passed where he is: that agent's next loop is
 *  offered there (flag follow: it goes first, and the one-pass rule never sends it back).
 *  noDue: null (every loop may come) or a Set of the refs without a due date that may (the batch).
 *  items: the bridge's [{ref, id, agent, sid, line, source, due, since, sig, priority}].
 *  queue: the round's own entries (openItems). armed: the loop whose answer is on its way. */
export function loopEntries(items = [], { activeId = "", canGo = () => true, queue = [], pending = {}, armed = null, now = Date.now(), follow = null, passed = {}, noDue = null, current = "" } = {}) {
  const busy = new Set((queue || []).map((c) => c?.sid).filter(Boolean));
  const taken = new Set();
  const entries = [];
  const excluded = {};
  const out = (why) => (excluded[why] = (excluded[why] || 0) + 1);
  for (const it of orderItems(items, now)) {
    const sid = it.sid;
    const next = Boolean(follow && sid === follow.sid && it.ref !== follow.ref);
    const due = isDue(it, now);
    const hold = loopHold(it, { canGo, pending, armed, now, passed, current });
    if (hold) out(hold);
    else if (noDue && !due && !noDue.has(it.ref)) out("held");
    // The stop he is on is not a further stop. The agent's other loops are (Dec 9, 12:36 PM: [the owner's words, omitted]
    // ): asked in
    // place (app.js rapidLoopHere). Until Dec 9 every loop of the agent he was on was left out here
    // unless it followed his answer, so a group round sat silent beside that agent's six loops.
    else if (sid === activeId && current && it.ref === current) out("here");
    else if (busy.has(sid) && !next) out("in-round");
    else if (taken.has(sid)) out("same-agent");
    else {
      taken.add(sid);
      const key = loopKey(it);
      entries.push({
        sid, kind: "loop", rank: RANK, key, keys: [key], kinds: ["loop"],
        at: msOf(it.since) || 0, due: it.due || "", dueNear: due, text: String(it.line || ""), turn: null, texts: [], needs: false,
        ...(next ? { follow: true } : {}),
        loop: { ref: it.ref, id: it.id, agent: it.agent, sig: it.sig, source: it.source, ...(it.title ? { title: String(it.title) } : {}), ...(it.note ? { note: String(it.note) } : {}), ...(it.loop_kind ? { loop_kind: it.loop_kind } : {}), ...(it.refreshed ? { fresh: true } : {}), ...(isQuick(it) ? { shape: "quick" } : {}), ...(it.live ? { live: true, n: it.live_n || 1, rid: it.rid || "", opening: String(it.line || ""), ...(Array.isArray(it.say) && it.say.length ? { say: it.say.map(String) } : {}), ...(Number.isFinite(it.live_tier) ? { tier: it.live_tier } : {}) } : {}) },
      });
    }
  }
  return { entries, excluded };
}

/** The round with loops: the follow-on (that agent's next loop, where he is) first, everything that
 *  needs him (its order kept), loops that are due (isDue: overdue to within the window), news (its
 *  order kept), then the rest (no due date, or one farther out).
 *  An agent's live opening (liveround.js, L-240) comes right after what cannot go on without him (a
 *  prompt, a hard block): the agent prepared it for this round and waits (Dec 9, 7:03 PM: on his first
 *  round twelve openings sat ready while reply and list stops came first). */
export function withLoops(queue = [], entries = []) {
  if (!entries?.length) return queue;
  const urgent = (queue || []).filter((c) => c.needs !== false && (c.kind === "prompt" || c.kind === "block"));
  const needs = (queue || []).filter((c) => c.needs !== false && !urgent.includes(c));
  const rest = (queue || []).filter((c) => c.needs === false);
  const first = entries.filter((e) => e.follow);
  // Ready openings: an agent with a hard block first, then one with an ask or a reply waiting on him
  // (loop.tier, liveround.js ATTN_TIER; Dec 9, 2026, late evening), the rest after; order kept within.
  const tierOf = (e) => (Number.isFinite(e.loop?.tier) ? e.loop.tier : 9);
  const live = entries.filter((e) => !e.follow && e.loop?.live).map((e, i) => [e, i]).sort((x, y) => tierOf(x[0]) - tierOf(y[0]) || x[1] - y[1]).map(([e]) => e);
  const dated = entries.filter((e) => !e.follow && !e.loop?.live && e.dueNear);
  const undated = entries.filter((e) => !e.follow && !e.loop?.live && !e.dueNear);
  return [...first, ...urgent, ...live, ...needs, ...dated, ...rest, ...undated];
}

/** The agents with a loop the round can ask now (the bolt's count, on or off, never capped by the
 *  batch): one [{sid, who, kind: "loop"}] per agent, n its loops. Only loops loopHold lets through,
 *  the same rule as the round's walk (Dec 9, 12:36 PM: the bolt said 6 while all six were held and
 *  nothing was asked). Until Dec 9 a loop held for context or talk, or of an agent with no session he
 *  can be put in, still counted (H-043 "Counts never change"). here: keep the agent he is on too;
 *  passed: leave out loops he said next on this round (H-041: the bolt shows every stop the round
 *  still has, roundcounts.js). current: the loop stop he is on. */
export function loopAgents(items = [], { activeId = "", canGo = () => true, pending = {}, armed = null, now = Date.now(), here = false, passed = null, current = "" } = {}) {
  const by = new Map();
  for (const it of items || []) {
    if (loopHold(it, { canGo, pending, armed, now, passed, current })) continue;
    if (!here && it.sid && it.sid === activeId) continue;
    const sid = it.sid;
    const who = `${String(it.agent || "").trim().toLowerCase()}@${String(it.machine || "").toLowerCase()}`;
    const k = sid || who;
    if (!by.has(k)) by.set(k, { sid, who, kind: "loop", n: 0 });
    by.get(k).n += 1;
  }
  return [...by.values()];
}

/** The flood guard (Lightning round on): which loops without a due date may come now. batch: the
 *  round's batch so far ({refs, done} or null). Returns {batch, started, finished}:
 *  - no batch yet: one starts only when nothing else is left (nothing needs him: others false, and
 *    no loop with a due date can come: dated false), with the first BATCH loops without a due date
 *    in the round's order (not the agent he is on, unless its next loop follows there: then its
 *    loops first), else none (batch stays null);
 *  - a batch: finished once each of its loops is answered, passed, gone or held for where he is
 *    (ctxHeld); then none come until
 *    the round is switched on again (the rest stay in the count and the list). */
export function batchPick(items = [], batch = null, { others = false, dated = false, activeId = "", follow = null, canGo = () => true, pending = {}, armed = null, passed = {}, now = Date.now(), size = BATCH, current = "" } = {}) {
  const open = (it) => it.sid && canGo(it.sid) && !answered(it, pending, armed, now) && !passed?.[it.ref] && !ctxHeld(it, current);
  if (batch) {
    if (batch.done) return { batch, started: false, finished: false };
    const live = new Set((items || []).filter((it) => it?.ref && open(it)).map((it) => it.ref));
    if ((batch.refs || []).some((r) => live.has(r))) return { batch, started: false, finished: false };
    return { batch: { ...batch, done: true }, started: false, finished: true };
  }
  if (others || dated) return { batch: null, started: false, finished: false };
  // The agent he is on only when its next loop would follow there (follow); the follow-on agent first.
  const here = (it) => it.sid === activeId && !(follow && follow.sid === it.sid);
  const ord = orderItems(items, now).filter((it) => !isDue(it, now) && open(it) && !here(it));
  const refs = [...ord.filter((it) => follow && it.sid === follow.sid), ...ord.filter((it) => !(follow && it.sid === follow.sid))].slice(0, size).map((it) => it.ref);
  if (!refs.length) return { batch: null, started: false, finished: false };
  return { batch: { refs, done: false, at: now }, started: true, finished: false };
}

/** The round's refresh (H-039, the owner, Dec 7, 2026, about 4:30 PM: [the owner's words, omitted]
 ): the loops the round would bring, best first:
 *  every due one (isDue) and the first size without a due date (the batch batchPick would start
 *  with), each with a session he can be put in, not answered here and not held for where he is
 *  (ctxHeld: its agent is asked once he is where it fits). Their agents are asked. */
export function refreshPick(items = [], { canGo = () => true, pending = {}, now = Date.now(), size = BATCH } = {}) {
  const open = (it) => it.sid && canGo(it.sid) && !answered(it, pending, null, now) && !ctxHeld(it);
  const ord = orderItems(items, now).filter(open);
  return [...ord.filter((it) => isDue(it, now)), ...ord.filter((it) => !isDue(it, now)).slice(0, size)];
}

/** His answer as it goes to the agent: "[loop L-12] his words" (once, never doubled). note: the
 *  agent-only app note (loopNote) on its own line after his words; never in his bubble. */
export function answerText(text, id, note = "") {
  const t = String(text ?? "");
  if (!id) return t;
  const tag = `[loop ${id}]`;
  const tagged = t.trimStart().toLowerCase().startsWith(tag.toLowerCase()) ? t : `${tag} ${t.trimStart()}`;
  return note && !tagged.includes(note) ? `${tagged}\n${note}` : tagged;
}

/** The owner, Dec 7, 2026, about 5:20 PM (ZestFX L-15: he said [the owner's words, omitted] to the question on screen and the
 *  agent asked what the no was to): [the owner's words, omitted]
 The app
 *  asks a loop's stored Question: line, which the agent may not have in mind, so his message carries
 *  it: one agent-only line after his words, "(App note: ...)" (receipts.js stripBridgeNote hides it
 *  from his bubble, as it hides the bridge's other notes). Three kinds:
 *    at       his send at that loop's stop (the message is also tagged [loop L-n]): said as fact
 *    reply    the same, but a reply of the agent's (not an [ack]) came after the question: said so
 *    shown    no stop: the question was the last thing in that session (contextFor): a fact about
 *             what the app had shown him, never a claim that this is the answer (no tag)
 *  line: the question as the app asked it; agoMs: for shown, how long before his message. */
export const NOTE_PREFIX = "(App note: ";
export const CONTEXT_MS = 10 * 60 * 1000;
/** GTD pass 3 (Dec 8): his answer at the stop of a `Shape: quick` loop settles it. The same fixed
 *  sentence the fleet adds to his ledger answer of a quick ask (fleet/asks.py QUICK_DONE), inside
 *  the app note, so it reaches the agent only; his bubble still shows only his words. Only for an
 *  answer said right after the question ("at"), never when a reply of the agent's came between. */
export const QUICK_DONE = "This was a quick ask, so his answer settles it: close its loop now if it has one, and send him no follow-up question about it.";
export const isQuick = (it) => String(it?.shape || "").toLowerCase() === "quick";

/** The owner, Dec 9, 2026, about 1:15 PM (CoinBot L-14 at a list stop, he asked [the owner's words, omitted]
 and CoinBot answered [the owner's words, omitted]): [the owner's words, omitted]

 So the note also carries the loop's title and its latest note (the agent places it at
 *  once), and a question back is said to be one. */
export const TITLE_MAX = 120;
export const LAST_NOTE_MAX = 240;
/** A question back (the one rule, the same as the fleet's loopfeed.py asked_back): his words, trailing
 *  spaces, quotes and brackets aside, end with a question mark. Then it is never his answer: the loop
 *  is not recorded as answered (no 24-hour hold, no note of his words in the loop, no quick close), and
 *  the agent is told it is his question about the loop. Since Dec 10, 2026 a request for context
 *  ([the owner's words, omitted], "what are you referring to"), question mark or not, is one too
 *  (isContextAsk; the fleet's loopfeed.py context_ask has the same list). */
export function isQuestionBack(text) {
  const t = String(text ?? "").replace(/[\s"'”’»)\]]+$/u, "");
  return /[?？]$/u.test(t) || isContextAsk(t);
}
export const CONTEXT_ASK_WORDS = 14;
const CONTEXT_ASK = /(\bmore context\b|\bwhat (?:are|were) you (?:referring|talking) (?:to|about)\b|\bwhat do you mean\b|\bwhat is this about\b|\bwhat's this about\b|\bi don'?t (?:know|understand) what you(?:'re| are) (?:asking|talking about|referring to)\b|\bremind me what\b|\bwhich one do you mean\b)/i;
/** A short request for context (at most CONTEXT_ASK_WORDS words), with or without a question mark. */
export function isContextAsk(text) {
  const t = String(text ?? "").split(/\s+/u).filter(Boolean);
  return t.length > 0 && t.length <= CONTEXT_ASK_WORDS && CONTEXT_ASK.test(t.join(" "));
}
/** His reply can hold a loop as answered for a day (Dec 10, 2026; the fleet's holds_as_answer): it has
 *  words and is no question back. An empty one never holds a loop. */
export function holdsAsAnswer(text) {
  return String(text ?? "").trim().length > 0 && !isQuestionBack(text);
}
/** Said to the agent with a question back (inside the app note). */
export const ASKED_BACK = "He is asking you a question back about this loop, not answering it: answer him as the one who asked, and keep the loop open.";
/** A text quoted inside an app note: one line, whole when it fits in max, else cut at the last whole
 *  word that fits and marked so (more), never mid-word and never bare dots. The owner, Dec 10, 2026,
 *  11:08 AM: [the owner's words, omitted] (an agent's
 *  notes had come back as "...when units ship with a f..."). The bridge's presented.py note_quote is
 *  the same, character for character. */
export const QUOTE_CUT = " [cut here for length]";
export function noteQuote(v, max, more = QUOTE_CUT) {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  const head = s.slice(0, max + 1);
  const sp = head.lastIndexOf(" ");
  return `${(sp > 0 ? head.slice(0, sp) : s.slice(0, max)).replace(/[\s,;:]+$/, "")}${more}`;
}
/** The question the app asked, quoted in the note (a stored line; 300 characters, cut mid-word, until Dec 10). */
export const LINE_MAX = 600;
const oneLine = (v, max) => noteQuote(v, max);
/** The loop's own words after the question: its title (unless the question already starts with it)
 *  and its latest note, each on one line and trimmed (the note stays one "(App note: ...)" line, so
 *  receipts.js APP_NOTE_RE still hides it from his bubble). */
function placeIt(q, title, last) {
  const t = oneLine(title, TITLE_MAX);
  const n = oneLine(last, LAST_NOTE_MAX);
  const dup = t && q.toLowerCase().startsWith(t.toLowerCase());
  return `${t && !dup ? `. Its title: "${t}"` : ""}${n ? `. Its latest note: "${n}"` : ""}`;
}
export function loopNote({ id = "", line = "", name = "the owner", how = "at", agoMs = 0, quick = false, title = "", last = "", asked = false } = {}) {
  const q = noteQuote(line, LINE_MAX);
  if (!id || !q) return "";
  const who = String(name || "").trim() || "the owner";
  const place = placeIt(q, title, last);
  const back = asked ? ` ${ASKED_BACK}` : "";
  if (how === "shown") {
    const ago = agoMs < 60000 ? "just before" : `${Math.round(agoMs / 60000)} min before`;
    return `${NOTE_PREFIX}the app had shown ${who} your loop ${id} question ${ago} this message: "${q}"${place}. ${asked ? ASKED_BACK : "It may or may not be his answer to it."})`;
  }
  if (how === "reply")
    return `${NOTE_PREFIX}${who} said this at your loop ${id} stop, after the app asked him its question: "${q}"${place}. A reply of yours came after that question, so he may be answering the reply instead.${back})`;
  return `${NOTE_PREFIX}${who} said this at your loop ${id} stop, right after the app asked him its question: "${q}"${place}${asked ? `.${back}` : quick ? `. ${QUICK_DONE}` : ""})`;
}

/** His message to the session whose loop question bubble is still waiting (no stop armed): the
 *  "shown" note, only when the question is plainly the last thing between them: shown less than
 *  CONTEXT_MS ago, no reply of the agent's after it (an [ack] does not count) and no other message
 *  of his after it. Else null (nothing is added). q: {at, replyAfter, hisAfter}. */
export function contextFor(q, now = Date.now(), max = CONTEXT_MS) {
  if (!q || !Number.isFinite(q.at) || q.replyAfter || q.hisAfter) return null;
  const agoMs = Math.max(0, now - q.at);
  return agoMs < max ? { how: "shown", agoMs } : null;
}

/** On arrival at a loop item: the visit it belongs to and the loop (line: its question as asked). */
export function armFor(c, visit, now = Date.now()) {
  if (c?.kind !== "loop" || !c.loop || !visit) return null;
  return { sid: c.sid, ref: c.loop.ref, id: c.loop.id, sig: c.loop.sig, source: c.loop.source, line: String(c.text || ""), title: String(c.loop.title || ""), last: String(c.loop.note || ""), visit, at: now, ...(isQuick(c.loop) ? { quick: true } : {}), ...(c.loop.live ? { live: true, n: c.loop.n || 1, rid: c.loop.rid || "" } : {}) };
}

/** Is this send (to sid) his answer to the armed loop? Yes while he is still on that visit, or
 *  when his committed send there moved him on less than ARM_MS ago (the words still on their way).
 *  current: the visit now. */
export function armTakes(arm, sid, current, now = Date.now()) {
  if (!arm || !sid || arm.sid !== sid) return false;
  if (current && current === arm.visit) return true;
  const sent = arm.visit?.sentAt;
  return Boolean(sent && now - sent < ARM_MS);
}

/** The armed loop is spent: he left without sending (a skip, his own switch) or the window passed. */
export function armStale(arm, current, now = Date.now()) {
  if (!arm) return false;
  if (current && current === arm.visit) return false;
  const sent = arm.visit?.sentAt;
  return !(sent && now - sent < ARM_MS);
}

/** loop-items log fields (counts only, no words): per agent offered, excluded by reason. */
export function logFields(items = [], entries = [], bridgeExcluded = {}, pageExcluded = {}) {
  const perAgent = {};
  for (const e of entries) perAgent[e.loop.agent] = (perAgent[e.loop.agent] || 0) + 1;
  const waitingBy = {};
  for (const it of items || []) waitingBy[it.agent] = (waitingBy[it.agent] || 0) + 1;
  const excluded = { ...(bridgeExcluded || {}) };
  for (const [k, n] of Object.entries(pageExcluded || {})) excluded[k] = (excluded[k] || 0) + n;
  return { items: (items || []).length, offered: entries.length, per_agent: perAgent, waiting_by_agent: waitingBy, excluded, ids: entries.map((e) => e.loop.ref) };
}
