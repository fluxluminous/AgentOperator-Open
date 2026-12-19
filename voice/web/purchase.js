// purchase.js: the free week and the one-time unlock, App Store copies only (2026-12-19).
// Loaded by the shell itself, and only in a store copy (FleetVoiceShell.swift adds
// PurchaseRules.pageScript when Info.plist AOStoreBuild is set), so app.js needs no change and
// his own copies never load it. Outside a store copy it does nothing even if loaded.
//
// Native side: Capacitor.Plugins.Purchase (StorePurchase.swift, decisions in PurchasePure.swift):
//   state() / startTrial() / unlock() / restore() / refresh() -> {state, mayUse, daysLeft,
//   trialEndsMs, price, trialName, outcome}; event "state" with the same shape.
//   state: before_trial | trial | trial_over | unlocked | unreachable | own
// What the user sees, plain words, one tap each:
//   before_trial: a welcome with "Start your free week" (Apple 3.1.1: says the length, what stops
//     and the price before the trial starts).
//   trial: a quiet line in Settings with the days left and "Unlock for good, <price>".
//   trial_over: one screen: what the app does, "Unlock for good" and "Restore purchase".
//   unreachable / unlocked / own: nothing in the way.
// Never in the middle of a conversation or a round: a screen appears only when the page opens
// or comes back after a while away, and not within a few minutes of the last touch or voice event.
// "Connect to your Mac" is on every screen, so pairing always stays possible.
// The price is always StoreKit's localized price, never written here.

export const QUIET_MS = 3 * 60 * 1000; // no screen within 3 min of the last touch, key or voice event
export const AWAY_MS = 10 * 60 * 1000; // coming back after 10 min away may show it
export const OPEN_MS = 60 * 1000; // the App Store's first answer within a minute of opening counts as opening

export const WORDS = {
  what: "Agent Operator lets you direct the AI agents on your Mac by voice. The next agent that needs you comes up ready, one after another.",
  welcomeTitle: "Welcome to Agent Operator",
  welcomeTerms: (price) =>
    `Use everything free for 7 days. After the free week, the app stays locked until you unlock it for good with one payment of ${price || "a one-time price shown by the App Store"}. No subscription. Nothing is charged unless you choose to unlock.`,
  startTrial: "Start your free week",
  endedTitle: "Your free week is over",
  endedTerms: (price) => `One payment${price ? ` of ${price}` : ""} unlocks the app for good. No subscription.`,
  unlock: (price) => (price ? `Unlock for good, ${price}` : "Unlock for good"),
  restore: "Restore purchase",
  connect: "Connect to your Mac",
  settingsTitle: "Agent Operator",
  daysLeft: (n) => (n <= 1 ? "Free week: last day." : `Free week: ${n} days left.`),
  unlocked: "Unlocked for good. Thank you.",
  unreachable: "The App Store cannot be reached right now. The app works as usual.",
  beforeTrial: "Your free week has not started yet.",
  ended: "Your free week is over.",
  working: "One moment...",
};

// One line after a tap; "" means nothing to say (done, or he cancelled Apple's sheet himself).
export function outcomeLine(outcome) {
  switch (outcome) {
    case "pending":
      return "Waiting for approval. The app unlocks as soon as it is approved.";
    case "failed":
    case "unverified":
      return "That did not go through. Please try again.";
    case "unreachable":
      return "The App Store cannot be reached right now. Please try again in a moment.";
    default:
      return "";
  }
}

// Which full screen the state asks for: "welcome", "ended" or null.
export function screenFor(st) {
  if (!st || st.mayUse === true) return null;
  if (st.state === "before_trial") return "welcome";
  if (st.state === "trial_over") return "ended";
  return null;
}

// May a screen appear now? Always keep one that is already up; otherwise only when he is not in a
// conversation (nothing touched, typed or heard for QUIET_MS) and either the page just opened or it
// came back after AWAY_MS away. Never on a timer while he uses the app. The welcome at opening
// skips the quiet window: before the free week there is no conversation to interrupt.
export function mayShow({ kind = "", showing = false, now, lastActivity = 0, opening = false, awayMs = 0, talking = false }) {
  if (showing) return true;
  if (kind === "welcome" && opening) return true;
  if (talking) return false;
  if (now - lastActivity < QUIET_MS) return false;
  return opening || awayMs >= AWAY_MS;
}

// The Settings line and the buttons beside it.
export function settingsView(st) {
  if (!st || st.state === "own") return null;
  const unlock = { id: "unlock", label: WORDS.unlock(st.price) };
  const restore = { id: "restore", label: WORDS.restore };
  switch (st.state) {
    case "trial":
      return { line: WORDS.daysLeft(Number(st.daysLeft) || 0), buttons: [unlock, restore] };
    case "unlocked":
      return { line: WORDS.unlocked, buttons: [] };
    case "before_trial":
      return { line: WORDS.beforeTrial, buttons: [{ id: "trial", label: WORDS.startTrial }, restore] };
    case "trial_over":
      return { line: WORDS.ended, buttons: [unlock, restore] };
    default:
      return { line: WORDS.unreachable, buttons: [restore] };
  }
}

// The full screen's parts.
export function screenView(kind, st) {
  const price = st?.price || "";
  if (kind === "welcome") {
    return {
      title: WORDS.welcomeTitle,
      lines: [WORDS.what, WORDS.welcomeTerms(price)],
      buttons: [{ id: "trial", label: WORDS.startTrial, main: true }, { id: "restore", label: WORDS.restore }, { id: "connect", label: WORDS.connect }],
    };
  }
  if (kind === "ended") {
    return {
      title: WORDS.endedTitle,
      lines: [WORDS.what, WORDS.endedTerms(price)],
      buttons: [{ id: "unlock", label: WORDS.unlock(price), main: true }, { id: "restore", label: WORDS.restore }, { id: "connect", label: WORDS.connect }],
    };
  }
  return null;
}

// ---- the page (store copy only) ----

const plugin = () => window.Capacitor?.Plugins?.Purchase;
let st = null;
let lastActivity = 0;
let hiddenAt = 0;
let busyTap = false;
let note = "";
let openedAt = 0;

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

function talking() {
  return Boolean(document.querySelector('[data-talk]:not([data-talk=""])'));
}

async function act(id) {
  if (id === "connect") {
    window.Capacitor?.Plugins?.Link?.open?.({}).catch?.(() => {});
    return;
  }
  const P = plugin();
  if (!P || busyTap) return;
  busyTap = true;
  note = WORDS.working;
  render({});
  try {
    const call = id === "trial" ? P.startTrial() : id === "unlock" ? P.unlock() : P.restore();
    const r = await call;
    note = outcomeLine(r?.outcome);
    if (r) st = r;
  } catch {
    note = outcomeLine("failed");
  }
  busyTap = false;
  render({});
}

function buttonsHtml(buttons) {
  return buttons
    .map((b) => `<button type="button" class="btn${b.main ? "" : " ghost"}" data-purchase="${esc(b.id)}"${busyTap && b.id !== "connect" ? " disabled" : ""}>${esc(b.label)}</button>`)
    .join("");
}

function wire(root) {
  root.querySelectorAll("[data-purchase]").forEach((b) => (b.onclick = () => act(b.dataset.purchase)));
}

function renderSettings() {
  const card = document.querySelector("#settingsSheet .sheet-card");
  const view = settingsView(st);
  let sec = document.getElementById("purchaseSection");
  if (!card || !view) return void sec?.remove();
  if (!sec) {
    sec = document.createElement("section");
    sec.id = "purchaseSection";
    card.prepend(sec);
  }
  sec.innerHTML =
    `<h3>${esc(WORDS.settingsTitle)}</h3><p class="hint">${esc(view.line)}</p>` +
    (view.buttons.length ? `<div style="display:flex;gap:8px;flex-wrap:wrap">${buttonsHtml(view.buttons)}</div>` : "") +
    (note && !document.getElementById("purchaseScreen") ? `<p class="hint" role="status">${esc(note)}</p>` : "");
  wire(sec);
}

function renderScreen({ awayMs = 0 }) {
  const kind = screenFor(st);
  let el = document.getElementById("purchaseScreen");
  if (!kind) return void el?.remove();
  const opening = Date.now() - openedAt < OPEN_MS;
  if (!mayShow({ kind, showing: Boolean(el), now: Date.now(), lastActivity, opening, awayMs, talking: talking() })) return;
  if (!el) {
    el = document.createElement("div");
    el.id = "purchaseScreen";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-modal", "true");
    el.style.cssText =
      "position:fixed;inset:0;z-index:90;display:flex;flex-direction:column;justify-content:center;gap:14px;" +
      "padding:calc(24px + env(safe-area-inset-top)) 24px calc(24px + env(safe-area-inset-bottom));" +
      "background:var(--bg,#0f1115);color:var(--text,#e6e9ef);font-size:16px;line-height:1.4;overflow:auto";
    document.body.appendChild(el);
  }
  const v = screenView(kind, st);
  el.setAttribute("aria-label", v.title);
  el.innerHTML =
    `<h2 style="margin:0;font-size:24px">${esc(v.title)}</h2>` +
    v.lines.map((l) => `<p style="margin:0">${esc(l)}</p>`).join("") +
    `<div style="display:flex;flex-direction:column;gap:10px;margin-top:8px">${buttonsHtml(v.buttons)}</div>` +
    (note ? `<p class="hint" role="status" style="margin:0">${esc(note)}</p>` : "");
  wire(el);
}

function render(ctx) {
  renderSettings();
  renderScreen(ctx);
}

function start() {
  const P = plugin();
  if (!P) return;
  openedAt = Date.now();
  const touch = () => (lastActivity = Date.now(), sessionStorage.setItem("aoPurchaseActivity", String(lastActivity)));
  // A reload in the middle of a round (deploys, the shell's own reloads) keeps the quiet window.
  lastActivity = Number(sessionStorage.getItem("aoPurchaseActivity")) || 0;
  for (const ev of ["pointerdown", "keydown"]) document.addEventListener(ev, (e) => !e.target?.closest?.("#purchaseScreen, #purchaseSection") && touch(), true);
  window.addEventListener("fvnative", touch); // native audio and voice events count as a conversation
  P.addListener?.("state", (s) => {
    st = s;
    render({});
  })?.catch?.(() => {});
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") return void (hiddenAt = Date.now());
    const awayMs = hiddenAt ? Date.now() - hiddenAt : 0;
    hiddenAt = 0;
    P.refresh?.().then((s) => ((st = s), render({ awayMs }))).catch(() => {});
  });
  P.state()
    .then((s) => {
      st = s;
      render({});
    })
    .catch(() => {});
}

if (typeof window !== "undefined" && window.fvNative?.storeBuild) start();
