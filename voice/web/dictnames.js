// dictnames.js: the fleet's names list for the phone's transcriber (Dec 8, 2026).
//
// The owner, Dec 8: [the owner's words, omitted]
// . The bridge serves the list
// (GET api/dictation-names, bridge/app/dictnames.py); phonestt.js gives it to the transcriber
// after the wake targets and its usual words, so it never displaces them.
//
// No work at app start: the list comes from the last copy kept on the phone, and the first time
// the transcriber asks for it (and every 30 minutes after) it is fetched in the background,
// never awaited. A failed fetch keeps the old copy and is tried again after 5 minutes.
import { api } from "./api.js";

const KEY = "fleetvoice.dictNames";
export const REFRESH_MS = 30 * 60 * 1000;
export const RETRY_MS = 5 * 60 * 1000;
export const MAX_NAMES = 100;

function clean(list) {
  return (Array.isArray(list) ? list : []).filter((x) => typeof x === "string" && x.trim()).slice(0, MAX_NAMES);
}

/** The list with its cache and background refresh. fetchNames: () => Promise<{names}>. */
export function createDictNames({ fetchNames, storage = null, now = () => Date.now(), log = () => {} } = {}) {
  let names = null;
  let at = 0;
  let tried = -Infinity;
  let inFlight = false;

  function load() {
    if (names) return;
    try {
      const c = JSON.parse(storage?.getItem(KEY) || "null");
      names = clean(c?.names);
      at = Number(c?.at) || 0;
    } catch {
      names = [];
    }
  }

  async function refresh() {
    if (inFlight) return;
    inFlight = true;
    tried = now();
    try {
      const r = await fetchNames();
      if (!Array.isArray(r?.names)) throw new Error("no names in the answer");
      names = clean(r.names);
      at = now();
      try {
        storage?.setItem(KEY, JSON.stringify({ at, names }));
      } catch {}
      log("dict-names", { count: names.length }); // the count only, never the names
    } catch (err) {
      log("dict-names-failed", { err: String(err?.message || err).slice(0, 80) });
    } finally {
      inFlight = false;
    }
  }

  /** The names now (never waits); starts a background fetch when the copy is old. */
  function list() {
    try {
      load();
      const t = now();
      if (!inFlight && (!at || t - at >= REFRESH_MS) && t - tried >= RETRY_MS) refresh(); // no copy yet, or an old one
      return names;
    } catch {
      return [];
    }
  }

  return { list, refresh };
}

let shared = null;

/** For initPhoneStt's extra: the names list, fetched only when the transcriber first asks. */
export function dictNames() {
  if (!shared) {
    let storage = null;
    try {
      storage = globalThis.localStorage || null;
    } catch {}
    shared = createDictNames({ fetchNames: () => api.dictationNames(), storage });
  }
  return shared.list();
}
