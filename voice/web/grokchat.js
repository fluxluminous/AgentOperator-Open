// grokchat.js (V-181): the Grok Bot chat, read only, on the Grokbot stop (bridge app/grokchat.py,
// GET api/grok/chat). His turns and Grok's, newest at the bottom, in the conversation he reads
// for every agent. Every string here is outside text from Grok: drawn as plain text only, never
// spoken, never sent to an agent, never counted as an unread reply (its bubbles are not .msg).
// Read once when he opens the stop, then on a modest interval only while a Grok call is open.
// Pure parts are node tested (tests/grokchat.test.mjs).

import { GROK_NAME } from "./grokvoice.js";

export const EVERY_LIVE_MS = 4000; // his phone's call to Grok is live
export const EVERY_OPEN_MS = 10000; // Grok Bot has a call open on the Mac (no live line from this phone)

/** Whether this session is the stop that shows the Grok Bot chat (grokEnabled, named Grokbot). */
export function isGrokChatStop(s, get) {
  if (!s || get("grokEnabled", false) !== true) return false;
  return GROK_NAME.test(String(s.name || s.title || "").trim());
}

/** The chat's address from the page's own address. */
export function grokChatUrl(href) {
  return new URL("api/grok/chat", href).toString();
}

/** How long until the next read: 0 for none (no call open, or the page not in front). */
export function nextReadMs({ live = false, open = false, visible = true } = {}) {
  if (!visible) return 0;
  if (live) return EVERY_LIVE_MS;
  if (open) return EVERY_OPEN_MS;
  return 0;
}

/** What to draw: items not on screen yet (add) and items on screen whose words changed (change).
 * shown: Map of key to the words drawn. Items without a key, words or time are skipped. */
export function planChat(shown, items) {
  const add = [];
  const change = [];
  for (const it of Array.isArray(items) ? items : []) {
    if (!it || typeof it.k !== "string" || !it.k || typeof it.text !== "string" || !it.text || !Number.isFinite(it.at)) continue;
    if (!shown.has(it.k)) add.push(it);
    else if (shown.get(it.k) !== it.text) change.push(it);
  }
  return { add, change };
}

/** The label above a bubble. */
export function whoOf(it) {
  const w = String(it?.who || "").trim();
  return w ? w.slice(0, 60) : it?.side === "him" ? "You" : "Grok";
}
