// outbox.js: what the owner said must survive a dropped link or a reload. Each utterance
// (its audio, then its transcript) is kept in IndexedDB until the bridge has it.
// Keyed by utterance id; the bridge drops a repeat of the same id.

const DB = "fleetvoice-outbox";
const STORE = "items";

function open() {
  return new Promise((ok, bad) => {
    let req;
    try {
      req = indexedDB.open(DB, 1);
    } catch (e) {
      return bad(e);
    }
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "id" });
    req.onsuccess = () => ok(req.result);
    req.onerror = () => bad(req.error);
  });
}

const TX_TIMEOUT_MS = 8000;

async function tx(mode, fn) {
  const db = await open();
  return new Promise((ok, bad) => {
    let done = false;
    const end = (f, v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        db.close();
      } catch {}
      f(v);
    };
    // A transaction iOS aborts (the app going to the background) fires only "abort": without
    // this the promise never settled and the failure was never seen.
    const timer = setTimeout(() => end(bad, new Error("outbox transaction timed out")), TX_TIMEOUT_MS);
    let t, out;
    try {
      t = db.transaction(STORE, mode);
      out = fn(t.objectStore(STORE));
    } catch (e) {
      return end(bad, e);
    }
    t.oncomplete = () => end(ok, out?.result ?? out);
    t.onerror = () => end(bad, t.error || new Error("outbox transaction failed"));
    t.onabort = () => end(bad, t.error || new Error("outbox transaction aborted"));
  });
}

// A DELETE THAT NEVER LANDED (2026-11-11): a message sent while the page was hidden behind the
// lock screen stayed in the store (the delete failed without a word), and 18 minutes later a
// reload showed and "sent" it again as his newest message. So: writes run one after another
// (a put can never land after the delete that follows it), and a delete is first noted in
// localStorage (synchronous, survives a reload). all() never returns a noted id and tries the
// delete again, so what was sent is never replayed, whatever IndexedDB did.
const GONE_KEY = "fleetvoice.outboxGone";
function goneRead() {
  try {
    const m = JSON.parse(localStorage.getItem(GONE_KEY) || "{}");
    return m && typeof m === "object" ? m : {};
  } catch {
    return {};
  }
}
function goneWrite(m) {
  try {
    if (Object.keys(m).length) localStorage.setItem(GONE_KEY, JSON.stringify(m));
    else localStorage.removeItem(GONE_KEY);
  } catch {}
}
function goneSet(id, on) {
  const m = goneRead();
  if (on) m[id] = Date.now();
  else if (!(id in m)) return;
  else delete m[id];
  goneWrite(m);
}

// WORDS NEVER WAIT ON INDEXEDDB (2026-11-12): iOS aborts IndexedDB writes of a page in the
// background (client.log: outbox-error put "aborted", hidden, 12:39 and 13:28). A message
// written then, with the recording it replaced deleted (the delete is noted synchronously), was
// gone after a reload. So every record that carries words (a message, a transcript, the phone's
// words, a cut message's words) is also written synchronously to localStorage, without its
// audio, before IndexedDB is asked; all() returns it when IndexedDB does not have it, and a put
// IndexedDB refused is tried again when the page is visible. Audio not yet transcribed still
// depends on IndexedDB (too big for localStorage), and is tried again the same way.
const WORDS_KEY = "fleetvoice.outboxWords";
const WORDS_MAX = 300;
const hasWords = (it) =>
  Boolean(it && it.id != null && ((it.msg && typeof it.text === "string") || it.text || it.phoneText || (it.cut && (it.words || it.prefix))));
function wordsRead() {
  try {
    const m = JSON.parse(localStorage.getItem(WORDS_KEY) || "{}");
    return m && typeof m === "object" ? m : {};
  } catch {
    return {};
  }
}
function wordsWrite(m) {
  try {
    const ids = Object.keys(m);
    if (ids.length > WORDS_MAX) for (const id of ids.sort((a, b) => (m[a].created || 0) - (m[b].created || 0)).slice(0, ids.length - WORDS_MAX)) delete m[id];
    if (Object.keys(m).length) localStorage.setItem(WORDS_KEY, JSON.stringify(m));
    else localStorage.removeItem(WORDS_KEY);
  } catch {}
}
/** The record without its audio (or any other Blob): what localStorage can keep. */
function wordsOnly(it) {
  const out = {};
  for (const [k, v] of Object.entries(it)) if (!(typeof Blob !== "undefined" && v instanceof Blob)) out[k] = v;
  return out;
}
function wordsSet(it) {
  const m = wordsRead();
  if (hasWords(it)) m[it.id] = wordsOnly(it);
  else if (it?.id != null && it.id in m) delete m[it.id]; // a later record without words: IndexedDB has the newest
  else return;
  wordsWrite(m);
}
function wordsDel(id) {
  const m = wordsRead();
  if (!(id in m)) return;
  delete m[id];
  wordsWrite(m);
}

let chain = Promise.resolve();
const serial = (fn) => {
  const p = chain.then(fn, fn);
  chain = p.catch(() => {});
  return p;
};
const failed = (op, err) => {
  try {
    outbox.onError?.(op, err);
  } catch {}
};
const unsaved = new Map(); // id -> the newest record IndexedDB refused (tried again when visible)

export const outbox = {
  /** (op, err): a write that failed (telemetry; the page sets it). */
  onError: null,
  /** item: {id, sid, wav?: Blob, text?: string, created} */
  put(item) {
    if (item?.id != null) {
      goneSet(item.id, false); // kept again on purpose
      wordsSet(item); // before anything can go wrong: the words are on the phone now
      unsaved.delete(item.id);
    }
    return serial(() => tx("readwrite", (s) => s.put(item))).catch((e) => {
      if (item?.id != null && !(item.id in goneRead())) unsaved.set(item.id, item);
      failed("put", e);
    });
  },
  del(id) {
    goneSet(id, true);
    wordsDel(id);
    unsaved.delete(id);
    return serial(() => tx("readwrite", (s) => s.delete(id)))
      .then(() => goneSet(id, false))
      .catch((e) => failed("del", e));
  },
  /** Writes IndexedDB refused (the page was in the background): again now. */
  retry() {
    const items = [...unsaved.values()];
    return Promise.all(items.map((it) => (unsaved.get(it.id) === it ? outbox.put(it) : null)));
  },
  async all() {
    try {
      await chain; // after every write asked for so far
      if (unsaved.size) await outbox.retry();
      let rows = [];
      try {
        const db = await open();
        rows = await new Promise((ok) => {
          const r = db.transaction(STORE).objectStore(STORE).getAll();
          r.onsuccess = () => ok(r.result || []);
          r.onerror = () => ok([]);
        });
        try {
          db.close();
        } catch {}
      } catch {} // no IndexedDB at all: the words kept in localStorage still come back
      const gone = goneRead();
      const ids = new Set(rows.map((r) => r.id));
      const stale = Object.keys(gone).filter((id) => !ids.has(id)); // nothing left to delete
      if (stale.length) {
        const m = goneRead();
        for (const id of stale) delete m[id];
        goneWrite(m);
      }
      for (const id of Object.keys(gone)) if (ids.has(id)) outbox.del(id); // the delete that did not land: again
      // The words kept synchronously: newer than (or missing from) what IndexedDB has.
      const words = wordsRead();
      rows = rows.map((r) => (r.id in words ? { ...r, ...words[r.id] } : r));
      for (const [id, w] of Object.entries(words)) if (!ids.has(id) && !(id in gone)) rows.push(w);
      return rows.filter((r) => !(r.id in gone)).sort((a, b) => (a.created || 0) - (b.created || 0));
    } catch {
      return [];
    }
  },
};
if (typeof document !== "undefined" && document.addEventListener) {
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && unsaved.size && outbox.retry());
}

/** A network failure (offline, link dropped, bridge restarting), as opposed to a refusal. */
export function isNetworkError(err) {
  return err?.status === undefined || [502, 503, 504].includes(err?.status);
}
