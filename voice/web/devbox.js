// devbox.js: Settings' one "Developer" box. Tuning, internal and test settings and tools live in one closed section at the
// bottom of Settings. Nothing is deleted: every control keeps its id, its key and its behavior;
// only where it sits changes. Sections other modules add to the card later (the Bluetooth lab,
// Flic keys, Lock screen talk, ...) are moved into the box as they appear, and the box stays the
// card's last section whatever is appended after it.

/** Sections that belong in the Developer box, by id (static ones are already in it in index.html). */
export const DEV_IDS = [
  "lockTalkSection", // Lock screen talk button (test) (locktalk.js)
  "flicSection", // Flic keys, addresses, Shortcuts driving URLs (remotebutton.js)
  "bleLabSection", // Bluetooth lab (blelab.js, buttonlab.js)
  "linkSection", // Connect without Tailscale (test) (link.js)
  "sttKeepSection", // Keep the last 20 clips (phonestt.js)
  "actionButtonDevSection", // Action button timing (actionbutton.js)
];

/** One pass: dev sections that are direct children of card go into box; box ends up last.
 *  Pure apart from the DOM it is given (node tested with a tiny fake). */
export function tidy(card, box, ids = DEV_IDS) {
  if (!card || !box) return;
  for (const el of [...card.children]) if (el !== box && el.id && ids.includes(el.id)) box.appendChild(el);
  if (card.lastElementChild !== box) card.appendChild(box);
}

/** Watch the card and keep it tidy. Returns the observer (or null without MutationObserver). */
export function mountDevBox(card, box, ids = DEV_IDS) {
  tidy(card, box, ids);
  if (typeof MutationObserver === "undefined" || !card) return null;
  const mo = new MutationObserver(() => tidy(card, box, ids));
  mo.observe(card, { childList: true });
  return mo;
}
