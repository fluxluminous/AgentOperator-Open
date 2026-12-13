// pileview.js: the catch-up bubble on the page (pile.js has its forms, arrival.js decides when it
// is shown and said, the bridge's pilesum.py makes the pile and its summary ahead). One bubble at the
// place of the replies it covers. It IS an ordinary reply bubble (.msg.assistant) with one extra
// class, .pile-bubble (a white outline thicker than the normal border), and the toggle: app.js
// dresses it (dress) exactly as it dresses a reply, so its play button, the highlight of the
// sentence being said, its time and copy button are the replies' own.
//
// THE BUBBLE CONSUMES WHAT IT COVERS, AND OPENS AND CLOSES ONLY BY HIS HAND (the owner, Dec 6, about
// 6:25 PM: [the owner's words, omitted]; 6:17 PM, FitBot: "either it
// should consume it and not display the original message or Don't repeat what it's already
// showing"). A reply covered by the bubble is not shown as its own bubble while it is folded; a reply
// shown on its own is never in the bubble. Folded is the start of every arrival. Nothing opens it
// but the chevron (no auto-open while a reply plays, no collapse when he starts talking), and when
// folded only the bubble's own text is said, lit in the bubble. Its text swaps from headlines to the
// summary when that comes, but never while the bubble is being said (then at its end).
//
// app.js wires it: mountPileView at boot (with dress), arrive() with an arrival plan, suppresses() in
// speak(), play() in readFrom, spoken() when a clip ends. A watch on the transcript's children (new
// bubbles, a reloaded history) re-applies the fold at once and asks the bridge again after a quiet
// REFRESH_MS. Never a loop: while a summary is being made it looks again a few times, then stops.

import { REFRESH_MS, bubbleText, bubbleView, holdsWhileSaid, keepShown, matchBubbles, pileKinds, refreshTakes } from "./pile.js";
import { planFrom } from "./replay.js";

const MAKING_RETRY_MS = [3000, 5000, 8000, 13000, 21000];
const FETCH_TIMEOUT_MS = 2500;
const RUN_MAX_MS = 180000; // a bubble playing longer than this is taken as ended (its end was lost)
const CHEVRON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 6l4.5 4.5L12.5 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const LABEL_OPEN = "Show the full replies";
const LABEL_CLOSE = "Show the summary";
const SKIP_TEXT = ".who, .ts, .replay-rail, .src-tag, .att-strip, .msg-copy";

const enc = encodeURIComponent;

/** opts: transcript() the transcript element; activeId() the session on screen; speak(text, sid,
 *  meta) the app's speak; dress(el, text, ts) makes el an ordinary reply bubble with this text (its
 *  play button, time and copy button, name); log(event, data); fetchImpl (tests); onHeard(sid, hash,
 *  turns) when the bubble was heard to its end. */
export function mountPileView({ transcript, activeId, speak, dress = (el, text) => (el.textContent = text), log = () => {}, fetchImpl = (...a) => fetch(...a),
  onHeard = () => {}, now: clockNow = () => Date.now(), enabled = () => true } = {}) {
  // enabled(): the catch-up summaries are on (setting replySummaries; off since the owner, Dec 10, 2026:
  // "temporarily disable those"). Off: no bubble is drawn or fetched, nothing is folded or held back,
  // so every reply shows and is said as itself. The code stays, only gated.
  const on = () => enabled() !== false;
  const shown = new Map(); // sid -> the pile the bubble shows (pile.js keepShown)
  const open = new Set(); // hashes he opened with the chevron (his hand only)
  const planned = new Map(); // sid -> the pile the arrival planned (null: none); a refresh only upgrades it (pile.js refreshTakes)
  let keptLog = "";
  let heldLog = 0;
  let el = null; // the bubble
  let folded = []; // the reply bubbles it covers (hidden while folded)
  let refreshTimer = null;
  let makingTry = 0;
  let makingTimer = null;
  let applying = false;
  let raf = 0;
  let runSeq = 0;
  let stoppedRun = 0;
  let running = null; // the bubble being said now: {sid, hash, run, at, pile}; not swapped, rebuilt or removed meanwhile

  async function load(sid, timeoutMs = FETCH_TIMEOUT_MS) {
    try {
      const r = await fetchImpl(`api/sessions/${enc(sid)}/pile`, { signal: AbortSignal.timeout(Math.max(1, timeoutMs)) });
      if (!r.ok) return undefined;
      return (await r.json())?.pile ?? null;
    } catch {
      return undefined; // unknown: keep what is shown
    }
  }

  function textOf(b) {
    const c = b.cloneNode(true);
    c.querySelectorAll(SKIP_TEXT).forEach((x) => x.remove());
    return c.textContent || "";
  }

  function bubbles(t) {
    // A loop question the app said (loopbubble.js, data-loop-q) is never one of the pile's replies.
    return [...t.querySelectorAll(".msg.assistant:not(.pile-bubble):not([data-loop-q]), .msg.user")].filter((b) => !b.classList.contains("partial"))
      .map((b) => ({ el: b, mine: b.classList.contains("user") && b.dataset.fleet !== "1", turnId: b.dataset.turnId ?? null }));
  }

  /** The child of the transcript that holds b (a reply inside a folded run of quiet replies). */
  function topOf(t, b) {
    let n = b;
    while (n && n.parentElement !== t) n = n.parentElement;
    return n;
  }

  /** Run fn without moving what he is looking at. */
  function keepPlace(t, fn) {
    const top = t.getBoundingClientRect().top;
    let anchor = null;
    let y = 0;
    for (const c of t.children) {
      const r = c.getBoundingClientRect();
      if (!r.height) continue;
      if (r.bottom > top) {
        anchor = c;
        y = r.top;
        break;
      }
    }
    fn();
    if (anchor?.isConnected) {
      const d = anchor.getBoundingClientRect().top - y;
      if (d) t.scrollTop += d;
    }
  }

  function unfoldAll() {
    for (const b of folded) b.classList.remove("pile-folded");
    folded = [];
  }

  function build(pile) {
    const b = document.createElement("div");
    b.className = "msg assistant pile-bubble";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "pile-toggle";
    btn.innerHTML = CHEVRON;
    btn.addEventListener("click", (e) => {
      e.stopPropagation(); // the toggle, not a tap on the reply's text
      toggle();
    });
    b._pileToggle = btn;
    b.dataset.hash = pile.hash;
    return b;
  }

  function newestMs(pile) {
    const ts = (pile.turns || []).map((t) => Number(t.t0)).filter((x) => Number.isFinite(x) && x > 0);
    if (!ts.length) return null;
    const m = Math.max(...ts);
    return m < 1e12 ? m * 1000 : m;
  }

  /** The bubble's text. While it is being said, it keeps the text being said (the swap to a summary
   *  that came meanwhile waits for its end: never a bubble that changes under the highlight). */
  function fill(pile) {
    if (running && el?.dataset.hash === pile.hash && el.dataset.sig) return;
    const v = bubbleView(pile);
    const was = el.dataset.kind || "";
    const text = bubbleText(pile);
    const sig = `${v.kind}:${pile.hash}:${text}`;
    if (el.dataset.sig === sig && el.contains(el._pileToggle)) return;
    el.dataset.sig = sig;
    el.dataset.kind = v.kind;
    el.dataset.hash = pile.hash;
    const ms = newestMs(pile);
    if (ms) el.dataset.ts = String(ms);
    dress(el, text, ms);
    el.appendChild(el._pileToggle);
    if (was && was !== v.kind) log("pile-swap", { hash: pile.hash, kind: v.kind });
  }

  function paintToggle(isOpen) {
    const btn = el._pileToggle;
    btn.setAttribute("aria-expanded", isOpen ? "true" : "false");
    btn.setAttribute("aria-label", isOpen ? LABEL_CLOSE : LABEL_OPEN);
    el.classList.toggle("open", isOpen);
  }

  /** Put the shown pile of the session on screen on the page as it is now (sync, idempotent). Opens
   *  or folds only as his hand left it (open). */
  function apply() {
    const t = transcript();
    const sid = activeId();
    if (!t) return;
    applying = true;
    try {
      let pile = sid && on() ? shown.get(sid) : null;
      // Being said: the bubble stays as it is said (pile.js holdsWhileSaid); its end applies the change.
      const held = Boolean(el && running?.pile && holdsWhileSaid(running, el.dataset.hash, sid, pile?.hash ?? null));
      if (held) {
        if (heldLog !== running.run) log("pile-held-while-said", { sid: String(sid).slice(0, 8), said: running.hash, next: pile?.hash || null });
        heldLog = running.run;
        pile = running.pile;
      }
      const drop = () => {
        if (el || folded.length) keepPlace(t, () => { unfoldAll(); el?.remove(); el = null; });
      };
      if (!pile) return drop();
      const list = bubbles(t);
      const hits = matchBubbles(list.map((b) => ({ ...b, text: b.mine ? "" : textOf(b.el) })), pile.turns || []);
      const lastHit = hits.length ? hits[hits.length - 1].index : -1;
      if (!held && lastHit >= 0 && list.slice(lastHit + 1).some((b) => b.mine)) {
        shown.delete(sid); // he wrote to it since: the pile is behind him
        return drop();
      }
      const els = hits.map((h) => list[h.index].el);
      const first = els.length ? topOf(t, els[0]) : null;
      const isOpen = open.has(pile.hash);
      keepPlace(t, () => {
        if (!el || el.dataset.hash !== pile.hash) {
          el?.remove();
          el = build(pile);
        }
        fill(pile);
        paintToggle(isOpen);
        if (first) {
          if (el.nextElementSibling !== first || el.parentElement !== t) t.insertBefore(el, first);
          const at = Number(first.dataset.at);
          if (Number.isFinite(at)) el.dataset.at = String(at - 1); // sorts just before the covered replies (order.js)
        } else if (el.parentElement !== t) {
          t.appendChild(el); // its replies are not drawn yet: the newest place
        }
        for (const b of folded) if (!els.includes(b)) b.classList.remove("pile-folded");
        folded = els;
        for (const b of els) b.classList.toggle("pile-folded", !isOpen);
      });
    } finally {
      applying = false;
    }
  }

  function applySoon() {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      apply();
    });
  }

  /** The chevron: the only thing that opens or folds the bubble. */
  function toggle() {
    const sid = activeId();
    const pile = sid && shown.get(sid);
    if (!pile) return;
    const isOpen = !open.has(pile.hash);
    if (isOpen) open.add(pile.hash);
    else open.delete(pile.hash);
    log("pile-toggle", { hash: pile.hash, open: isOpen, by: "hand" });
    apply();
    if (isOpen) {
      // He opened the full replies: they are seen (the bridge's record; the bubble stays).
      for (const tr of pile.turns || []) {
        fetchImpl(`api/sessions/${enc(sid)}/receipts`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ turn_id: tr.turn_id, seen: true }),
        }).catch(() => {});
      }
    }
  }

  function take(sid, pile) {
    if (pile === undefined) return; // the bridge did not answer: keep what is shown
    if (!refreshTakes(planned.has(sid) ? planned.get(sid) : undefined, pile)) {
      // Not the replies the arrival planned (some settled at an earlier stop, or none planned): kept.
      const key = `${sid}:${pile.hash}`;
      if (keptLog !== key) log("pile-refresh-kept", { sid: String(sid).slice(0, 8), shown: shown.get(sid)?.hash || null, bridge: pile.hash, n: (pile.turns || []).length });
      keptLog = key;
      return;
    }
    const prev = shown.get(sid) || null;
    const next = keepShown(prev, pile, { matched: folded.filter((b) => b.isConnected).length, mineAfter: false });
    if (next) shown.set(sid, next);
    else shown.delete(sid);
    if (pile && pile.state === "making") {
      if (makingTry < MAKING_RETRY_MS.length && !makingTimer) {
        makingTimer = setTimeout(() => {
          makingTimer = null;
          makingTry++;
          refresh(sid);
        }, MAKING_RETRY_MS[makingTry]);
        makingTimer?.unref?.(); // node tests: never keeps the process alive
      }
    } else {
      makingTry = 0;
    }
  }

  async function refresh(sid = activeId()) {
    if (!sid) return null;
    if (!on()) {
      shown.delete(sid);
      if (sid === activeId()) apply();
      return null;
    }
    const pile = await load(sid);
    take(sid, pile);
    if (sid === activeId()) apply();
    return shown.get(sid) || null;
  }

  function refreshSoon() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => refresh(), REFRESH_MS);
  }

  /** He arrived in sid with this plan (arrival.js planArrival): its bubble shown folded (a fresh
   *  arrival starts folded), none when the plan has no pile. Nothing is fetched or awaited. */
  function arrive(sid, plan) {
    const pile = on() ? plan?.pile || null : null;
    makingTry = 0;
    planned.set(sid, pile);
    if (pile) {
      if (open.delete(pile.hash)) log("pile-toggle", { hash: pile.hash, open: false, by: "arrival" });
      shown.set(sid, pile);
      if (pile.state === "making") take(sid, pile);
    } else {
      shown.delete(sid);
    }
    if (activeId() === sid) apply();
    if (pile?.local) void refresh(sid).catch(() => {}); // the bridge's own, when it has caught up
  }

  /** The pile the bubble b shows (the session on screen), or null. */
  const pileOf = (b) => {
    const p = shown.get(activeId());
    return p && b?.dataset.hash === p.hash ? p : null;
  };

  /** Meta that marks a clip as the bubble's: logs, and heard to the end marks the pile heard. */
  function pileMeta(pile, b, run, i, n, whole = true) {
    return { pile: pile.hash, pileKind: b?.dataset.kind || "summary", pileRun: run, pileIndex: i, pileLast: whole && i === n - 1 };
  }

  /** The bubble's sentences as a play plan from its first sentence, each with the replay meta a play
   *  button gives (app.js readFrom), so the highlight follows them in the bubble. */
  function planOf(b, pile) {
    const text = b.dataset.text ?? bubbleText(pile);
    const plan = planFrom([text], 0, 0);
    const chars = plan.map((p) => p.text.length);
    return plan.map((p, ord) => ({ ...p, replay: { el: b, start: p.start, end: p.end, total: plan.length, ord, chars } }));
  }

  function logSpoken(sid, pile, how, n, extra = {}) {
    const turns = (pile.turns || []).map((t) => String(t.turn_id));
    log("summary-spoken", { sid: String(sid || "").slice(0, 8), pile: pile.hash, how, sentences: n, collapsed: !open.has(pile.hash), kind: el?.dataset.kind, ...extra });
    if (turns.length) log("summary-covers", { sid: String(sid || "").slice(0, 8), pile: pile.hash, count: turns.length, kinds: pileKinds(pile), turns });
  }

  /** Say the bubble as it is drawn (summary, older summary plus headlines, or headlines), from its
   *  first sentence, lit in the bubble. False when there is no drawn bubble to say. */
  function sayBubble(sid, { why = "arrival" } = {}) {
    const pile = on() ? shown.get(sid) : null;
    if (!pile || activeId() !== sid) return false;
    apply();
    const b = el?.isConnected && el.dataset.hash === pile.hash ? el : null;
    if (!b) return (log("pile-play", { sid: String(sid).slice(0, 8), pile: pile.hash, how: why, drawn: false }), false);
    const plan = planOf(b, pile);
    if (!plan.length) return false;
    const run = ++runSeq;
    running = { sid, hash: pile.hash, run, at: clockNow(), pile };
    log("pile-play", { sid: String(sid).slice(0, 8), pile: pile.hash, how: why, n: plan.length, kind: b.dataset.kind });
    logSpoken(sid, pile, why, plan.length);
    log("autoplay-start", { sid: String(sid).slice(0, 8), pile: pile.hash, from: 0, why: `pile-${why}` });
    plan.forEach((p, i) => speak(p.text, sid, { ...pileMeta(pile, b, run, i, plan.length), fromStart: true, replay: p.replay }));
    return true;
  }

  /** readFrom (its play button, the transport) is about to play a group whose first bubble b is the
   *  pile bubble: b's sentences from its start, and the meta for each. Returns {plan, meta(entry)}. */
  function play(b, plan, { offset = 0, how = "button" } = {}) {
    const pile = pileOf(b) || { hash: b.dataset.hash, summary: null };
    const ordered = plan.filter((p) => p.msg === 0);
    const rest = plan.filter((p) => p.msg !== 0);
    const run = ++runSeq;
    log("pile-play", { sid: activeId(), pile: pile.hash, how, n: ordered.length, from: offset || undefined });
    logSpoken(activeId(), pileOf(b) || { hash: pile.hash, turns: [] }, how, ordered.length, offset ? { from: offset } : {});
    running = { sid: activeId(), hash: pile.hash, run, at: clockNow(), pile: pileOf(b) };
    const at = new Map(ordered.map((p, i) => [p, i]));
    return {
      plan: [...ordered, ...rest],
      meta: (p) => (at.has(p) ? pileMeta(pile, b, run, at.get(p), ordered.length, offset === 0) : {}),
    };
  }

  const isOpen = (b) => Boolean(b?.dataset?.hash && open.has(b.dataset.hash));
  const covered = () => folded.filter((x) => x.isConnected);

  /** Is this reply of sid inside the folded bubble (consumed: never shown or said by itself)? */
  function covers(sid, turn) {
    const p = on() ? shown.get(sid) : null;
    if (!p || turn == null || open.has(p.hash)) return false;
    return (p.turns || []).some((t) => String(t.turn_id) === String(turn));
  }

  /** speak() asks: is this a reply the folded bubble covers (said only as the bubble, or by his press)? */
  function suppresses(sid, meta = {}) {
    if (meta.force || meta.replay || meta.pressed || meta.system || meta.sysVoice || meta.pile) return false;
    return meta.turn_id != null && covers(sid, meta.turn_id);
  }

  function endRun(run) {
    if (running && (run == null || running.run === run)) {
      running = null;
      apply(); // a summary that came while it was said is drawn now
    }
  }

  /** A clip ended (the queue's onDone). A cut ends the playback (logged once); the last sentence
   *  heard marks the pile heard, for any form of the bubble ("said" = the plan played to its end). */
  function spoken(meta = {}, heard = false) {
    if (!meta.pile) return;
    const sid = meta.sid || activeId();
    if (running && clockNow() - running.at > RUN_MAX_MS) running = null;
    if (!heard) {
      if (meta.pileRun != null && meta.pileRun === stoppedRun) return;
      stoppedRun = meta.pileRun;
      endRun(meta.pileRun);
      return void log("pile-stop", { sid, pile: meta.pile, at: meta.pileIndex ?? null });
    }
    if (!meta.pileLast) return;
    log("pile-finish", { sid, pile: meta.pile, kind: meta.pileKind || "summary" });
    const p = shown.get(sid);
    const turns = p && p.hash === meta.pile ? (p.turns || []).map((t) => String(t.turn_id)) : [];
    try {
      onHeard(sid, meta.pile, turns);
    } catch {}
    // A bubble made here (replies newer than the bridge's list, hash "local-...") names its replies.
    const local = String(meta.pile).startsWith("local-");
    fetchImpl(`api/sessions/${enc(sid)}/pile/heard`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hash: meta.pile, ...(local ? { turns } : {}) }),
    }).catch(() => {});
    endRun(meta.pileRun);
  }

  // New bubbles, a reloaded history, a switch: the fold at once, the bridge after a quiet moment.
  const t0 = transcript();
  if (t0 && typeof MutationObserver !== "undefined") {
    new MutationObserver((records) => {
      if (applying) return;
      const ours = records.every((r) => [...r.addedNodes, ...r.removedNodes].every((n) => n === el));
      if (ours) return;
      applySoon();
      refreshSoon();
    }).observe(t0, { childList: true });
  }

  /** For a reply clip about to play (clipbind.js): is its reply folded under the bubble? */
  function facts(sid, turn) {
    const p = on() ? shown.get(sid) : null;
    if (!p || turn == null || sid !== activeId()) return { covered: false };
    const mine = (p.turns || []).some((t) => String(t.turn_id) === String(turn));
    const drawn = Boolean(el?.isConnected && el.dataset.hash === p.hash);
    return { covered: mine && drawn && !open.has(p.hash), hash: p.hash };
  }

  return { refresh, arrive, sayBubble, suppresses, spoken, play, apply, shown, covers, isOpen, covered, facts, toggle,
    running: () => running, bubble: () => (el?.isConnected ? el : null), state: () => ({ el, folded: folded.length, open: [...open], running: Boolean(running) }) };
}
