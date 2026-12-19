// clientinfo.js: what this client tells the bridge about itself on connect, so the
// operator can see which native shell build and web version the phone is running.
import { bundleInfo } from "./bundlefit.js";

export function webVersionFrom(baseURI) {
  return (String(baseURI || "").match(/\/v\/([0-9a-f]+)\//) || [])[1] || null;
}

export function clientInfo(win = globalThis.window, nav = globalThis.navigator, baseURI = globalThis.document?.baseURI, doc = globalThis.document) {
  const sb = win?.fvNative?.shellBuild;
  return {
    type: "hello",
    shellBuild: sb == null || sb === "" ? null : Number(sb) || null,
    // A store copy's page, built into the app, has no /v/ path: it tells its bundle version.
    webVersion: webVersionFrom(baseURI) || bundleInfo(doc)?.version || null,
    ua: String(nav?.userAgent || "").slice(0, 300),
  };
}
