// typedjoin.js: typed text and a queued picture join a dictation (V-057, the owner 2026-12-05 and
// 2026-12-06 1:12 AM: "if you already have text in the message that you have manually typed out,
// and then start dictating that it will append it").
//
// A hold on the talk button (finger, Bluetooth button, the app's own recording) claims what the
// text field holds: the typed words move up into the red dictation bubble and the field empties,
// the dictated words are appended after them, and the release sends the whole of it as ONE
// message with the queued picture or file. Drag down puts all of it back in the field; swipe up
// (cancel), a tap, an error or a talk that sends nothing puts the typed words back untouched.
// Hands-free and a "Hey" message join the field's words at their send (no claim, same rule).
//
// Nothing he typed is ever lost: while a claim is live the session's stored draft still holds the
// typed words (a reload brings them back), and they leave the draft only when the joined message
// is written to the outbox. (Pure; node tested: tests/typedjoin.test.mjs.)
//
// With part of the typed words selected (or the caret placed inside them) when the talk began, the
// dictated words replace that selection or go in at the caret instead of after them (V-163,
// talkinsert.js); the claim carries the selection.
import { spliceWords } from "./talkinsert.js";

/** The typed words and the dictated ones as one message: one space between them (a line break if
 *  he ended his typing with one). Each part once: the claim is taken by exactly one send. */
export function joinTyped(typed, dictated) {
  const t = String(typed ?? "").replace(/^\s+/, "");
  const d = String(dictated ?? "").trim();
  const tt = t.replace(/\s+$/, "");
  if (!tt) return d;
  if (!d) return tt;
  const sep = /\n\s*$/.test(t) ? "\n" : " ";
  return tt + sep + d;
}

/** A recording kept while the Mac was out of reach carries the words its talk claimed from the
 *  field (V-057 follow-up, 2026-12-06): on replay they lead the dictated words, as a send at the
 *  time would have. Pure. {text: what is sent ("" when nothing is), back: typed words to put back
 *  in the field because nothing was sent (a wake, a command, silence, a refusal)}. */
export function replayJoin(typed, dictated, sel = null) {
  const d = String(dictated ?? "").trim();
  const t = String(typed ?? "");
  if (!d) return { text: "", back: t.trim() ? t : "" };
  return { text: sel ? spliceWords(t, sel, d).text : joinTyped(t, d), back: "" }; // sel: the selection his talk replaces (talkinsert.js)
}

/** The draft to keep while words are claimed: the claimed words first, then anything typed since
 *  (raw, as typed: this is the field's text, not a message). */
export function stackDraft(claimed, later) {
  const a = String(claimed ?? "");
  const b = String(later ?? "");
  if (!a.trim()) return b;
  if (!b.trim()) return a;
  return /\s$/.test(a) || /^\s/.test(b) ? a + b : `${a} ${b}`;
}

/** A stored draft after its claimed words went out in a joined message: what is left of it (words
 *  typed since stay; a draft that no longer starts with them is left whole: never lose words). */
export function draftAfterJoin(stored, typed) {
  const s = String(stored ?? "");
  const t = String(typed ?? "").trim();
  if (!t) return s;
  const lead = s.replace(/^\s+/, "");
  if (!lead.startsWith(t)) return s;
  return lead.slice(t.length).replace(/^\s+/, "");
}

/** Worth a claim: typed words, or a picture or file waiting in the tray. */
export function claimable({ text = "", files = 0 } = {}) {
  return Boolean(String(text || "").trim() || files > 0);
}

/** What the end of a hold does with the claimed words. gesture: null (released: sent), "quiet"
 *  (sideways: sent, reply not spoken), "text" (dragged down), "cancel" / "cancelled" (swiped up,
 *  or taken back), "tap" (it was only a tap), error: the mic failed.
 *  "join": they wait for the send and go with it; "field": all of it (typed plus dictated so far)
 *  into the text field; "back": the typed words back in the field untouched. */
export function claimFate(gesture, { error = false } = {}) {
  if (error) return "back";
  if (gesture === "text") return "field";
  if (gesture === "cancel" || gesture === "cancelled" || gesture === "tap") return "back";
  return "join";
}

/**
 * Whether a voice send joins the typed words, and from where. Called after the words were found
 * to be a message (not a command, a wake or noise).
 *   dest: the session the message goes to; activeId: the one on screen; from: the one on screen
 *   when the talk began (null: not a dictation of his, e.g. a Send on a "Not sent" line);
 *   claimSid: the session of a live claim (null: none); aside: a quiet or brief message to an
 *   agent he is not on; field / files: the on-screen field's text and tray count.
 * Returns "claim" (the claimed words, wherever he is now), "field" (the field's words and tray,
 * the session on screen) or null (sent alone, as before).
 */
export function joinVia({ voice = true, dest = null, activeId = null, from = null, claimSid = null, aside = false, field = "", files = 0 } = {}) {
  if (!voice || !dest) return null;
  if (claimSid && claimSid === dest) return "claim"; // the talk that claimed them, wherever he is now
  if (aside || !from || from !== dest || dest !== activeId) return null;
  return claimable({ text: field, files }) ? "field" : null;
}
