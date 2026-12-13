// loopbubble.js: a loop's question, shown where he is looking when the app says it (the owner, Dec 6,
// about 3:49 PM: [the owner's words, omitted]
// ). The log (client.log, 15:49:00): Lightning round
// moved him to CoinBot for kind "loop" (rapid-moved), loop-arrival coinbot@redmac/L-69 source
// question, pile-summary "no pile", rapid-question how text kind loop: the loop's prepared Question
// line from its OPEN_LOOPS.md, said in CoinBot's voice, which is not a message of the session, so
// no bubble had it. His rule for the quick first line applies (Dec 6, 2:40 AM: "it's annoying that
// you don't actually see the text for the fast spoken text that should be in the transcript").
//
// The one mechanism for both rounds (Lightning round's loop arrival, and the round for one agent's
// loop items): when the question is said, the session's transcript shows it at once as its own
// bubble at the bottom, on the agent's side, in the quieter reply look already in the page (the
// quick line's: dashed), with the loop's id and title as its small header (the existing .src-tag)
// and the Open loops list's own small metadata (its due date and how long it has been open, in that
// list's format). It is an ordinary reply bubble otherwise: its play button reads the question
// again, the reading highlight follows it while it is said, and its text is selectable.
//
// It is a local display item only: never sent to the agent, never in the session's history, never
// unread, unheard or counted (app.js silentEl), never part of the agent's reply (turnGroup), never in
// a pile's summary (the bridge builds piles from the transcript, which never holds it). It has no
// turn, so the forward-only gate judges its speech as it judged the round's line before (an app
// line, not a reply). His answer goes as today ("[loop L-n] ..." to the agent; his bubble keeps his
// words) and lands under it. His next or skip on it leaves it with a small "skipped" on its header.
// Kept for this page's life (a history redraw or a switch back puts it back where its time is);
// not kept across a page reload: a loop still current then is said again by its round, which shows
// it again.
//
// Pure here (tests/loopbubble.test.mjs): app.js gives make (a bubble from text, header, time),
// place (back into the transcript by its time), marked (a state drawn on it) and the log.

import { isFastAck } from "./fastack.js";
import { dueLabel, ageLabel } from "./loopslist.js";

/** NEW wording, awaiting his yes: the mark on a loop question he passed with next or skip. */
export const SKIPPED_MARK = "skipped";
/** Bubbles kept per session (oldest dropped). */
export const KEEP_MAX = 20;

/** data-loop-q: the loop question's bubble (its value: the loop id). */
export const isLoopLine = (el) => Boolean(el?.dataset?.loopQ);
/** A line the app said that is shown but is not the agent's (the quick line, a loop question). */
export const isLocalLine = (el) => isFastAck(el) || isLoopLine(el);

/** The bubble's small header: the loop id, its title (left out when the question already starts
 *  with it), then the Open loops list's due date and age labels: "L-69 · Set up quarterly
 *  estimated tax payments · due Dec 12 · 4d". */
export function loopHeader(item = {}, line = "", now = Date.now()) {
  const id = String(item?.id || "").trim();
  const title = String(item?.title || "").trim();
  const dup = title && String(line || "").trim().toLowerCase().startsWith(title.toLowerCase());
  return [id, dup ? "" : title, dueLabel(item, now), ageLabel(item, now)].filter(Boolean).join(" · ");
}

/** data-loop-q of a round line that is not a loop's (a verdict, an ask, a failed send): shown the
 *  same way, but no loop id, no header and no "No longer relevant" (the owner, Dec 7, 7:22 PM, below). */
export const ROUND_LINE = "line";
export const isRoundLine = (el) => el?.dataset?.loopQ === ROUND_LINE;

// The owner, Dec 7, 2026, about 7:22 PM: [the owner's words, omitted]
// The log (client.log,
// 19:20:37): Lightning round moved him to CoinBot for kind "verdict"; arrival-plan said "nothing new"
// (its 7:11 PM [quiet] reply was the collapsed "Background: 1 update" row), so the round said its own
// line: the fleet's verdict "The owner must decide whether a second person flew on June 8, 2025." It was
// logged speak-without-highlight (kind line, el none, play-unbound): only a loop's question had a
// bubble. Every line the round says for a stop is now shown the same way as a loop's question.
/** The bubble a round's own line gets when it is said, or null: a loop has its own (show with its
 *  feed item); any other stop's line (verdict, ask, failed) a plain one, keyed by its words so the same
 *  line said again is one bubble. */
export function roundLineItem(c = {}, text = "") {
  const t = String(text || "").trim();
  if (!t || c?.kind === "loop") return null;
  return { ref: `${c?.kind || "line"}:${t}`, id: "", kind: c?.kind || "line" };
}

// The owner, Dec 7, 2026, about 9:34 PM (the third report that night of speech with no text): [the owner's words, omitted]
//
// The app's own lines with words of
// their own were said in the system voice with nothing to light, by design until now: the blocked
// line ("X is blocked and needs you."), the operator's attention line ("X would like to talk
// about ..."), the list round's lines. Each is now shown the way a round's line is, in the session
// on screen, before it is said.
/** The system lines with words of their own that are shown as they are said. */
export const SHOWN_SYSTEM_LINES = Object.freeze(["blocked", "attention", "listround"]);
/** May a system line of kind, about the agent(s) `about` (a session id, a list of them, or null for
 *  a line about no one agent), be shown in the conversation on screen (activeId)? A blocked line is
 *  about its agent: shown only in that agent's own chat (the owner, Dec 12, 2026, 2:32 AM: [the owner's words, omitted]
 : FitBot's held-message line, shown in The
 *  Surveyor's chat under the app's name with a play button). The other kinds keep their place. */
export function lineShownHere(kind, about, activeId) {
  if (kind !== "blocked" || about == null) return true;
  const ids = (Array.isArray(about) ? about : [about]).filter(Boolean);
  return !ids.length || (Boolean(activeId) && ids.includes(activeId));
}
/** The meta a system line of kind (SHOWN_SYSTEM_LINES) carries when said now in sid (the session on
 *  screen): its round-line bubble is made first (show: the round lines' store show), so the words are
 *  on screen before the audio, and the clip lights it. lineSid: whose transcript holds the bubble
 *  (the line itself may be said for another session, the attention line in the operator's voice).
 *  sysLine: still said if the bubble was lost (clipbind.js isNeeded), as these lines always were. */
export function systemLineMeta(sid, kind, text, show) {
  const t = String(text || "").trim();
  const item = SHOWN_SYSTEM_LINES.includes(kind) ? roundLineItem({ kind }, t) : null;
  if (!sid || !item || typeof show !== "function") return {};
  const el = show(sid, item, t, { round: kind });
  return el ? { lineEl: el, roundLine: kind, lineSid: sid, sysLine: true } : {};
}

/** The mark on a loop question he dismissed ("No longer relevant", loopdismiss.js; lower case here). */
export const DISMISSED_MARK = "no longer relevant";
/** The header with a state mark: "... · skipped", "... · no longer relevant". */
export const markedHeader = (header, state) => (state === "skipped" ? `${header} · ${SKIPPED_MARK}` : state === "dismissed" ? `${header} · ${DISMISSED_MARK}` : header);

/** What came after a loop question's bubble in the transcript (Dec 7, loop answer tagging): a reply
 *  of the agent's (an assistant bubble that is not one of the app's own lines, not a quiet background
 *  reply and not an [ack]), and a message of his (skip: his bubble for the message being sent now). */
const isMsg = (n, role) => Boolean(n?.classList?.contains?.("msg") && n.classList.contains(role));
export function repliedAfter(el) {
  for (let n = el?.nextElementSibling; n; n = n.nextElementSibling)
    if (isMsg(n, "assistant") && !isLocalLine(n) && n.dataset?.bg !== "1" && n.dataset?.ack !== "1" && n.dataset?.replyKind !== "ack") return true;
  return false;
}
export function hisAfter(el, skip = () => false) {
  for (let n = el?.nextElementSibling; n; n = n.nextElementSibling) if (isMsg(n, "user") && !skip(n)) return true;
  return false;
}

export function createLoopBubbles({ make, place = () => {}, marked = () => {}, log = () => {}, now = () => Date.now(), max = KEEP_MAX } = {}) {
  const by = new Map(); // sid -> [{ref, id, el, state: asked | answered | skipped, at, header}]

  /** The question of loop item (a feed item: ref, id, title, due, since) said now in sid: its bubble. */
  function show(sid, item, line, { round = "lightning" } = {}) {
    const text = String(line || "").trim();
    if (!sid || !text || typeof make !== "function") return null;
    const ref = String(item?.ref || item?.id || "");
    const at = now();
    const list = by.get(sid) || [];
    // The same loop asked again while still open (a resumed round): one bubble, the new one.
    const again = list.filter((e) => e.ref === ref && e.state === "asked");
    for (const e of again) e.el?.remove?.();
    const keep = list.filter((e) => !again.includes(e));
    const header = item?.id ? loopHeader(item, text, at) : ""; // a round line that is not a loop's: no header
    const el = make({ text, header, at, id: String(item?.id || ""), ref });
    if (!el) return null;
    keep.push({ ref, id: String(item?.id || ""), el, state: "asked", at, header, text });
    while (keep.length > max) keep.shift();
    by.set(sid, keep);
    log("loop-question-shown", { sid: String(sid).slice(0, 8), loop: String(item?.id || "") || null, ref: ref || null, round, again: again.length || undefined });
    return el;
  }

  /** His answer (answered) or his next or skip (skipped) on the loop ref in sid. */
  function mark(sid, ref, state) {
    const e = (by.get(sid) || []).filter((x) => x.ref === String(ref || "")).pop();
    if (!e || e.state !== "asked") return false;
    e.state = state;
    if (state === "skipped" || state === "dismissed") marked(e.el, state, markedHeader(e.header, state));
    log("loop-question-state", { sid: String(sid).slice(0, 8), loop: e.id || null, state });
    return true;
  }

  /** The transcript of sid was drawn again (a history load, a switch back): its bubbles back in place. */
  function redraw(sid) {
    let n = 0;
    for (const e of by.get(sid) || []) if (e.el && e.el.isConnected === false) (place(e.el), n++);
    return n;
  }

  /** The loop question still waiting for him in sid, or null. */
  const current = (sid) => (by.get(sid) || []).filter((e) => e.state === "asked").pop() || null;

  return { show, mark, redraw, current, state: by };
}
