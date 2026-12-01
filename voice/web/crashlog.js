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

export const KEY = "fleetvoice.crashbuf";
export const BEAT_MS = 1000;
export const LONGTASK_MS = 2000;
export const FREEZE_MS = 10000;
export const MEMORY_MS = 60000;
export const BUF_MAX = 40;
export const REPORT_EVENTS = 20;

const SKIP_BUFFER = new Set(["native-capture-stats", "memory"]); // noisy, no crash value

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
  let buf = { events: [], life: [], beat: now(), clean: false, hiddenAt: null, version };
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
    buf = { events: [], life: [], beat: now(), clean: false, hiddenAt: hiddenSince, version };
    write();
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
    lifecycle("boot", { persisted: false, visible: doc?.visibilityState ?? null });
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
