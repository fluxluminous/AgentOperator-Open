// settingsfold.js: Settings in a few closed sections (the owner, 2026-12-12: [the owner's words, omitted]
//
// ).
//
// Pure regrouping. Every control keeps its id, its setting key, its handlers, its label and its
// value; only where it sits changes. index.html holds the static rows inside one
// <details class="settings-fold"> per section. Sections other modules add to the card later
// (Transcription, Voice, the iPhone app update, the Action button, Bluetooth buttons, Connect a
// button, and the Developer box ones from devbox.js DEV_IDS) are moved into their section here as
// they appear, without touching those modules.
//
// Each section is closed by default, opens with one tap, and remembers open or closed on this
// device (localStorage, not synced). A closed section still says when something inside needs
// him (an update ready, a Mac update that failed, location needing a setting, not paired, the
// Bluetooth lab or Lock screen asking), so nothing important hides behind a fold. reveal(id)
// opens the sections around a control first, for anything that scrolls to a setting.

import { DEV_IDS } from "./devbox.js";

export const STORE_KEY = "fleetvoice.settingsOpen"; // not in settings.js SYNCED: this device only
export const FOLD_CLASS = "settings-fold";
export const DEV_BOX = "devSection";

/** Advanced, open to anyone (the owner, 2026-12-12): its sections in order, the Developer mode
 *  switch and the Developer box (Bluetooth lab, connection tests: devbox.js DEV_IDS) last. */
export const ADVANCED_IDS = ["reviewSection", "testSessionsSection", "lockTalkSection", "flicSection", "sttKeepSection",
  "actionButtonDevSection", "devModeSection", DEV_BOX];

/** Where each section added at runtime goes, and the order of the direct children in that section. */
export const ORDER = {
  sgTalking: ["wakeSection", "listenSection", "sttSection", "dictSection"],
  sgHearing: ["hearSection", "sysVoiceSection", "ttsSection", "scrubSection"],
  sgButtons: ["buttonsSection", "buttonConnectSection", "actionButtonSection", "alwaysOnSection"],
  sgDevices: ["deviceSection", "pairSection", "linkPairSection", "machinesSection", "nativeUpdateSection", "buildSection", "updatesSection"],
  sgAdvanced: ADVANCED_IDS,
  [DEV_BOX]: DEV_IDS,
};

/** What makes a section say it needs a look while closed: [what to find, the words]. */
export const ATTENTION = [
  ["#updateNowBtn:not([hidden])", "update ready"],
  ["#nativeUpdateSection a.btn", "app update ready"],
  ["#updateList .update-row[data-level=\"bad\"]", "a Mac needs a look"],
  ["#placesSection:not([hidden]) button", "location needs a setting", (b) => b.textContent === "Open iPhone Settings"],
  ["#pairSection button", "not paired", (b) => b.textContent === "Pair this device"],
  ["#bleLabAttention:not([hidden])", "Bluetooth needs you"],
  ["#lockTalkRetry", "Lock screen needs a retry"],
];

const byId = (root, id) => root.ownerDocument?.getElementById?.(id) || root.querySelector?.(`#${id}`) || null;

/** One pass: runtime sections go into their fold, in order. Returns the ids it moved. */
export function place(card, order = ORDER, last = "sgAdvanced") {
  const moved = [];
  if (!card) return moved;
  const tail = byId(card, last); // Advanced stays the card's last section, as the Developer box did
  if (tail && tail.parentNode === card && card.lastElementChild !== tail) card.appendChild(tail);
  for (const [groupId, ids] of Object.entries(order)) {
    const group = byId(card, groupId);
    if (!group) continue;
    ids.forEach((id, i) => {
      const el = byId(card, id);
      if (!el || el.parentNode === group) return;
      let next = null;
      for (const later of ids.slice(i + 1)) {
        const n = byId(card, later);
        if (n && n.parentNode === group) { next = n; break; }
      }
      group.insertBefore(el, next);
      moved.push(id);
    });
  }
  return moved;
}

function shows(el, devOn) {
  if (!el || el.hidden) return false;
  if (!devOn && el.closest?.("[data-dev]")) return false;
  return true;
}

/** The words a closed fold shows, or "" (first match wins). */
export function attentionOf(fold, devOn, rules = ATTENTION) {
  for (const [sel, words, test] of rules) {
    for (const el of fold.querySelectorAll(sel)) {
      if (!shows(el, devOn)) continue;
      if (test && !test(el)) continue;
      return words;
    }
  }
  return "";
}

/** A fold with nothing in it that can show (the Places section off an iPhone) is hidden. */
export function isEmpty(fold) {
  return ![...fold.children].some((c) => c.tagName !== "SUMMARY" && !c.hidden);
}

function readOpen(storage) {
  try {
    const v = JSON.parse(storage?.getItem(STORE_KEY) || "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** Mark each fold: hidden when empty, and its attention words. Changes the DOM only when needed. */
export function mark(card, devOn) {
  for (const fold of card.querySelectorAll(`details.${FOLD_CLASS}`)) {
    const empty = isEmpty(fold);
    if (fold.hidden !== empty) fold.hidden = empty;
    const tag = fold.querySelector(":scope > summary .sg-attn");
    if (!tag) continue;
    const words = attentionOf(fold, devOn);
    const text = words ? `· ${words}` : "";
    if (tag.textContent !== text) tag.textContent = text;
    if (tag.hidden !== !words) tag.hidden = !words;
  }
}

/** Open the folds (and the Developer box) around a control, so it can be seen; returns it. */
export function reveal(target, doc = typeof document !== "undefined" ? document : null) {
  const el = typeof target === "string" ? doc?.getElementById(target) : target;
  for (let p = el?.parentElement; p; p = p.parentElement) if (p.tagName === "DETAILS" && !p.open) p.open = true;
  return el || null;
}

/**
 * Mount on the Settings card. opts: { storage (localStorage), devOn() }. Restores which folds
 * were open on this device, keeps runtime sections in place and the closed headers marked.
 */
export function mountSettingsFold(card, opts = {}) {
  if (!card) return null;
  const storage = opts.storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
  const devOn = opts.devOn || (() => card.ownerDocument?.body?.classList?.contains("dev-mode") === true);
  const folds = [...card.querySelectorAll(`details.${FOLD_CLASS}`)];
  const open = new Set(readOpen(storage));
  for (const f of folds) {
    f.open = open.has(f.id);
    f.addEventListener("toggle", () => {
      const now = new Set(readOpen(storage));
      if (f.open) now.add(f.id);
      else now.delete(f.id);
      try {
        storage?.setItem(STORE_KEY, JSON.stringify([...now]));
      } catch {}
    });
  }
  let queued = false;
  const run = () => {
    queued = false;
    place(card);
    mark(card, devOn());
  };
  run();
  if (typeof MutationObserver === "undefined") return { run, reveal };
  const mo = new MutationObserver(() => {
    if (queued) return;
    queued = true;
    Promise.resolve().then(run);
  });
  mo.observe(card, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "data-level"] });
  const body = card.ownerDocument?.body;
  if (body) mo.observe(body, { attributes: true, attributeFilter: ["class"] }); // Developer mode on or off
  return { run, reveal, observer: mo };
}
