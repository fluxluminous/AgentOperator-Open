// linkpair.js: the "Connect your iPhone" card. Shows a code to scan with the Agent Operator
// app on the iPhone, a countdown, "Connected: <name>", and the list of iPhones with Remove.
// Used in two places on this Mac only: the dashboard (fleet/dashboard.html imports it from
// the voice service on :8010) and the web app's Settings (index.html #linkPairSection).
// Bridge side: voice/bridge/app/linkpair.py. Those routes answer only the owner at this Mac;
// anywhere else (the phone, another Mac) the first call is refused and the card stays hidden.
// The code is given once, drawn, and never stored or logged here.
// Visible words are plain and short (readers may not be native English speakers).

import { create } from "./vendor/qrcode/qrcode.mjs";

export const WORDS = {
  title: "Connect your iPhone",
  connect: "Connect an iPhone",
  connectAnother: "Connect another iPhone",
  scan: "Open the Agent Operator app on your iPhone and scan this code.",
  expired: "This code has expired.",
  closed: "This code was closed.",
  newCode: "Show a new code",
  cancel: "Cancel",
  copy: "Copy code",
  copied: "Copied.",
  copyFailed: "Could not copy. Select the code below and copy it.",
  none: "No iPhone is connected yet.",
  listTitle: "Connected iPhones",
  remove: "Remove",
  keep: "Keep",
  removeFailed: "Could not remove it. Try again.",
  notReady: "The phone connection is not set up on this Mac yet.",
  notReadyNext: "Restart this Mac, then try again.",
  failed: "Something went wrong.",
  tryAgain: "Try again",
  waitingNext: "Keep this page open until the iPhone says it is connected.",
};

const POLL_MS = 1000;

/** Minutes and seconds, "4:59". */
export function clock(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function countdownText(seconds) {
  return `This code works for ${clock(seconds)}`;
}

export function connectedText(name) {
  return `Connected: ${name || "iPhone"}`;
}

export function confirmText(name) {
  return `Remove ${name || "this iPhone"}? It will stop connecting to this Mac.`;
}

/** "Added Dec 2" from unix seconds, or "" when unknown. */
export function addedText(pairedAt) {
  const t = Number(pairedAt);
  if (!t) return "";
  try {
    return `Added ${new Date(t * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
  } catch {
    return "";
  }
}

/** The words for a finished pairing window: { line, button } (button "" = none). */
export function endWords(state) {
  if (state === "expired") return { line: WORDS.expired, button: WORDS.newCode };
  if (state === "closed") return { line: WORDS.closed, button: WORDS.newCode };
  return { line: "", button: "" };
}

/** The main button's words for a device count. */
export function connectWord(count) {
  return count > 0 ? WORDS.connectAnother : WORDS.connect;
}

/**
 * One SVG path for the dark modules of a QR matrix ({ size, get(row, col) }), with a quiet
 * zone around it. Runs of dark modules in a row become one rectangle. Returns { d, n } where
 * n is the full side in modules (viewBox 0 0 n n).
 */
export function qrPath(modules, quiet = 4) {
  const size = modules.size;
  let d = "";
  for (let r = 0; r < size; r++) {
    let c = 0;
    while (c < size) {
      if (!modules.get(r, c)) { c++; continue; }
      const start = c;
      while (c < size && modules.get(r, c)) c++;
      d += `M${start + quiet} ${r + quiet}h${c - start}v1h-${c - start}z`;
    }
  }
  return { d, n: size + 2 * quiet };
}

/** The SVG text for a QR code of `text`: dark on a white tile, so any camera reads it. */
export function qrSvg(text) {
  const qr = create(String(text), { errorCorrectionLevel: "M" });
  const { d, n } = qrPath(qr.modules);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges" role="img" aria-label="Code to scan">` +
    `<rect width="${n}" height="${n}" fill="#fff"/><path fill="#000" d="${d}"/></svg>`;
}

const CSS = `
.lp, .lp * { user-select: text; -webkit-user-select: text; box-sizing: border-box; }
.lp { color: inherit; font: inherit; max-width: 100%; overflow-wrap: anywhere; }
.lp-title { font-size: 15px; font-weight: 600; margin: 0 0 8px; }
.lp-line { margin: 6px 0; }
.lp-dim { color: var(--muted, var(--dim, #8b8f98)); font-size: 13px; }
.lp-ok { color: var(--ok, var(--live, #2e9d5b)); font-weight: 600; }
.lp-bad { color: var(--bad, var(--dead, #d64545)); }
.lp-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 8px 0; }
.lp-btn { min-height: 36px; padding: 0 14px; border-radius: 8px; font: inherit; cursor: pointer;
  color: inherit; background: transparent; border: 1px solid color-mix(in srgb, currentColor 30%, transparent); }
.lp-btn.lp-main { background: var(--accent, var(--working, #3b82f6)); border-color: transparent; color: #fff; font-weight: 600; }
.lp-btn:disabled { opacity: .5; cursor: default; }
.lp-btn:focus-visible { outline: 2px solid var(--accent, var(--working, #3b82f6)); outline-offset: 1px; }
.lp-qr { width: min(240px, 100%); aspect-ratio: 1; background: #fff; padding: 0; border-radius: 8px; margin: 8px 0; }
.lp-qr svg { display: block; width: 100%; height: 100%; }
.lp-count { font-variant-numeric: tabular-nums; }
.lp-code { font-family: ui-monospace, monospace; font-size: 12px; padding: 6px 8px; border-radius: 6px;
  border: 1px solid color-mix(in srgb, currentColor 20%, transparent); word-break: break-all; }
.lp-list { list-style: none; margin: 6px 0 0; padding: 0; }
.lp-dev { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 6px 0;
  border-top: 1px solid color-mix(in srgb, currentColor 15%, transparent); }
.lp-dev-name { flex: 1 1 8em; min-width: 0; }
`;

function injectCss() {
  if (document.getElementById("lp-style")) return;
  const s = document.createElement("style");
  s.id = "lp-style";
  s.textContent = CSS;
  document.head.append(s);
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
function button(text, cls, onClick) {
  const b = el("button", `lp-btn${cls ? " " + cls : ""}`, text);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

/**
 * Mount the card into `root` (kept hidden unless this page is the owner at this Mac).
 * opts.base: where the routes live (default: the origin this module was loaded from).
 * Returns { refresh, stop, view() }.
 */
export function mountLinkPair(root, opts = {}) {
  if (!root) return { refresh() {}, stop() {}, view: () => "none" };
  const base = opts.base || new URL(import.meta.url).origin;
  const st = { view: "hidden", devices: [], ready: false, code: "", deadline: 0, seconds: 0,
    connected: "", end: "", confirm: "", note: "", noteBad: false, showCode: false, timer: 0, busy: false };
  injectCss();
  root.classList.add("lp");

  const api = async (method, path) => {
    const r = await fetch(base + path, { method, cache: "no-store", credentials: "omit" });
    let body = null;
    try { body = await r.json(); } catch {}
    return { status: r.status, body };
  };
  const stopTimer = () => { clearTimeout(st.timer); st.timer = 0; };

  async function loadDevices() {
    let r;
    try { r = await api("GET", "/api/link/devices"); } catch { r = { status: 0 }; }
    if (r.status !== 200 || !r.body) return false;
    st.ready = !!r.body.ready;
    st.devices = Array.isArray(r.body.devices) ? r.body.devices : [];
    return true;
  }

  async function refresh() {
    const ok = await loadDevices();
    if (!ok) {
      // the phone, another Mac, or no voice service: nothing to show here
      if (st.view === "hidden") return;
      st.view = "failed";
    } else if (st.view === "hidden" || st.view === "notready" || st.view === "failed") {
      st.view = st.ready ? "idle" : "notready";
    }
    root.hidden = false;
    render();
  }

  async function start() {
    stopTimer();
    st.busy = true; st.note = ""; st.connected = ""; st.end = ""; st.showCode = false;
    render();
    let r;
    try { r = await api("POST", "/api/link/pair"); } catch { r = { status: 0 }; }
    st.busy = false;
    if (r.status === 200 && r.body?.code) {
      st.code = r.body.code;
      st.seconds = Number(r.body.seconds) || 0;
      st.deadline = Date.now() + st.seconds * 1000;
      st.view = "waiting";
      render();
      st.timer = setTimeout(tick, POLL_MS);
      return;
    }
    st.view = r.status === 503 ? "notready" : "failed";
    render();
  }

  async function tick() {
    st.timer = 0;
    if (st.view !== "waiting") return;
    if (!root.isConnected) return; // the page took the card away
    let r;
    try { r = await api("GET", "/api/link/pair/status"); } catch { r = { status: 0 }; }
    if (st.view !== "waiting") return; // cancelled while we asked
    const s = r.body?.state;
    if (r.status === 200 && s === "paired") {
      st.code = "";
      st.view = "idle";
      st.connected = r.body.device?.name || "iPhone";
      await loadDevices();
      render();
      return;
    }
    if (r.status === 200 && (s === "expired" || s === "closed" || s === "idle")) {
      st.code = "";
      st.view = "ended";
      st.end = s === "idle" ? "closed" : s;
      render();
      return;
    }
    if (r.status === 200 && s === "waiting" && Number.isFinite(r.body.seconds)) {
      st.deadline = Date.now() + r.body.seconds * 1000; // the bridge's clock wins
    }
    st.seconds = Math.max(0, Math.round((st.deadline - Date.now()) / 1000));
    const c = root.querySelector(".lp-count");
    if (c) c.textContent = countdownText(st.seconds);
    st.timer = setTimeout(tick, POLL_MS);
  }

  async function cancel() {
    stopTimer();
    st.code = ""; st.view = "idle"; st.showCode = false;
    render();
    try { await api("DELETE", "/api/link/pair"); } catch {}
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(st.code);
      st.note = WORDS.copied; st.noteBad = false;
    } catch {
      st.note = WORDS.copyFailed; st.noteBad = true; st.showCode = true;
    }
    render();
  }

  async function remove(id) {
    st.busy = true; render();
    let r;
    try { r = await api("DELETE", `/api/link/devices/${encodeURIComponent(id)}`); } catch { r = { status: 0 }; }
    st.busy = false; st.confirm = "";
    if (r.status === 200) {
      st.note = "";
      if (Array.isArray(r.body?.devices)) st.devices = r.body.devices;
      else await loadDevices();
      st.connected = "";
    } else if (r.status === 404) {
      await loadDevices(); // already gone
    } else {
      st.note = r.status === 503 ? WORDS.notReady : WORDS.removeFailed; st.noteBad = true;
    }
    render();
  }

  function render() {
    root.replaceChildren();
    root.append(el("h3", "lp-title", WORDS.title));
    if (st.view === "notready") {
      root.append(el("p", "lp-line lp-bad", WORDS.notReady), el("p", "lp-line lp-dim", WORDS.notReadyNext));
      root.append(rowOf(button(WORDS.tryAgain, "lp-main", () => { st.view = "hidden"; refresh(); })));
      return;
    }
    if (st.view === "failed") {
      root.append(el("p", "lp-line lp-bad", WORDS.failed));
      root.append(rowOf(button(WORDS.tryAgain, "lp-main", () => { st.view = "hidden"; refresh(); })));
      return;
    }
    if (st.view === "waiting") {
      root.append(el("p", "lp-line", WORDS.scan));
      const box = el("div", "lp-qr");
      box.innerHTML = qrSvg(st.code); // our own SVG text from the encoder, no outside markup
      box.dataset.private = ""; // blacked out in a feedback screenshot (fbsnap.js)
      root.append(box, el("p", "lp-line lp-count", countdownText(st.seconds)), el("p", "lp-line lp-dim", WORDS.waitingNext));
      root.append(rowOf(button(WORDS.cancel, "", cancel), button(WORDS.copy, "", copy)));
      if (st.note) root.append(el("p", `lp-line ${st.noteBad ? "lp-bad" : "lp-dim"}`, st.note));
      if (st.showCode) {
        const code = el("div", "lp-code", st.code);
        code.dataset.private = ""; // blacked out in a feedback screenshot (fbsnap.js)
        root.append(code);
      }
      return;
    }
    if (st.view === "ended") {
      const w = endWords(st.end);
      root.append(el("p", "lp-line", w.line));
      root.append(rowOf(button(w.button, "lp-main", start)));
      appendList();
      return;
    }
    // idle
    if (st.connected) root.append(el("p", "lp-line lp-ok", connectedText(st.connected)));
    const go = button(connectWord(st.devices.length), "lp-main", start);
    go.disabled = st.busy;
    root.append(rowOf(go));
    appendList();
  }

  function rowOf(...kids) {
    const r = el("div", "lp-row");
    r.append(...kids);
    return r;
  }

  function appendList() {
    if (!st.devices.length) {
      root.append(el("p", "lp-line lp-dim", WORDS.none));
    } else {
      root.append(el("p", "lp-line lp-dim", WORDS.listTitle));
      const ul = el("ul", "lp-list");
      for (const d of st.devices) {
        const li = el("li", "lp-dev");
        li.dataset.id = d.id;
        if (st.confirm === d.id) {
          li.append(el("span", "lp-dev-name", confirmText(d.name)));
          const yes = button(WORDS.remove, "lp-main lp-yes", () => remove(d.id));
          const no = button(WORDS.keep, "lp-no", () => { st.confirm = ""; render(); });
          yes.disabled = no.disabled = st.busy;
          li.append(yes, no);
        } else {
          const name = el("span", "lp-dev-name", d.name || "iPhone");
          const when = addedText(d.paired_at);
          if (when) name.append(" ", el("span", "lp-dim", when));
          li.append(name, button(WORDS.remove, "lp-rm", () => { st.confirm = d.id; st.note = ""; render(); }));
        }
        ul.append(li);
      }
      root.append(ul);
    }
    if (st.note) root.append(el("p", `lp-line ${st.noteBad ? "lp-bad" : "lp-dim"}`, st.note));
  }

  // Settings opens later: look again whenever the card comes into view while nothing is going on.
  if (typeof IntersectionObserver === "function") {
    new IntersectionObserver((es) => {
      if (es.some((e) => e.isIntersecting) && (st.view === "idle" || st.view === "notready") && !st.busy) refresh();
    }).observe(root);
  }
  refresh();
  return { refresh, stop: stopTimer, view: () => st.view };
}
