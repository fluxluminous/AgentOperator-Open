// turnsplit.js: a reply that is still running when the user sends a message goes on BELOW that message.
//
// The page draws one bubble per turn. A turn that keeps writing after the user's message was
// added (a message sent while the turn ran showed its reply ABOVE the sent message)
// used to keep growing the old bubble above that message, so the conversation read out of
// order and one bubble became a stack of replies. Now the text that comes after the message
// starts a new bubble of the same turn (same data-turn-id) under it. The bridge's turn_end
// carries the whole turn's text; the newest bubble shows only the part after what the earlier
// bubbles already hold. Speech is by sentence index and turn id, so nothing is spoken twice.
// Pure (no page globals), so node tests run it.

/** True if one of the owner's messages sits after el in the conversation. */
export function userAfter(el) {
  for (let n = el?.nextElementSibling; n; n = n.nextElementSibling) {
    if (n.classList?.contains("msg") && n.classList.contains("user")) return true;
  }
  return false;
}

/** The part of a turn's full text that its newest bubble shows: what follows `shown` (the text
 *  already in its earlier bubbles), without the blank lines between blocks. The whole text when
 *  it does not start with `shown` (never drop words). */
export function restAfter(shown, full) {
  const text = String(full ?? "");
  if (!shown || !text.startsWith(shown)) return text;
  return text.slice(shown.length).replace(/^\s+/, "");
}

/** Where a bubble is cut when the owner's message comes while it is being written: just after its last
 *  whole sentence (or paragraph). The words after the cut, a sentence still being written, go on
 *  in the new bubble below the owner's message, so no sentence is split across their message: a split
 *  sentence is in neither bubble whole, so it could not be highlighted (nor followed) while it
 *  was spoken (autoscroll.check). 0: not one whole sentence yet (the bubble moves
 *  below the owner's message whole). */
export function sealCut(text) {
  const t = String(text ?? "");
  let cut = 0;
  const re = /[.!?\u2026]["'\u201d\u2019)\]*_`]*(?=\s|$)|\n[ \t]*\n/g;
  for (let m; (m = re.exec(t)); ) cut = m.index + m[0].length;
  return cut;
}

/** A delta's text for a bubble that is new and continues a turn: no leading blank lines. */
export function continuationText(bubbleText, delta, continued) {
  return continued && !String(bubbleText || "").trim() ? String(delta || "").replace(/^\s+/, "") : String(delta || "");
}
