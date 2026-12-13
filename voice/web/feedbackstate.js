// feedbackstate.js: the state record a feedback note carries (Dec 12, 2026; step 1 of
// .agent/handoff/feedback-in-every-app-design-2026-12-12.md). the owner, Dec 12: he wants apps built so
// "the agents know what is basically happening at any given moment internally, such that ideally
// they could recreate a representation of what's actually going on on the screen." His yes to the
// design ("That sounds perfect."): the state record is the main evidence, a screenshot (step 2,
// not here) the backup.
//
// One JSON object, built the moment he holds the agent's name (before the box draws), sent with
// the note as `state` (feedback.js payload), saved by the bridge beside the note
// (config/feedback/<fid>/state.json, bridge fbstate.py) and named to the agent in one line:
//   screen   which agent, open sheets and dialogs, body classes, focus, scroll, viewport
//   view     what is visible as references: each transcript item {kind, ref, len}, never its text;
//            the app's own chrome labels (status pill, mic label) are kept
//   round    the Lightning round as ids and names
//   voice    speaking / paused / last spoken, with the turn ref and position, never the words
//   doing    his last presses (control ids, never text)
//   errors   the last errors from the app's own log
//   versions page build, native shell build, device kind
//   log      the app's own log of the last 90 s
// The bridge adds settings that differ from their defaults and its own version.
//
// Privacy (scrub): no tokens, keys, passwords, device tokens, coordinates, emails, phone numbers
// or message text. Keys that carry secrets or places are dropped; keys that carry words become
// "[text N chars]"; any string that looks like a secret, an email, a phone number or a pair of
// coordinates is replaced; long free text becomes "[text N chars]". The bridge runs the same
// filter again before it stores anything. Capped at MAX_BYTES; whatever fails, build() returns
// null or a smaller record and never throws, so the note itself is never held up.
// Pure apart from pressRecorder, which takes the document it listens on (node tested:
// tests/feedbackstate.test.mjs).

export const VERSION = 1;
export const MAX_BYTES = 16_000; // the bridge keeps at most fbstate.MAX_BYTES (24 KB)
export const MAX_ITEMS = 16;
export const MAX_PRESSES = 10;
export const MAX_ERRORS = 5;
export const MAX_LOG = 40;
export const LOG_WINDOW_MS = 90_000;
export const MAX_STR = 160; // longer strings are free text: "[text N chars]"
export const MAX_WORDS_IN_STR = 12;

// Keys whose value is never kept (secrets and places): dropped with the key.
export const SECRET_KEY_RE = /(token|secret|passw|pwd|passcode|api.?key|apikey|private.?key|auth|cookie|session.?key|credential|bearer|^otp$|pin.?code|pairing.?code|signature|^lat$|^lng$|^lon$|latitude|longitude|coord|geo|gps|location|^address$)/i;
// Keys whose value is words (his or anyone's): kept only as their length.
export const TEXT_KEY_RE = /^(text|words|body|content|message|msg|reply|typed|value|transcript|preview|snippet|quote|said|heard|caption|draft|note|summary|question|answer|title|subject|line|utterance|speech|phrase|prompt)$/i;

const PATTERNS = [
  [/eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{4,}/g, "[jwt]"],
  [/\bBearer\s+[\w.~+/=-]{8,}/gi, "[secret]"],
  [/\b(sk|pk|rk)-[\w-]{10,}/g, "[secret]"],
  [/\b(ghp|gho|ghs|ghu|github_pat|xox[abprs]|AKIA|ASIA|AIza)[\w-]{10,}/g, "[secret]"],
  [/\b[A-Fa-f0-9]{32,}\b/g, "[secret]"],
  [/\b(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Z])(?=[A-Za-z0-9+/_-]*[a-z])[A-Za-z0-9+/_-]{32,}={0,2}/g, "[secret]"],
  [/([?&#](?:[\w.-]*(?:token|key|secret|sig|auth|code|pass)[\w.-]*)=)[^&#\s]+/gi, "$1[secret]"],
  [/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]"],
  [/-?\d{1,3}\.\d{3,}\s*,\s*-?\d{1,3}\.\d{3,}/g, "[place]"],
  [/(?<![\w.:-])\+?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}(?![\w.:-])/g, "[phone]"],
];

/** A string with every secret-, email-, phone- and place-looking part replaced; free text as its length. */
export function scrubString(s, { maxStr = MAX_STR, maxWords = MAX_WORDS_IN_STR } = {}) {
  let v = String(s);
  for (const [re, to] of PATTERNS) v = v.replace(re, to);
  if (v.length > maxStr || v.trim().split(/\s+/).length > maxWords) return `[text ${String(s).length} chars]`;
  return v;
}

/** The record with nothing private left in it (the same rules as the bridge's fbstate.scrub). */
export function scrub(x, depth = 0) {
  if (depth > 8) return null;
  if (x == null || typeof x === "boolean") return x;
  if (typeof x === "number") return Number.isFinite(x) ? x : null;
  if (typeof x === "string") return scrubString(x);
  if (Array.isArray(x)) return x.slice(-60).map((v) => scrub(v, depth + 1));
  if (typeof x === "object") {
    const out = {};
    for (const [k, v] of Object.entries(x).slice(0, 60)) {
      const key = String(k).slice(0, 40);
      if (SECRET_KEY_RE.test(key)) continue;
      if (TEXT_KEY_RE.test(key)) {
        if (typeof v === "string") out[key] = v ? `[text ${v.length} chars]` : "";
        else if (v != null && typeof v !== "boolean" && typeof v !== "number") out[key] = "[text]";
        else out[key] = v;
        continue;
      }
      out[key] = scrub(v, depth + 1);
    }
    return out;
  }
  return null;
}

/** A transcript element as a reference: {kind, ref, len}, never its words. */
export function refOf(n, kindOf = () => "item") {
  const d = n?.dataset || {};
  const ref = d.turnId || d.key || d.loopQ || d.mid || d.id || n?.id || null;
  const len = String(n?.textContent || "").replace(/\s+/g, " ").trim().length;
  let kind = "item";
  try {
    kind = kindOf({ className: typeof n?.className === "string" ? n.className : "", loopQ: d.loopQ != null, fastAck: d.fastAck != null, id: n?.id || "" });
  } catch {}
  const flags = [];
  for (const f of ["bg", "quiet", "pending", "live"]) if (d[f] != null || (typeof n?.className === "string" && n.className.split(/\s+/).includes(f))) flags.push(f);
  return { kind, ...(ref ? { ref: String(ref).slice(0, 64) } : {}), len, ...(flags.length ? { flags } : {}) };
}

/** The last visible items, oldest first, as references. */
export function itemRefs(nodes = [], kindOf, max = MAX_ITEMS) {
  const out = [];
  for (const n of [...nodes].reverse()) {
    if (out.length >= max) break;
    if (n?.hidden) continue;
    out.push(refOf(n, kindOf));
  }
  return out.reverse();
}

/** What a press hit: the nearest control's id (or its data-action, or its tag), never its text. */
export function controlOf(el) {
  let n = el;
  for (let i = 0; n && i < 8; i++, n = n.parentElement) {
    if (n.id) return `#${n.id}`.slice(0, 60);
    const d = n.dataset || {};
    const a = d.action || d.pick || d.btn || d.slot || d.kind;
    if (a) return `${String(n.tagName || "").toLowerCase()}[${String(a).slice(0, 40)}]`;
  }
  return el?.tagName ? String(el.tagName).toLowerCase() : "?";
}

/** Keeps his last presses (time and control, never words) from doc's clicks. -> {list(), stop()} */
const CAPTURE = { capture: true }; // an options object: node's EventTarget ignores a bare true on remove
export function pressRecorder(doc, { max = MAX_PRESSES, now = () => Date.now() } = {}) {
  const ring = [];
  const on = (e) => {
    try {
      ring.push({ t: now(), on: controlOf(e.target), how: e.type === "contextmenu" ? "right-click" : e.pointerType || "click" });
      if (ring.length > max) ring.splice(0, ring.length - max);
    } catch {}
  };
  doc?.addEventListener?.("click", on, CAPTURE);
  doc?.addEventListener?.("contextmenu", on, CAPTURE);
  return {
    list: () => ring.slice(),
    stop: () => (doc?.removeEventListener?.("click", on, CAPTURE), doc?.removeEventListener?.("contextmenu", on, CAPTURE)),
  };
}

/** The last errors in the app's own log (events whose name says error or fail). */
export function errorsOf(ring = [], max = MAX_ERRORS) {
  return ring.filter((e) => e && /error|fail|refused|dead|timeout/i.test(String(e.ev || ""))).slice(-max).map((e) => ({ ...e }));
}

/** The app's own log of the window before `now`, newest MAX_LOG, as objects. */
export function logOf(ring = [], now = Date.now(), { windowMs = LOG_WINDOW_MS, max = MAX_LOG } = {}) {
  return ring.filter((e) => e && Number(e.t) >= now - windowMs && Number(e.t) <= now).slice(-max).map((e) => ({ ...e }));
}

/** Bytes of the record as JSON. */
export function size(o) {
  try {
    return new TextEncoder().encode(JSON.stringify(o)).length;
  } catch {
    return Infinity;
  }
}

/** Cut to maxBytes: the log first (oldest first), then items, then presses; marks what was cut. */
export function cap(rec, maxBytes = MAX_BYTES) {
  if (size(rec) <= maxBytes) return rec;
  const r = { ...rec, cut: [] };
  const trim = (path, get, set) => {
    let a = get();
    while (Array.isArray(a) && a.length && size(r) > maxBytes) {
      a = a.slice(1);
      set(a);
    }
    r.cut.push(path);
  };
  if (Array.isArray(r.log)) trim("log", () => r.log, (a) => (r.log = a));
  if (size(r) > maxBytes && r.view && Array.isArray(r.view.items)) {
    r.view = { ...r.view };
    trim("view.items", () => r.view.items, (a) => (r.view.items = a));
  }
  if (size(r) > maxBytes && Array.isArray(r.doing)) trim("doing", () => r.doing, (a) => (r.doing = a));
  if (size(r) > maxBytes) return { v: VERSION, at: rec.at, cut: ["all"], bytes: size(rec) };
  return r;
}

/** The record: every part built on its own (one failing leaves a note of it, not a hole in the
 * note), scrubbed and capped. parts: {name: () => value}. Never throws; null only when nothing works. */
export function build(parts = {}, { at = Date.now(), maxBytes = MAX_BYTES } = {}) {
  try {
    const rec = { v: VERSION, at };
    const failed = [];
    for (const [k, f] of Object.entries(parts)) {
      try {
        const v = typeof f === "function" ? f() : f;
        if (v !== undefined) rec[k] = v;
      } catch (e) {
        failed.push(k);
      }
    }
    if (failed.length) rec.failed = failed;
    return cap(scrub(rec), maxBytes);
  } catch {
    return null;
  }
}
