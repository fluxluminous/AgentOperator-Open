// looptimer.js: loop timers (the owner, Dec 6). How long an open loop really takes him, measured, never
// asked: [the owner's words, omitted]
// , and [the owner's words, omitted]
// 
//
// A timer starts when he picks a loop in the open loops list (open) or Lightning round takes him to
// one (the "arrive" signal from loopfeed.js). Only time on that agent's session with the app in
// front counts: paused while the page is hidden. It stops when
//   - he answers it: his first send there (loopfeed.js signals every send), unless the loop is
//     Kind: conversation, which runs on until it closes or he leaves;
//   - the loop closes: it is gone from the bridge's open loops (api/loops/all, read every CHECK_MS
//     while a timer runs; the stop is put at the time of that read, not later);
//   - he leaves that agent (checked every POLL_MS), or another loop's timer starts (replaced).
// One visit is posted to the bridge (POST api/loops/time, voice/bridge/app/looptimes.py), which
// writes loop-times.jsonl. No message text, ever. A running timer is kept in this device's
// localStorage, so a reload or a killed app still posts what was measured (reason reload).
// OKRbot's to-dos are never timed here (it measures its own); only the agents' loop rows start one.
// Logs (clog): loop-timer-start {agent, id, kind, est, source}, loop-timer-stop {agent, id, reason,
// s, kept}. Node tested (tests/looptimer.test.mjs).

export const POLL_MS = 2000;
export const CHECK_MS = 90000;
export const STORE_KEY = "fv.loopTimer";

// The signal bus: loopfeed.js says when Lightning round takes him to a loop and when he sends, with
// no app.js wiring of its own.
const listeners = new Set();
export function loopSignal(type, detail = {}) {
  for (const fn of listeners) {
    try {
      fn(type, detail);
    } catch {}
  }
}
export function onLoopSignal(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Milliseconds in the segments [[start, end|null], ...], each cut at `until` (an open one ends
 *  at `until`). */
export function activeMs(segs = [], until = Date.now()) {
  let ms = 0;
  for (const [s, e] of segs || []) ms += Math.max(0, Math.min(e ?? until, until) - s);
  return ms;
}

/** The fields of a loop as the timer keeps them, from a list row or a feed item. */
export function loopOf(x = {}) {
  const est = Number(x.estimate_min);
  return {
    agent: String(x.agent || ""),
    machine: String(x.machine || ""),
    loop_id: String(x.id || x.loop_id || ""),
    ref: String(x.ref || ""),
    kind: ["answer", "conversation"].includes(x.loop_kind || x.kind) ? x.loop_kind || x.kind : "",
    estimate_min: Number.isFinite(est) && est > 0 ? Math.round(est) : null,
    title: String(x.title || x.line || "").slice(0, 200),
  };
}

/** Is the loop gone from a fresh read of the open loops (it closed)? Not when the read is pending
 *  or older than the timer, or the loop's Mac did not answer. */
export function closedIn(data, t) {
  if (!data || data.pending || !Array.isArray(data.items) || !t?.ref) return false;
  if ((data.at || 0) * 1000 < t.start) return false;
  if (t.machine && (data.unreachable || []).some((m) => String(m).toLowerCase() === t.machine.toLowerCase())) return false;
  return !data.items.some((it) => it?.ref === t.ref);
}

export function createLoopTimer({
  active = () => "",
  hidden = () => typeof document !== "undefined" && document.hidden,
  clog = () => {},
  fetcher = (...a) => fetch(...a),
  now = () => Date.now(),
  store = typeof localStorage !== "undefined" ? localStorage : null,
  every = (fn, ms) => setInterval(fn, ms),
  cancel = (h) => clearInterval(h),
} = {}) {
  let t = null;
  let poll = null;
  let checking = false;

  const save = () => {
    try {
      if (t) store?.setItem(STORE_KEY, JSON.stringify({ ...t, savedAt: now() }));
      else store?.removeItem(STORE_KEY);
    } catch {}
  };
  const segOpen = () => t?.segs.length && t.segs[t.segs.length - 1][1] == null;
  function pause(at = now()) {
    if (segOpen()) t.segs[t.segs.length - 1][1] = at;
  }
  function resume(at = now()) {
    if (t && !segOpen() && !hidden()) t.segs.push([at, null]);
  }

  function post(rec, reason, end) {
    const active_s = Math.round(activeMs(rec.segs, end) / 1000);
    const body = { agent: rec.agent, machine: rec.machine, loop_id: rec.loop_id, ref: rec.ref, kind: rec.kind, estimate_min: rec.estimate_min, title: rec.title, start: rec.start, end: Math.max(end, rec.start), active_s, reason, source: rec.source };
    clog("loop-timer-stop", { agent: rec.agent, id: rec.loop_id, reason, s: active_s, source: rec.source });
    return Promise.resolve()
      .then(() => fetcher("api/loops/time", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }))
      .then((r) => r && r.ok === false && clog("loop-timer-unsaved", { agent: rec.agent, id: rec.loop_id, status: r.status }))
      .catch((err) => clog("loop-timer-unsaved", { agent: rec.agent, id: rec.loop_id, err: String(err?.message || err).slice(0, 120) }));
  }

  function stop(reason, at = now()) {
    if (!t) return null;
    const rec = t;
    const end = Math.min(at, now());
    pause(end);
    t = null;
    if (poll != null) cancel(poll);
    poll = null;
    save();
    return post(rec, reason, end);
  }

  async function check() {
    if (!t || checking) return;
    checking = true;
    const mine = t;
    mine.checkedAt = now();
    try {
      const r = await fetcher("api/loops/all", { cache: "no-store" });
      const data = r?.ok ? await r.json() : null;
      if (t === mine && closedIn(data, mine)) stop("closed", Math.max(mine.start, (data.at || 0) * 1000));
    } catch {}
    checking = false;
  }

  function tick() {
    if (!t) return;
    if (active() !== t.sid) return void stop("left");
    if (hidden()) pause();
    else resume();
    save();
    if (now() - (t.checkedAt || t.start) >= CHECK_MS) void check();
  }

  /** Start timing loop x (a list row or feed item) on session sid. source: list | round. */
  function open(x, sid, source = "list") {
    const l = loopOf(x);
    if (!sid || !l.agent || !/^L-\d+$/.test(l.loop_id)) return false;
    if (t && t.sid === sid && t.ref === l.ref) return false; // already timing it
    if (t) stop("replaced");
    t = { ...l, sid, source: source === "round" ? "round" : "list", start: now(), segs: [], checkedAt: now() };
    resume(t.start);
    save();
    poll = every(tick, POLL_MS);
    clog("loop-timer-start", { agent: l.agent, id: l.loop_id, kind: l.kind || undefined, est: l.estimate_min ?? undefined, source: t.source, sid: sid.slice(0, 8) });
    return true;
  }

  function onSignal(type, d = {}) {
    if (type === "arrive") open(d.loop || d, d.sid, "round");
    else if (type === "sent" && t && d.sid === t.sid && t.kind !== "conversation") stop("answered");
  }
  const off = onLoopSignal(onSignal);

  function onVisibility() {
    if (!t) return;
    if (hidden()) pause();
    else resume();
    save();
  }
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);

  /** A timer left by a reload or a killed app: posted with what was measured up to its last save. */
  function recover() {
    let rec = null;
    try {
      rec = JSON.parse(store?.getItem(STORE_KEY) || "null");
    } catch {}
    if (!rec || t || !Array.isArray(rec.segs) || !rec.start) return null;
    try {
      store?.removeItem(STORE_KEY);
    } catch {}
    const end = Math.max(rec.start, Number(rec.savedAt) || rec.start);
    return post(rec, "reload", end);
  }

  return { open, stop, tick, check, recover, onSignal, onVisibility, state: () => t, off };
}
