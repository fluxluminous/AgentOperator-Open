// Run: node web/tests/blockedpopup.test.mjs
// The needs-you card as a pop-up for a prompt in a session the owner is not looking at (needsyou.js):
// a blocked session pops up whichever session is open, it clears when answered or
// gone, Close puts it away without answering, several take turns, the setting turns it off.
// A tiny fake page stands in for the browser (no Chrome needed); tests/needsyou.check.mjs and
// tests/blockedpopup.check.mjs show it on a real page.
import assert from "node:assert/strict";

// ---------- a tiny fake DOM: just what needsyou.js touches ----------
class El {
  constructor(tag) {
    Object.assign(this, { tagName: tag.toUpperCase(), children: [], parent: null, className: "", hidden: false, dataset: {}, attrs: {}, listeners: {}, _text: "" });
  }
  get classList() {
    const self = this;
    const list = () => self.className.split(/\s+/).filter(Boolean);
    return { contains: (c) => list().includes(c), add: (c) => (self.className = [...new Set([...list(), c])].join(" ")),
      toggle: (c, on) => (on ? this.classList.add(c) : (self.className = list().filter((x) => x !== c).join(" "))) };
  }
  set textContent(v) {
    this.children = [];
    this._text = String(v ?? "");
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent).join("");
  }
  append(...ns) {
    for (const n of ns) {
      if (n.parent) n.parent.children = n.parent.children.filter((x) => x !== n);
      n.parent = this;
      this.children.push(n);
    }
  }
  prepend(...ns) {
    this.append(...ns);
    this.children = [...ns, ...this.children.filter((x) => !ns.includes(x))];
  }
  before(n) {
    const p = this.parent;
    if (!p) return;
    p.append(n);
    p.children = p.children.filter((x) => x !== n);
    p.children.splice(p.children.indexOf(this), 0, n);
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((x) => x !== this);
    this.parent = null;
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  addEventListener(t, fn) {
    (this.listeners[t] ||= []).push(fn);
  }
  click() {
    for (const fn of this.listeners.click || []) fn({ target: this });
  }
  all() {
    return this.children.flatMap((c) => [c, ...c.all()]);
  }
  querySelectorAll(sel) {
    const want = sel.split(",").map((x) => x.trim().replace(/^\./, ""));
    return this.all().filter((e) => want.some((w) => e.classList.contains(w)));
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
}
const body = new El("body");
globalThis.document = {
  body, visibilityState: "visible",
  createElement: (t) => new El(t),
  querySelector: () => null,
  addEventListener() {},
};
const store = { "agentoperator.deviceToken": "tok" };
globalThis.localStorage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => (store[k] = v), removeItem: (k) => delete store[k] };
globalThis.window = {};

const calls = [];
const screens = {}; // sid -> what GET screen answers
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : null });
  const m = /api\/sessions\/([^/]+)\/(screen|answer)/.exec(url);
  const sid = decodeURIComponent(m[1]);
  const out = m[2] === "screen" ? screens[sid] || { state: "empty", kind: "box", name: sid } : { taken: true, label: "Yes", screen: { state: "empty", kind: "box" } };
  return { status: 200, json: async () => out };
};
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = () => 0; // no 3 s poll in the test: it calls checkNow itself

const { mountNeedsYou } = await import("../needsyou.js");

const prompt = (name, fp, question = "Do you want to proceed?") => ({ state: "none", kind: "choice", numbered: true, name, machine: "mac1", fingerprint: fp,
  question, context: [question], lines: [question],
  options: [{ n: 1, index: 0, label: "Yes" }, { n: 2, index: 1, label: "No" }] });
const row = (sid, st = "idle", mode = "relay") => ({ session_id: sid, name: sid, mode, state: st });

let rows = [row("OPEN"), row("BOT", "needs_attention")];
let active = "OPEN";
let popups = true;
const ny = mountNeedsYou({ activeId: () => active, rows: () => rows, row: (sid) => rows.find((r) => r.session_id === sid) || null,
  popups: () => popups });
ny.armMs = 0;
globalThis.setInterval = realSetInterval;
const card = ny.card;
const answers = () => calls.filter((c) => /\/answer$/.test(c.url));
const shown = () => (card.hidden ? null : card.dataset.sid);

let n = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test("a session blocked on a prompt pops up while another session is open", async () => {
  screens.BOT = prompt("BOT", "fp-bot-1");
  await ny.checkNow();
  assert.equal(shown(), "BOT");
  assert.equal(card.dataset.popup, "1");
  assert.match(card.textContent, /BOT on mac1/); // who is asking
  assert.match(card.textContent, /Do you want to proceed\?/); // the question
  assert.deepEqual(card.querySelectorAll(".ny-btn").map((b) => b.textContent), ["Yes", "No"]); // the choices
  assert.equal(answers().length, 0); // shown, never answered by itself
});

test("it stays up whichever session he moves to", async () => {
  rows.push(row("THIRD"));
  active = "THIRD";
  await ny.checkNow();
  assert.equal(shown(), "BOT");
  active = "OPEN";
  await ny.checkNow();
  assert.equal(shown(), "BOT");
});

test("a tap answers with that choice and the prompt's fingerprint, through the existing answer path", async () => {
  card.querySelectorAll(".ny-btn").find((b) => b.dataset.choice === "1").click();
  await new Promise((r) => setTimeout(r, 0));
  const a = answers();
  assert.equal(a.length, 1);
  assert.equal(a[0].method, "POST");
  assert.match(a[0].url, /api\/sessions\/BOT\/answer$/);
  assert.deepEqual(a[0].body, { fingerprint: "fp-bot-1", choice: 1 });
  assert.match(card.textContent, /Done: Yes/);
});

test("answered elsewhere: the prompt is gone from the terminal, the pop-up clears", async () => {
  ny.close();
  screens.BOT = prompt("BOT", "fp-bot-2");
  await ny.checkNow();
  assert.equal(shown(), "BOT");
  screens.BOT = { state: "empty", kind: "box", name: "BOT" }; // answered at the Mac
  await ny.checkNow();
  assert.equal(shown(), null);
});

test("the session no longer blocked (its row moved on): the pop-up clears", async () => {
  screens.BOT = prompt("BOT", "fp-bot-3");
  await ny.checkNow();
  assert.equal(shown(), "BOT");
  rows.find((r) => r.session_id === "BOT").state = "working";
  await ny.checkNow();
  assert.equal(shown(), null);
  rows.find((r) => r.session_id === "BOT").state = "needs_attention";
});

test("Close puts it away without answering; it does not come back; the need line opens it again", async () => {
  await ny.checkNow();
  assert.equal(shown(), "BOT");
  const before = answers().length;
  card.querySelector(".ny-close").click();
  assert.equal(shown(), null);
  for (let i = 0; i < 3; i++) await ny.checkNow();
  assert.equal(shown(), null);
  assert.equal(answers().length, before); // Close never answers
  await ny.open("BOT"); // the Sessions list's need line
  assert.equal(shown(), "BOT");
  assert.equal(answers().length, before);
  ny.close();
});

test("a new prompt in the same session pops up again after a Close", async () => {
  screens.BOT = prompt("BOT", "fp-bot-4", "Do you want to create poem.txt?");
  await ny.checkNow();
  assert.equal(shown(), "BOT");
  assert.match(card.textContent, /poem\.txt/);
  card.querySelector(".ny-close").click();
});

test("several blocked sessions take turns: closing one shows the next", async () => {
  rows.push(row("BOT2", "needs_attention"));
  screens.BOT2 = prompt("BOT2", "fp-bot2-1");
  for (let i = 0; i < 3 && shown() !== "BOT2"; i++) await ny.checkNow();
  assert.equal(shown(), "BOT2");
  card.querySelector(".ny-close").click();
  for (let i = 0; i < 3; i++) await ny.checkNow();
  assert.equal(shown(), null); // both put away
});

test("the open session's own prompt comes first", async () => {
  screens.BOT2 = prompt("BOT2", "fp-bot2-2");
  await ny.checkNow();
  await ny.checkNow();
  assert.equal(shown(), "BOT2");
  rows.find((r) => r.session_id === "OPEN").state = "needs_attention";
  screens.OPEN = prompt("OPEN", "fp-open-1");
  await ny.checkNow();
  assert.equal(shown(), "OPEN");
  assert.equal(card.dataset.popup, "");
  screens.OPEN = { state: "empty", kind: "box" };
  rows.find((r) => r.session_id === "OPEN").state = "idle";
  await ny.checkNow();
  for (let i = 0; i < 3 && shown() !== "BOT2"; i++) await ny.checkNow();
  assert.equal(shown(), "BOT2"); // then the other one again
});

test("pop-ups off: other sessions' prompts do not pop up; the open session's still shows", async () => {
  popups = false;
  await ny.checkNow();
  assert.equal(shown(), null);
  rows.find((r) => r.session_id === "OPEN").state = "needs_attention";
  screens.OPEN = prompt("OPEN", "fp-open-2");
  await ny.checkNow();
  assert.equal(shown(), "OPEN");
  rows.find((r) => r.session_id === "OPEN").state = "idle";
  screens.OPEN = { state: "empty", kind: "box" };
  await ny.checkNow();
  popups = true;
});

test("text left in another session's box is not a pop-up", async () => {
  rows = [row("OPEN"), row("TYPER", "needs_attention")];
  screens.TYPER = { state: "typed", kind: "box", name: "TYPER", fingerprint: "fp-typed", whose: "other", typed: "half a thought", options: [], lines: [] };
  for (let i = 0; i < 2; i++) await ny.checkNow();
  assert.equal(shown(), null);
  assert.ok(ny.note.hidden);
});

test("a sign-in prompt in another session pops up with no buttons (it needs him at the Mac)", async () => {
  rows = [row("OPEN"), row("SECRET", "needs_attention")];
  screens.SECRET = { state: "none", kind: "text", name: "SECRET", fingerprint: "fp-s", needs_mac: true, options: [], lines: ["Paste code here if prompted >"] };
  await ny.checkNow();
  assert.equal(shown(), "SECRET");
  assert.equal(card.querySelectorAll(".ny-btn").length, 0);
  ny.close();
});

test("nothing is answered while the page is hidden", async () => {
  rows = [row("OPEN"), row("BOT", "needs_attention")];
  screens.BOT = prompt("BOT", "fp-bot-9");
  await ny.checkNow();
  assert.equal(shown(), "BOT");
  const before = answers().length;
  document.visibilityState = "hidden";
  card.querySelectorAll(".ny-btn")[0].click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(answers().length, before);
  document.visibilityState = "visible";
});

for (const [name, fn] of tests) {
  await fn();
  n++;
  console.log(`ok - ${name}`);
}
console.log(`\n${n} passed`);
