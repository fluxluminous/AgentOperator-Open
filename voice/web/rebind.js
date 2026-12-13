// rebind.js: pure helpers for [the owner's words, omitted] (the operator pane ran
// /clear and the bridge rebound the relay to the successor). Tested in tests/rebind.test.mjs.

export const REBOUND_MESSAGE = "This agent restarted; reconnecting";

/** The quiet line when an agent's session id changed under us, naming the agent. */
export function reboundMessage(name) {
  return name ? `${name} restarted; reconnecting` : REBOUND_MESSAGE;
}
export const REBOUND_FRESH_MS = 30000;

/** True for the raw texts a dead (replaced) session id produces. */
export function looksReplaced(text) {
  return /not attachable|protected path|no longer running|refresh the roster/i.test(String(text || ""));
}

/** A 409 from send/attach that is really "that session id was replaced". */
export function isReplacedError(err) {
  return Boolean(err) && err.status === 409 && looksReplaced(`${err.message || ""} ${err.detail || ""}`);
}

/** Follow old -> new through the rebound map (cycle safe). */
export function resolveSid(map, sid) {
  let n = 0;
  while (map && map[sid] && n++ < 10) sid = map[sid];
  return sid;
}

/** Text for an error line. Friendly while a rebound for this session is fresh (or the
 * server said "replaced"), otherwise the raw text unchanged. */
export function friendlyError(raw, { rebound = {}, sid = null, now = Date.now() } = {}) {
  const text = String(raw || "");
  if (!looksReplaced(text) && !/replaced/i.test(text)) return text;
  const hit = Object.values(rebound).some((r) => now - r.at < REBOUND_FRESH_MS && (sid == null || r.old === sid || r.nw === sid));
  return hit || /replaced/i.test(text) ? REBOUND_MESSAGE : text;
}

/** Move per-session settings from one sid to another. `store` is {get(k,d), set(k,v)}.
 * Never overwrites what the new sid already has. */
export function migrateSidKeys(store, old, nw) {
  if (!old || !nw || old === nw) return;
  for (const k of ["read", "readAll"]) {
    const v = store.get(`${k}.${old}`, null);
    if (v !== null && store.get(`${k}.${nw}`, null) === null) store.set(`${k}.${nw}`, v);
  }
  for (const k of ["sessionHeld", "scrollBy", "drafts"]) {
    const m = store.get(k, null);
    if (m && typeof m === "object" && old in m) {
      if (!(nw in m)) m[nw] = m[old];
      delete m[old];
      store.set(k, m);
    }
  }
}
