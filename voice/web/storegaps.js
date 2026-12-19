// storegaps.js: what an App Store copy shows differently (store gaps, 2026-12-19,
// .agent/handoff/store-gaps-2026-12-19.md). Runs only when the shell says it is a store copy
// (window.fvNative.storeBuild, from Info.plist AOStoreBuild, FleetVoiceShell.swift). In his own
// copies every function below returns today's behaviour and mountStore is never called.
//
//  - First launch: one screen saying where words go (your Mac, then Claude by Anthropic under
//    your own Claude account), a privacy policy link and one "Continue" tap (App Review 5.1.2(i)).
//  - Settings: privacy policy and support links (5.1.1(i)), from the store build's site address
//    (Info.plist AOStoreSite, window.fvNative.storeSite; see storeSite below). None set: no links.
//  - Hidden: Grok (grokEnabled, grokVoicePipe forced off), the makers' copy of a feedback note,
//    Developer mode and its box (the Bluetooth lab and the connection tests), Bluetooth for agents.
//  - No location in version 1.0 (the owner, 2026-12-19): Places is hidden and gets no native
//    module, so the page never asks for location (Places.swift refuses too, StoreRules.locationAllowed).
//  - The mic with the app closed: off unless "Listen with the app closed" is on (OwnMic.swift,
//    StoreRules.micForegroundOnly). The Push to Talk choice is hidden (a store copy has none).
// Every sentence a user reads here waits for the owner's yes (the handoff lists them).

import { openExternal } from "./links.js";

/** The public pages' address when the build gives none: empty, so no links are shown. The store
 *  build fills Info.plist AOStoreSite from voice/config/site.json "ios": {"store_site": ...}
 *  (patch-native.py, a local file that is never committed); the shell passes it as fvNative.storeSite. */
export const SITE = "";

/** The site address the shell gave (an https address without a trailing slash), else SITE. */
export function storeSite(nat) {
  const s = String(nat?.storeSite || "").trim().replace(/\/+$/, "");
  return /^https:\/\/[^\s"'<>]+$/.test(s) ? s : SITE;
}

/** The privacy and support links for a site address, or null when there is none. */
export function storeLinks(site) {
  return site ? { privacy: `${site}/privacy`, support: `${site}/support` } : null;
}

export const CONSENT_KEY = "fleetvoice.storeConsent"; // the version he accepted, this device only
export const CONSENT_VERSION = 1; // raise when the consent words change in substance
export const BACKGROUND_MIC_KEY = "fleetvoice.storeBackgroundMic"; // "Listen with the app closed", this device only

export const WORDS = {
  consentTitle: "Before you start",
  consentLines: [
    "What you say and type, and photos you choose to send, go to your own Mac. From there they go to Claude by Anthropic, under your own Claude account, so your agents can answer you.",
  ],
  privacy: "Privacy policy",
  support: "Support",
  continue: "Continue",
  linksTitle: "About Agent Operator",
  backgroundMic: "Listen with the app closed",
  backgroundMicHint:
    "On: your talk button records at once with the phone locked or another app in front, so the microphone stays on in the background and uses some battery. Off: the microphone is on only while the app is open.",
};

/** Settings forced off in a store copy, whatever the Mac or another device says. */
export const STORE_OFF_PREFS = ["grokEnabled", "grokVoicePipe", "developerMode"];

/** A store copy? (window.fvNative.storeBuild) */
export function isStore(nat) {
  return Boolean(nat && nat.storeBuild === true);
}

/** A setting as the page should see it: the store's forced off ones read false. */
export function storePref(key, value, store) {
  return store && STORE_OFF_PREFS.includes(key) ? false : value;
}

/** The Places module the page may use: none in a store copy (no location in 1.0). */
export function placesPlugin(store, plugin) {
  return store ? null : plugin || null;
}

/** Whether the feedback box offers a copy to the makers: never in a store copy. */
export function makersOffer(options, store) {
  return !store && Boolean(options?.makers);
}

/** Whether the consent screen must show (stored: the version he accepted, or null). */
export function needsConsent(stored, store) {
  return Boolean(store) && !(Number(stored) >= CONSENT_VERSION);
}

/** "Listen with the app closed": off unless he turned it on. */
export function backgroundMicOn(storage) {
  try {
    return storage?.getItem(BACKGROUND_MIC_KEY) === "1";
  } catch {
    return false;
  }
}

/** What the page adds to the always-on mic's settings call (native-engine.js nativeAlwaysOn). */
export function alwaysOnExtra(store, storage) {
  return store ? { storeBackground: backgroundMicOn(storage) } : {};
}

/** Hidden in a store copy: Developer mode and its box (Bluetooth lab, connection tests), every
 *  data-dev item, Bluetooth for agents and its header line, the Push to Talk choice, the own
 *  copy's always-on mic note, and Places (no location in 1.0). */
export const STORE_CSS =
  "#devModeSection,#devSection,[data-dev],#bleLabSection,#bleAgentsSection,#bleBanner," +
  ".voice-row:has(#outsideCaptureSel),#alwaysOnHint,#sgPlaces,#placesSection{display:none !important}";

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

function linkButton(id, label) {
  return `<button type="button" class="btn ghost" data-store-link="${esc(id)}">${esc(label)}</button>`;
}

function wireLinks(root, w, links) {
  root.querySelectorAll("[data-store-link]").forEach((b) => (b.onclick = () => openExternal(links?.[b.dataset.storeLink], w)));
}

/** The first-launch screen (full screen, above the free week's screens); the policy link only
 *  when the build has a site address (links). */
export function consentHtml(links = null) {
  return (
    `<h2 style="margin:0;font-size:24px">${esc(WORDS.consentTitle)}</h2>` +
    WORDS.consentLines.map((l) => `<p style="margin:0">${esc(l)}</p>`).join("") +
    `<div style="display:flex;flex-direction:column;gap:10px;margin-top:8px">` +
    `<button type="button" class="btn" id="storeConsentGo">${esc(WORDS.continue)}</button>` +
    (links ? linkButton("privacy", WORDS.privacy) : "") +
    `</div>`
  );
}

/** Store copy only: style, consent screen, Settings links, the background mic switch. */
export function mountStore(doc, { storage, w = globalThis, onBackgroundMic = () => {}, clog = () => {} } = {}) {
  const links = storeLinks(storeSite(w?.fvNative));
  const style = doc.createElement("style");
  style.id = "storeGapsStyle";
  style.textContent = STORE_CSS;
  doc.head.appendChild(style);

  let stored = null;
  try {
    stored = storage?.getItem(CONSENT_KEY);
  } catch {}
  if (needsConsent(stored, true)) {
    const el = doc.createElement("div");
    el.id = "storeConsent";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-modal", "true");
    el.setAttribute("aria-label", WORDS.consentTitle);
    el.style.cssText =
      "position:fixed;inset:0;z-index:100;display:flex;flex-direction:column;justify-content:center;gap:14px;" +
      "padding:calc(24px + env(safe-area-inset-top)) 24px calc(24px + env(safe-area-inset-bottom));" +
      "background:var(--bg,#0f1115);color:var(--text,#e6e9ef);font-size:16px;line-height:1.4;overflow:auto";
    el.innerHTML = consentHtml(links);
    doc.body.appendChild(el);
    wireLinks(el, w, links);
    el.querySelector("#storeConsentGo").onclick = () => {
      try {
        storage?.setItem(CONSENT_KEY, String(CONSENT_VERSION));
      } catch {}
      el.remove();
      clog("store-consent", { version: CONSENT_VERSION });
    };
  }

  const card = doc.querySelector("#settingsSheet .sheet-card");
  if (links && card && !doc.getElementById("storeLinksSection")) {
    const sec = doc.createElement("section");
    sec.id = "storeLinksSection";
    sec.innerHTML =
      `<h3>${esc(WORDS.linksTitle)}</h3>` +
      `<div style="display:flex;gap:8px;flex-wrap:wrap">${linkButton("privacy", WORDS.privacy)}${linkButton("support", WORDS.support)}</div>`;
    card.appendChild(sec);
    wireLinks(sec, w, links);
  }

  const mic = doc.getElementById("alwaysOnSection");
  if (mic && !doc.getElementById("storeBackgroundMicRow")) {
    const row = doc.createElement("div");
    row.id = "storeBackgroundMicRow";
    row.innerHTML =
      `<label class="check"><input id="storeBackgroundMicToggle" type="checkbox"> ${esc(WORDS.backgroundMic)}</label>` +
      `<p class="hint">${esc(WORDS.backgroundMicHint)}</p>`;
    const h3 = mic.querySelector("h3");
    if (h3) h3.after(row);
    else mic.prepend(row);
    const box = row.querySelector("input");
    box.checked = backgroundMicOn(storage);
    box.onchange = () => {
      try {
        storage?.setItem(BACKGROUND_MIC_KEY, box.checked ? "1" : "0");
      } catch {}
      onBackgroundMic("store background mic");
    };
  }
}
