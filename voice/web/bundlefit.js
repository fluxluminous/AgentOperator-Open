// bundlefit.js: the store copy's version handshake (App Store prep, 2026-12-19).
//
// A store copy of the iPhone app carries this page inside the app (voice/ios/scripts/bundle-web.mjs
// stamps index.html with <meta name="ao-bundle" content="<web version>">) and the user's Mac sends
// data only. The page and the Mac then update at different times, so the page checks the Mac's
// data API version (the bridge's /api/health api_version, voice/bridge/app/main.py API_VERSION)
// against the range it works with. Out of range: one plain sentence, update the Mac or the app.
// A page loaded live from the Mac (his own copy, every browser) has no mark and nothing here runs.

/** The bridge API versions this page works with. Raise with main.py API_VERSION. */
export const PAGE_API = { min: 1, max: 1 };

/** This page's bundle mark, or null when it was loaded from the Mac. */
export function bundleInfo(doc = globalThis.document) {
  const v = doc?.querySelector?.('meta[name="ao-bundle"]')?.getAttribute?.("content") || "";
  return /^[0-9a-f]{6,40}$/.test(v) ? { version: v } : null;
}

/** "ok", "mac" (the Mac is too old for this page), "app" (the app is too old for the Mac), or
 *  "unknown" (no answer to judge). health: the bridge's /api/health answer. */
export function apiFit(health, range = PAGE_API) {
  if (!health || typeof health !== "object" || health.bridge !== "ok") return "unknown";
  const v = health.api_version;
  if (!Number.isInteger(v) || v < range.min) return "mac"; // a bridge from before the handshake is too old
  if (v > range.max) return "app";
  return "ok";
}

/** The one sentence he sees: what to update, never how it works underneath. */
export const FIT_SENTENCE = {
  mac: "Please update Agent Operator on your Mac to keep using this app.",
  app: "Please update this app from the App Store to keep using it with your Mac.",
};

export function fitSentence(fit) {
  return FIT_SENTENCE[fit] || "";
}

/** Show or clear the line at the top of the page. */
export function showFit(fit, doc = globalThis.document) {
  if (!doc?.body) return;
  const text = fitSentence(fit);
  let el = doc.getElementById("bundleFit");
  if (!text) {
    if (el) el.hidden = true;
    return;
  }
  if (!el) {
    el = doc.createElement("div");
    el.id = "bundleFit";
    el.setAttribute("role", "alert");
    el.style.cssText = "position:fixed;left:0;right:0;top:0;z-index:2147483000;padding:calc(env(safe-area-inset-top) + 10px) 16px 10px;"
      + "background:#3b2f0b;color:#fde68a;font:600 16px -apple-system,system-ui;text-align:center";
    doc.body.appendChild(el);
  }
  el.textContent = text;
  el.hidden = false;
}

/** A health answer arrived (app.js pollHealth): judge and show, in a bundled page only.
 *  Returns the fit, or null when the page was loaded from the Mac. */
export function noteBundleFit(health, doc = globalThis.document) {
  if (!bundleInfo(doc)) return null;
  const fit = apiFit(health);
  if (fit !== "unknown") showFit(fit, doc);
  return fit;
}
