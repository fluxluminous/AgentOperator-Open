// Run: node web/tests/macdialogs.test.mjs
// Mac system dialog cards (macdialogs.js) in the approvals strip (approvals.js): shown only with
// the macDialogCards setting on, show only (no Allow or Deny), "Not now" hides it in one press,
// and it goes by itself when the dialog is answered at the Mac. A tiny fake DOM, no browser.
import assert from "node:assert/strict";

// ---------- a tiny DOM, just enough for approvals.js ----------
class Node_ {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parent = null;
    this.className = "";
    this._text = "";
    this.hidden = false;
    this.dataset = {};
    this.attrs = {};
    this.listeners = {};
    const self = this;
    this.classList = {
      add: (c) => { if (!self.cls().includes(c)) self.className = (self.className + " " + c).trim(); },
      remove: (c) => { self.className = self.cls().filter((x) => x !== c).join(" "); },
      toggle: (c, on) => { (on ?? !self.cls().includes(c)) ? self.classList.add(c) : self.classList.remove(c); },
      contains: (c) => self.cls().includes(c),
    };
  }
  cls() { return this.className.split(/\s+/).filter(Boolean); }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); }
  set textContent(v) { this._text = String(v); this.children = []; }
  append(...ns) { for (const n of ns) { n.remove?.(); n.parent = this; this.children.push(n); } }
  prepend(...ns) { for (const n of ns.reverse()) { n.remove?.(); n.parent = this; this.children.unshift(n); } }
  before(n) { const p = this.parent; n.remove(); n.parent = p; p.children.splice(p.children.indexOf(this), 0, n); }
  remove() { if (this.parent) { this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = null; } }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
  click() { for (const fn of this.listeners.click || []) fn({ preventDefault() {}, stopPropagation() {} }); }
  all() { return this.children.flatMap((c) => (c instanceof Node_ ? [c, ...c.all()] : [])); }
  querySelector(sel) {
    const want = sel.replace(/^main/, "").split(".").filter(Boolean);
    return this.all().find((n) => want.every((w) => n.cls().includes(w))) || null;
  }
  querySelectorAll(sel) { const want = sel.split(".").filter(Boolean); return this.all().filter((n) => want.every((w) => n.cls().includes(w))); }
  scrollIntoView() {}
}
class Text_ { constructor(t) { this.textContent = t; } remove() {} }
const body = new Node_("body");
const main = new Node_("main");
main.className = "main";
body.append(main);
globalThis.document = {
  body,
  createElement: (t) => new Node_(t),
  createTextNode: (t) => new Text_(t),
  querySelector: (s) => (s === "main.main" ? main : body.querySelector(s)),
  visibilityState: "visible",
  addEventListener() {},
  getElementById: () => null,
};
globalThis.window = globalThis;
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
let macList = [];
globalThis.fetch = async (path) => ({
  status: 200,
  json: async () => (String(path).includes("macdialogs") ? { dialogs: macList } : { approvals: [] }),
});

const { macCardModel, macCardNode } = await import("../macdialogs.js");
const { mountApprovals } = await import("../approvals.js");

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

const REC = {
  id: "ab12ab12ab12ab12ab12", kind: "files_folders", machine: "redmac", owner: "UserNotificationCenter", app: "python3.13",
  card: {
    badge: "redmac · Privacy", title: '"python3.13" wants your Downloads folder',
    sections: [{ label: "What this is", text: "A program on redmac asks to open files in your Downloads folder." },
      { label: "If you allow", text: "It can read, change and delete files there." }, { label: "x", text: "" }],
    at_mac: "Answer it at redmac. The phone cannot answer it yet.", say: "A dialog is waiting on redmac.",
    words_label: "The Mac's own words", buttons_label: "Its buttons",
  },
  words: ["“python3.13” would like to access files in your Downloads folder."], buttons: ["Don’t Allow", "Allow"],
};

await test("the model takes every word from the record and drops empty lines", () => {
  const m = macCardModel(REC);
  assert.equal(m.badge, "redmac · Privacy");
  assert.equal(m.sections.length, 2);
  assert.equal(m.atMac, REC.card.at_mac);
  assert.deepEqual(m.buttons, ["Don’t Allow", "Allow"]);
  assert.equal(macCardModel({ id: "x" }), null);
  assert.equal(macCardModel(null), null);
});

await test("the card node shows title, plain words, the Mac's words in a fold and where to answer", () => {
  const el = (t, c, x) => { const n = document.createElement(t); if (c) n.className = c; if (x != null) n.textContent = x; return n; };
  const n = macCardNode(macCardModel(REC), el);
  const text = n.textContent;
  assert.ok(n.classList.contains("appr-card") && n.classList.contains("appr-mac"));
  assert.ok(text.includes(REC.card.title) && text.includes("What this is: ") && text.includes("Answer it at redmac"));
  assert.ok(n.querySelector("appr-mac-words").textContent.includes("would like to access files"));
  assert.ok(n.querySelector("appr-actions"));
});

function mount(on) {
  main.children = [];
  const said = [];
  const api = mountApprovals({ mock: true, macCards: () => on.value, say: (t) => said.push(t), chime() {}, activeHere: () => true });
  return { api, said, layer: () => main.querySelector("appr-layer") };
}

await test("setting off (the strip's own default; the app passes macDialogCards, on): an event shows nothing", () => {
  main.children = [];
  const api = mountApprovals({ mock: true });
  api.onEvent({ type: "mac_dialog", ...REC });
  assert.equal(api.cards.size, 0);
});

await test("on: shown open in the strip, said once, show only (no Allow or Deny)", () => {
  const on = { value: true };
  const { api, said, layer } = mount(on);
  api.onEvent({ type: "mac_dialog", ...REC });
  api.onEvent({ type: "mac_dialog", ...REC });
  assert.equal(api.cards.size, 1);
  assert.equal(api.isOpen(), true);
  assert.deepEqual(said, ["A dialog is waiting on redmac."]);
  const card = layer().querySelector("appr-mac");
  assert.equal(card.querySelectorAll("appr-btn").length, 0);
  const later = card.querySelector("appr-later");
  assert.equal(later.textContent, "Not now");
  assert.ok(layer().querySelector("appr-bar").textContent.startsWith("1 needs you"));
});

await test("answered at the Mac: the card goes at once, no Done card to close", () => {
  const { api, layer } = mount({ value: true });
  api.onEvent({ type: "mac_dialog", ...REC });
  api.onEvent({ type: "mac_dialog_resolved", id: REC.id, machine: "redmac" });
  assert.equal(api.cards.size, 0);
  assert.equal(layer().hidden, true);
});

await test("Not now hides it in one press; it stays hidden until it ends", () => {
  const { api, layer } = mount({ value: true });
  api.onEvent({ type: "mac_dialog", ...REC });
  layer().querySelector("appr-later").click();
  assert.equal(layer().hidden, true);
  assert.equal(api.cards.get(REC.id).node.hidden, true);
});

await test("refresh: listed ones show, gone ones leave, and turning the setting off clears them", async () => {
  const on = { value: true };
  const { api } = mount(on);
  macList = [REC];
  await api.refresh();
  assert.equal(api.cards.size, 1);
  macList = [];
  await api.refresh();
  assert.equal(api.cards.size, 0);
  macList = [REC];
  await api.refresh();
  on.value = false;
  await api.refresh();
  assert.equal(api.cards.size, 0);
});

await test("a phone alert raises the card by its id", async () => {
  const { api } = mount({ value: true });
  macList = [REC];
  assert.equal(await api.raise(REC.id), true);
});

// ---------- stage 2 (Dec 9): the dialog's own buttons, pressed by his tap ----------
const PREC = {
  ...REC, id: "cd34cd34cd34cd34cd34", pressable: true, password_field: false, description: null, press_failed: "",
  seen_while: "Seen while Sketch2CNC was waiting on publish_file: diagram.png.",
  card: { ...REC.card, press_hint: "Tap its answer below, or answer it at redmac.", meaning_label: "In plain words", why_label: "Why it came up" },
};
const paired = (yes) => { globalThis.localStorage = { getItem: (k) => (yes && k === "agentoperator.deviceToken" ? "tok" : null), setItem() {}, removeItem() {} }; };
function mountPress(press = true) {
  main.children = [];
  const toasts = [];
  const api = mountApprovals({ mock: true, macCards: () => true, macPress: () => press, say() {}, chime() {}, activeHere: () => true, toast: (t) => toasts.push(t) });
  return { api, toasts, layer: () => main.querySelector("appr-layer") };
}
const buttonsOf = (layer) => layer().querySelector("appr-mac").querySelectorAll("appr-mac-btn").map((b) => b.textContent);

await test("pressable on a paired device: the dialog's own buttons with its exact words, the press hint, then Not now", () => {
  paired(true);
  const { api, layer } = mountPress();
  api.onEvent({ type: "mac_dialog", ...PREC });
  assert.deepEqual(buttonsOf(layer), ["Don’t Allow", "Allow"]);
  const card = layer().querySelector("appr-mac");
  assert.equal(card.querySelector("appr-later").textContent, "Not now");
  assert.equal(card.querySelector("appr-mac-where").textContent, "Tap its answer below, or answer it at redmac.");
  assert.ok(card.querySelector("appr-mac-seen").textContent.includes("Sketch2CNC"));
});

await test("no buttons: unpaired, a password dialog, the press setting off, or not pressable", () => {
  for (const [isPaired, rec, press] of [[false, PREC, true], [true, { ...PREC, password_field: true }, true], [true, PREC, false],
    [true, { ...PREC, pressable: false }, true]]) {
    paired(isPaired);
    const { api, layer } = mountPress(press);
    api.onEvent({ type: "mac_dialog", ...rec });
    assert.deepEqual(buttonsOf(layer), []);
    assert.equal(layer().querySelector("appr-mac").querySelector("appr-later").textContent, "Not now");
  }
  paired(false);
});

await test("a tap presses exactly that button, the card goes at once and stays gone when pressed", async () => {
  paired(true);
  const { api, layer } = mountPress();
  api.onEvent({ type: "mac_dialog", ...PREC });
  api.cards.get(PREC.id).shownAt = 0; // past the arm delay
  const sent = [];
  let release;
  globalThis.fetch = async (path, init) => {
    sent.push([String(path), init?.body, init?.headers?.Authorization]);
    await new Promise((r) => (release = r));
    return { status: 200, json: async () => ({ ok: true, state: "pressed" }) };
  };
  const allow = layer().querySelector("appr-mac").querySelectorAll("appr-mac-btn")[1];
  allow.click();
  assert.equal(api.cards.size, 0); // gone before the Mac confirms (one press)
  allow.click(); // a second tap sends nothing
  await new Promise((r) => setTimeout(r, 0));
  release();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], `api/macdialogs/${PREC.id}/press`);
  assert.deepEqual(JSON.parse(sent[0][1]), { button: "Allow" });
  assert.equal(sent[0][2], "Device tok");
  assert.equal(api.cards.size, 0);
  api.onEvent({ type: "mac_dialog", ...PREC }); // a late event while the press stands: not back
  assert.equal(api.cards.size, 0);
});

await test("a press that did not take: the card comes back show only, with the bridge's plain words", async () => {
  paired(true);
  const { api, layer } = mountPress();
  api.onEvent({ type: "mac_dialog", ...PREC });
  api.cards.get(PREC.id).shownAt = 0;
  globalThis.fetch = async () => ({ status: 200, json: async () => ({ ok: false, state: "not_taken", say: "The Mac did not take the press. Answer this one at the Mac." }) });
  layer().querySelector("appr-mac").querySelectorAll("appr-mac-btn")[0].click();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(api.cards.size, 1);
  assert.deepEqual(buttonsOf(layer), []);
  const card = layer().querySelector("appr-mac");
  assert.equal(card.querySelector("appr-status").textContent, "The Mac did not take the press. Answer this one at the Mac.");
  assert.equal(card.querySelector("appr-mac-where").textContent, REC.card.at_mac);
});

await test("a description arriving later fills the same card in place", () => {
  paired(true);
  const { api, layer } = mountPress();
  api.onEvent({ type: "mac_dialog", ...PREC });
  const before = layer().querySelector("appr-mac");
  api.onEvent({ type: "mac_dialog_update", ...PREC, description: { meaning: "tmux asks to open iCloud Drive files.", why: "Sketch2CNC is publishing a diagram.", by: "Sketch2CNC" } });
  const card = layer().querySelector("appr-mac");
  assert.equal(card, before);
  const about = card.querySelector("appr-mac-about").textContent;
  assert.ok(about.includes("In plain words: ") && about.includes("tmux asks to open iCloud Drive files."));
  assert.ok(about.includes("Why it came up: ") && about.includes("Sketch2CNC is publishing a diagram."));
  assert.deepEqual(buttonsOf(layer), ["Don’t Allow", "Allow"]);
  paired(false);
});

console.log(`${passed} passed`);
process.exit(0);
