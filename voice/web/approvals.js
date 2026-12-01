// approvals.js: fleet approval requests (create a persona, a message grant, a failover, pairing a
// device) answered from the app, next to the Mac's own dialog. Bridge side: bridge/app/approvals.py
// and devices.py.
//
// The requests never block the app: they sit in one compact strip above the conversation
// ("3 need you") that opens on a tap, and each has "Not now", which hides it on this device.
// The header, the Sessions button, the text field and the mic stay usable at all times.
//
// Rules: only an explicit tap answers. There is no default button, Enter and Space do nothing,
// a tap in the first moment after a card appears is ignored, and nothing is answered on expiry
// ("expired, no answer"). A device answers only once it is paired: its token lives in this web
// view's storage and goes only in the Authorization header, never in a URL or a log. An unpaired
// device sees the request and a Pair button.

const TOKEN_KEY = "agentoperator.deviceToken";
const DEVICE_KEY = "agentoperator.pairedDevice";
const PAIRING_KEY = "agentoperator.pairing"; // a pairing request in progress, so a reload does not lose it
const CLAIM_MS = 600000; // an approved pairing can be collected for this long (bridge PAIR_CLAIM_WINDOW)
export const ARM_MS = 700; // taps sooner than this after a card appears are ignored
const POLL_MS = 15000;
const DONE_MS = 6000; // a resolved card lingers this long
const EXPIRED_MS = 30000;

const store = {
  get(k) {
    try {
      return localStorage.getItem(k) || "";
    } catch {
      return "";
    }
  },
  set(k, v) {
    try {
      v ? localStorage.setItem(k, v) : localStorage.removeItem(k);
    } catch {}
  },
};
const token = () => store.get(TOKEN_KEY);
/** True once this device is paired (it holds a token). */
export const isPaired = () => Boolean(token());
/** The header a paired device sends; never put the token anywhere else. */
export const deviceAuth = () => ({ Authorization: `Device ${token()}` });
/** Where a pairing is confirmed, in the user's words. macs: every Mac showing the window. */
export function pairSteps(code, macs, first) {
  const list = (Array.isArray(macs) ? macs : [macs]).filter(Boolean);
  const where = list.length > 1 ? `any of your Macs (${list.join(", ")})` : list[0] ? `${list[0]}` : "your Mac";
  const other = first === false ? " Or choose Allow on a device that is already paired." : "";
  return `Confirm on a Mac: a window asking to pair this device is open on ${where}. Check it shows ${code}, then click Allow.${other} Not at a Mac? Use Screen Sharing, or tap Cancel and pair later.`;
}
function pairedDevice() {
  try {
    return JSON.parse(store.get(DEVICE_KEY) || "null");
  } catch {
    return null;
  }
}

/** "4:52 left", "12 s left". */
export function fmtLeft(secs) {
  const s = Math.max(0, Math.ceil(secs));
  if (s < 60) return `${s} s left`;
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")} left`;
}

const cap = (t) => (t ? t[0].toUpperCase() + t.slice(1) : t);

/** One line for how a request ended (approval_resolved event or a record). */
export function endedText({ outcome, via, device, machine } = {}, selfId = "") {
  if (outcome === "no_answer" || via === "expired" || via === "timeout") return "Expired, no answer.";
  if (outcome === "error") return "Could not be asked.";
  const verb = outcome === "allow" ? "Allowed" : outcome === "deny" ? "Denied" : "Answered";
  if (via === "app") {
    if (device?.id && device.id === selfId) return `${verb} from this device.`;
    return `${verb} in the app on ${device?.name || "another device"}.`;
  }
  return `${verb} on ${machine || "the Mac"}'s screen.`;
}

/** Enter and Space never answer: only a tap or click does. */
export function isInertKey(e) {
  return e.key === "Enter" || e.key === " " || e.key === "Spacebar" || e.code === "Space";
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

export async function call(method, path, { json, headers = {} } = {}) {
  const init = { method, headers: { ...headers }, cache: "no-store" };
  if (json !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(json);
  }
  const res = await fetch(path, init);
  let body = null;
  try {
    body = await res.json();
  } catch {}
  return { status: res.status, body };
}
const auth = deviceAuth;

/**
 * Mount the approvals layer. opts: { chime(), say(text), activeHere() -> bool,
 * deviceName() -> string, mock }. Returns { onEvent, refresh, openPairing }.
 */
export function mountApprovals(opts = {}) {
  const o = { chime() {}, say() {}, activeHere: () => true, deviceName: () => "this device", mock: false, ...opts };
  const cards = new Map(); // id -> { rec, node, deadline, shownAt, state, timer }
  const announced = new Set();
  let pairing = null; // { pair_id, claim, code, deadline, node, timer, state }
  const api = { lastAnnounce: "" };

  const hiddenIds = new Set(); // "Not now": hidden on this device until they end
  let open = false; // the strip is closed until the owner taps it
  const layer = el("div", "appr-layer");
  layer.id = "approvals";
  layer.hidden = true;
  layer.setAttribute("role", "region");
  layer.setAttribute("aria-label", "Approval requests");
  const bar = el("button", "appr-bar");
  bar.type = "button";
  bar.setAttribute("aria-expanded", "false");
  const stack = el("div", "appr-stack");
  stack.hidden = true;
  layer.append(bar, stack);
  // In the page's flow, above the conversation: it takes its own room and covers nothing.
  (document.querySelector("main.main") || document.body).prepend(layer);
  function setOpen(v) {
    open = Boolean(v);
    if (open) for (const c of cards.values()) c.shownAt = Date.now(); // the arm delay runs from when the owner can see them
    sync();
  }
  bar.addEventListener("click", () => setOpen(!open));
  // Enter and Space are inert anywhere in the layer (no keyboard answer, no default button).
  for (const t of ["keydown", "keyup", "keypress"]) {
    layer.addEventListener(t, (e) => {
      if (isInertKey(e)) {
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);
  }

  /** "3 need you": what the closed strip says. Requests this device cannot answer say so. */
  function barText(n, waiting) {
    if (!waiting) return n === 1 ? "1 request ended" : `${n} requests ended`;
    if (pairing && !pairing.hidden && pairing.state !== "done") return pairing.code ? `Pairing this device: code ${pairing.code}` : "Pairing this device...";
    if (!token()) return `${waiting} waiting, pair this device to answer`;
    return waiting === 1 ? "1 needs you" : `${waiting} need you`;
  }
  function sync() {
    const shown = [...cards.values()].filter((c) => !hiddenIds.has(c.rec.id));
    const pairShown = pairing && !pairing.hidden ? 1 : 0;
    const n = shown.length + pairShown;
    const waiting = shown.filter((c) => c.state !== "done").length + (pairShown && pairing.state !== "done" ? 1 : 0);
    layer.hidden = n === 0;
    if (n === 0) open = false;
    stack.hidden = !open;
    bar.setAttribute("aria-expanded", String(open));
    bar.textContent = `${barText(n, waiting)} ${open ? "\u25B4" : "\u25BE"}`;
    layer.classList.toggle("appr-quiet", waiting === 0);
  }
  /** "Not now" on a card: gone from this device's strip until it ends; nothing is answered. */
  function notNow(id) {
    hiddenIds.add(id);
    const c = cards.get(id);
    if (c) c.node.hidden = true;
    sync();
  }
  function laterBtn(onTap) {
    const b = el("button", "btn small ghost appr-later", "Not now");
    b.type = "button";
    b.addEventListener("click", onTap);
    return b;
  }

  function ownPairCard(rec) {
    return pairing && rec.kind === "pair_device" && String(rec.title || "").includes(`code ${pairing.code}`);
  }

  function renderActions(c) {
    const box = c.node.querySelector(".appr-actions");
    box.textContent = "";
    if (c.state !== "pending") return;
    c.node.classList.toggle("appr-cant", !token());
    if (!token()) {
      box.append(el("p", "appr-note", `This device is not paired, so it cannot answer. Answer on a paired device or on ${c.rec.machine || "the Mac"}'s screen.`));
      const pb = el("button", "btn small ghost appr-pair", "Pair this device");
      pb.type = "button";
      pb.addEventListener("click", () => openPairing());
      box.append(pb, laterBtn(() => notNow(c.rec.id)));
      return;
    }
    for (const [label, decision] of [["Deny", "deny"], ["Allow", "allow"]]) {
      const b = el("button", `btn appr-btn appr-${decision}`, label);
      b.type = "button";
      b.dataset.decision = decision;
      b.addEventListener("click", () => answer(c, decision));
      box.append(b);
    }
    box.append(laterBtn(() => notNow(c.rec.id)));
  }

  function setStatus(c, text) {
    c.node.querySelector(".appr-status").textContent = text || "";
  }

  function finish(c, text, ms) {
    if (hiddenIds.has(c.rec.id)) return drop(c.rec.id); // the owner said "Not now": it ends quietly
    c.state = "done";
    c.node.classList.add("appr-done");
    c.node.querySelector(".appr-left").textContent = "";
    c.node.querySelector(".appr-badge").textContent = /^Expired/.test(text) ? "No answer" : "Done";
    c.node.querySelector(".appr-actions").before(c.node.querySelector(".appr-status"));
    renderActions(c);
    setStatus(c, text);
    const close = el("button", "btn small ghost appr-close", "Close");
    close.type = "button";
    close.addEventListener("click", () => drop(c.rec.id));
    c.node.querySelector(".appr-actions").append(close);
    clearTimeout(c.timer);
    c.timer = setTimeout(() => drop(c.rec.id), ms);
    sync();
  }

  function drop(id) {
    const c = cards.get(id);
    if (!c) return;
    clearTimeout(c.timer);
    c.node.remove();
    cards.delete(id);
    hiddenIds.delete(id);
    sync();
  }

  function show(rec) {
    if (!rec?.id || rec.state && rec.state !== "pending") return;
    if (ownPairCard(rec)) return; // this device's own pairing request: its pairing card says it
    const known = cards.get(rec.id);
    const deadline = Date.now() + (Number(rec.remaining ?? rec.timeout) || 0) * 1000;
    if (known) {
      if (known.state === "pending") known.deadline = Math.min(known.deadline, deadline);
      return;
    }
    const node = el("section", "appr-card");
    node.dataset.id = rec.id;
    const head = el("div", "appr-head");
    head.append(el("span", "appr-badge", "Approval needed"), el("span", "appr-left", fmtLeft((deadline - Date.now()) / 1000)));
    const meta = [rec.machine && `dialog also on ${rec.machine}`, rec.requested_by && `asked by ${rec.requested_by}`].filter(Boolean).join(" · ");
    node.append(head, el("h3", "appr-title", cap(rec.title || "approval")), el("p", "appr-q", rec.question || ""),
      el("p", "appr-meta", meta), el("div", "appr-actions"), el("p", "appr-status"));
    const c = { rec, node, deadline, shownAt: Date.now(), state: "pending", timer: 0 };
    cards.set(rec.id, c);
    stack.append(node);
    renderActions(c);
    sync();
    if (!announced.has(rec.id)) {
      announced.add(rec.id);
      if (o.activeHere()) {
        try {
          api.lastAnnounce = `Approval needed: ${rec.title || "a fleet request"}.`;
          o.chime();
          o.say(api.lastAnnounce);
        } catch {}
      }
    }
  }

  async function answer(c, decision) {
    if (c.state !== "pending") return;
    if (Date.now() - c.shownAt < ARM_MS) return; // a tap that was meant for what was under the card
    if (Date.now() >= c.deadline) return tick();
    c.state = "sending";
    c.node.querySelectorAll(".appr-btn").forEach((b) => (b.disabled = true));
    setStatus(c, decision === "allow" ? "Sending Allow..." : "Sending Deny...");
    let r;
    try {
      r = await call("POST", `api/approvals/${encodeURIComponent(c.rec.id)}/answer`, { json: { decision }, headers: auth() });
    } catch {
      r = { status: 0 };
    }
    if (r.status === 200) {
      const self = pairedDevice()?.id || "";
      return finish(c, endedText({ outcome: decision, via: "app", device: { id: self } }, self), DONE_MS);
    }
    if (r.status === 401) {
      store.set(TOKEN_KEY, "");
      store.set(DEVICE_KEY, "");
      c.state = "pending";
      renderActions(c);
      return setStatus(c, "This device is no longer paired.");
    }
    if (r.status === 409 || r.status === 404) return finish(c, "Too late: it was already answered or expired.", DONE_MS);
    c.state = "pending";
    c.node.querySelectorAll(".appr-btn").forEach((b) => (b.disabled = false));
    setStatus(c, "Couldn't reach the Mac. Try again.");
  }

  function resolved(ev) {
    const c = cards.get(ev.id);
    if (!c || c.state === "done") return;
    finish(c, endedText({ ...ev, machine: ev.machine || c.rec.machine }, pairedDevice()?.id || ""),
      ev.outcome === "no_answer" ? EXPIRED_MS : DONE_MS);
  }

  function tick() {
    const now = Date.now();
    for (const c of cards.values()) {
      if (c.state === "done") continue;
      const left = (c.deadline - now) / 1000;
      if (left <= 0) finish(c, "Expired, no answer.", EXPIRED_MS);
      else c.node.querySelector(".appr-left").textContent = fmtLeft(left);
    }
    if (pairing && pairing.state === "pending") {
      const left = (pairing.deadline - now) / 1000;
      pairing.node.querySelector(".appr-left").textContent = left > 0 ? fmtLeft(left) : "";
    }
  }
  setInterval(tick, 1000);

  async function refresh() {
    let r;
    try {
      r = await call("GET", "api/approvals");
    } catch {
      return;
    }
    if (r.status !== 200 || !Array.isArray(r.body?.approvals)) return;
    const live = new Set(r.body.approvals.map((a) => a.id));
    r.body.approvals.forEach(show);
    for (const c of [...cards.values()]) {
      if (c.state === "pending" && !live.has(c.rec.id)) finish(c, "Answered elsewhere or expired.", DONE_MS);
    }
  }

  function onEvent(ev) {
    if (ev?.type === "approval") show(ev);
    else if (ev?.type === "approval_resolved") resolved(ev);
  }

  // ---------- pairing ----------
  function pairCard(title) {
    const node = el("section", "appr-card appr-pairing");
    const head = el("div", "appr-head");
    head.append(el("span", "appr-badge", "Pair this device"), el("span", "appr-left", ""));
    node.append(head, el("h3", "appr-title", title), el("p", "appr-q", ""), el("div", "appr-actions"), el("p", "appr-status"));
    stack.prepend(node);
    return node;
  }

  function endPairing(text, ok) {
    if (!pairing) return;
    clearInterval(pairing.timer);
    store.set(PAIRING_KEY, "");
    const p = pairing;
    p.state = "done";
    p.node.querySelector(".appr-left").textContent = "";
    p.node.querySelector(".appr-status").textContent = text;
    const close = el("button", "btn small ghost appr-close", "Close");
    close.type = "button";
    const done = () => {
      p.node.remove();
      if (pairing === p) pairing = null;
      sync();
    };
    close.addEventListener("click", done);
    const box = p.node.querySelector(".appr-actions");
    box.textContent = "";
    box.append(close);
    p.hidden = false; // the result is shown even if the owner had tucked the card away
    p.node.hidden = false;
    setTimeout(done, ok ? DONE_MS : EXPIRED_MS);
    for (const c of cards.values()) renderActions(c);
    renderSettings();
    try {
      window.dispatchEvent(new CustomEvent("agentoperator:pairing", { detail: { paired: Boolean(ok) } }));
    } catch {}
  }

  function showPairing(p) {
    const node = pairing.node;
    Object.assign(pairing, { pair_id: p.pair_id, claim: p.claim, code: p.code, machine: p.machine || "", first: p.first,
      state: "pending", deadline: p.deadline });
    node.querySelector(".appr-title").textContent = `Code ${p.code}`;
    node.querySelector(".appr-q").textContent = pairSteps(p.code, p.macs?.length ? p.macs : p.machine, p.first);
    const cancel = el("button", "btn small ghost appr-cancel", "Cancel");
    cancel.type = "button";
    cancel.addEventListener("click", () => cancelPairing());
    node.querySelector(".appr-actions").prepend(cancel);
    for (const [id, c] of cards) if (ownPairCard(c.rec)) drop(id);
    tick();
    sync();
    pairing.timer = setInterval(pollPairing, 2000);
    pollPairing();
  }

  /** The owner gives up on their own pairing request: it ends on the Mac and on every device. */
  async function cancelPairing() {
    const p = pairing;
    if (!p || p.state !== "pending") return;
    p.state = "cancelling";
    try {
      await call("DELETE", `api/devices/pair/${encodeURIComponent(p.pair_id)}`, { headers: { "X-Pair-Claim": p.claim } });
    } catch {}
    if (pairing === p) {
      p.state = "pending";
      endPairing("Pairing cancelled. Nothing was paired.", true);
    }
  }

  /** The card for this device's own pairing request, with Not now (keeps waiting, tucked away). */
  function startPairCard(title, code = "") {
    const node = pairCard(title);
    pairing = { node, state: "starting", code, hidden: false };
    const p0 = pairing;
    node.querySelector(".appr-actions").append(laterBtn(() => {
      p0.hidden = true;
      node.hidden = true;
      sync();
    }));
    return node;
  }

  /** A pairing request made before a reload (the owner walked to the Mac, the page restarted):
   *  pick it up again so an Allow on the Mac still reaches this device. */
  function resumePairing() {
    let p = null;
    try {
      p = JSON.parse(store.get(PAIRING_KEY) || "null");
    } catch {}
    if (!p?.pair_id || !p.claim || token() || Date.now() > (Number(p.deadline) || 0) + CLAIM_MS) return store.set(PAIRING_KEY, "");
    startPairCard(`Code ${p.code}`, p.code);
    sync();
    showPairing(p);
  }

  async function openPairing() {
    if (pairing && pairing.state === "pending") return;
    if (pairing) pairing.node.remove();
    const name = (o.deviceName() || "device").slice(0, 40);
    const node = startPairCard(`Asking to pair ${name}...`);
    setOpen(true); // the owner asked for this: show the code
    let r;
    try {
      r = await call("POST", "api/devices/pair", { json: { name } });
    } catch {
      r = { status: 0 };
    }
    if (r.status !== 202) {
      pairing.state = "pending";
      return endPairing(r.status === 429 ? "Too many pairing requests are waiting. Try again in a few minutes." : "Couldn't reach the Mac. Try again.", false);
    }
    const p = { pair_id: r.body.pair_id, claim: r.body.claim, code: r.body.code, machine: r.body.machine || "",
      macs: r.body.macs || [], first: r.body.first, deadline: Date.now() + (Number(r.body.expires_in) || 300) * 1000 };
    store.set(PAIRING_KEY, JSON.stringify(p));
    showPairing(p);
  }

  async function pollPairing() {
    const p = pairing;
    if (!p || p.state !== "pending") return;
    let r;
    try {
      r = await call("GET", `api/devices/pair/${encodeURIComponent(p.pair_id)}`, { headers: { "X-Pair-Claim": p.claim } });
    } catch {
      return;
    }
    if (pairing !== p || p.state !== "pending") return;
    const st = r.body?.state;
    if (r.status === 200 && st === "paired" && r.body.token) {
      store.set(TOKEN_KEY, r.body.token);
      store.set(DEVICE_KEY, JSON.stringify(r.body.device || {}));
      p.claim = "";
      return endPairing(`Paired as ${r.body.device?.name || "this device"}. It can now answer approvals and create agents.`, true);
    }
    if (r.status === 404) return endPairing("The pairing request is gone. Try again.", false);
    if (st === "deny") return endPairing("Pairing was denied.", false);
    if (st === "cancelled") return endPairing("Pairing cancelled. Nothing was paired.", true);
    if (st === "no_answer") return endPairing("No answer, so this device is not paired. Try again when you are at the Mac.", false);
    if (st === "error") return endPairing(`Could not ask: ${r.body?.detail || "unknown error"}`, false);
    if (st === "paired") return endPairing("Pairing finished but the token was already collected. Pair again.", false);
    if (Date.now() > p.deadline + 15000) return endPairing("No answer, so this device is not paired.", false);
  }

  // ---------- settings section (index.html #pairSection) ----------
  async function renderSettings() {
    const sec = document.getElementById("pairSection");
    if (!sec) return;
    const body = sec.querySelector(".pair-body") || sec.appendChild(el("div", "pair-body"));
    body.textContent = "";
    if (!token()) {
      body.append(el("p", "hint", "Not paired yet. Pair this device once (you confirm a short code on your Mac) to answer approvals and create agents here."));
      const b = el("button", "btn small", "Pair this device");
      b.type = "button";
      b.addEventListener("click", () => openPairing());
      body.append(b);
      return;
    }
    body.append(el("p", "hint", `This device is paired as ${pairedDevice()?.name || "this device"}. It can answer approvals and create agents.`));
    if (o.mock) return;
    let r;
    try {
      r = await call("GET", "api/devices", { headers: auth() });
    } catch {
      return;
    }
    if (r.status === 401) {
      store.set(TOKEN_KEY, "");
      store.set(DEVICE_KEY, "");
      return renderSettings();
    }
    const list = el("div", "pair-list");
    for (const d of r.body?.devices || []) {
      const row = el("div", "pair-row");
      row.append(el("span", "", d.id === r.body.self ? `${d.name} (this device)` : d.name));
      const rm = el("button", "btn small ghost", d.id === r.body.self ? "Unpair" : "Remove");
      rm.type = "button";
      rm.addEventListener("click", async () => {
        rm.disabled = true;
        const x = await call("DELETE", `api/devices/${encodeURIComponent(d.id)}`, { headers: auth() }).catch(() => ({ status: 0 }));
        if (x.status === 200 && d.id === r.body.self) {
          store.set(TOKEN_KEY, "");
          store.set(DEVICE_KEY, "");
          for (const c of cards.values()) renderActions(c);
        }
        renderSettings();
      });
      row.append(rm);
      list.append(row);
    }
    body.append(list);
  }
  const sheet = document.getElementById("settingsSheet");
  if (sheet) new MutationObserver(() => !sheet.hidden && renderSettings()).observe(sheet, { attributes: true, attributeFilter: ["hidden"] });
  renderSettings();

  resumePairing();
  if (!o.mock) {
    refresh();
    setInterval(() => document.visibilityState === "visible" && refresh(), POLL_MS);
    document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && refresh());
  }
  const clear = () => [...cards.keys()].forEach(drop); // tests and screenshots
  Object.assign(api, { onEvent, refresh, openPairing, renderSettings, cards, clear, setOpen, notNow, isOpen: () => open });
  window.__approvals = api;
  return api;
}
