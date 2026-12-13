// native-update.js: over-the-air updates of the iPhone shell (voice/ios).
// Loaded by the shell itself (FleetVoiceShell.swift imports it at document end), so app.js
// needs no change; outside the shell it does nothing.
//
// The bridge serves the latest signed build at /native/ (voice/ios/scripts/publish-ota.sh):
//   latest.json    {build, version, commit, notes, manifest, published}
//   manifest.xml the itms-services manifest (XML plist; .xml so it is served as XML)
// If latest.build is newer than the running shell (window.fvNative.shellBuild), a small
// banner and a Settings row offer "Install app update", which opens
// itms-services://?action=download-manifest&url=<manifest>. iOS then asks to install.

const CHECK_EVERY_MS = 30 * 60 * 1000;
let latest = null;

// The https origin iOS installs from: the shell's otaBase (the Tailscale address while the page
// comes through the app's local proxy), else the page's own origin. null when neither is https
// (a copy with no Mac address, updated by TestFlight): then no check, no banner, no Settings row.
export function otaOrigin(otaBase, origin) {
  for (const u of [otaBase, origin]) {
    if (!u) continue;
    try {
      const x = new URL(u);
      return x.protocol === "https:" ? x.origin : null;
    } catch {
      return null;
    }
  }
  return null;
}

// A TestFlight or App Store copy (fvNative.storeBuild, from Info.plist AOStoreBuild) never offers
// an install: TestFlight updates it, and App Review does not allow another way.
export function otaAllowed(fvNative, origin) {
  return !!fvNative && !fvNative.storeBuild && otaOrigin(fvNative.otaBase, origin) != null;
}

function installLink(l) {
  // iOS itself fetches the manifest, over https: when the page is loaded through the app's
  // local proxy ("Connect without Tailscale"), the shell names the Tailscale address to use.
  const manifest = new URL(l.manifest || "/native/manifest.xml", window.fvNative?.otaBase || location.origin).href;
  return `itms-services://?action=download-manifest&url=${encodeURIComponent(manifest)}`;
}

// Open the install link through the shell (never inside the web view), tell the owner the app
// will close, then send the app to the background: iOS only installs once it leaves the
// foreground.
function install(l) {
  const url = installLink(l);
  const AC = window.Capacitor?.Plugins?.AppControl;
  const hint = document.createElement("div");
  hint.setAttribute("role", "status");
  hint.style.cssText =
    "position:fixed;left:12px;right:12px;top:calc(12px + env(safe-area-inset-top));z-index:70;" +
    "padding:10px 12px;border-radius:12px;background:var(--panel,#161a21);color:var(--text,#e6e9ef);" +
    "border:1px solid var(--accent,#5b9dff);font-size:14px;text-align:center";
  hint.textContent = "Installing. The app will close; reopen it in a moment.";
  document.body.appendChild(hint);
  if (AC?.openURL) AC.openURL({ url }).catch(() => (location.href = url));
  else location.href = url;
  if (AC?.suspend) setTimeout(() => AC.suspend().catch(() => {}), 1500);
  setTimeout(() => hint.remove(), 20000);
}

function newer(l) {
  const running = Number(window.fvNative?.shellBuild || 0);
  return Boolean(l && Number(l.build) > running);
}

async function check() {
  try {
    const r = await fetch(new URL("/native/latest.json", location.origin), { cache: "no-store" });
    if (!r.ok) return;
    latest = await r.json();
    window.__aoNativeLatest = latest; // for the device report (devicereport.js)
  } catch {
    return;
  }
  render();
}

function render() {
  renderSettings();
  const show = newer(latest) && sessionStorage.getItem("aoNativeDismissed") !== String(latest.build);
  let bar = document.getElementById("nativeUpdateBar");
  if (!show) return bar?.remove();
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "nativeUpdateBar";
    bar.setAttribute("role", "status");
    bar.style.cssText =
      "position:fixed;left:12px;right:12px;bottom:calc(12px + env(safe-area-inset-bottom));z-index:60;" +
      "display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:12px;" +
      "background:var(--panel,#161a21);border:1px solid var(--accent,#5b9dff);color:var(--text,#e6e9ef);" +
      "font-size:14px;box-shadow:0 6px 24px rgba(0,0,0,.4)";
    bar.innerHTML =
      '<span style="flex:1">App update ready</span>' +
      '<a id="nativeUpdateGo" style="background:var(--accent,#5b9dff);color:#0f1115;font-weight:600;' +
      'padding:8px 12px;border-radius:9px;text-decoration:none">Install</a>' +
      '<button id="nativeUpdateLater" type="button" aria-label="Later" style="background:none;border:0;' +
      'color:var(--muted,#8b93a3);font-size:18px;padding:4px 6px">&times;</button>';
    document.body.appendChild(bar);
    bar.querySelector("#nativeUpdateLater").onclick = () => {
      sessionStorage.setItem("aoNativeDismissed", String(latest.build));
      bar.remove();
    };
  }
  const go = bar.querySelector("#nativeUpdateGo");
  go.href = installLink(latest);
  // One press (Dec 6): Install takes the banner away at once (it stayed up under the
  // "Installing" note until then). Settings still offers the install if iOS's own dialog is
  // cancelled.
  go.onclick = (e) => {
    e.preventDefault();
    sessionStorage.setItem("aoNativeDismissed", String(latest.build));
    bar.remove();
    install(latest);
  };
}

function renderSettings() {
  const card = document.querySelector("#settingsSheet .sheet-card");
  if (!card) return;
  let sec = document.getElementById("nativeUpdateSection");
  if (!sec) {
    sec = document.createElement("section");
    sec.id = "nativeUpdateSection";
    card.appendChild(sec);
  }
  const running = window.fvNative?.shellBuild || "?";
  const avail = newer(latest);
  const setup = () => {
    const a = sec.querySelector("a.btn");
    if (a) a.onclick = (e) => (e.preventDefault(), install(latest));
  };
  sec.innerHTML =
    "<h3>iPhone app</h3>" +
    `<p class="hint">Installed build ${running}${latest ? `, latest ${latest.build}` : ""}.` +
    (latest?.notes ? ` ${escapeHtml(latest.notes)}` : "") + "</p>" +
    (avail
      ? `<a class="btn" href="${installLink(latest)}">Install app update</a>`
      : `<p class="hint">${latest ? "Up to date." : "No published build found."}</p>`);
  setup();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

if (typeof window !== "undefined" && otaAllowed(window.fvNative, location.origin)) {
  check();
  setInterval(check, CHECK_EVERY_MS);
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && check());
}
