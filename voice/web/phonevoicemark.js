// phonevoicemark.js: the small mark under a reply the phone could not say (2026-12-17).
//
// In the iPhone app no
// clip comes from the Mac any more (phonetts.js), so a sentence the phone cannot make (its voice
// still loading, a failure, the 12 s cap) is not silently skipped: the reply stays on screen as
// text with a plain mark ("Voice is loading" or "Couldn't speak this") and a Retry that says it
// again on the phone. One mark per bubble; it goes when the bubble plays again.

import { voiceMarkText } from "./phonetts.js";

/** Mark el (a reply bubble) for a clip the phone could not make. retry(el): say it again.
 *  No bubble (an app line, a name): fallback(text) instead. Returns the mark or null. */
export function markPhoneVoice(el, why, { retry = () => {}, fallback = () => {} } = {}) {
  const text = voiceMarkText(why);
  if (!el || typeof el.querySelector !== "function") {
    fallback(text);
    return null;
  }
  let mark = el.querySelector(":scope > .voice-mark");
  if (!mark) {
    mark = el.ownerDocument.createElement("div");
    mark.className = "voice-mark";
    mark.setAttribute("role", "status");
    const label = el.ownerDocument.createElement("span");
    label.className = "voice-mark-text";
    const btn = el.ownerDocument.createElement("button");
    btn.type = "button";
    btn.className = "voice-mark-retry";
    btn.textContent = "Retry";
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      mark.remove();
      retry(el);
    });
    mark.append(label, " ", btn);
    el.appendChild(mark);
  }
  // "Couldn't speak this" wins over "Voice is loading" within one reply.
  if (mark.dataset.why !== "failed") {
    mark.dataset.why = why === "loading" ? "loading" : "failed";
    mark.querySelector(".voice-mark-text").textContent = text;
  }
  return mark;
}

/** The bubble plays again: its mark goes. */
export function clearPhoneVoiceMark(el) {
  el?.querySelector?.(":scope > .voice-mark")?.remove();
}
