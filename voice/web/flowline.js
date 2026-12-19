// flowline.js: Flow's line across any reload or app restart (Dec 17, 2026), pure (app.js wires it,
// node tested in tests/flowline_1217.test.mjs).
//
// The line itself (who is waiting and since
// when) is rebuilt from the bridge on every load, but the page's own part of it lived only in memory:
// whom he skipped (sent to the bottom), whom he visited, his back trail, the stop he was with and the
// cycle guard. An update reload carried them in sessionStorage (updategap.js resumeRecord); any other
// load (a crash, the phone app restarted, a reload older than 5 minutes) started them empty, so an
// agent he had skipped came back to the top. Now they are also kept in localStorage every few seconds
// and on page hide, and a load with no update record takes them back if they are fresh.

export const KEY = "fleetvoice.flowLine";
/** Older than this, the line he left is not the line he comes back to: start clean. */
export const LINE_MAX_AGE_MS = 30 * 60 * 1000;

/** What is kept of state.rapid. */
export function lineRecord(r, now = Date.now()) {
  if (!r) return null;
  return {
    t: now,
    visit: r.visit && r.visit.sid ? { ...r.visit } : null,
    trail: [...(r.trail || [])], visited: [...(r.visited || [])], skipped: [...(r.skipped || [])], cycle: [...(r.cycle || [])],
  };
}

/** What comes back on a load with no update record: the shape of updategap.js restorePlan's rapid
 *  (firstActionDone false: a fresh open still waits for his first action before moving him), or null
 *  when there is nothing, it is too old, Flow and the round are off, or nothing is in it. The stop
 *  only when the page reopened on it. raw: the stored JSON string. */
export function lineRestore(raw, { now = Date.now(), activeId = null, rapidOn = false, maxAgeMs = LINE_MAX_AGE_MS } = {}) {
  if (!rapidOn || !raw) return null;
  let s = null;
  try {
    s = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  if (!s || !(s.t > 0) || now - s.t > maxAgeMs || now < s.t - 60000) return null;
  const arr = (x) => (Array.isArray(x) ? x : []);
  const out = {
    firstActionDone: false,
    visit: s.visit && s.visit.sid === activeId ? s.visit : null,
    trail: arr(s.trail), visited: arr(s.visited), skipped: arr(s.skipped).filter((x) => x?.sid), cycle: arr(s.cycle),
  };
  return out.visit || out.trail.length || out.visited.length || out.skipped.length || out.cycle.length ? out : null;
}
