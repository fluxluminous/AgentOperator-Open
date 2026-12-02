// link.js: "Connect without Tailscale" in Settings, iPhone app only ("Your Mac" in a copy
// with no Mac address, where the link is the only route and the words are plain).
// Loaded by the shell itself (LinkShell.swift imports it at document end), so app.js needs no
// change; outside the shell, or in a shell without the link, it does nothing.
//
// The link reaches the Mac with no Tailscale on the phone (voice/link, voice/ios LinkCore.swift).
// Everything is native: this file only adds a Settings section that says what carries the app
// right now and opens the native Connection screen (pairing, the switch, the route).
// State arrives as fvnative events {type: "link", enabled, mode, state, route, mac, line} and
// from Capacitor.Plugins.Link.status().
//
// Agents read and set the switch and the route like any other setting (bridge settings.py,
// keys linkEnabled, linkMode, read-only linkStatus; fleet app_settings / set_app_setting): this
// page reports the native values (PUT api/settings/native) on load, when it comes back to the
// front, when the link changes and when a setting changed; the answer names an agent's pending
// change, which is checked again here against the live state (linkRefusal), applied through the
// plugin, and reported back with its result. Pairing and removing a Mac are never applied here.

/** The one line under the heading. st: the native status, or null before it is known. */
export function linkLine(st) {
  if (!st) return "";
  if (st.address === false) return st.line ? `${st.line}.` : ""; // no address: always on, plain words
  if (st.switch === false && !st.enabled) return "Off. This iPhone reaches your Mac over Tailscale.";
  if (st.switch === true && !st.enabled) return "On the next time the app starts.";
  if (st.switch === false && st.enabled) return "Off the next time the app starts.";
  return st.line ? `${st.line}.` : "";
}

/** The native keys an agent may set, and how each reads from the phone's status. */
export const NATIVE = {
  linkMode: (st) => st?.mode,
  linkEnabled: (st) => st?.switch,
  keepAwake: (st) => st?.keepAwake, // iOS Settings > Keep screen awake (AppControl.shellSettings, newer builds)
};
const MODES = ["auto", "tailscale", "link"];
const MODE_WORDS = { auto: "Automatic", tailscale: "Tailscale only", link: "Link only" };

/** Why an agent's change must not be applied now (one sentence), or null. The bridge's
 *  settings.py link_refusal says the same; here it is checked with the phone's live state. */
export function linkRefusal(key, value, st) {
  if (!st) return "The Connection status is not known.";
  if (key === "keepAwake") return typeof st.keepAwake !== "boolean" ? "This iPhone build cannot set it." : typeof value === "boolean" ? null : "Not on or off.";
  if (key === "linkMode" && !MODES.includes(value)) return "Not a route.";
  if (key === "linkEnabled" && typeof value !== "boolean") return "Not on or off.";
  const on = key === "linkEnabled" ? value : st.switch === true;
  const mode = key === "linkMode" ? value : st.mode || "auto";
  if (on && mode === "link") {
    if (!(st.macs || []).length) return "Link only needs a paired Mac, and this phone has none.";
    if (st.state !== "direct" && st.state !== "relayed") return `Link only has no fallback, and the link is not connected (${st.state || "unknown"}).`;
  }
  if (st.tailscale === false && ((key === "linkEnabled" && value === false) || (on && mode === "tailscale"))) {
    return "Tailscale is not answering on this phone: the change would cut it off.";
  }
  return null;
}

/** The pending changes in the order to apply them (the route before the switch), each with its
 *  refusal (null: apply). Pure. */
export function planApply(pending, st) {
  const out = [];
  for (const key of Object.keys(NATIVE)) {
    if (!pending || !(key in pending)) continue;
    const value = pending[key];
    if (NATIVE[key](st) === value) continue; // already so: the next report clears it
    out.push({ key, value, refuse: linkRefusal(key, value, st) });
  }
  return out;
}

/** A short note for the section when an agent set the switch or the route. values: the bridge's
 *  entries for this device ({key: {value, by, pending, error, refused}}). */
export function agentNote(values) {
  const parts = [];
  for (const key of Object.keys(NATIVE)) {
    const e = values?.[key];
    if (!e) continue;
    if (key === "keepAwake") continue; // not a Connection setting: the trail is enough
    const what = key === "linkMode" ? `Route ${MODE_WORDS[e.value] || e.value}` : e.value ? "Switch on" : "Switch off";
    const who = (b) => String(b || "").replace(/^agent:/, "");
    if (e.pending && String(e.by || "").startsWith("agent:")) parts.push(`${what}: asked by ${who(e.by)}, not applied yet.`);
    else if (e.refused) parts.push(`Not applied (asked by ${who(e.refused.by)}): ${e.error || "refused"}`);
    else if (e.applied && String(e.by || "").startsWith("agent:")) parts.push(`${what}: set by ${who(e.by)}.`);
  }
  return parts.join(" ");
}

function render(st, note) {
  const card = document.querySelector("#settingsSheet .sheet-card");
  if (!card) return;
  let sec = document.getElementById("linkSection");
  if (!sec) {
    sec = document.createElement("section");
    sec.id = "linkSection";
    sec.innerHTML =
      "<h3>Connection</h3>" +
      '<p class="hint" id="linkLine"></p>' +
      '<p class="hint" id="linkAgentNote" hidden></p>' +
      '<button type="button" class="btn" id="linkOpen"></button>';
    card.appendChild(sec);
    sec.querySelector("#linkOpen").onclick = () => plugin()?.open().catch(() => {});
  }
  sec.querySelector("#linkOpen").textContent = st?.address === false ? "Your Mac" : "Connect without Tailscale";
  sec.querySelector("#linkLine").textContent = linkLine(st);
  if (note !== undefined) {
    const n = sec.querySelector("#linkAgentNote");
    n.textContent = note;
    n.hidden = !note;
  }
}

const plugin = () => window.Capacitor?.Plugins?.Link;
// iOS Settings app values, from builds whose AppControl has shellSettings (FleetVoiceShell.swift).
const shell = () => (typeof window.Capacitor?.Plugins?.AppControl?.shellSettings === "function" ? window.Capacitor.Plugins.AppControl : null);
const shellPart = (st) => Object.fromEntries(["keepAwake", "lockProbe", "bridgeURLSet"].filter((k) => k in (st || {})).map((k) => [k, st[k]]));
let last = null;
let reportOff = false; // an older bridge without api/settings/native
let reporting = null;
let again = false;
let eventTimer = null;

function deviceId() {
  try {
    return localStorage.getItem("fleetvoice.deviceId");
  } catch {
    return null;
  }
}

async function put(body) {
  const res = await fetch("api/settings/native", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (res.status === 404 || res.status === 405) reportOff = true;
  if (!res.ok) throw new Error(`settings/native ${res.status}`);
  return res.json();
}

/** Report the native values; apply an agent's pending change if safe; report the result. */
async function report() {
  if (reportOff || !last) return;
  if (reporting) {
    again = true;
    return reporting;
  }
  reporting = (async () => {
    const device = deviceId();
    if (!device) return;
    let out = await put({ device, status: last });
    const steps = planApply(out?.pending, last);
    if (steps.length) {
      const result = {};
      for (const s of steps) {
        if (s.refuse) {
          result[s.key] = { ok: false, error: s.refuse };
          continue;
        }
        try {
          if (s.key === "keepAwake") last = { ...last, ...(await shell().setShellSetting({ key: "keepAwake", value: s.value })) };
          else last = { ...(await (s.key === "linkMode" ? plugin().setMode({ mode: s.value }) : plugin().setEnabled({ on: s.value }))), ...shellPart(last) };
          window.__aoLink = last;
          const now = NATIVE[s.key](last);
          result[s.key] = now === s.value ? { ok: true } : { ok: false, error: "The phone kept its own value." };
        } catch (err) {
          result[s.key] = { ok: false, error: String(err?.message || err).slice(0, 160) };
        }
      }
      out = await put({ device, status: last, result });
    }
    render(last, agentNote(out?.values));
  })()
    .catch(() => {})
    .finally(() => {
      reporting = null;
      if (again) {
        again = false;
        report();
      }
    });
  return reporting;
}

async function refresh() {
  try {
    last = await plugin().status();
  } catch {
    return;
  }
  try {
    if (shell()) last = { ...last, ...(await shell().shellSettings()) };
  } catch {}
  window.__aoLink = last; // for the device report and for looking at it in the inspector
  render(last);
  report();
}

if (typeof window !== "undefined" && window.fvNative?.link && plugin()) {
  refresh();
  window.addEventListener("fvnative", (e) => {
    if (e.detail?.type !== "link") return;
    last = { ...(last || {}), ...e.detail };
    render(last);
    clearTimeout(eventTimer); // the link's state moves in bursts: one report after it settles
    eventTimer = setTimeout(refresh, 3000);
  });
  // A setting changed on the bridge (app.js passes the bridge's settings_changed on): an agent may
  // have asked for a Connection change.
  window.addEventListener("ao-settings-changed", (e) => {
    const keys = e.detail?.keys || [];
    if (!keys.length || keys.some((k) => k in NATIVE)) refresh();
  });
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && refresh());
  // Keep the bridge's picture fresh while the app is open (its link-only check wants a report
  // from the last 5 minutes).
  setInterval(() => document.visibilityState === "visible" && refresh(), 2 * 60 * 1000);
}
