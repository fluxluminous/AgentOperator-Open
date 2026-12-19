// tokenpage.js: "Where the usage went" (V-157), the token audit page, from the Plan usage sheet.
//
// The bridge serves the daily audit's newest page read only (voice/bridge/app/tokenpage.py:
// api/reports/tokens/newest names its day, api/reports/tokens serves it). The entry shows only
// when this bridge has a page: the app is given to other people, and a bridge with no daily
// audit must never show a dead link. A tap opens the page inside the app, in a full screen
// sheet with a sandboxed frame (the page's own CSP sandboxes it too), so it works over
// Tailscale and over the phone's link alike (Safari outside the app cannot reach the link).

import { bundleInfo } from "./bundlefit.js";

export const NEWEST_PATH = "api/reports/tokens/newest";
export const PAGE_PATH = "api/reports/tokens";

/** The newest page's day ("YYYY-MM-DD"), or null: none, an old bridge (404), or no answer. */
export async function newestDay(fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== "function") return null;
  try {
    const r = await fetchImpl(NEWEST_PATH, { cache: "no-store" });
    if (!r?.ok) return null;
    const j = await r.json();
    return typeof j?.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(j.day) ? j.day : null;
  } catch {
    return null;
  }
}

/** Show or hide the entry for what the bridge said. Returns whether it shows. */
export function showEntry(button, day) {
  if (!button) return false;
  button.hidden = !day;
  if (day) button.dataset.day = day;
  else delete button.dataset.day;
  return !button.hidden;
}

/** Check the bridge and set the entry (each time the Plan usage sheet opens). */
// A store copy's page, built into the app, never shows a page from the Mac (App Store 2.5.2; the
// in-app proxy refuses it too, LinkBundle in LinkPure.swift): no entry there.
export async function refreshEntry(button, fetchImpl = globalThis.fetch, doc = globalThis.document) {
  if (bundleInfo(doc)) return showEntry(button, null);
  return showEntry(button, await newestDay(fetchImpl));
}

/** Open the page in the sheet's frame (a fresh load each time: the page changes every morning). */
export function openPage(sheet, frame, now = Date.now()) {
  if (!sheet || !frame) return false;
  frame.src = `${PAGE_PATH}?t=${now}`;
  sheet.hidden = false;
  return true;
}

export function closePage(sheet, frame) {
  if (sheet) sheet.hidden = true;
  if (frame) frame.src = "about:blank";
}

/** Wire the entry, the sheet and its Done button. */
export function mountTokenPage({ button, sheet, frame, close, onOpen = () => {} }) {
  button?.addEventListener("click", () => {
    if (openPage(sheet, frame)) onOpen(button.dataset.day || "");
  });
  close?.addEventListener("click", () => closePage(sheet, frame));
}
