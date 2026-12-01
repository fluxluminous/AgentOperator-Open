// clientinfo.js: what this client tells the bridge about itself on connect, so the
// operator can see which native shell build and web version the phone is running.
export function webVersionFrom(baseURI) {
  return (String(baseURI || "").match(/\/v\/([0-9a-f]+)\//) || [])[1] || null;
}

export function clientInfo(win = globalThis.window, nav = globalThis.navigator, baseURI = globalThis.document?.baseURI) {
  const sb = win?.fvNative?.shellBuild;
  return {
    type: "hello",
    shellBuild: sb == null || sb === "" ? null : Number(sb) || null,
    webVersion: webVersionFrom(baseURI),
    ua: String(nav?.userAgent || "").slice(0, 300),
  };
}
