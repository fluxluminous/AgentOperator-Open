// devbox.js: Settings' one "Developer" box (the owner, 2026-11-19: [the owner's words, omitted]
// ). Tuning, internal and test settings and tools live in one closed section at the
// bottom of Settings. Nothing is deleted: every control keeps its id, its key and its behavior;
// only where it sits changes. Sections other modules add to the card later (the Bluetooth lab,
// Flic keys, Lock screen talk, ...) are moved into the box as they appear, and the box stays the
// card's last section whatever is appended after it.

/** Sections that belong in the Developer box, by id: since 2026-12-12 only the lab and the
 *  connection tests (the owner, on Developer mode becoming a plain Advanced fold anyone can open,
 *  with only the Bluetooth lab and the connection tests still needing Developer mode: "that was a
 *  yes to all of that"). The other tuning sections sit in Advanced, outside the box
 *  (settingsfold.js ADVANCED_IDS). */
export const DEV_IDS = [
  "bleLabSection", // Bluetooth lab (blelab.js, buttonlab.js)
  "linkSection", // Connect without Tailscale (test) (link.js)
];

/** The "Developer mode" checkbox (devmode.js): kept just above the box, so the box (shown only
 *  in Developer mode) opens right under it at the end of Settings. */
export const TAIL_ID = "devModeSection";

/** One pass: dev sections that are direct children of card go into box; box ends up last, with
 *  the Developer mode row (TAIL_ID) just above it. Pure apart from the DOM it is given (node
 *  tested with a tiny fake). */
export function tidy(card, box, ids = DEV_IDS) {
  if (!card || !box) return;
  for (const el of [...card.children]) if (el !== box && el.id && ids.includes(el.id)) box.appendChild(el);
  const kids = [...card.children];
  const tail = kids.find((el) => el.id === TAIL_ID) || null;
  if (tail && kids[kids.length - 2] !== tail) card.appendChild(tail);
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
