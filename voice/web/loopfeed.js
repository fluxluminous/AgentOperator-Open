// loopfeed.js: the page's side of Lightning round loops (setting "rapidLoops": off, due, all;
// default all since Dec 6, 9:47 AM). The rules are in loopround.js (pure); this keeps the bridge's
// items, the answered store of this device, the armed answer, the round's batch, and the logs.
// app.js calls it from a few one-line hooks:
//   tick()                       rapidTick, on or off: asks the bridge at most every FETCH_MS with
//                                Lightning round on, every FETCH_OFF_MS with it off (the count)
//   merge(queue, {activeId, canGo, current})   rapidQueue and rapidKeysOf: the round with the loop items
//   count({activeId, canGo})     the bolt: the agents with a loop on him (loopround.js loopAgents),
//                                the same round on or off (Dec 9, 8:10 PM); liveHeld() adds back what
//                                a ready opening stood in for
//   waits(visit)                 rapidFacts loopWait: his answer to a loop is still on its way and
//                                that agent has another loop: the move waits for it (it comes there)
//   pass(visit)                  his next on a loop: that loop is out of this round, the agent's next follows
//   newRound()                   the round switched on: a new batch, nothing passed
//   arrived(c, visit)            rapidMove: he is put with a loop item (logs loop-arrival)
//   answer(sid, text, visit)     sendText: his first send to that agent is "[loop L-n] ..."
//   refresh(why, {canGo, filter}) rapidSet: Lightning round turned on: the agents of its loop stops
//                                are asked to refresh them (H-039; bridge POST api/loops/refresh)
// Logs (clog, ids and counts, never words): loop-items (on change), loop-arrival, loop-answered,
// loop-unanswered (he left without answering), loop-fetch-failed, loop-passed, rapid-loops-batch
// (a batch of loops without a due date started or finished), loop-refresh-asked, -sent, -failed,
// loop-talk-held (his send outside a loop stop held that agent's stops until the next read),
// loop-context-held (once per round entry with the filter on: the stops held for where he is, ids
// only; GTD pass 1b, bridge herenow.py).

import { FETCH_MS, FETCH_OFF_MS, SETTING, isDue, loopEntries, loopAgents, batchPick, withLoops, answerText, armFor, armTakes, armStale, pendingAdd, logFields, refreshPick, loopHold, orderItems } from "./loopround.js";
import { ARM_MS, loopNote, ctxHeldRefs, TALK_HOLD_S, isQuestionBack, holdsAsAnswer, talkBehind } from "./loopround.js"; // answers still on their way (owed), the question in his message (Dec 7)
import { liveItems, liveNote, liveAnswerText, liveOwn, settledNow } from "./liveround.js"; // the live round (L-240, Dec 9): the agents' own openings
import { loopSignal } from "./looptimer.js"; // loop timers: arrivals and sends (Dec 6)

/** The setting rapidLoops: "all" (the default since Dec 6, 9:47 AM: every loop that waits on him;
 *  until then "due", only loops with a Due date) or "due" turn it on, "off" off; the bridge applies
 *  the mode; a stored true or false means all or off. */
export const DEFAULT_MODE = "all";
/** A not loaded (pending) or kept (stale) answer of the bridge: asked again this soon (one ask; the
 *  bridge itself waits up to 8 s for its read in flight). */
export const RETRY_MS = 5000;
export function loopsOn(v) {
  if (typeof v === "boolean") return v;
  return String(v ?? DEFAULT_MODE) !== "off"; // due, all, or an unknown value (the default, all)
}

/** on: the setting is not off. round: Lightning round is on (the round's items, the batch);
 *  with it off the feed is still read, for the bolt's count. */
/** ctx(): the setting contextFilter (default on): off, the bridge's ctx_held marks are dropped here
 *  too (the bridge stops marking at its next read), so every loop comes as before. */
/** skip(item): left out of Lightning round, its batch, its count and its refresh (the operator's
 *  own loops, rapidfire.js operatorLoop); state.items keeps them (a round for one agent, the list). */
/** live(): null (the canned round), or the live round now (liveround.js, L-240): {agents, here}; the
 *  round's items are then the agents' ready openings (liveItems), no batch, and his answer carries the
 *  opening as its app note (onLiveAnswer(sid, arm) is told). */
export function createLoopFeed({ on = () => false, round = () => true, clog = () => {}, prefs = null, fetcher = (...a) => fetch(...a), now = () => Date.now(), ctx = () => true, skip = () => false, live = () => null, onLiveAnswer = () => {} } = {}) {
  const s = { items: [], excluded: {}, at: 0, fetchedAt: 0, fetching: false, arm: null, logged: "", pending: (prefs?.get?.("loopAnswered", {}) || {}), batch: null, passed: {}, owed: [], taken: null, here: null, where: "", entry: false, talkHoldS: TALK_HOLD_S, talkedAt: {}, behindLogged: "" };
  // This page's own talk mark (talked) lasts until the next read, and never past the talk hold's limit
  // (Dec 9: 60 s, the bridge's talk_hold_s; 0: no hold at all).
  // The bridge's mark carries its own end (talk_until, seconds), so the hold ends at the limit even
  // between reads.
  const talkLive = (it) => {
    if (!it?.talk_held) return true;
    if (Number(it.talk_until) > 0 && now() >= Number(it.talk_until) * 1000) return false;
    return !it.talk_page || (s.talkHoldS > 0 && now() - it.talk_page < s.talkHoldS * 1000);
  };
  const storedItems = () => s.items.filter((it) => !skip(it)).map((it) => (talkLive(it) ? it : (({ talk_held, talk_page, talk_until, ...rest }) => rest)(it)));
  const liveNow = () => {
    try {
      return live();
    } catch {
      return null;
    }
  };
  // The items a stop may present: only the agents' ready openings (liveItems), never a stored Question
  // line, with or without a live view (the owner, Dec 9, 7:05 PM: [the owner's words, omitted]
  // ). Until then a null view (the rollback setting, a bridge without the live
  // round, the round off for the next-agent button) gave the stored lines. The stored items still
  // decide who is asked to prepare (liveround.js stopsFor) and the bolt's count with the round off.
  const roundItems = () => {
    const L = liveNow();
    // rid: the agents this round asked with no stored loop (asked for his message or to-do items:
    // Dec 9, 7:55 PM) get their opening as an item too; skip leaves those out like the stored ones.
    // tiers: the agents with a hard block, an ask or a reply waiting on him: their openings first.
    return liveItems(storedItems(), L?.agents || {}, { here: L?.here || "", hereN: L?.hereN || 0, rid: L?.rid || "", skip, tiers: L?.tiers || {} });
  };
  const unheld = (list) => (ctx() ? list : list.map((it) => (it?.ctx_held ? (({ ctx_held, ...rest }) => rest)(it) : it)));
  const savePending = () => prefs?.set?.("loopAnswered", s.pending);
  const armedSent = () => (s.arm?.visit?.sentAt ? s.arm : null);
  // Owed (Dec 7, ZestFX L-15, 4:21 PM): his send at a loop stop committed at release, the round moved
  // him on at once, and the next stop was another loop: its arrival replaced the one arm before his
  // words were transcribed (1.5 s later), so they went bare ("No.") and were never recorded. Now an
  // arm whose send was committed less than ARM_MS ago is kept here when another arrives, and his words
  // to that agent still take it. Its loop counts as answered-on-its-way meanwhile (not offered again).
  const fresh = (a) => Boolean(a?.visit?.sentAt && now() - a.visit.sentAt < ARM_MS);
  const pruneOwed = () => {
    const gone = s.owed.filter((a) => !fresh(a));
    for (const a of gone) clog(a.askedBack ? "loop-asked-back-open" : "loop-answer-lost", { ref: a.ref, sid: a.sid.slice(0, 8), owed: true });
    if (gone.length) s.owed = s.owed.filter(fresh);
  };
  const pendingView = () => {
    if (!s.owed.length) return s.pending;
    const p = { ...s.pending };
    for (const a of s.owed) p[a.ref] = { sig: a.sig, at: now() };
    return p;
  };

  /** force: now, whatever the interval (a round for one agent starting with nothing read yet). */
  async function tick(force = false) {
    if (force && s.fetching) await s.inflight?.catch?.(() => {}); // a read begun before: then a fresh one
    if (!on() || s.fetching || (!force && now() - s.fetchedAt < (round() ? FETCH_MS : FETCH_OFF_MS))) return;
    s.inflight = read();
    return s.inflight;
  }
  async function read() {
    s.fetching = true;
    s.fetchedAt = now();
    try {
      const r = await fetcher("api/loops/owner", { cache: "no-store" });
      if (!r.ok) throw Object.assign(new Error(`status ${r.status}`), { status: r.status });
      const d = await r.json();
      // Not loaded (Dec 12, 2026: after each bridge restart the bolt fell from 21 to 1 for two minutes):
      // the bridge has no read yet (pending), so nothing here changes (never "no loops"), and it is
      // asked again in RETRY_MS, not at the next interval. A kept copy (stale) counts as known; a fresh
      // read is asked for just as soon.
      if (d?.on !== false && d?.pending) return void (s.fetchedAt = now() - (round() ? FETCH_MS : FETCH_OFF_MS) + RETRY_MS);
      if (d?.on !== false && d?.stale) s.fetchedAt = now() - (round() ? FETCH_MS : FETCH_OFF_MS) + RETRY_MS;
      s.loaded = true;
      s.items = d?.on === false ? [] : Array.isArray(d?.items) ? d.items : [];
      s.items = s.items.filter((it) => !hidden(it)); // a read begun before his dismissal reached the bridge
      s.items = unheld(s.items);
      s.here = ctx() && d?.here ? d.here : null; // where he is (the filter on): {contexts, why}
      s.where = ctx() && typeof d?.where === "string" ? d.where : ""; // in words, for the live note (Dec 10)
      s.excluded = d?.excluded || {};
      s.at = d?.at || 0;
      if (Number.isFinite(d?.talk_hold_s)) s.talkHoldS = Math.max(0, d.talk_hold_s); // the bridge's limit (loopfeed.py TALK_HOLD_S)
    } catch (err) {
      clog("loop-fetch-failed", { status: err?.status ?? null, err: String(err?.message || err).slice(0, 120) });
    } finally {
      s.fetching = false;
    }
  }

  /** The loop he has just answered (sent) or passed where he is (current: the visit), or null. */
  function followOf(current, activeId) {
    const l = current?.loop;
    if (!l?.ref || !current.sid || current.sid !== activeId || (s.arm && s.arm.ref === l.ref)) return null;
    const done = Boolean(s.passed[l.ref]) || s.pending?.[l.ref]?.sig === l.sig;
    return done ? { sid: current.sid, ref: l.ref } : null;
  }

  // always: the loop items also with the round off (the button's "Next most urgent agent",
  // nexturgent.js: the same order on or off); then nothing is logged and no batch starts.
  // guard false: without the flood guard (every loop the bolt counts), for his own next-agent press
  // when the round's queue is empty (Dec 6, 6:25 PM); pass log false with it.
  function merge(queue, { activeId = "", canGo = () => true, current = null, log = true, always = false, guard = true } = {}) {
    if (!on() || (!round() && !always)) return queue;
    if (!round()) log = false;
    if (s.arm && armStale(s.arm, current, now())) {
      // He left without answering (a skip, his own switch), or his send there never reached sendText.
      // A question back left open (Dec 9): the loop waits for his answer to the agent's reply.
      clog(s.arm.askedBack ? "loop-asked-back-open" : s.arm.visit?.sentAt ? "loop-answer-lost" : "loop-unanswered", { ref: s.arm.ref, sid: s.arm.sid.slice(0, 8) });
      s.arm = null;
    }
    pruneOwed();
    const items = roundItems();
    const base = { activeId, canGo, queue, pending: pendingView(), armed: armedSent(), now: now(), passed: s.passed, follow: followOf(current, activeId), current: current?.loop?.ref || "" };
    if (log && s.entry) {
      // Once per round entry (GTD pass 1b): how many stops are held for where he is, and which.
      s.entry = false;
      const refs = ctxHeldRefs(items, base.current);
      if (s.here) clog("loop-context-held", { n: refs.length, refs, contexts: s.here.contexts || [], why: s.here.why || "" });
    }
    // No flood guard (batch) any more: each agent chose its own one opening (until Dec 9 the batch held
    // stored lines without a due date back, five at a time).
    const L = liveNow();
    if (log) s.liveHeld = [];
    if (L) {
      // An agent with a ready opening the round may offer now: its other reasons give way to it (its
      // own prepare reply, the fleet's verdict on it, an ask, news), and its own prepare reply never
      // comes back once the opening was said (liveround.js liveOwn; Dec 9, 7:03 PM: until
      // then the opening was left out, "in-round", behind the agent's own prepare reply).
      const ready = new Set(loopEntries(items, { ...base, queue: [], noDue: null }).entries.map((e) => e.sid));
      const own = liveOwn(queue, ready, L.agents || {});
      if (own.dropped.length) {
        const sig = JSON.stringify(own.dropped);
        if (log && sig !== s.ownLogged) (s.ownLogged = sig), clog("round-live-first", { n: own.dropped.length, list: own.dropped.map((d) => ({ sid: String(d.sid).slice(0, 8), kind: d.kind })) });
        if (log) s.liveHeld = queue.filter((c) => !own.queue.includes(c)); // the bolt still counts them (count, liveHeld)
        queue = own.queue;
        base.queue = queue;
      }
    }
    const { entries, excluded } = loopEntries(items, { ...base, noDue: null });
    if (log) {
      const f = logFields(items, entries, s.excluded, excluded);
      if (items.length < s.items.length) f.skipped = s.items.length - items.length; // the operator's own (skip)
      const sig = JSON.stringify([f.ids, f.excluded]);
      if (sig !== s.logged) {
        s.logged = sig;
        clog("loop-items", f);
      }
    }
    return withLoops(queue, entries);
  }

  /** The bolt: one entry per agent with a loop on him (Lightning round on or off, never capped),
   *  with n, its open loops. here: the agent he is on too, loops passed this round left out (H-041). */
  function count({ activeId = "", canGo = () => true, here = false } = {}) {
    if (!on()) return [];
    // The same number in every state (the owner, Dec 9, 2026, about 8:10 PM: [the owner's words, omitted]
    // ): the stored loops that wait on him, round on or off, agents ready,
    // preparing or not. Only an answer (recorded, or on its way) or the loop leaving the feed (closed,
    // deferred, dismissed) takes one off; a hold on asking it now (passed this round, the talk hold)
    // does not. Until then, with the round on, it counted the ready openings.
    // The number is true (the owner, Dec 10, 2026, about 12:30 PM: [the owner's words, omitted]
    // ): a loop whose Context does not fit where he is now
    // (ctx_held) is off it, as it is off the round (from Dec 9, 8:10 PM to Dec 10 it was counted while
    // the round could not bring it), and so are the loops an agent's honest "nothing" just settled
    // (settledNow), until the feed's next read shows them closed or put off.
    return loopAgents(countable(), { activeId, canGo, pending: pendingView(), armed: armedSent(), now: now(), here });
  }

  /** The loop items the bolt counts (count), each one: the round can bring every one of them (an agent's
   *  ready opening, or the round takes him to that agent to wait: liveround.js waitTarget). */
  function countable() {
    const agents = liveNow()?.agents || {};
    return storedItems().filter((it) => !settledNow(agents[it.sid], it, now())).map(({ talk_held, talk_page, talk_until, ...rest }) => rest);
  }

  /** The counted loop items in the round's order (orderItems: due tier, importance with the age boost,
   *  oldest first), each with its session: who holds the most important counted loop (liveround.js
   *  liveHolders). The same rule as the number (loopHold). */
  function counted({ canGo = () => true } = {}) {
    if (!on()) return [];
    const base = { canGo, pending: pendingView(), armed: armedSent(), now: now() };
    return orderItems(countable().filter((it) => !loopHold(it, base)), now());
  }

  /** The queue entries the live round's ready openings stood in for at the last logged merge
   *  (liveround.js liveOwn: an agent's reply, verdict, ask or news): still waiting on him, so the
   *  bolt's count keeps them as with the round off. [] with the round off. */
  const liveHeld = () => (round() && liveNow() ? s.liveHeld || [] : []);

  /** How many loops of the agent he is on are held only because it is still on his message (the talk
   *  hold, loopround.js loopHold "talking"; at most the talk hold's limit). The owner, Dec 9, about 12:45
   *  PM: [the owner's words, omitted]

   While any are held the round does not say it is complete: it waits with that agent and
   *  asks the next loop there once the hold ends. Not in the bolt's count (not askable this instant). */
  function thinking({ activeId = "", canGo = () => true, current = "" } = {}) {
    if (!on() || !round() || !activeId) return 0;
    const base = { canGo, pending: pendingView(), armed: armedSent(), now: now(), passed: s.passed, current };
    return roundItems().filter((it) => it?.sid === activeId && loopHold(it, base) === "talking").length;
  }

  /** His answer to the loop of this visit is on its way (committed, not yet sent), and its agent has
   *  another loop that would follow: the round waits for it rather than moving him to someone else. */
  function waits(visit, { canGo = () => true } = {}) {
    const a = s.arm;
    if (!a || !visit || a.visit !== visit || !visit.sentAt) return false;
    return hasNext(visit, { canGo });
  }

  /** The agent of this loop visit has another loop that may come now (the round's batch applied). */
  function hasNext(visit, { canGo = () => true } = {}) {
    const l = visit?.loop;
    if (!on() || !round() || !l?.ref || !visit.sid) return false;
    const noDue = new Set(s.batch && !s.batch.done ? s.batch.refs : []);
    return loopEntries(roundItems(), { activeId: visit.sid, canGo, pending: pendingView(), armed: { ref: l.ref }, now: now(), passed: s.passed, follow: { sid: visit.sid, ref: l.ref }, noDue }).entries.some((e) => e.follow);
  }

  /** His next on a loop visit: that loop is out of this round; the agent's next loop follows there. */
  function pass(visit) {
    const l = visit?.loop;
    if (!on() || !l?.ref || s.pending?.[l.ref]?.sig === l.sig) return false;
    s.passed = { ...s.passed, [l.ref]: now() };
    if (s.arm?.ref === l.ref) s.arm = null;
    clog("loop-passed", { ref: l.ref, sid: String(visit.sid || "").slice(0, 8) });
    return true;
  }

  /** Lightning round switched on: a new batch may come, nothing passed. */
  function newRound() {
    s.batch = null;
    s.passed = {};
    s.entry = true;
  }

  function arrived(c, visit) {
    const a = armFor(c, visit, now());
    if (!a) return false;
    visit.loop = c.loop;
    if (s.arm && s.arm !== a && fresh(s.arm)) {
      s.owed = [...s.owed.filter((o) => o.ref !== s.arm.ref), s.arm]; // his words there are still on their way
      clog("loop-answer-owed", { ref: s.arm.ref, sid: s.arm.sid.slice(0, 8), next: a.ref });
    }
    s.arm = a;
    // fresh: its agent refreshed it for this round (H-039); else the question as stored.
    clog("loop-arrival", { ref: a.ref, sid: a.sid.slice(0, 8), source: a.source, follow: c.follow || undefined, fresh: Boolean(c.loop?.fresh) });
    loopSignal("arrive", { sid: a.sid, loop: { ...(s.items.find((it) => it?.ref === a.ref) || {}), ref: a.ref, id: a.id, agent: c.loop.agent } }); // looptimer.js
    return true;
  }

  /** text as it goes to sid: "[loop L-n] ..." when it is his answer to the armed loop (or to an owed
   *  one: his committed send there, moved on before its words came), with the question as an app note
   *  (loopround.js loopNote). s.taken: the arm this call took, else null. name: his name for the note;
   *  replyAfter(arm): a reply of the agent's came after the question (the note says so). */
  function answer(sid, text, current, { name = "the owner", replyAfter = () => false } = {}) {
    loopSignal("sent", { sid }); // looptimer.js: a loop he is timed on, answered
    s.taken = null;
    if (!on()) return text;
    pruneOwed();
    // An owed arm of this agent first: a send to it now is the committed one's words arriving.
    const o = s.owed.find((x) => x.sid === sid);
    const a = o || (armTakes(s.arm, sid, current, now()) ? s.arm : null);
    if (!a) {
      // Not at a loop stop of that agent: his more words there belong to that stop's exchange
      // (the follow-on stays; the bridge leaves them out the same way, talk_sids CONTINUE_S).
      if (!(current?.loop && current.sid === sid)) talked(sid);
      return text;
    }
    // The live round (L-240): his first words at the stop carry the agent's own opening as the app
    // note; the arm is spent (the agent knows the context from then on); nothing is recorded in the
    // stored loop (the agent closes or updates its own loop as they talk).
    if (a.live) {
      if (o) s.owed = s.owed.filter((x) => x !== o);
      else s.arm = null;
      s.taken = a;
      clog("loop-answered", { ref: a.ref, sid: String(sid).slice(0, 8), live: true, n: a.n, ...(o ? { owed: true } : {}) });
      try {
        onLiveAnswer(sid, a, text); // his words: the bridge keeps a to-do's return rule and tells trackers
      } catch {}
      return liveAnswerText(text, liveNote({ name, opening: a.line, id: a.id, where: s.where }));
    }
    // A question back (Dec 9, CoinBot L-14: "Which iPhone? The test iPhone?"): never his answer. The
    // loop is not recorded as answered (it is not held for a day, his words are not noted in it), and
    // the arm stays, so a further message of his there (within the same window) carries the loop too.
    const asked = isQuestionBack(text);
    if (asked) a.askedBack = (a.askedBack || 0) + 1;
    else if (o) s.owed = s.owed.filter((x) => x !== o);
    else s.arm = null;
    s.taken = asked ? null : a;
    let after = false;
    try {
      after = Boolean(replyAfter(a));
    } catch {}
    if (asked) clog("loop-asked-back", { ref: a.ref, sid: String(sid).slice(0, 8), n: a.askedBack });
    else record(sid, a, o ? { owed: true } : {}, text);
    return answerText(text, a.id, loopNote({ id: a.id, line: a.line, name, how: after ? "reply" : "at", quick: Boolean(a.quick), title: a.title, last: a.last, asked }));
  }

  /** His message to sid outside a loop stop (Dec 8, AntiChat L-21): that agent's stops are held
   *  (loopround.js talkHeld) until the next read, where the bridge holds them on (talk_held) while
   *  the agent may still be on it; a read begun before this send knew nothing of it. Never longer
   *  than the talk hold's limit (Dec 9, talkHoldS; 0: nothing is held). Logs loop-talk-held (ids
   *  only) when a stop is held. */
  function talked(sid) {
    if (!sid) return;
    s.talkedAt = { ...s.talkedAt, [sid]: now() }; // behind(): its loops wait behind the others' (Dec 9, TideOS L-37)
    if (!(s.talkHoldS > 0)) return;
    const refs = [];
    const at = now();
    s.items = s.items.map((it) => (it?.sid === sid && it.ref ? (refs.push(it.ref), { ...it, talk_held: true, talk_page: at }) : it));
    if (refs.length) clog("loop-talk-held", { sid: String(sid).slice(0, 8), n: refs.length, refs });
  }

  /** The round's queue (after its rotation) with the loop stops of agents he has talked to in plain
   *  chat in the last TALK_BEHIND_S behind every other stop (loopround.js talkBehind; Dec 9, 3:12 PM,
   *  TideOS L-37 read again 61 s after he answered it in chat while ten other agents waited). Logs
   *  loop-talk-behind (sids, once per change) when it moves any. */
  function behind(queue) {
    const out = talkBehind(queue, s.talkedAt, now());
    const sig = out.moved.join(",");
    if (sig !== s.behindLogged) {
      s.behindLogged = sig;
      if (out.moved.length) clog("loop-talk-behind", { sids: out.moved.map((x) => String(x).slice(0, 8)), head: String(out.queue[0]?.sid || "").slice(0, 8) });
    }
    return out.queue;
  }

  /** His answer to loop l ({ref, sig, id}) went to sid: not offered again for 24 hours (this device
   *  and the bridge's store). Also the round for one agent's (agentround.js), whose answers are
   *  tagged by utterance, not by the armed visit. said: his words, which the bridge writes into the
   *  loop as a dated note on its own Mac (Dec 7: his answer survives the agent's clear). */
  function record(sid, l, extra = {}, said = "", { note = true } = {}) {
    if (!l?.ref) return;
    // Only an answer holds a loop (Dec 10, 2026, holdsAsAnswer): an empty one, a question back or a
    // request for context never does. note false: the bridge holds it but does not note his words.
    if (!holdsAsAnswer(said)) {
      clog("loop-answer-not-held", { ref: l.ref, sid: String(sid).slice(0, 8), why: String(said ?? "").trim() ? "asked-back" : "empty" });
      return;
    }
    s.pending = pendingAdd(s.pending, l.ref, l.sig, now());
    savePending();
    clog("loop-answered", { ref: l.ref, sid: String(sid).slice(0, 8), ...extra });
    Promise.resolve()
      .then(() => fetcher("api/loops/answered", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ref: l.ref, sig: l.sig, sid, text: String(said).slice(0, 4000), ...(note ? {} : { note: false }) }) }))
      .catch((err) => clog("loop-answered-unsaved", { ref: l.ref, err: String(err?.message || err).slice(0, 120) }));
  }

  /** "No longer relevant" or Later on loop ref (loopdismiss.js): out of this device's round and count at
   *  once (the bridge drops it for every device; a read already on its way is filtered for HIDE_MS). */
  const HIDE_MS = 10 * 60000;
  function hidden(it) {
    const h = s.hidden?.[it?.ref];
    return Boolean(h && now() - h.at < HIDE_MS && (h.any || h.sig === it.sig));
  }
  function hide(ref, sig = "", { any = false } = {}) {
    if (!ref) return false;
    s.hidden = { ...(s.hidden || {}), [ref]: { sig, any, at: now() } };
    const n = s.items.length;
    s.items = s.items.filter((it) => !hidden(it));
    if (s.arm?.ref === ref) s.arm = null;
    s.owed = s.owed.filter((a) => a.ref !== ref);
    return s.items.length < n;
  }
  /** Brought back (the list's undo): offered again from the next read. */
  function unhide(ref) {
    if (!s.hidden?.[ref]) return false;
    const { [ref]: _, ...rest } = s.hidden;
    s.hidden = rest;
    s.fetchedAt = 0;
    return true;
  }

  /** Lightning round turned on (H-039): the agents of the round's loop stops (refreshPick) are asked
   *  to refresh them. The round never waits: the bridge answers at once and the fleet decides who is
   *  asked (once per agent per window); new questions come with the next reads. filter: the round's
   *  own exclusions (the operator). Logs loop-refresh-asked (counts, ids), -sent, -failed. */
  async function refresh(why = "round-start", { canGo = () => true, filter = (l) => l } = {}) {
    if (!on()) return null;
    const picked = filter(refreshPick(storedItems(), { canGo, pending: s.pending, now: now() })) || [];
    const refs = picked.map((it) => it.ref);
    const agents = new Set(picked.map((it) => it.sid)).size;
    clog("loop-refresh-asked", { why, stops: refs.length, agents, ids: refs });
    if (!refs.length) return { ok: true, agents: 0 };
    try {
      const r = await fetcher("api/loops/refresh", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ refs, why }) });
      if (!r.ok) throw Object.assign(new Error(`status ${r.status}`), { status: r.status });
      const d = await r.json();
      clog("loop-refresh-sent", { why, agents: d?.agents ?? null, skipped: d?.skipped || {} });
      return d;
    } catch (err) {
      clog("loop-refresh-failed", { why, status: err?.status ?? null, err: String(err?.message || err).slice(0, 120) });
      return null;
    }
  }

  /** A round for one agent begins: an armed loop of Lightning round is let go (its answers are the round's). */
  function disarm(why = "agent-round") {
    if (!s.arm) return false;
    clog("loop-unanswered", { ref: s.arm.ref, sid: s.arm.sid.slice(0, 8), why });
    s.arm = null;
    return true;
  }

  /** The bolt may count the loops: read once since load (a kept copy counts), or the setting is off. */
  const loaded = () => !on() || Boolean(s.loaded);
  return { tick, loaded, merge, behind, count, counted, liveHeld, thinking, waits, hasNext, pass, newRound, arrived, answer, record, disarm, hide, unhide, refresh, state: s, SETTING };
}
