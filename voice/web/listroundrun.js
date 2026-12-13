// listroundrun.js: the list round running (L-154, Dec 6 2026). One feed at a time (he starts it from
// its row in the open loops list), one item at a time: the feed's file is read again before every
// item (never cached: its agent rewrites it after every answer), its line is said, his one answer
// goes to the feed's agent as one fleet message (through the bridge), next. The rules are in
// listround.js (pure) and in each feed's hooks (extensions.js); app.js gives the page's means:
//   say(text, meta)  speak an app line (system voice); true when it was queued to be heard.
//                    meta.listround comes back through spoken(meta, heard) when the line ends.
//   fetcher          the bridge: GET api/listround, POST api/listround/answer
//   clog             the client log (ids, counts and decisions only, never their words)
// An armed action (a feed's decide hook calls ctx.arm): a read-back line, then its undo time in
// which "stop", any other words or any press cancels; only then does the decision go to the bridge.
//
// One item inside Lightning round (H-047, Dec 8): startOne(feed, item, {onDone}) runs this same
// round for that one item: the same reading, the same answers, the same armed actions. Where the
// run would go on to its next item, it ends instead and onDone({feed, id, why}) hands the round back
// (why: answered, skip, more, stop, doing, gone, or the why given to leave()). leave(why) ends it
// from outside (his next-agent control, his own switch, the round off): an armed action is
// cancelled first (its cancel line), never posted. exclude() (feed:id keys) and onItem({feed, id,
// why}) let Lightning round and this round never offer the same item twice in one pass; both unset
// (the weave off): exactly as before.

import { ownedBy } from "./kindcounts.js"; // the one-agent form: a row's coloured bolt (Dec 8)
import { itemLines, passText, todoAnswer, loopAnswer, commonAnswer, feedItems, batchSize, answerBody, DOING_LINE, POLL_MS, CHANGE_WAIT_MS, feedsOf } from "./listround.js";
import { feedHooks, listFeeds } from "./extensions.js";

const DOING_KEY = "listRoundDoing";
const MORE_WAIT_MS = 60000;
const COMPLETE_IDLE_MS = 60000;

export function createListRound({ fetcher = (...a) => fetch(...a), say = () => false, clog = () => {}, now = () => Date.now(), setTimer = (f, ms) => setTimeout(f, ms), clearTimer = (t) => clearTimeout(t), completeLine = "Lightning round complete.", prefs = null, mode = () => "all", onChange = () => {}, name = () => "the owner", exclude = () => null, onItem = () => {}, ready = null } = {}) {
  // ready: a promise the round waits for before it first starts (extensions.js extensionsReady).
  let isReady = !ready;
  if (ready) Promise.resolve(ready).then(() => (isReady = true), () => (isReady = true));
  const s = { on: false, feed: null, who: "", data: null, item: null, phase: "idle", seq: 0, heard: null, done: new Set(), batchLeft: 0, timer: null, unclear: 0, laterAsk: false, trigger: "", triggerVoice: false, arm: null, doingTitle: "", lastData: null, one: null };
  let lastConfirmQueued = true;
  const queuedConfirm = () => lastConfirmQueued;
  const sayLine = (text, meta) => {
    const ok = Boolean(say(text, meta));
    if (meta?.listround?.part === "confirm") lastConfirmQueued = ok;
    return ok;
  };
  const hooks = () => feedHooks(s.feed) || {};
  const doing = () => prefs?.get?.(DOING_KEY, null) || null;
  const setDoing = (v) => prefs?.set?.(DOING_KEY, v);
  const set = (phase) => {
    s.phase = phase;
    onChange(s);
  };
  const clear = () => {
    if (s.timer) clearTimer(s.timer);
    s.timer = null;
  };
  const isoNow = () => {
    const d = new Date(now());
    const off = -d.getTimezoneOffset();
    const p = (n) => String(Math.floor(Math.abs(n))).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${off >= 0 ? "+" : "-"}${p(off / 60)}:${p(off % 60)}`;
  };

  async function read() {
    try {
      const r = await fetcher("api/listround", { cache: "no-store" });
      if (!r.ok) throw Object.assign(new Error(`status ${r.status}`), { status: r.status });
      const d = await r.json();
      s.lastData = d;
      for (const f of listFeeds()) if (d?.[f] && d[f].ok === false) clog("listround-feed-error", { feed: f, error: d[f].error || "unknown" });
      return d;
    } catch (err) {
      clog("listround-feed-error", { feed: s.feed, error: String(err?.message || err).slice(0, 120) });
      return null;
    }
  }
  // s.who ("agent@mac", a row's coloured bolt, Dec 8): only that agent's items of the section.
  const itemsNow = (d) => {
    const f = d?.[s.feed];
    const all = feedItems(f, { done: s.done, now: now(), skipHeld: true }); // held for where he is: not now (GTD pass 1b)
    const ex = exclude(); // dealt with in Lightning round this pass (H-047); null: nothing left out
    const left = ex?.size ? all.filter((it) => !ex.has(`${s.feed}:${it.id}`)) : all;
    return s.who ? left.filter((it) => ownedBy(s.who)(it, f)) : left;
  };

  function speakLines(lines, { item = s.item } = {}) {
    s.seq += 1;
    const seq = s.seq;
    s.heard = null;
    let queued = false;
    // Whose list it is (Dec 8): the list's own agent or a fleet loop's agent; the page labels the
    // line with it, never the open session.
    const owner = String(item?.loop?.agent || s.lastData?.[s.feed]?.agent || "");
    // A fleet loop's question line carries the loop (Dec 9): the page keeps it as that loop's question
    // on screen, so his words after the stop has ended still go with it (app.js loopShownNote).
    const lp = item?.loop?.id ? { id: item.loop.id, ref: item.loop.ref || "", title: item.title || "", note: item.loop.note || "" } : null;
    lines.forEach((l, i) => {
      // feed: which list the item is from (the page keeps the item in front of him, presented.js)
      const ok = sayLine(l.text, { listround: { seq, part: l.part, last: i === lines.length - 1, id: item?.id, hash: item?.hash, owner, feed: s.feed || "", ...(l.copy ? { copy: l.copy } : {}), ...(lp && l.part === "line" ? { loop: lp } : {}) } });
      queued = queued || ok;
    });
    if (!queued) set(s.phase === "reading" ? "answer" : s.phase); // nothing will be heard: his answer is awaited at once
    return seq;
  }

  /** A line of this round ended (heard: to its end). */
  function spoken(meta, heard) {
    const m = meta?.listround;
    if (!m || m.seq !== s.seq || !s.on) return;
    // A part the feed marks as the item itself (its parts hook), heard to its end: kept for its decide hook.
    if (heard && s.item && m.id === s.item.id && m.hash === s.item.hash && (hooks().parts || []).includes(m.part)) s.heard = { id: m.id, hash: m.hash, part: m.part };
    if (s.phase === "reading" && (m.last || !heard)) set("answer");
    else if (s.phase === "confirm" && m.part === "confirm") {
      if (!heard) return cancel("confirm-cut");
      set("armed");
      const ms = Number(s.arm?.ms) || 0;
      clog("listround-armed", { feed: s.feed, id: s.item?.id, ms });
      s.timer = setTimer(fire, ms);
    } else if (s.phase === "complete" && m.part === "complete") {
      s.timer = setTimer(() => s.phase === "complete" && stop("complete-idle"), COMPLETE_IDLE_MS);
    }
  }

  /** who: "agent@mac" for one agent's items only (a row's coloured bolt); "" the whole section. */
  async function start(feed, { who = "" } = {}) {
    if (!isReady) await ready;
    if (!feedsOf(mode()).includes(feed)) return void clog("listround-open", { feed, refused: "setting-off" });
    if (s.one) finishOne("replaced"); // a Lightning round list stop gives way to the round he started
    clear();
    Object.assign(s, { on: true, feed, who: String(who || ""), item: null, done: new Set(), unclear: 0, laterAsk: false, heard: null, arm: null, one: null });
    const d = await read();
    const items = itemsNow(d);
    s.batchLeft = batchSize(feed, d?.[feed]);
    const ownDoing = feed === "todos" && (!s.who || ownedBy(s.who)({}, d?.todos)); // "doing it now" is the to-dos file's own item
    clog("listround-open", { feed, items: items.length, batch: Number.isFinite(s.batchLeft) ? s.batchLeft : items.length, doing: Boolean(doing() && ownDoing), ...(s.who ? { who: s.who } : {}) });
    const heldRefs = (d?.[feed]?.items || []).filter((it) => it?.ctx_held && !s.done.has(it.id)).map((it) => it.loop?.ref || it.id);
    if (heldRefs.length) clog("listround-context-held", { feed, n: heldRefs.length, refs: heldRefs });
    const dg = ownDoing ? doing() : null;
    if (dg) {
      // He said "doing it now" earlier: that one first, done or stopped.
      s.item = { feed, id: dg.id, line: "" };
      set("doing");
      speakLines([{ text: DOING_LINE(s.doingTitle && dg.id === s.doingId ? s.doingTitle : "it"), part: "line" }]);
      return;
    }
    return present(d);
  }

  /** One item of a list inside Lightning round (H-047): item {id} of feed, or item.doing (the "doing
   *  it now" check, the to-dos' own first question). onDone({feed, id, why}) when it is over. */
  async function startOne(feed, item, { onDone = () => {} } = {}) {
    if (!isReady) await ready;
    const id = String(item?.id || "");
    if (!id || !feedsOf(mode()).includes(feed) || (s.on && !s.one)) return void onDone({ feed, id, why: s.on ? "busy" : "setting-off" });
    if (s.one) finishOne("replaced");
    clear();
    Object.assign(s, { on: true, feed, who: "", item: null, done: new Set(), unclear: 0, laterAsk: false, heard: null, batchLeft: 1, trigger: "", triggerVoice: false, arm: null, one: { feed, id, onDone, shown: false, why: "" } });
    set("opening"); // his words are the round's from now on (takes), and Lightning round waits
    const one = s.one;
    const d = await read();
    if (s.one !== one) return;
    clog("listround-open", { feed, items: 1, one: true });
    if (item.doing) {
      const dg = feed === "todos" ? doing() : null;
      if (!dg) return finishOne("gone");
      one.shown = true;
      s.item = { feed, id: dg.id, line: "" };
      set("doing");
      speakLines([{ text: DOING_LINE(s.doingTitle && dg.id === s.doingId ? s.doingTitle : "it"), part: "line" }]);
      return;
    }
    return present(d);
  }

  /** The one item is over: the round is handed back (no complete line, nothing said). */
  function finishOne(why) {
    const one = s.one;
    if (!one) return;
    clear();
    s.one = null;
    clog("listround-close", { feed: one.feed, why, answered: s.done.size, one: true });
    Object.assign(s, { on: false, item: null, heard: null, laterAsk: false, trigger: "", triggerVoice: false, arm: null });
    set("idle");
    one.onDone({ feed: one.feed, id: one.id, why });
  }

  /** Lightning round ends the one item from outside: an armed action is cancelled, never posted. */
  function leave(why = "left") {
    if (!s.on || !s.one) return false;
    if (s.phase === "confirm" || s.phase === "armed") {
      clear();
      clog("listround-arm-cancelled", { feed: s.feed, id: s.item?.id, why });
      speakLines([{ text: s.arm?.cancelLine || "", part: "cancelled" }].filter((l) => l.text));
    }
    finishOne(why);
    return true;
  }

  async function present(d0 = null) {
    if (!s.on) return;
    clear();
    const d = d0 || (await read());
    if (!s.on) return;
    if (s.one) {
      // One item: shown once; the next present is its end.
      if (s.one.shown) return finishOne(s.one.why || "answered");
      const it = itemsNow(d).find((x) => x.id === s.one.id);
      if (!it) return finishOne("gone");
      s.one.shown = true;
      s.item = it;
      s.unclear = 0;
      s.laterAsk = false;
      set("reading");
      clog("listround-item", { feed: s.feed, id: it.id, left: 0, one: true });
      speakLines(itemLines(it));
      return;
    }
    const items = itemsNow(d);
    if (!items.length || s.batchLeft <= 0) return complete(items.length);
    s.batchLeft -= 1;
    s.item = items[0];
    s.unclear = 0;
    s.laterAsk = false;
    set("reading");
    clog("listround-item", { feed: s.feed, id: s.item.id, left: items.length - 1 });
    speakLines(itemLines(s.item));
  }

  function complete(left) {
    s.item = null;
    set("complete");
    clog("listround-complete", { feed: s.feed, left });
    s.seq += 1;
    if (!sayLine(completeLine, { listround: { seq: s.seq, part: "complete", last: true } })) s.timer = setTimer(() => s.phase === "complete" && stop("complete-idle"), COMPLETE_IDLE_MS);
  }

  async function post(d, { heard = "", at = "", item = s.item, voice = false } = {}) {
    const body = answerBody(s.feed, item, d, { heard, at, voice, name: name() });
    clog("listround-answer", { feed: s.feed, id: d.decision === "more" ? null : item?.id, decision: d.decision });
    try {
      const r = await fetcher("api/listround/answer", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.sent) clog("listround-answer-failed", { feed: s.feed, id: item?.id, decision: d.decision, status: r.status, why: j.why || null });
      return Boolean(r.ok && j.sent);
    } catch (err) {
      clog("listround-answer-failed", { feed: s.feed, id: item?.id, decision: d.decision, err: String(err?.message || err).slice(0, 120) });
      return false;
    }
  }

  /** An item his words at its stop went on about (unparsed, "said"): held out of the round by the
   *  bridge, as an answered one is (a feed with holdSaid). Ids and hash only. */
  async function hold(item) {
    const body = { feed: s.feed, id: item?.id || "", hash: item?.hash || "", decision: "said" };
    try {
      const r = await fetcher("api/listround/answer", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      clog(r.ok && j.held ? "listround-said-held" : "listround-said-hold-failed", { id: body.id, ...(r.ok && j.held ? {} : { status: r.status, why: j.why || null }) });
    } catch (err) {
      clog("listround-said-hold-failed", { id: body.id, err: String(err?.message || err).slice(0, 120) });
    }
  }

  function next(why = "answered") {
    if (s.item) {
      s.done.add(s.item.id);
      if (!s.one) onItem({ feed: s.feed, id: s.item.id, why });
      else if (why !== "answered") s.one.why = why;
    }
    return present();
  }

  function stop(why = "stop") {
    if (!s.on) return;
    if (s.one) return finishOne(why);
    clear();
    clog("listround-close", { feed: s.feed, why, answered: s.done.size });
    Object.assign(s, { on: false, item: null, heard: null, laterAsk: false, arm: null });
    set("idle");
  }

  function cancel(why) {
    clear();
    clog("listround-arm-cancelled", { feed: s.feed, id: s.item?.id, why });
    s.trigger = "";
    s.triggerVoice = false;
    set("answer");
    speakLines([{ text: s.arm?.cancelLine || "", part: "cancelled" }].filter((l) => l.text)); // the item must be heard again before it arms again
  }

  async function fire() {
    s.timer = null;
    if (s.phase !== "armed" || !s.item) return;
    set("sending");
    // heard: the very transcript that armed it; voice marks it as his own transcription in the round.
    const ok = await post(s.arm?.decision || { decision: "" }, { heard: s.trigger, voice: s.triggerVoice === true });
    s.trigger = "";
    s.triggerVoice = false;
    if (ok) {
      clog("listround-armed-posted", { feed: s.feed, id: s.item.id });
      return next();
    }
    set("answer");
    speakLines([{ text: s.arm?.cancelLine || "", part: "cancelled" }].filter((l) => l.text));
  }

  /** Any press of his (a button, the screen's talk control): cancels an armed action. */
  function press() {
    if (s.on && (s.phase === "confirm" || s.phase === "armed")) {
      cancel("press");
      return true;
    }
    return false;
  }

  async function waitFor(test, ms) {
    const until = now() + ms;
    while (s.on && now() < until) {
      await new Promise((r) => setTimer(r, POLL_MS));
      if (!s.on) return null;
      const d = await read();
      const got = d && test(d);
      if (got) return { d, got };
    }
    return null;
  }

  async function more() {
    const d = await read();
    s.batchLeft = batchSize(s.feed, d?.[s.feed]);
    if (Number.isFinite(s.batchLeft) && itemsNow(d).length) return present(d); // the next batch of this round file
    set("waiting-more");
    await post({ decision: "more" }, { item: null });
    const w = await waitFor((x) => itemsNow(x).length > 0, MORE_WAIT_MS);
    if (!s.on) return;
    if (!w) {
      clog("listround-more-none", { feed: s.feed });
      return stop("more-none");
    }
    return present(w.d);
  }

  /** Wait for a new version of item id (another hash than hash), then read lines(it). */
  async function waitChange({ id, hash, lines = itemLines } = {}) {
    set("waiting-change");
    const feed = s.feed;
    const w = await waitFor((x) => (x?.[feed]?.items || []).find((it) => it.id === id && it.hash !== hash), CHANGE_WAIT_MS);
    if (!s.on || s.phase !== "waiting-change") return;
    if (!w) {
      clog("listround-change-timeout", { id });
      return next();
    }
    s.item = w.got;
    clog("listround-item", { feed: s.feed, id, changed: true });
    set("reading");
    const ls = lines(s.item) || [];
    speakLines(ls);
    if (!ls.length) set("answer");
  }

  /** An armed action (a feed's decide hook): see extensions.js ctx.arm. */
  function arm({ decision, line = "", recheck = () => ({ ok: true }), ms = 0, cancelLine = "" } = {}, { text = "", voice = false } = {}) {
    const item = s.item;
    s.arm = { decision, ms, cancelLine };
    set("confirm");
    s.trigger = String(text);
    s.triggerVoice = voice === true;
    // The round file once more, now: the very item he heard (its hash) must still be there.
    void read().then((d2) => {
      if (s.phase !== "confirm" || s.item !== item) return;
      const fresh = (d2?.[s.feed]?.items || []).find((x) => x.id === item.id);
      const g2 = recheck(fresh) || { ok: false, why: "refused" };
      if (!g2.ok) {
        clog("listround-arm-refused", { feed: s.feed, id: item.id, why: g2.why });
        set("answer");
        return void speakLines([{ text: cancelLine, part: "refused" }].filter((l) => l.text));
      }
      speakLines([{ text: line, part: "confirm" }]);
      if (s.phase === "confirm" && !s.timer && !queuedConfirm()) cancel("not-heard");
    });
  }

  /** His words while the round is on (a voice transcript, or typed). Returns true when the round
   *  took them (they are never sent to an agent), false when they are his to send (the round is
   *  over after a batch and these are not "more"). voice: spoken (a transcript), not typed. */
  function utterance(text, { voice = false } = {}) {
    if (!s.on) return false;
    const heard = s.heard;
    s.heard = null; // "right after the item": anything said spends it
    const ph = s.phase;
    if (ph === "confirm" || ph === "armed") {
      cancel("words");
      return true;
    }
    if (ph === "sending") return true;
    if (ph === "complete") {
      const d = commonAnswer(text);
      if (d?.decision === "more") {
        clear();
        void more();
        return true;
      }
      stop("left");
      return false;
    }
    if (ph === "waiting-more" || ph === "waiting-change") {
      const d = commonAnswer(text);
      if (d?.decision === "stop") stop("stop");
      else if (d?.decision === "skip" && ph === "waiting-change") void next("skip");
      return true;
    }
    if (ph === "doing") {
      const d = todoAnswer(text, { doing: true });
      if (!d) {
        speakLines([{ text: DOING_LINE("it"), part: "line" }]);
        return true;
      }
      const at = isoNow();
      const id = s.item.id;
      setDoing(null);
      void post(d, { at }).then(() => {
        s.done.add(id);
        return present();
      });
      return true;
    }
    if (!s.item) return true;
    if (s.item.loop) return onLoop(loopAnswer(text)); // another agent's loop of a list kind (Dec 7)
    if (s.feed === "todos") {
      const d = todoAnswer(text, { kind: s.item.kind });
      return onTodo(d, text);
    }
    const h = hooks();
    const d = typeof h.answer === "function" ? h.answer(text, { item: s.item, askDay: s.laterAsk, now: now() }) : commonAnswer(text);
    return onFeed(d, text, voice, heard);
  }

  function unclear(text = "") {
    // Words the list cannot place are never dropped (Dec 8, 1:55 PM, in Lightning round: [the owner's words, omitted]
    // , and the same line was read again). At
    // a list stop (one item, in the owner's own conversation since Dec 8): the stop ends and his
    // words go on to that conversation as his message about the item (passText, takePass), and the
    // round goes on. In the list round on its own: a feed with postSaid sends them to its agent.
    const words = String(text ?? "").trim();
    if (words && s.item && !s.item.loop && !s.item.doing) {
      if (s.one) {
        s.pass = passText(s.feed, s.item, words);
        clog("listround-answer", { feed: s.feed, id: s.item.id, decision: "said", to: "session" });
        // Whatever he said, the item is not read to him again (Dec 9): a holdSaid feed's bridge holds
        // it out ("said"); no words leave here.
        if (hooks().holdSaid) void hold(s.item);
        finishOne("said");
        return false;
      }
      if (hooks().postSaid) {
        void post({ decision: "said", arg: words }).then(() => next());
        return true;
      }
    }
    s.unclear += 1;
    clog("listround-answer", { feed: s.feed, id: s.item?.id, decision: "unclear", n: s.unclear });
    if (s.unclear === 1) {
      set("reading");
      speakLines(itemLines(s.item)); // the same line again (once): nothing new is said
    } else if (s.one) {
      // One item inside Lightning round: a second answer it cannot place ends the stop, the item
      // left as it is (nothing posted), and the round goes on. Until Dec 8 it waited in silence for
      // a third answer and held the whole round (12:14 PM, [the owner's words, omitted]
      // ).
      finishOne("unclear");
    } else set("answer");
    return true;
  }

  function common(d) {
    if (d.decision === "stop") return stop("stop"), true;
    if (d.decision === "skip") {
      clog("listround-answer", { feed: s.feed, id: s.item.id, decision: "skip" });
      return void next("skip"), true;
    }
    if (d.decision === "repeat") {
      set("reading");
      speakLines(itemLines(s.item));
      return true;
    }
    if (d.decision === "more") {
      if (s.one) return finishOne("more"), true; // one item: on with the round, the item kept in place
      void more();
      return true;
    }
    return false;
  }

  /** His answer to a fleet loop's item: to that agent as "[loop L-n] ..." (the bridge), then next. */
  function onLoop(d) {
    if (!d) return unclear();
    if (common(d)) return true;
    void post(d).then(() => next());
    return true;
  }

  function onTodo(d, text) {
    if (!d) return unclear(text);
    if (common(d)) return true;
    const item = s.item;
    if (d.decision === "doing") {
      const at = isoNow();
      setDoing({ id: item.id, at });
      s.doingTitle = item.title || "";
      s.doingId = item.id;
      void post(d, { at });
      s.done.add(item.id);
      stop("doing"); // he goes to do it; the next start asks done or stopped first
      return true;
    }
    void post(d).then(() => next());
    return true;
  }

  /** A registered feed's decision: its decide hook first (extensions.js), else posted, then next. */
  function onFeed(d, text, voice, heard) {
    if (!d) return unclear(text);
    if (common(d)) return true;
    const h = hooks();
    if (typeof h.decide === "function") {
      const ctx = {
        item: s.item,
        text,
        voice,
        heard,
        now: now(),
        post: (dd, o = {}) => post(dd, o),
        next: (why) => next(why),
        say: (lines) => speakLines(lines),
        answer: () => set("answer"),
        askDay: (on = true) => void (s.laterAsk = Boolean(on)),
        arm: (o) => arm(o, { text, voice }),
        waitChange: (o) => waitChange(o),
        log: (ev, f) => clog(ev, f),
      };
      if (h.decide(d, ctx)) return true;
    }
    void post(d, { heard: text }).then(() => next());
    return true;
  }
  /** His words from a list stop that ended on them (unclear): the text to send where he is, once. */
  function takePass() {
    const t = s.pass || "";
    s.pass = "";
    return t;
  }

  return { start, startOne, leave, stop, utterance, spoken, press, takePass, state: s, running: () => s.on, takes: () => s.on && s.phase !== "idle", oneOn: () => Boolean(s.on && s.one) };
}
