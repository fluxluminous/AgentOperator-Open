// PURPOSE OF LIGHTNING ROUND (read this first; it decides every rule below). It exists to jump him
// from question to question to question with no delay. Agents cannot think fast enough to answer him
// live, so every agent prepares its question ahead of time; he answers one, and the moment his send
// is done he is at the next question that is already prepared. Nothing may keep him at a stop after
// his send while another prepared question is waiting: no settle wait, no waiting for the agent's
// reply, no thinking-time hold, no acknowledgement played first. Waiting is only acceptable when no
// other agent has anything ready. The agent's reply to his answer is not lost: it waits in that
// session and comes back as a stop on a later pass if it asks him something.
//
// liveround.js: the live Lightning round (L-240, the owner, Dec 9, 2026). Every agent with loops on him
// prepares its own opening when he turns the round on, and he is brought only to agents that are ready.
//
// and
// To building it and retiring the canned lines: "Yes, please."
//
// The stored loops stay as they are (the bridge's loop feed, its order, the freshness gate): they tell
// the round which agents to ask. When he turns the round on, the page posts those agents (stopsFor)
// and the bridge (bridge liveround.py) asks them all at once to prepare; each calls the fleet tool
// round_ready with one opening in its own words, or nothing. Here:
//   stopsFor     the agents the round would offer, each with its loop ids and titles
//   listStops    the agents that own items of his lists, each with those items'
//                ids and short titles (Dec 9, 7:55 PM): asked to prepare like loop owners; the app
//                never reads a list item in the round any more (until then listweave.js wove them
//                in, H-047). mergeStops: one stop per agent, loops and items together.
//   attnStops    the agents with an open ask, a hard block or a reply the fleet reads as waiting on
//                him (Dec 9, late evening): asked to prepare like loop owners and FIRST (ATTN_TIER:
//                blocks, then asks), their asks named by id and short title; none of these is a stop
//                by itself any more (its headline is never said in a round), so without this an agent
//                whose only reason was a fresh ask or a hard block was invisible in the round.
//   liveItems    the loop feed's items while the live round runs: one per ready agent, its line the
//                agent's opening (never the stored Question line); agents still preparing, with
//                nothing, timed out or already presented are left out; the agent he is at a live stop
//                with is left out too (its next opening waits for a later pass)
//   liveNote     the app note on his answer: he is answering the opening it gave (quoted, with its id)
//   openingTurn  the turn id of the opening's bubble (the bridge's history uses "handoff-" + it)
//   createLiveRound  the page's state: the bridge's view, begin, more, sync, landed, answered, end;
//                logs round-live-* (ids, statuses and seconds, never words)
//   liveOwn      the round's queue with the agents that have a ready opening: their other reasons
//                (a reply, the fleet's verdict, an ask, news) give way to the opening, which comes
//                first; a prompt or hard block stays. Their own prepare reply and its verdict never
//                come back as a stop.
// There is no canned round any more (the owner, Dec 9, 7:05 PM)
// the stored Question line is never a
// round stop, in any mode. A bridge that cannot start the round (restarting, or older) leaves the
// round waiting calmly; it tries again (RETRY_MS). Until Dec 9, 7:05 PM a rollback setting
// (roundCanned) and a 404 fell back to the stored lines.
// Node tested (tests/liveround.test.mjs).

import { orderItems, pendingHas, noteQuote, NOTE_PREFIX } from "./loopround.js";
// No import of the lists here: listStops is handed the list round's own filter (listround.js feedItems)
// and the owner rule (kindcounts.js ownerRow) by its caller; a feed's kind and title come from its hooks.
import "./listround.js"; // the built-in to-dos feed is registered with it
import { listFeeds, loopKindOf, feedHooks } from "./extensions.js";

/** A start the bridge could not take (restarting, older) is tried again this often. */
export const RETRY_MS = 10000;
/** Kinds of the round's queue an agent's ready opening never replaces: it cannot go on without him and
 *  has words of its own there (a terminal prompt: the app's blocked line; a failed send). A hard block
 *  is not one any more (Dec 9, 2026, late evening): since 9:45 PM its headline is never said in a round,
 *  so the agent's own opening IS its stop, ranked first (attnTier), and he never hears the agent twice
 *  about one block (its old replies, then its opening on a later pass). Until then "block" was kept. */
export const KEEP_KINDS = new Set(["prompt", "failed"]);
/** The order among agents asked to prepare and among ready openings (Dec 9, 2026, late evening: an ask
 *  or a hard block is no round stop by itself since 9:45 PM, so its agent must be asked to prepare, or it
 *  was invisible in the round): a hard block first, then an open ask or a last reply the fleet reads as
 *  waiting on him, then everything else (TIER_REST). */
export const ATTN_TIER = Object.freeze({ block: 0, ask: 1, waiting: 1 });
export const TIER_REST = 2;
/** The bridge's wait for an opening (bridge liveround.py READY_S), used until its view says. */
export const READY_S = 75;
/** The page reads the round this often while an agent still prepares, and this often when none does. */
export const SYNC_MS = 4000;
export const SYNC_IDLE_MS = 15000;
/** Stops that came after the start (a new loop in the feed) are posted at most this often. */
export const MORE_MS = 15000;
/** A start still on its way holds the round's end signal at most this long. */
export const START_HOLD_MS = 10000;
/** The round runs dry no more (the owner, Dec 9, 9:05 PM, nine open loops on four agents and nobody
 *  With
 *  fewer than REFILL_BELOW stops ready ahead of him (any agent but the one he is at), the agents that
 *  still have loops for the round and no stop waiting are posted to the bridge again (refill); the
 *  bridge asks only those its rule allows (liveround.py start: never one already asked or ready, one
 *  that said nothing or skipped only after ASK_AGAIN_S). An agent takes about 4 to 16 s to prepare
 *  (live-rounds.jsonl, Dec 9) and a stop lasts him 12 to 45 s, so refilling while two are still ahead
 *  keeps one in hand. At most every REFILL_MS. */
export const REFILL_BELOW = 3;
export const REFILL_MS = 15000;
/** NEW wording, awaiting his yes: the small tag on an opening's bubble. */
export const OPENING_TAG = "Lightning round";
/** The bridge's runaway guard (livehandoff.py MAX_OPENING): a longer opening is refused there, never
 *  cut. The page never cuts one either: shown whole, said whole (its sentences as the bridge split them,
 *  "say"), copy blocks kept. Until Dec 10, 2026 it was 320 and an opening came cut with "..." (an
 *  agent's long opening;
 *  */
export const OPENING_MAX = 20000;
/** How much of an opening the app note on his answer quotes back to its agent: whole up to this, else
 *  its start, cut at a word and marked (the agent has its own opening in its chat). */
export const NOTE_QUOTE_MAX = 1500;
export const NOTE_QUOTE_CUT = " [cut here for length; your whole opening is above in this chat]";
/** An opening's own text: line breaks kept (a text in a copy block), nothing cut. */
export const openingText = (v) => String(v ?? "").replace(/\r\n?/g, "\n").trim();
/** Its sentences as spoken (bridge liveround.py speech_of), or [] from a bridge before Dec 10. */
export const sayOf = (a) => (Array.isArray(a?.say) ? a.say.map((x) => String(x ?? "")).filter((x) => x.trim()) : []);

const clip = (v, n) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);

/** The agents the round would offer now, in the round's order: [{session_id, name, agent, machine,
 *  loops: [{id, title}]}]. Left out: no session he can be put in, the round's own exclusions (skip:
 *  the operator, agents outside his selection), loops held for where he is, and loops answered here
 *  in the last day. nameOf(sid): the session's name for the agent's message. */
export function stopsFor(items = [], { canGo = () => true, skip = () => false, pending = {}, now = Date.now(), nameOf = () => "" } = {}) {
  const by = new Map();
  for (const it of orderItems(items, now)) {
    if (!it?.sid || !it.id || !canGo(it.sid) || skip(it) || it.ctx_held || pendingHas(pending, it.ref, it.sig, now)) continue;
    if (!by.has(it.sid)) by.set(it.sid, { session_id: it.sid, name: clip(nameOf(it.sid) || it.shown || it.agent, 80), agent: clip(it.agent, 80), machine: clip(it.machine, 40), loops: [] });
    const s = by.get(it.sid);
    // since: an old loop is marked in the agent's prepare message, so it leads with it (Dec 10).
    if (s.loops.length < 20 && !s.loops.some((l) => l.id === it.id)) s.loops.push({ id: clip(it.id, 20), title: clip(it.title, 120), ...(/^\d{4}-\d{2}-\d{2}/.test(String(it.since || "")) ? { since: String(it.since).slice(0, 10) } : {}) });
  }
  return [...by.values()];
}

/** Kind of a list item named in the prepare message (fleet liveround.py items_text): the feed's loop
 *  kind (extensions.js loopKindOf: "to-do" for the to-dos). */
export const listKindOf = (feed) => loopKindOf(feed);
const MAX_ITEMS = 20; // the bridge's cap per agent (liveround.py MAX_LOOPS)

/** A list item's short title for the prepare message: its own title, or what its feed's title hook
 *  makes of it. A fleet loop's item (another agent's loop of a list kind) is named by its loop id. */
function listTitle(feed, it) {
  if (it?.loop) return clip(it.title || "", 120);
  const h = feedHooks(feed);
  if (typeof h?.title === "function") return clip(h.title(it, clip) || "", 120);
  return clip(it?.title || "", 120);
}

/** The agents that own items of his lists (the owner, Dec 9, 7:55 PM, of the list items the round read
 *  they are asked
 *  to prepare like an agent with loops, never read by the app. data: GET api/listround; feeds: the
 *  sections on (listround.js feedsOf); items: listround.js feedItems with skipHeld (not before its
 *  time, not held for where he is); a section whose own not_before is ahead ("he may start it
 *  himself") is left out. ownerOf(feed, item, f): the session the item belongs to (a fleet
 *  loop's own session, else the session the bridge names for the section, feed.sid, else the Sessions
 *  list's row of its agent), or "". skip({sid, agent, machine}): left out of the round (the operator,
 *  agents outside his selection). Returns stops as stopsFor makes them, with items: [{id, title, kind}]
 *  (a fleet loop's item: its loop id) and loops: []. */
export function listStops(data, { feeds = listFeeds(), items = (f) => f?.items || [], ownerOf = () => "", canGo = () => true, skip = () => false, nameOf = () => "", now = Date.now() } = {}) {
  const by = new Map();
  for (const feed of feeds || []) {
    const f = data?.[feed];
    if (!f?.ok) continue;
    if (f.not_before && Date.parse(String(f.not_before)) > now) continue;
    for (const it of items(f, feed) || []) {
      const sid = ownerOf(feed, it, f);
      const agent = clip(it?.loop?.agent || f.agent, 80);
      const machine = clip(it?.loop?.machine || f.machine, 40);
      if (!sid || !agent || !canGo(sid) || skip({ sid, agent, machine, ref: it?.loop?.ref || "" })) continue;
      if (!by.has(sid)) by.set(sid, { session_id: sid, name: clip(nameOf(sid) || agent, 80), agent, machine, loops: [], items: [] });
      const s = by.get(sid);
      const id = clip(it?.loop?.id || it?.id, 60);
      if (id && s.items.length < MAX_ITEMS && !s.items.some((x) => x.id === id)) s.items.push({ id, title: listTitle(feed, it), kind: listKindOf(feed) });
    }
  }
  return [...by.values()].filter((s) => s.items.length);
}

const MAX_ASKS = 10; // the bridge's cap per agent (liveround.py MAX_ASKS)

/** The agents with an open ask, a hard block or a last reply the fleet reads as waiting on him (Dec 9,
 *  2026, late evening). Since 9:45 PM none of these is a round stop by itself (its headline or the
 *  fleet's verdict line is never said in a round), and the round asked only agents with stored loops or
 *  list items to prepare, so an agent whose only reason was a fresh ask (a loop comes of it only after
 *  two hours) or a hard block (never a loop) was invisible in the round. Now each is asked to prepare
 *  like a loop owner, first (ATTN_TIER), its asks named by id and short title.
 *  attention: GET api/attention's items (the ask ledger; open = not done, or only "folded", as
 *  rapidfire.js openItems reads them); waitingFor(sid): the fleet's verdict line when its row waits on
 *  him now (rapidfire.js verdictForHim), else "". rowOf(sid): the Sessions list's row ({name, agent,
 *  machine}) for the agent's name and Mac. Returns stops as stopsFor makes them, with asks: [{id,
 *  title, kind: "block"|"ask"|"waiting"}] (a waiting entry has no id) and tier, loops: []. */
export function attnStops(attention = [], { sids = [], waitingFor = () => "", rowOf = () => null, canGo = () => true, skip = () => false, nameOf = () => "" } = {}) {
  const by = new Map();
  const get = (sid, agent, machine) => {
    if (!by.has(sid)) by.set(sid, { session_id: sid, name: clip(nameOf(sid) || agent, 80), agent: clip(agent, 80), machine: clip(machine, 40), loops: [], asks: [], tier: TIER_REST });
    return by.get(sid);
  };
  for (const it of attention || []) {
    if (!it?.sid || !it.id || (it.done && it.done !== "folded") || !canGo(it.sid)) continue;
    const row = rowOf(it.sid) || {};
    const agent = clip(it.agent || row.agent || row.name, 80);
    const machine = clip(it.machine || row.machine, 40);
    if (!agent || skip({ sid: it.sid, agent, machine })) continue;
    const s = get(it.sid, agent, machine);
    const kind = it.hard_block ? "block" : "ask";
    const id = clip(it.id, 20);
    if (s.asks.length < MAX_ASKS && !s.asks.some((x) => x.id === id)) s.asks.push({ id, title: clip(it.headline, 120), kind });
    s.tier = Math.min(s.tier, ATTN_TIER[kind]);
  }
  for (const sid of sids || []) {
    const need = String(waitingFor(sid) || "").trim();
    if (!sid || !need || !canGo(sid)) continue;
    const row = rowOf(sid) || {};
    const agent = clip(row.agent || row.name, 80);
    const machine = clip(row.machine, 40);
    if (!agent || skip({ sid, agent, machine })) continue;
    const s = get(sid, agent, machine);
    if (!s.asks.some((x) => x.kind === "waiting")) s.asks.push({ id: "", title: clip(need, 120), kind: "waiting" });
    s.tier = Math.min(s.tier, ATTN_TIER.waiting);
  }
  for (const s of by.values()) s.asks.sort((a, b) => ATTN_TIER[a.kind] - ATTN_TIER[b.kind]); // blocks named first
  return [...by.values()];
}

/** One stop per agent: the loop stops (stopsFor) with the list stops (listStops) and the ask stops
 *  (attnStops) merged in, then in tier order (a hard block first, then an ask or a reply waiting on him,
 *  then the rest; the loop stops' order kept within a tier). */
export function mergeStops(a = [], ...more) {
  const out = (a || []).map((s) => ({ ...s, loops: [...(s.loops || [])], ...(s.items ? { items: [...s.items] } : {}), ...(s.asks ? { asks: [...s.asks] } : {}) }));
  for (const b of more) {
    for (const s of b || []) {
      const had = out.find((x) => x.session_id === s.session_id);
      if (!had) {
        out.push({ ...s, loops: [...(s.loops || [])], items: [...(s.items || [])], ...(s.asks ? { asks: [...s.asks] } : {}) });
        continue;
      }
      had.items = had.items || [];
      for (const it of s.items || []) if (had.items.length < MAX_ITEMS && !had.items.some((x) => x.id === it.id)) had.items.push(it);
      if (s.asks?.length) {
        had.asks = had.asks || [];
        for (const it of s.asks) if (had.asks.length < MAX_ASKS && !had.asks.some((x) => x.id === it.id && x.kind === it.kind)) had.asks.push(it);
      }
      if (Number.isFinite(s.tier)) had.tier = Math.min(Number.isFinite(had.tier) ? had.tier : TIER_REST, s.tier);
    }
  }
  const tierOf = (s) => (Number.isFinite(s.tier) ? s.tier : TIER_REST);
  return out.map((s, i) => [s, i]).sort((x, y) => tierOf(x[0]) - tierOf(y[0]) || x[1] - y[1]).map(([s]) => s);
}

/** {sid: tier} of these stops (attnStops' tier), for the ready openings' order (liveItems tierOf). */
export const tiersOf = (stops = []) => Object.fromEntries((stops || []).filter((s) => s?.session_id && Number.isFinite(s.tier) && s.tier < TIER_REST).map((s) => [s.session_id, s.tier]));

/** The feed's items with the live round on (see the header). agents: {sid: {status, opening, n, loop,
 *  round, agent, machine}} from the bridge. here: the session he is at a live stop with (its next
 *  opening waits); hereN: the number of the opening he is at there: only that one is left out, so the
 *  agent's NEXT opening (n + 1, asked by his answer's note) is a stop in place once nobody else is
 *  ready (Dec 9, 9:05 PM; without hereN every opening of that agent is left out, as before). rid: the
 *  round on now: an agent this round asked that has no stored loop item (an
 *  agent asked only for its message or to-do items, or one whose loops closed while it prepared) gets
 *  one item made from its own opening, after the stored ones; skip(item) leaves such an item out (the
 *  operator, agents outside his selection), as the feed leaves out its stored items. Without rid
 *  nothing is made.
 *  An opening whose loop id matches none of the agent's stored loops (none given: The Surveyor's at
 *  8:57 PM; L-59 against a stored L-56: DeskBot's, Dec 9) takes only the round's order from the agent's
 *  first stored loop: its ref is "live:<sid>", its id the agent's own (or none), and no stored title,
 *  note, context or talk mark rides with it. Until then it carried that first loop's ref and id, so the
 *  app note told DeskBot "(L-56)" for its L-59 question and the log named OperatorLab's L-196. */
const sayItem = (a) => {
  const say = sayOf(a);
  return say.length ? { say } : {};
};
export function liveItems(items = [], agents = {}, { here = "", hereN = 0, rid = "", skip = () => false, tiers = {} } = {}) {
  // tiers: {sid: tier} (tiersOf): an agent with a hard block, an ask or a reply waiting on him; its
  // ready opening carries live_tier, and withLoops (loopround.js) puts it first by that tier.
  const tierOf = (sid) => (Number.isFinite(tiers?.[sid]) ? { live_tier: tiers[sid] } : {});
  const out = [];
  const done = new Set();
  for (const it of orderItems(items)) {
    const sid = it?.sid;
    if (!sid || done.has(sid)) continue;
    done.add(sid);
    const a = agents?.[sid];
    if (!a || a.status !== "ready" || !String(a.opening || "").trim()) continue;
    if (sid === here && (!(Number(hereN) > 0) || Number(a.n) === Number(hereN))) continue;
    const mine = (items || []).filter((x) => x?.sid === sid);
    const matched = a.loop ? mine.find((x) => String(x.id) === String(a.loop)) : null;
    const base = matched || { ref: `live:${sid}`, id: clip(a.loop, 60), sid, agent: it.agent, machine: it.machine, sig: "live", title: "", since: it.since, due: it.due, priority: it.priority };
    const { refreshed, refresh_asked, line, source, shape, loop_kind, ...rest } = base;
    out.push({ ...rest, line: openingText(a.opening), ...sayItem(a), source: "live", live: true, live_n: Number(a.n) || 1, rid: String(a.round || ""), ...tierOf(sid) });
  }
  if (!rid) return out;
  for (const [sid, a] of Object.entries(agents || {})) {
    if (done.has(sid) || sid === here || !a || a.status !== "ready" || String(a.round || "") !== String(rid) || !String(a.opening || "").trim()) continue;
    const it = { ref: `live:${sid}`, id: clip(a.loop, 60), sid, agent: clip(a.agent || a.name, 80), machine: clip(a.machine, 40), sig: "live", title: "", since: "", due: "", made: true };
    if (!it.agent || skip(it)) continue;
    done.add(sid);
    out.push({ ...it, line: openingText(a.opening), ...sayItem(a), source: "live", live: true, live_n: Number(a.n) || 1, rid: String(a.round || ""), ...tierOf(sid) });
  }
  return out;
}

const norm = (v) => String(v ?? "").toLowerCase().replace(/\[[a-z ]+\]/g, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const msOf = (t) => {
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : 0;
};

/** Is queue entry c the agent's own prepare reply (or the fleet's verdict on it), already said or about
 *  to be said as its opening? a: the agent's live state. A reply or news whose words hold the opening;
 *  a verdict that came before the opening was presented (the fleet reads the prepare turn's end as
 *  blocked on him, Dec 9, 6:58 PM: "Start the app redesign talk now, or pick a time?"). */
export function ownPrepare(c, a) {
  if (!c || !a || !a.opening) return false;
  if (c.kind === "verdict") return a.status === "ready" || (a.status === "used" && msOf(c.at) <= (msOf(a.usedAt) || Infinity));
  if (!["reply", "unseen", "answer", "ask"].includes(c.kind)) return false;
  const o = norm(a.opening);
  const t = norm([...(c.texts || []), c.text || ""].filter(Boolean).join(" "));
  return Boolean(o && t && (t.includes(o) || o.includes(t)));
}

/** The round's queue with the live round on (see the header). queue: openItems' entries; sids: the
 *  agents with a live entry the round may offer now; agents: the live state by session. Returns
 *  {queue, dropped: [{sid, kind}]}.
 *  its ready opening had been left out ("in-round") because
 *  its own prepare reply and the fleet's verdict on it held its place. */
export function liveOwn(queue = [], sids = new Set(), agents = {}) {
  const dropped = [];
  const out = (queue || []).filter((c) => {
    const sid = c?.sid;
    if (!sid || KEEP_KINDS.has(c.kind)) return true;
    const a = agents?.[sid];
    const gone = sids.has(sid) || (a && (a.status === "used" || a.status === "ready") && ownPrepare(c, a));
    if (gone) dropped.push({ sid, kind: c.kind });
    return !gone;
  });
  return { queue: out, dropped };
}

/** Words of a text, normalized (norm), for the "same words" check. */
const wordsOf = (v) => norm(v).split(" ").filter(Boolean);
/** SAME_SHARE: a reply whose words are this share or more in the opening says what the opening says. */
export const SAME_SHARE = 0.6;
/** Does a reply (texts) say what the opening says? The same text, contained in it, or (four words or
 *  more) SAME_SHARE of its words found in the opening. Logged cases: Dec 9, 7:48 PM SproutBot (the
 *  opening it gave a round before, one word changed); Dec 10, 11:57 AM another agent ("Clara replied. She asked
 *  whether you'll have eaten by 7 ..." then the opening "Clara asked whether you'll have eaten by 7
 *  tonight ..."); 12:00 PM CoinBot ("It is noon, the time you set for the Colorado sales tax license
 *  sign-up ..." then the opening "It is the time you set for the Colorado sales tax license sign-up ..."). */
export function sameAsOpening(texts, opening) {
  const r = norm((Array.isArray(texts) ? texts : [texts]).filter(Boolean).join(" "));
  const o = norm(opening);
  if (!r || !o) return false;
  if (r === o || o.includes(r)) return true;
  const rw = wordsOf(r);
  if (rw.length < 4) return false;
  const ow = new Set(wordsOf(o));
  return rw.filter((w) => ow.has(w)).length / rw.length >= SAME_SHARE;
}
/** A reply that is quiet whatever the bridge said: its first words carry the [quiet] marker. */
const quietText = (texts) => /^\s*\[quiet\]/i.test(String((Array.isArray(texts) ? texts.find((t) => t && String(t).trim()) : texts) || ""));

/** A live stop's arrival: the agent's unheard replies since his latest message there, oldest first, then
 *  its opening (the owner, Dec 10, 2026, about 12:05 PM)
 *  The replies are the arrival plan's (arrival.js planArrival: after his latest
 *  message, never heard to their end here, forward only, never begun before a reload), the same set an
 *  arrival by hand plays. Never twice the same words (Dec 9, 7:48 PM, SproutBot: "Session repeated itself
 *  twice over voice"): a reply that says what the opening says (sameAsOpening) is not said, the opening
 *  is, last (same). Quiet replies, acknowledgements and the prepare reply ("[quiet] Opening ready.") are
 *  never said (quiet(turn, texts), or a leading [quiet]). c: the round's entry; planSay: the plan's say
 *  list, or a function giving it (read only for a live stop); opening: the opening's text.
 *  Returns {say: [turn ids..., "opening"], replies: [plan items kept], same: [turn ids], quiet: [turn
 *  ids], left: []}, or null for any other stop. */
export function liveArrival(c = {}, planSay = [], { opening = "", quiet = () => false } = {}) {
  if (c?.kind !== "loop" || !c.loop?.live) return null;
  const say = typeof planSay === "function" ? planSay() : planSay;
  const text = opening || c.text || "";
  const replies = [];
  const same = [];
  const q = [];
  for (const x of say || []) {
    if (x?.kind !== "reply" || x.turn == null) continue;
    const t = String(x.turn);
    if (quiet(t, x.texts || []) || quietText(x.texts)) q.push(t);
    else if (sameAsOpening(x.texts, text)) same.push(t);
    else replies.push(x);
  }
  return { say: [...replies.map((x) => String(x.turn)), "opening"], replies, same, quiet: q, left: [] };
}

/** The arrival plan a live stop applies (app.js applyArrival): it says only the replies liveArrival kept,
 *  in the plan's order (oldest first, with the plan's own "From earlier" / "To your latest" leads); the
 *  ones the opening covers (same) and the quiet ones count as presented, so no catch-up says them later.
 *  plan: arrival.js planArrival's answer; la: liveArrival's. */
export function liveStopPlan(plan, la) {
  if (!plan || !la) return plan;
  const keep = new Set((la.replies || []).map((x) => String(x.turn)));
  const say = (plan.say || []).filter((x) => x?.kind === "reply" && keep.has(String(x.turn)));
  const covered = [...new Set([...((plan.onHeardToEnd?.heard) || []).map(String), ...(la.same || []), ...(la.quiet || [])])];
  return {
    ...plan,
    say,
    onHeardToEnd: { ...(plan.onHeardToEnd || {}), heard: covered },
    log: { ...(plan.log || {}), said: say.map((x) => x.kind), turns: say.map((x) => String(x.turn)), live: true,
      sameAsOpening: la.same?.length ? la.same : undefined, quiet: la.quiet?.length ? la.quiet : undefined },
  };
}

/** The turn id of an opening's bubble (bridge liveround.py TURN_RE; its history: "handoff-" + this). */
export const openingTurn = (rid, sid, n) => `round-${String(rid || "r").replace(/[^A-Za-z0-9]/g, "").slice(0, 16) || "r"}-${String(sid || "").slice(0, 8)}-${Number(n) || 1}`;

/** His answer at a live stop, to the agent: his words, then one agent-only line (hidden from his
 *  bubble like every app note, receipts.js APP_NOTE_RE): what he is answering, in its own words, and
 *  the ask for its next opening (NEXT_ASK). Since Dec 9, 7:50 PM his send moves him on at once, so he
 *  is no longer "with you live" (the note's words until 9:05 PM); and since 9:05 PM
 *  nine loops open, no agent ready, because nothing asked an agent for
 *  its next opening after its first was answered) his answer itself asks for the next one: no second
 *  message, nothing queued behind the agent's turn on his answer. The bridge counts the agent as
 *  preparing from his answer (liveround.py answered), so the round waits for it calmly. */
export const NEXT_ASK = "He moves on to the next agent as soon as he has sent this, so keep your reply short: it waits in this chat. Then, in this same turn, call round_ready with your next opening (anything more you need from him on this, or the most important other loop that still needs him), or round_ready(nothing=true) if nothing does; he gets it on a later pass. If he asked you something, your answer and the question still open are one piece: put the answer in that next opening, a sentence or two, then only the open question in a few words (for example \"Still open: now, or wait?\"), write no separate reply to it, and never say your last opening again.";
/** An opening about an ask or a hard block (its id A-n, from the ask ledger): how its answer is
 *  recorded. The fleet takes his words in this chat as the answer to the ask (fleet asks.py
 *  close_by_prompt, by "prompt") and his message clears a hard block (blocked_on_owner's own rule);
 *  owner_answered is the operator's tool only (fleet.py), so the agent is not told to call it. */
export const ASK_ID_RE = /^A-\d+$/i;
export const ASK_ANSWER = "The fleet records his words here as the answer to that ask itself, and his message clears a hard block: call unblocked() only if you can work again, blocked_on_owner again if you are still fully stopped, and ask_owner with a reason only if his answer leaves it open.";
/** Where he is now, for the next opening (the owner, Dec 10, 2026, about 10:35 AM)
 *  the bridge's line
 *  (loop feed "where", herenow.py where: a coarse label and what he can do there, never a place name),
 *  then WHERE_ASK, unless the place is unknown. A line not in the bridge's shape is left out. */
export const WHERE_RE = /^Where he is now: [^"\n]{1,590}$/; // 290 until Dec 10: the Macs sentence (macplaces.py) rides on it
export const WHERE_ASK = "Your next opening is only something he can settle there; anything that needs him elsewhere stays in its loop with a bulleted Context line (such as - Context: shop).";
export function whereText(where = "") {
  const w = clip(where, 600);
  if (!WHERE_RE.test(w)) return "";
  return /^Where he is now: unknown\b/.test(w) ? w : `${w} ${WHERE_ASK}`;
}
export function liveNote({ name = "the owner", opening = "", id = "", where = "" } = {}) {
  const q = noteQuote(opening, NOTE_QUOTE_MAX, NOTE_QUOTE_CUT);
  if (!q) return "";
  const who = clip(name, 40) || "the owner";
  const lid = clip(id, 60);
  const wt = whereText(where);
  return `${NOTE_PREFIX}${who} is answering the opening you gave for Lightning round${lid ? ` (${lid})` : ""}: "${q}". ${ASK_ID_RE.test(lid) ? `${ASK_ANSWER} ` : ""}${wt ? `${wt} ` : ""}${NEXT_ASK})`;
}
export function liveAnswerText(text, note = "") {
  const t = String(text ?? "");
  return note && !t.includes(note) ? `${t}\n${note}` : t;
}

// ---------- the number is true, and never stuck (the owner, Dec 10, 2026) ----------
// About 12:20 PM the bolt said 3, all three loops of The Surveyor, which had answered nothing because it

/** How long the loops an agent's honest "nothing" settled stay off the count while the loop feed catches
 *  up (the bridge names them SETTLED_KEEP_S, liveround.py). */
export const SETTLED_MS = 180000;
/** Did an agent's honest "nothing" settle this loop item just now (the bridge refused it while any loop it
 *  named still counted, so each one was closed, put off or re-pointed)? It leaves the count at once instead
 *  of at the feed's next read. a: the agent's live state; it: the feed's item. */
export function settledNow(a, it, nowMs = Date.now()) {
  if (!a || a.status !== "nothing" || !Array.isArray(a.settled) || !it?.id) return false;
  if (a.settledAt && nowMs - a.settledAt > SETTLED_MS) return false;
  return a.settled.includes(String(it.id));
}

/** The agents holding counted items, most important first: a hard block, then an open ask or a reply
 *  waiting on him (attn: attnStops' stops, their tier), then the loops in the round's order (items:
 *  loopfeed counted(), orderItems: due tier, importance with the age boost, oldest first). An agent whose
 *  opening he skipped (used) comes last. canGo(sid): a session he can be put in. */
export function liveHolders({ attn = [], items = [], agents = {}, canGo = () => true } = {}) {
  const out = [];
  const add = (sid) => sid && canGo(sid) && !out.includes(sid) && out.push(sid);
  for (const s of [...(attn || [])].filter((x) => Number.isFinite(x?.tier) && x.tier < TIER_REST).sort((a, b) => a.tier - b.tier)) add(s.session_id);
  for (const it of items || []) add(it?.sid);
  const skipped = (sid) => agents?.[sid]?.status === "used";
  return [...out.filter((x) => !skipped(x)), ...out.filter(skipped)];
}

/** He is at a wait stop of sid and its agent's opening is ready (Dec 12, 2026, 5:55 PM, The Taskmaster: "in
 *  this most recent case it was not spoke"): the loop stop to say there, in place, or null. Until then a
 *  ready opening reached him only as a queue item, and loopfeed holds the item of a loop he passed this
 *  round, while counted() (the wait's holders) does not: he skipped L-39 at 5:55:33 (a double press), the
 *  bridge asked again, the agent brought L-39 again (n 9, ready at 5:55:45), the round took him there
 *  twice as a wait stop and said only its name. Null when the queue already has that agent's live stop
 *  (the round moves him to it in place itself) or nothing is ready. items: the loop feed's. */
export function waitReadyStop({ sid = "", agents = {}, items = [], queue = [] } = {}) {
  const a = agents?.[sid];
  const opening = openingText(a?.opening);
  if (!sid || !a || a.status !== "ready" || !opening) return null;
  if ((queue || []).some((c) => c?.sid === sid && c.loop?.live)) return null;
  const it = a.loop ? (items || []).find((x) => x?.sid === sid && String(x.id) === String(a.loop)) : null;
  const say = sayOf(a);
  return { sid, kind: "loop", key: `wait-ready:${sid}:${Number(a.n) || 1}`, text: opening, turn: null, texts: [],
    loop: { ref: it?.ref || `live:${sid}`, id: it?.id || String(a.loop || ""), agent: it?.agent || String(a.agent || ""), sig: it?.sig || "live", source: "live",
      live: true, n: Number(a.n) || 1, rid: String(a.round || ""), opening, ...(say.length ? { say } : {}) } };
}

// ---------- an honest wait (the owner, Dec 10, 2026, 3:34 and 3:35 PM) ----------
// and
// PromoBot held the
// only counted loop (L-33); every prepare message since 10:08 AM sat in its inbox unread (its Mac's
// automatic-wake loop guard refused each wake), so each prepare timed out. Rule D still took him there
// and the thinking sound ran 70 s for an agent that was doing nothing. Now the round waits only for an
// agent that can be shown to be preparing: just asked and not yet past the time a woken session needs to
// show a turn (WORK_GRACE_S), or its session is in a turn. An agent its Mac could not wake (the bridge's
// status "unwoken"), whose send failed, whose prepare timed out in this round, or that was asked and never
// started a turn, is no wait target; the round tries the next holder, and with none says so once (the
// round's soft end sound, app.js rapidWaitStop).

/** Seconds a just-asked agent may take to show a turn (the wake, its hook, the roster's next read)
 *  before the round stops counting it as preparing when its session is not in a turn. */
export const WORK_GRACE_S = 30;
/** Is this agent honestly preparing now? a: its live state (status, askedS, at); working: its session is in
 *  a turn now (true), not (false) or unknown (null, an older bridge or no row: the old rule). */
export function honestPreparing(a, { nowMs = Date.now(), readyS = READY_S, working = null } = {}) {
  if (a?.status !== "asked") return false;
  const secs = (Number(a.askedS) || 0) + (nowMs - (a.at || nowMs)) / 1000;
  if (secs >= readyS) return false;
  return !(working === false && secs >= WORK_GRACE_S);
}
/** Can the round take him to this agent and wait there for its opening (rule D, honest)? a: its live
 *  state or undefined (never asked: it is asked on arrival); failed: it already failed to prepare in this
 *  round (timed out, not woken, not reached, or asked and never in a turn). In a turn now: yes. */
export function canWait(a, { nowMs = Date.now(), readyS = READY_S, working = null, failed = false } = {}) {
  // stale (Dec 12, the re-ask gates, bridge roundgates.py): its ready opening was older than his last message
  // to it or from an earlier round: never presented, and he is never taken there to wait for its new one.
  if (a?.status === "stale") return false;
  if (working === true) return true;
  if (!a) return true;
  if (["timeout", "unwoken", "unreached"].includes(a.status)) return false;
  if (failed) return false;
  if (a.status === "asked") return honestPreparing(a, { nowMs, readyS, working });
  return true; // ready, nothing (asked again on arrival), used (last in the holders)
}

/** Never stuck (D): with the number above zero and no stop of another agent ready, the agent he is taken
 *  to and waits at: the first holder (liveHolders). "" means none, or wait where he is. here: the agent he
 *  is with; leaveHere: he has just sent there (his answer is on its way: the agent he answered is never the
 *  next stop while another holder exists). */
export function waitTarget(holders = [], here = "", { leaveHere = false } = {}) {
  const list = (holders || []).filter(Boolean);
  if (!list.length) return "";
  if (list[0] !== here) return list[0];
  return leaveHere ? list.find((x) => x !== here) || "" : "";
}

// ---------- nothing pre-written is ever read to him in a round (the owner, Dec 9, 2026; again Dec 10, 1:11 PM) ----------
// Dec 10, 1:11 PM, The Surveyor's L-247 stop showed and said its stored Question line
// while its
// prepared opening was another question: the page built the stop's words from the loop's feed item merged
// over the live entry, and the feed item's line (the stored Question) won (app.js, from 11:19 AM, e7f920ba).
// The only words a round stop may present are the agent's own
// prepared opening (liveOpening) and its own replies; and a guard (cannedHit) refuses any opening text that
// is a stored loop line, title or Question of the feed and is not the agent's own prepared opening.

const flat = (v) => String(v ?? "").replace(/\s+/g, " ").trim().toLowerCase().replace(/[.!?\s]+$/, "");
/** The opening a live stop presents: the live entry's own opening (loopround.js loopEntries carries it as
 *  loop.opening and loop.say), else the bridge's ready opening of that agent with the same number. Never a
 *  feed item's line, title or Question. c: the round's entry; agents: the live state by session. */
export function liveOpening(c, agents = {}) {
  const l = c?.loop || {};
  const a = agents?.[c?.sid];
  const own = openingText(l.opening) || (a && Number(a.n) === Number(l.n) ? openingText(a.opening) : "");
  const say = Array.isArray(l.say) && l.say.some((x) => String(x || "").trim()) ? l.say.map(String) : a && Number(a.n) === Number(l.n) ? sayOf(a) : [];
  return { text: own, say };
}
/** The feed item whose stored words (line, Question, title) this text is, unless it is the agent's own
 *  prepared opening (prepared: the bridge's opening for it): its ref, else "". items: the loop feed's. */
export function cannedHit(text, items = [], prepared = "") {
  const t = flat(text);
  if (!t || (prepared && flat(prepared) === t)) return "";
  for (const it of items || []) {
    for (const k of ["line", "question", "title", "say"]) {
      const v = it?.[k];
      if (typeof v === "string" && v.trim() && flat(v) === t) return String(it.ref || it.id || k);
    }
  }
  return "";
}

/** The page's live round. fetcher: fetch; device: this device's id (the bridge's log). */
export function createLiveRound({ fetcher = (...a) => fetch(...a), clog = () => {}, now = () => Date.now(), device = "", working = () => null } = {}) {
  // want: he has the round on (begin until end): while the bridge has no live round for it (restarting,
  // a start that failed), the round waits and the start is tried again (retry), never the stored lines.
  // failed: sid -> the round it failed to prepare in (timed out, not woken, not reached, or asked and never
  // in a turn): no wait target again in that round unless its session is in a turn (canWait, Dec 10).
  // working(sid): its session is in a turn now (true / false / null unknown: app.js, the roster).
  const s = { on: false, want: false, rid: "", agents: {}, readyS: READY_S, fetchedAt: 0, syncing: false, startingAt: 0, known: new Set(), stops: [], moreAt: 0, seen: {}, failedAt: 0, askIds: new Set(), failed: {}, back: {} };
  const workingOf = (sid) => {
    try {
      const w = working(sid);
      return w === true || w === false ? w : null;
    } catch {
      return null;
    }
  };
  /** It failed to prepare in this round (logged once): no wait target again in it unless in a turn. */
  const markFailed = (sid, why) => {
    if (!sid || s.failed[sid] === (s.rid || "-")) return;
    s.failed[sid] = s.rid || "-";
    clog("round-live-failed", { sid: short(sid), why, round: s.rid });
  };
  const post = (path, body) => fetcher(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const short = (sid) => String(sid || "").slice(0, 8);

  /** The bridge's view in; each agent's change of status logged once, with how long it took. */
  function apply(v) {
    if (!v || typeof v !== "object") return;
    s.on = Boolean(v.on);
    s.rid = String(v.round?.id || s.rid || "");
    if (Number.isFinite(v.ready_s)) s.readyS = v.ready_s;
    const next = {};
    for (const a of Array.isArray(v.agents) ? v.agents : []) {
      if (!a?.session_id) continue;
      const was = s.agents[a.session_id];
      const same = was && was.n === (Number(a.n) || 0);
      // usedAt: when the opening was presented (the bridge's landed_at, else this page's own); the
      // opening is kept for a used one (ownPrepare: its prepare reply never comes back as a stop).
      next[a.session_id] = { ...(Array.isArray(a.settled) && a.settled.length ? { settled: a.settled.map(String), settledAt: msOf(a.settled_at) || now() } : {}), status: String(a.status || "asked"), opening: String(a.opening || "") || (same ? was.opening || "" : ""), say: sayOf(a).length ? sayOf(a) : (same ? was.say || [] : []), n: Number(a.n) || 0, loop: String(a.loop || ""), round: String(a.round || ""), askedS: Number(a.asked_s) || 0, at: now(), usedAt: msOf(a.landed_at) || (same ? was.usedAt || 0 : 0), readyAt: msOf(a.ready_at) || (same ? was.readyAt || 0 : 0), agent: String(a.agent || a.name || ""), name: String(a.name || ""), machine: String(a.machine || "") };
      const local = was?.status === "used" && was.n === next[a.session_id].n; // presented here: the bridge may not know yet
      if (local) next[a.session_id].status = "used";
      // Answered here: its next opening was asked by his answer's note; a view read before the bridge
      // had his answer still says used. Kept asked for the bridge's wait.
      const askedHere = was?.via === "answer" && was.status === "asked" && next[a.session_id].status === "used" && was.n === next[a.session_id].n && now() - (was.at || 0) < s.readyS * 1000;
      if (askedHere) Object.assign(next[a.session_id], { status: "asked", askedS: (now() - was.at) / 1000, at: now(), via: "answer" });
      next[a.session_id].sid = a.session_id;
      if (a.why) next[a.session_id].why = String(a.why).slice(0, 200);
      // His answer to it never got through (back, roundsend.js): its opening is a stop again here; the
      // bridge still says used until he answers it (then answered, on acceptance).
      if (s.back[a.session_id] === next[a.session_id].n && next[a.session_id].status === "used") next[a.session_id].status = "ready";
      else if (s.back[a.session_id] != null && s.back[a.session_id] !== next[a.session_id].n) delete s.back[a.session_id];
      const st = next[a.session_id].status;
      if (["timeout", "unwoken", "unreached"].includes(st) && (!next[a.session_id].round || !s.rid || next[a.session_id].round === s.rid)) markFailed(a.session_id, st);
      if (st === "ready") delete s.failed[a.session_id];
      if (!was || was.status !== next[a.session_id].status || was.n !== next[a.session_id].n) {
        const k = `${a.session_id}:${next[a.session_id].status}:${next[a.session_id].n}`;
        if (!s.seen[k]) (s.seen[k] = 1), clog("round-live-agent", { sid: short(a.session_id), agent: clip(a.agent || a.name, 40), status: next[a.session_id].status, n: next[a.session_id].n, secs: next[a.session_id].askedS, loop: a.loop || undefined });
      }
    }
    s.agents = next;
    s.fetchedAt = now();
  }

  /** The page's own view of an agent still preparing: past the bridge's wait it no longer holds the round,
   *  nor once WORK_GRACE_S passed with its session not in a turn (Dec 10, 3:35 PM: the thinking sound ran
   *  70 s for an agent that was never woken). */
  const preparing = (a) => {
    if (a?.status !== "asked") return false;
    const w = workingOf(a.sid);
    const honest = honestPreparing(a, { nowMs: now(), readyS: s.readyS, working: w });
    if (!honest && w === false && (Number(a.askedS) || 0) + (now() - (a.at || now())) / 1000 < s.readyS) markFailed(a.sid, "not-working");
    return honest;
  };
  /** Is sid, in this round, preparing its opening now (the page's honest view above)? The thinking
   *  sound of a wait in place runs only while this holds (roundcounts.js waitHereThinks). */
  function preparingNow(sid) {
    const a = s.agents[sid];
    return Boolean(s.on && a && (!a.round || !s.rid || a.round === s.rid) && preparing(a));
  }
  /** Can the round take him to sid and wait there for its opening (liveround canWait)? */
  function waitable(sid) {
    const a = s.agents[sid];
    const failed = Boolean(s.failed[sid] && s.failed[sid] === (s.rid || "-"));
    return canWait(a, { nowMs: now(), readyS: s.readyS, working: workingOf(sid), failed });
  }

  /** He turned the round on: a new round with these stops. Always true: a bridge that cannot take it
   *  (restarting, older: 404) leaves the round waiting and retry() starts it again; never the stored
   *  lines (Dec 9, 7:05 PM). */
  async function begin(stops = [], why = "tap") {
    s.startingAt = now();
    s.want = true;
    s.stops = stops;
    s.known = new Set(stops.map((x) => x.session_id));
    s.askIds = new Set();
    noteAsks(stops);
    s.moreAt = now();
    clog("round-live-begin", { why, stops: stops.length, sids: stops.map((x) => short(x.session_id)) });
    try {
      const r = await post("api/round/start", { stops, fresh: true, device, why });
      if (r.status === 404 || r.status === 405) {
        s.failedAt = now();
        clog("round-live-unsupported", { status: r.status, retry_s: RETRY_MS / 1000 });
        return true;
      }
      if (!r.ok) throw Object.assign(new Error(`status ${r.status}`), { status: r.status });
      const v = await r.json();
      apply(v);
      s.failedAt = 0;
      clog("round-live-started", { round: s.rid, asked: (v.asked || []).map(short), kept: stops.length - (v.asked || []).length });
      return true;
    } catch (err) {
      s.failedAt = now();
      clog("round-live-start-failed", { status: err?.status ?? null, err: String(err?.message || err).slice(0, 120), retry_s: RETRY_MS / 1000 });
      return true; // the round stays on and waits: retry() starts it again
    } finally {
      s.startingAt = 0;
    }
  }

  /** The round is on here but the bridge has none (its start failed, a bridge restarted without it, a
   *  reload): start it again with these stops, at most every RETRY_MS after a failure. true: posted. */
  async function retry(stops = [], why = "retry") {
    if (!s.want || s.on || starting() || (s.failedAt && now() - s.failedAt < RETRY_MS)) return false;
    s.failedAt = now(); // spaced even while the post hangs
    await begin(stops?.length ? stops : s.stops, why);
    return true;
  }

  /** Ask and block ids already posted to the bridge this round: a new one is posted at once (more). */
  const askIdsOf = (x) => (x?.asks || []).filter((a) => a?.id).map((a) => `${x.session_id}|${a.id}`);
  const noteAsks = (list) => {
    for (const x of list || []) for (const k of askIdsOf(x)) s.askIds.add(k);
  };

  /** Stops that came during the round (a loop that was not in the feed at the start), and an agent
   *  already known that has a new ask or hard block since (Dec 9, 2026, late evening: a blocked agent
   *  must surface at once, not only once the round runs low; the bridge asks it again for the new id,
   *  liveround.py start new_ids, unless it is preparing or ready already). */
  async function more(stops = []) {
    if (!s.on || now() - s.moreAt < MORE_MS) return;
    const fresh = stops.filter((x) => !s.known.has(x.session_id) || askIdsOf(x).some((k) => !s.askIds.has(k)));
    if (!fresh.length) return;
    s.moreAt = now();
    for (const x of fresh) s.known.add(x.session_id);
    noteAsks(fresh);
    clog("round-live-more", { stops: fresh.length, sids: fresh.map((x) => short(x.session_id)) });
    try {
      const r = await post("api/round/start", { stops: fresh, fresh: false, device, why: "more" });
      if (r.ok) apply(await r.json());
    } catch (err) {
      clog("round-live-start-failed", { status: null, err: String(err?.message || err).slice(0, 120), more: true });
    }
  }

  /** A round for one agent (agentround.js): that agent asked to prepare now, also when its last opening
   *  was used or it said nothing a moment ago (again: the bridge's ASK_AGAIN_S does not hold it). Its
   *  stored Question line is never read instead (Dec 9, 7:05 PM). */
  async function askOne(stop, why = "one") {
    if (!stop?.session_id) return false;
    s.want = true;
    s.known.add(stop.session_id);
    noteAsks([stop]);
    clog("round-live-one", { sid: short(stop.session_id), why, loops: (stop.loops || []).length });
    try {
      const r = await post("api/round/start", { stops: [stop], fresh: false, again: true, device, why });
      if (!r.ok) throw Object.assign(new Error(`status ${r.status}`), { status: r.status });
      apply(await r.json());
      return true;
    } catch (err) {
      s.failedAt = now();
      clog("round-live-start-failed", { status: err?.status ?? null, err: String(err?.message || err).slice(0, 120), one: true });
      return false;
    }
  }

  /** The bridge's view, at SYNC_MS while someone prepares, else SYNC_IDLE_MS (force: now). */
  async function sync(force = false) {
    if (s.syncing) return;
    const every = waiting() ? SYNC_MS : SYNC_IDLE_MS;
    if (!force && now() - s.fetchedAt < every) return;
    s.syncing = true;
    try {
      const r = await fetcher("api/round", { cache: "no-store" });
      if (r.status === 404) {
        if (!s.failedAt) clog("round-live-unsupported", { status: 404, at: "sync" });
        s.on = false; // the round waits (waiting) and retry() starts it again
        s.failedAt = s.failedAt || now();
        return;
      }
      if (r.ok) apply(await r.json());
    } catch {
      // the next sync tries again
    } finally {
      s.syncing = false;
      s.fetchedAt = now();
    }
  }

  /** An agent's round_ready, pushed by the bridge (the "round_ready" event). */
  function onEvent(ev = {}) {
    const sid = ev.session_id;
    if (!sid) return;
    const was = s.agents[sid] || {};
    s.agents = { ...s.agents, [sid]: { ...was, sid, status: String(ev.status || "ready"), opening: String(ev.opening || ""), say: sayOf(ev), n: Number(ev.n) || 0, loop: String(ev.loop || ""), round: was.round || s.rid, askedS: was.askedS || 0, at: now(), readyAt: now(), ...(ev.agent ? { agent: String(ev.agent), machine: String(ev.machine || "") } : {}), ...(Array.isArray(ev.settled) && ev.settled.length ? { settled: ev.settled.map(String), settledAt: now() } : {}) } };
    if (s.agents[sid].status === "ready") delete s.failed[sid];
    clog("round-live-agent", { sid: short(sid), status: s.agents[sid].status, n: s.agents[sid].n, via: "event", loop: ev.loop || undefined });
  }

  /** His message went to sid at atMs (app.js postMessage, accepted by the bridge): a ready opening of its
   *  given before that is stale here at once (the re-ask gates' freshness, Dec 12: ZestStuff's 2:39 PM
   *  opening was said at 3:19 PM after he had settled it with that agent live). The bridge holds it the same
   *  way (liveround.py heard) and asks the agent again; this only closes the gap until the next sync. */
  function heard(sid, atMs = now()) {
    const a = s.agents[sid];
    if (!a || a.status !== "ready" || !(Number(a.readyAt) > 0) || a.readyAt >= atMs) return false;
    s.agents = { ...s.agents, [sid]: { ...a, status: "stale", at: now() } };
    clog("round-live-stale", { sid: short(sid), n: a.n, why: "older than his message" });
    return true;
  }

  /** The opening of sid (number n) was presented to him: used, never offered again. */
  function landed(sid, n, turn) {
    delete s.back[sid]; // presented again: used again
    const a = s.agents[sid];
    if (a) s.agents = { ...s.agents, [sid]: { ...a, status: "used", usedAt: now() } };
    clog("round-live-landed", { sid: short(sid), n, round: s.rid });
    post("api/round/landed", { session_id: sid, n, turn, device }).catch(() => {});
  }

  /** His answer to it went to the agent (the app note quotes the opening and asks for its next one,
   *  NEXT_ASK): from now the agent counts as preparing (the bridge does the same, liveround.py
   *  answered), so the round waits for it calmly instead of saying it is complete. */
  function answered(sid, n, extra = {}, text = "") {
    delete s.back[sid];
    clog("round-live-answered", { sid: short(sid), n, ...extra });
    const a = s.agents[sid];
    if (a && s.on && (a.status === "used" || a.status === "ready")) s.agents = { ...s.agents, [sid]: { ...a, status: "asked", askedS: 0, at: now(), round: s.rid || a.round, via: "answer" } };
    // text: his words (the bridge strips the app note): a to-do he answered keeps its return rule (L-252),
    // and the agents that track the loop get his words (the bridge's tracker notice).
    const words = String(text ?? "").slice(0, 4000);
    post("api/round/answered", { session_id: sid, n, ...(words.trim() ? { text: words } : {}) }).catch(() => {});
  }

  /** The round is running low (fewer than REFILL_BELOW stops ready ahead of him): these stops (the
   *  agents with loops for the round and no stop waiting) are posted again, at most every REFILL_MS.
   *  Agents asked or ready here are left out; the bridge asks only those its rule allows. true: posted.
   *  force: now, whatever the last refill's time (his send found nothing ready while stops are left). */
  async function refill(stops = [], ahead = 0, { force = false } = {}) {
    if (!s.on || ahead >= REFILL_BELOW || (!force && now() - (s.refillAt || 0) < REFILL_MS)) return false;
    const want = (stops || []).filter((x) => x?.session_id && !["asked", "ready"].includes(s.agents[x.session_id]?.status));
    if (!want.length) return false;
    s.refillAt = now();
    for (const x of want) s.known.add(x.session_id);
    noteAsks(want);
    try {
      const r = await post("api/round/start", { stops: want, fresh: false, device, why: "refill" });
      if (!r.ok) throw Object.assign(new Error(`status ${r.status}`), { status: r.status });
      const v = await r.json();
      apply(v);
      const asked = (v.asked || []).map(short);
      const sig = `${asked.join(",")}|${want.map((x) => short(x.session_id)).join(",")}`;
      if (asked.length || sig !== s.refillLogged) (s.refillLogged = sig), clog("round-live-refill", { ahead, stops: want.length, sids: want.map((x) => short(x.session_id)), asked });
    } catch (err) {
      clog("round-live-start-failed", { status: err?.status ?? null, err: String(err?.message || err).slice(0, 120), refill: true });
    }
    return true;
  }

  /** His answer to sid's opening n did not go through (an empty transcript, a send that failed for good:
   *  roundsend.js): the opening is a ready stop again (it was used when he landed there), until he is
   *  brought to it again (landed) or his answer to it is accepted (answered). Nothing is posted: the
   *  bridge keeps it used and counts it answered only when his answer is accepted. true: brought back. */
  function back(sid, n) {
    const a = s.agents[sid];
    if (!a || !(Number(n) > 0) || Number(a.n) !== Number(n) || !["used", "asked"].includes(a.status)) return false;
    s.back = { ...s.back, [sid]: Number(n) };
    s.agents = { ...s.agents, [sid]: { ...a, status: "ready", at: now() } };
    clog("round-live-back", { sid: short(sid), n: Number(n) });
    return true;
  }

  /** He turned the round off. */
  function end(why = "off") {
    const was = s.on;
    const counts = {};
    for (const a of Object.values(s.agents)) counts[a.status] = (counts[a.status] || 0) + 1;
    s.on = false;
    s.want = false;
    s.failedAt = 0;
    s.stops = [];
    s.known = new Set();
    s.askIds = new Set();
    if (!was) return;
    clog("round-live-end", { why, round: s.rid, counts });
    // Another device's switch arrives "synced": the device he used tells the bridge itself, so a side step
    // to One there (the round paused, Dec 16) is never ended from here.
    if (why !== "synced") post("api/round/end", { why }).catch(() => {});
  }

  /** A start on its way (held or posted), for at most START_HOLD_MS. */
  const starting = () => Boolean(s.startingAt && now() - s.startingAt < START_HOLD_MS);

  /** Agents still preparing (within the bridge's wait), a start on its way, or a round he has on that
   *  the bridge does not have (yet: retry): the round waits, with its thinking sound. */
  function waiting() {
    if (starting()) return Math.max(1, s.known.size);
    if (s.want && !s.on) return Math.max(1, s.known.size);
    if (!s.on) return 0;
    return Object.values(s.agents).filter((a) => (!a.round || !s.rid || a.round === s.rid) && preparing(a)).length; // this round's only
  }

  /** A start is coming (the round just turned on, its loops still being read): the round waits. */
  function hold() {
    s.startingAt = now();
  }

  return {
    begin, retry, askOne, more, refill, sync, onEvent, landed, answered, heard, back, end, waiting, hold, starting, waitable, preparingNow,
    active: () => s.on || s.want || starting(),
    wants: () => s.want,
    agents: () => s.agents,
    rid: () => s.rid,
    state: s,
  };
}
