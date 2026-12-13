// loopdismiss.js: "No longer relevant" for a loop, and the open loops list's swipes (F-051, Dec 6).
//
// The owner, Dec 6, about 10:30 PM, in Lightning round, TideOS asked about the iPad he had already handed
// to someone else that day: [the owner's words, omitted] Offered a "no
// longer relevant" answer at any loop stop: [the owner's words, omitted] About 10:45 PM: [the owner's words, omitted]
//
//
// 
//
// The words are here, once: the control's label, the voice phrases (whole utterance only, so a longer
// answer that merely contains them goes as a normal answer), the message the agent gets, the held
// label of the list. A dismissal is the bridge's (POST api/loops/dismiss: out of the round and the
// list at once on every device, the agent told through the same path his answers take); only the
// agent edits its own OPEN_LOOPS.md. Swipe left on a list row: the same dismissal. Swipe right:
// Later (behind LATER_SWIPE): a small picker of times (laterpick.js), then out
// of his round until that time, and the agent is asked to set the Deferred until line itself.
//
// Pure, except swipeRow and dismissedSection, which build DOM from a document they are given.

import { whenLabel } from "./laterpick.js";

/** The control at a loop stop and on a list row, and the word in the agent's message. */
export const DISMISS_LABEL = "No longer relevant";
/** NEW wording: the right swipe's action (he confirmed the swipe at about 10:50 PM: "swiping right,
 *  pushing it into the future"); the time comes from the Later picker (laterpick.js). */
export const LATER_LABEL = "Later";
/** Swipe right (and its button) is Later; false switches both off (only the left swipe stays). */
export const LATER_SWIPE = true;
/** NEW wording: the undo in the list's "No longer relevant" section. */
export const BRING_BACK_LABEL = "Bring back";

const PRE = String.raw`(?:(?:it'?s|it is|that'?s|that is|this is)\s+)?`;
const PHRASES = [
  new RegExp(`^${PRE}no longer relevant$`),
  new RegExp(`^${PRE}not relevant any ?more$`),
  /^(?:please )?drop it(?: please)?$/,
  /^that'?s done$|^that is done$/,
  new RegExp(`^${PRE}already handled$`),
];

/** His whole utterance is one of the dismissal phrases (no other words). */
export function isDismissWords(text) {
  const t = String(text || "").toLowerCase().replace(/[‘’]/g, "'").replace(/[.!?,;:"]+/g, " ").replace(/\s+/g, " ").trim();
  return Boolean(t) && PHRASES.some((r) => r.test(t));
}

/** "10:31 PM" for a time in ms (local). */
export function clock(ms) {
  const d = new Date(ms);
  const h = d.getHours();
  return `${h % 12 || 12}:${String(d.getMinutes()).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** The message to the agent (fleet/loopfeed.py dismiss_text writes the same words). */
export function dismissText(id, name = "the owner", at = Date.now()) {
  return `[loop ${id}] ${DISMISS_LABEL} (${name}, ${clock(at)}). Close this loop, or correct who it waits on. ` +
    `Then recheck every other loop of yours that waits on ${name}: close what is done, delegated or answered, and put a Deferred until date on what is parked.`;
}

/** The message to the agent for Later (until: the time he picked, ms): it sets its own Deferred until
 *  line with that date (loop_defer); the bridge keeps the loop out of his round until that time. */
export function laterText(id, name = "the owner", at = Date.now(), until = at) {
  const day = ymd(new Date(until));
  return `[loop ${id}] ${LATER_LABEL} (${name}, ${clock(at)}): until ${whenLabel(new Date(until), new Date(at))}. Put this loop aside: call loop_defer for it ` +
    `with until ${day} and the reason "${name} said later", so your OPEN_LOOPS.md has its Deferred until line. It stays out of his round until then.`;
}

/** The list's label for a loop the freshness gate holds (the bridge's held {reason, ...}). */
export function heldLabel(r) {
  const h = r?.held;
  if (!h?.reason) return "";
  const who = r.heldAgent || r.agent || "its agent";
  const why = h.reason === "parked" ? "parked without a date"
    : h.reason === "covered" ? `${h.covered_by?.id || "a newer loop"} is newer, same subject`
    : `nothing dated in ${h.fresh_days || 3} days`;
  return `held: waiting for ${who} to confirm (${why})`;
}

/** What the bridge needs for a dismissal or a Later, from a feed item or a list row. */
export function bodyOf(item, { how = "press", sid = "", text = "", deliver = true, until = 0 } = {}) {
  return { ref: String(item?.ref || ""), sig: String(item?.sig || ""), id: String(item?.id || ""), agent: String(item?.agent || item?.heldAgent || ""), machine: String(item?.machine || ""),
    sid: String(sid || item?.sid || ""), how, line: String(item?.line || item?.title || "").slice(0, 300), text, deliver, ...(until ? { until: Math.round(until / 1000) } : {}) };
}

/** POST it (action "dismiss" or "later"). Never throws; logs on failure. */
export async function post(fetcher, action, body, clog = () => {}) {
  try {
    const r = await fetcher(action === "later" ? "api/loops/later" : "api/loops/dismiss", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d?.ok) clog(`loop-${action}-unsaved`, { ref: body.ref, status: r.status, err: String(d?.error || "").slice(0, 120) });
    return d;
  } catch (err) {
    clog(`loop-${action}-unsaved`, { ref: body.ref, err: String(err?.message || err).slice(0, 120) });
    return null;
  }
}

// ---------- the swipe (pure): direction locked after LOCK_PX; a short swipe reveals, a long one commits ----------
export const SWIPE = { lockPx: 10, revealPx: 56, commitPx: 150, commitFrac: 0.45 };

export function swipeStart(x, y) {
  return { x0: x, y0: y, dx: 0, dir: null };
}
/** dir: null until the finger has moved lockPx, then "h" or "v" for the rest of the gesture. right:
 *  whether a right swipe exists (LATER_SWIPE); without it dx never goes above 0. */
export function swipeMove(s, x, y, { right = LATER_SWIPE } = {}) {
  const ddx = x - s.x0, ddy = y - s.y0;
  let dir = s.dir;
  if (!dir && Math.hypot(ddx, ddy) >= SWIPE.lockPx) dir = Math.abs(ddx) > Math.abs(ddy) ? "h" : "v";
  const dx = dir === "h" ? (right ? ddx : Math.min(0, ddx)) : 0;
  return { ...s, dir, dx };
}
/** The outcome at release: dismiss or later (committed), reveal-left / reveal-right (the button
 *  shown), or none (back in place; a vertical scroll or a tap). width: the row's width. */
export function swipeEnd(s, width = 0, { right = LATER_SWIPE } = {}) {
  if (s?.dir !== "h") return "none";
  const commit = width > 0 ? Math.min(SWIPE.commitPx, width * SWIPE.commitFrac) : SWIPE.commitPx;
  const a = Math.abs(s.dx);
  if (s.dx < 0) return a >= commit ? "dismiss" : a >= SWIPE.revealPx ? "reveal-left" : "none";
  if (s.dx > 0 && right) return a >= commit ? "later" : a >= SWIPE.revealPx ? "reveal-right" : "none";
  return "none";
}

/** The list row wrapped so it slides: under it, red "No longer relevant" on the right (revealed by a
 *  left swipe) and "Later" on the left (a right swipe). Both are real buttons, reachable by keyboard
 *  (focus reveals them). A tap still picks the row; a swipe never does. A full left swipe commits
 *  onDismiss(how); a full right swipe calls onLater(how, reset) (the picker; reset puts the row back
 *  when it is cancelled). log(outcome, dir). */
export function swipeRow(doc, row, { onDismiss, onLater = null, log = () => {} } = {}) {
  const right = LATER_SWIPE && typeof onLater === "function";
  const wrap = doc.createElement("div");
  wrap.className = "loops-swipe";
  Object.assign(wrap.style, { position: "relative", overflow: "hidden", touchAction: "pan-y" });
  const under = doc.createElement("div");
  Object.assign(under.style, { position: "absolute", inset: "0", display: "flex", justifyContent: "space-between", alignItems: "stretch" });
  const btn = (label, bg, fn) => {
    const b = doc.createElement("button");
    b.type = "button";
    b.textContent = label;
    Object.assign(b.style, { background: bg, color: "#fff", border: "0", padding: "0 14px", font: "inherit", fontSize: "14px" });
    b.addEventListener("click", (e) => (e.stopPropagation(), fn("button")));
    b.addEventListener("focus", () => slide(label === DISMISS_LABEL ? -SWIPE.commitPx : SWIPE.commitPx));
    return b;
  };
  // Later opens the picker; its cancel (a tap outside) puts the row back (reset).
  const later = right ? btn(LATER_LABEL, "#4a6fa5", (how) => onLater(how, () => slide(0))) : doc.createElement("span");
  const dismiss = btn(DISMISS_LABEL, "#c62828", (how) => onDismiss(how));
  under.append(later, dismiss);
  Object.assign(row.style, { position: "relative", transition: "transform 0.18s ease", background: "var(--panel, #fff)" });
  wrap.append(under, row);
  const slide = (px) => (row.style.transform = px ? `translateX(${px}px)` : "");
  let s = null, swiped = false;
  const at = (e) => [e.clientX ?? 0, e.clientY ?? 0];
  row.addEventListener("pointerdown", (e) => {
    if (e.button > 0) return;
    s = swipeStart(...at(e));
    row.style.transition = "none";
  });
  row.addEventListener("pointermove", (e) => {
    if (!s) return;
    s = swipeMove(s, ...at(e), { right });
    if (s.dir === "v") return void (s = null, slide(0), (row.style.transition = "transform 0.18s ease"));
    if (s.dir === "h") {
      slide(s.dx);
      try { row.setPointerCapture?.(e.pointerId); } catch {}
    }
  });
  const end = (e, cancelled = false) => {
    if (!s) return;
    const out = cancelled ? "none" : swipeEnd(s, row.getBoundingClientRect?.().width || 0, { right });
    const dir = s.dx < 0 ? "left" : s.dx > 0 ? "right" : null;
    if (s.dir === "h") swiped = true;
    s = null;
    row.style.transition = "transform 0.18s ease";
    if (out === "reveal-left") slide(-(dismiss.offsetWidth || 150));
    else if (out === "reveal-right") slide(later.offsetWidth || 90);
    else if (out === "dismiss") (slide(-(row.offsetWidth || 400)), onDismiss("swipe"));
    else if (out === "later") (slide(later.offsetWidth || 90), onLater("swipe", () => slide(0)));
    else slide(0);
    if (dir) log(out, dir);
  };
  row.addEventListener("pointerup", (e) => end(e));
  row.addEventListener("pointercancel", (e) => end(e, true));
  // A swipe is never a pick: the click that follows it is stopped before the row's own handler.
  row.addEventListener("click", (e) => {
    if (!swiped) return;
    swiped = false;
    e.stopImmediatePropagation();
    e.preventDefault();
  }, true);
  return wrap;
}

/** The list's "No longer relevant" section: each dismissed loop with Bring back (the undo). */
export function dismissedSection(doc, rows = [], { onBack = () => {} } = {}) {
  if (!rows?.length) return null;
  const sec = doc.createElement("div");
  sec.className = "ctl-group loops-section loops-dismissed";
  const h = doc.createElement("div");
  h.className = "ctl-label";
  h.textContent = `${DISMISS_LABEL} · ${rows.length}`;
  sec.append(h);
  const list = doc.createElement("div");
  list.className = "ctl-list loops-list";
  for (const r of rows) {
    const row = doc.createElement("div");
    row.className = "ctl-item loops-row off";
    const text = doc.createElement("div");
    text.className = "ctl-item-text";
    text.textContent = [r.agent, r.id, r.line].filter(Boolean).join(" · ");
    const b = doc.createElement("button");
    b.type = "button";
    b.className = "ctl-btn";
    b.textContent = BRING_BACK_LABEL;
    b.addEventListener("click", () => onBack(r));
    row.append(text, b);
    list.append(row);
  }
  sec.append(list);
  return sec;
}
