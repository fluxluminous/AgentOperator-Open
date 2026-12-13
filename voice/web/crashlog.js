// crashlog.js: crash and freeze telemetry that survives a WebKit process kill.
// Every client-log event is also kept in a small localStorage ring (last 40 events, the
// last beat time, the last lifecycle events). A page that unloads normally marks the ring
// clean (pagehide). If the next boot finds an unclean ring, the page died without a
// pagehide (WebKit killed the web process, or the app was killed while suspended) and
// "crash-report-prev" goes out with the last 20 events and the timestamp gap.
//
// Also: window.onerror and unhandledrejection ("js-error", "unhandled-rejection"), a
// main-thread watchdog ("longtask" when a tick is over 2 s late, "freeze-recovered" on
// return from a gap over 10 s), performance.memory every 60 s ("memory"), "app-lifecycle"
// events (state: visible, hidden, pageshow, pagehide; awayMs on visible), and
// wsClosedExtra() for the "ws-closed" event (code, reason, wasClean, last 3 events).
//
// Who restarted the app (2026-12-06, voice/scripts/restarts.py). The owner: [the owner's words, omitted]
//
// . The ring also keeps, beat by beat, the page's visibility and link state and a small
// summary of what it was doing (st: mic, playback, a hold, sends not yet landed, thinking, the
// last error, a stuck mic label, a prompt card, lightning round, the session, an update waiting,
// and the reason of the last deliberate reload, his or the app's). Every boot then sends
// "boot-cause" with that state of the previous run: was it visible, how long since it was last
// alive, did it end cleanly (a reload) or die, and who asked for the reload. Ids, states and
// times only, never text.

export const KEY = "fleetvoice.crashbuf";
export const BEAT_MS = 1000;
export const LONGTASK_MS = 2000;
export const FREEZE_MS = 10000;
export const MEMORY_MS = 60000;
export const BUF_MAX = 40;
export const REPORT_EVENTS = 20;

const SKIP_BUFFER = new Set(["native-capture-stats", "memory"]); // noisy, no crash value
export const RELOAD_INTENT_MS = 10 * 60 * 1000; // a reload reason older than this is not the reload's

/** The reason a reload was asked for, from the event that asks for it: [by, why] or null.
 * by: "him" (his press), "update" (a new version), "app" (the app's own recovery). */
export function reloadIntent(ev, data = {}) {
  switch (ev) {
    case "update-gap": return ["update", "update"];
    case "reload-now-waiting": return data.why === "button" ? ["him", "update-now"] : ["update", `reload-now:${data.why || "?"}`];
    case "ws-dead-reload": return ["app", `dead-link:${data.why || "?"}`];
    case "audio-resume-reload": return ["app", "audio-resume"];
    case "mic-engine-reload": return data.auto ? ["app", "mic-engine"] : ["him", "mic-retry"];
    default: return null;
  }
}

/** One event folded into the run's state summary (st). Mutates and returns st. */
export function track(st, ev, data = {}, t = Date.now()) {
  const s = st || {};
  switch (ev) {
    case "state":
      if (["micState", "playback", "voiceMode"].includes(data.name)) {
        s[data.name] = String(data.to ?? "").slice(0, 20);
        s[`${data.name}At`] = t;
      }
      break;
    case "ws-open": case "outage-end": case "catch-up":
      if (s.link !== "open") (s.link = "open"), (s.linkAt = t);
      break;
    case "ws-closed": case "outage-start":
      if (s.link !== "down") (s.link = "down"), (s.linkAt = t);
      break;
    case "send": s.sends = (s.sends || 0) + 1; s.sendAt = t; break;
    case "delivery":
      s.sends = Math.max(0, (s.sends || 0) - 1);
      if (data.outcome === "delivered") s.sentOkAt = t;
      break;
    case "thinking-start": s.thinkingAt = t; break;
    case "thinking-stop": s.thinkingAt = null; break;
    case "hold-release": s.holdAt = null; break;
    case "ui-error": s.err = String(data.where || "?").slice(0, 20); s.errAt = t; break;
    case "mic-label-long": s.micStuckAt = t; break;
    case "mic-outage-start": s.micOutAt = t; break;
    case "mic-outage": s.micOutAt = null; break;
    case "update-waiting-for-gap": case "reload-now-waiting": s.update = true; break;
    case "notice-added": if (data.kind === "prompt" && data.needs) s.promptAt = t; break;
    case "rapid-entered": s.rapid = true; break;
    case "rapid-left": s.rapid = false; break;
    case "action":
      if (data.name === "mic-hold-start") s.holdAt = t;
      else if (data.name === "session-switch") s.sid = String(data.to || "").slice(0, 8);
      break;
    default: break;
  }
  const r = reloadIntent(ev, data);
  if (r) (s.reloadBy = r[0]), (s.reloadWhy = r[1]), (s.reloadAt = t);
  return s;
}

/** The "boot-cause" fields: the previous run as its ring left it (prev: the stored ring, or null). */
export function bootCause(prev, t, { version = null, navType = null, visible = null } = {}) {
  if (!prev || typeof prev !== "object") return { first: true, version, navType, visible };
  const s = prev.st || {};
  const ago = (x) => (typeof x === "number" ? Math.max(0, t - x) : null);
  const reloadAgo = ago(s.reloadAt);
  const clean = Boolean(prev.clean);
  return {
    version, navType, visible, prevVersion: prev.version || null,
    // clean: the previous page said goodbye (pagehide): a reload or a navigation, not a death.
    prevClean: clean,
    prevVisible: prev.vis ? prev.vis === "visible" : prev.hiddenAt == null,
    sinceAliveMs: ago(prev.beat),
    hiddenForMs: prev.hiddenAt != null ? Math.max(0, (prev.beat || t) - prev.hiddenAt) : null,
    link: prev.link || s.link || null, linkForMs: ago(s.linkAt),
    mic: s.micState || null, playback: s.playback || null, voiceMode: s.voiceMode || null,
    speaking: s.playback === "playing" || s.playback === "replay",
    recording: typeof s.holdAt === "number",
    sending: (s.sends || 0) > 0, sinceSendMs: ago(s.sendAt), sinceSentOkMs: ago(s.sentOkAt),
    thinkingForMs: ago(s.thinkingAt),
    err: s.err || null, errAgoMs: ago(s.errAt), micStuckAgoMs: ago(s.micStuckAt), micOutForMs: ago(s.micOutAt),
    promptAgoMs: ago(s.promptAt), rapid: typeof s.rapid === "boolean" ? s.rapid : null, sid: s.sid || null,
    updatePending: Boolean(s.update),
    reloadBy: s.reloadBy || null, reloadWhy: s.reloadWhy || null, reloadAgoMs: reloadAgo,
    // by: who the page thinks ended the previous run. A clean end with a fresh reason is that
    // reason; a death is the shell's or iOS's (the report reads app-prev-exit and the timing).
    by: clean ? (s.reloadBy && reloadAgo != null && reloadAgo <= RELOAD_INTENT_MS ? s.reloadBy : "navigation") : "died",
  };
}

function slim(e) {
  const out = {};
  for (const [k, v] of Object.entries(e)) {
    out[k] = typeof v === "string" ? v.slice(0, 120) : typeof v === "object" && v !== null ? JSON.stringify(v).slice(0, 120) : v;
  }
  return out;
}

export function stackTop(stack, n = 3) {
  return String(stack || "").split("\n").map((l) => l.trim()).filter(Boolean).slice(0, n);
}

/** All state in the returned object; deps injectable for the node tests. */
export function createCrashLog({
  send = () => {},
  storage = globalThis.localStorage,
  win = globalThis.window,
  doc = globalThis.document,
  now = () => Date.now(),
  setIntervalFn = (f, ms) => setInterval(f, ms),
  version = null,
  shellBuild = () => globalThis.window?.fvNative?.shellBuild ?? null,
} = {}) {
  let buf = { events: [], life: [], beat: now(), clean: false, hiddenAt: null, version, st: {} };
  let inEmit = false;
  let dirty = false;
  let lastTick = now();
  let hiddenSince = doc?.visibilityState === "hidden" ? now() : null;

  const read = () => {
    try {
      const raw = storage?.getItem(KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  };
  const write = () => {
    dirty = false;
    try {
      storage?.setItem(KEY, JSON.stringify(buf));
    } catch {}
  };
  const keep = (ev, data) => {
    if (SKIP_BUFFER.has(ev)) return;
    try {
      buf.st = track(buf.st, ev, data, now());
    } catch {}
    const e = slim({ t: now(), ev, ...data });
    buf.events.push(e);
    if (buf.events.length > BUF_MAX) buf.events.splice(0, buf.events.length - BUF_MAX);
    if (ev === "app-lifecycle" || ev === "visibility") {
      buf.life.push(e);
      if (buf.life.length > 6) buf.life.splice(0, buf.life.length - 6);
    }
    dirty = true;
  };
  /** Everything the page logs passes here (app.js clog calls it): buffer only. */
  const note = (ev, data = {}) => {
    if (inEmit) return;
    keep(ev, data);
  };
  /** An event of our own: buffered and sent. */
  const emit = (ev, data = {}) => {
    keep(ev, data);
    inEmit = true;
    try {
      send(ev, data);
    } finally {
      inEmit = false;
    }
  };

  const bootReport = () => {
    const prev = read();
    if (!prev || prev.clean || !Array.isArray(prev.events)) return null;
    const t = now();
    return {
      gapMs: Math.max(0, t - (prev.beat || t)),
      prevVersion: prev.version || null,
      hiddenAtDeath: prev.hiddenAt != null,
      hiddenForMs: prev.hiddenAt != null ? Math.max(0, (prev.beat || t) - prev.hiddenAt) : null,
      lastEventT: prev.events.length ? prev.events[prev.events.length - 1].t : null,
      events: prev.events.slice(-REPORT_EVENTS),
      lifecycle: (prev.life || []).slice(-6),
    };
  };

  const tick = () => {
    const t = now();
    const delay = t - lastTick - BEAT_MS;
    const gap = t - lastTick;
    lastTick = t;
    buf.beat = t;
    buf.hiddenAt = hiddenSince;
    buf.vis = doc?.visibilityState ?? null;
    try {
      buf.link = win?.__fvLink?.() ?? null; // open, connecting, down, none, idle (app.js)
    } catch {}
    const whileHidden = hiddenSince != null || doc?.visibilityState === "hidden";
    if (gap > FREEZE_MS) emit("freeze-recovered", { gapMs: gap, whileHidden });
    else if (delay > LONGTASK_MS && !whileHidden) emit("longtask", { delayMs: delay });
    write(); // the beat time is the point: every tick persists
  };

  const memory = () => {
    const m = win?.performance?.memory;
    if (!m) return;
    const mb = (b) => Math.round(b / 1048576);
    emit("memory", { usedMB: mb(m.usedJSHeapSize), totalMB: mb(m.totalJSHeapSize), limitMB: mb(m.jsHeapSizeLimit) });
  };

  const lifecycle = (state, extra = {}) => {
    emit("app-lifecycle", { state, source: "web", ...extra });
    write();
  };

  const errInfo = (extra) => ({ version, shellBuild: shellBuild?.() ?? null, ...extra });

  function install() {
    const report = bootReport();
    if (report) emit("crash-report-prev", { ...report, version, shellBuild: shellBuild?.() ?? null });
    const perf0 = win?.performance;
    let cause = null;
    try {
      cause = bootCause(read(), now(), { version, navType: perf0?.getEntriesByType?.("navigation")?.[0]?.type ?? null,
        visible: doc?.visibilityState ?? null });
    } catch {}
    buf = { events: [], life: [], beat: now(), clean: false, hiddenAt: hiddenSince, version, st: {}, vis: doc?.visibilityState ?? null };
    write();
    if (cause) emit("boot-cause", { ...cause, shellBuild: shellBuild?.() ?? null });
    win?.addEventListener?.("error", (ev) => {
      emit("js-error", errInfo({ message: String(ev.message || ev.error?.message || "").slice(0, 200), src: String(ev.filename || "").split("/").pop(), line: ev.lineno, stack: stackTop(ev.error?.stack) }));
      write();
    });
    win?.addEventListener?.("unhandledrejection", (ev) => {
      const r = ev.reason;
      emit("unhandled-rejection", errInfo({ message: String(r?.message || r || "").slice(0, 200), stack: stackTop(r?.stack) }));
      write();
    });
    doc?.addEventListener?.("visibilitychange", () => {
      const state = doc.visibilityState === "hidden" ? "hidden" : "visible";
      if (state === "hidden") {
        hiddenSince = now();
        lifecycle("hidden");
      } else {
        const awayMs = hiddenSince != null ? now() - hiddenSince : null;
        hiddenSince = null;
        lifecycle("visible", { awayMs });
      }
    });
    win?.addEventListener?.("pageshow", (ev) => lifecycle("pageshow", { persisted: !!ev.persisted }));
    win?.addEventListener?.("pagehide", (ev) => {
      // persisted = into the back/forward cache (page may be discarded later): not clean.
      buf.clean = !ev.persisted;
      lifecycle("pagehide", { persisted: !!ev.persisted });
    });
    setIntervalFn(tick, BEAT_MS);
    setIntervalFn(memory, MEMORY_MS);
    // nav: when the page load began (startup times in the daily report); navType: navigate or reload.
    const perf = win?.performance;
    lifecycle("boot", { persisted: false, visible: doc?.visibilityState ?? null,
      nav: perf?.timeOrigin ? Math.round(perf.timeOrigin) : null,
      navType: perf?.getEntriesByType?.("navigation")?.[0]?.type ?? null });
  }

  /** Extra fields for the "ws-closed" event: code, reason, wasClean, last 3 events before it. */
  const wsClosedExtra = (info) => ({
    code: info?.code ?? null,
    reason: String(info?.reason ?? "").slice(0, 80),
    wasClean: info?.wasClean ?? null,
    prev: buf.events.slice(-3).map((e) => `${e.ev}@${e.t % 100000}`),
  });

  return { install, note, emit, tick, memory, wsClosedExtra, bootReport, _buf: () => buf };
}

let instance = null;
export function installCrashLog(opts) {
  if (instance) return instance;
  instance = createCrashLog(opts);
  try {
    instance.install();
  } catch {}
  return instance;
}
export const crashNote = (ev, data) => instance?.note(ev, data);
export const wsClosedExtra = (info) => (instance ? instance.wsClosedExtra(info) : { code: info?.code ?? null, reason: String(info?.reason ?? ""), wasClean: info?.wasClean ?? null });
