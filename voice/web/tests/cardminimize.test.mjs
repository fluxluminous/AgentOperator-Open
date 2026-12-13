// Run: node web/tests/cardminimize.test.mjs
// The needs-you card never blocks the app (Casey, 2026-12-09, 4:43 AM: [the owner's words, omitted]
//
// ). Minimize and Close always in view; small, it is one line
// in the page's flow ("Otters needs an answer") that one press opens; another agent's card opens
// small; Close still puts that prompt away on the first press; under the Sessions drawer.
// A tiny fake page (no Chrome).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

class El {
  constructor(tag) {
    Object.assign(this, { tagName: tag.toUpperCase(), children: [], parent: null, className: "", hidden: false, dataset: {}, attrs: {}, listeners: {}, style: {}, _text: "" });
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
globalThis.document = { body, visibilityState: "visible", createElement: (t) => new El(t), querySelector: () => null, addEventListener() {} };
const store = { "agentoperator.deviceToken": "tok" };
globalThis.localStorage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => (store[k] = v), removeItem: (k) => delete store[k] };
globalThis.window = {};

const calls = [];
const screens = {};
let answerScreen = null;
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : null });
  const m = /api\/sessions\/([^/]+)\/(screen|answer|keys|secret)/.exec(url);
  const sid = decodeURIComponent(m[1]);
  const out = m[2] === "screen" ? screens[sid] || { state: "empty", kind: "box", name: sid }
    : { taken: true, label: "x", screen: answerScreen || { state: "empty", kind: "box" } };
  return { status: 200, json: async () => out };
};
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = () => 0;

const { mountNeedsYou, chipWords, startsSmall } = await import("../needsyou.js");

const MENU = (name, fp) => ({ state: "none", kind: "choice", numbered: false, name, machine: "bluemac", fingerprint: fp, prompt_key: `pk-${fp}`,
  title: "This session belongs to another account", screen_id: "account_mismatch", gate: false, about: null, phone: "choice", can_answer: true,
  question: "", context: [], lines: ["..."],
  options: [{ n: null, index: 0, label: "Exit Claude Code", selected: true }, { n: null, index: 1, label: "Change login", selected: false },
    { n: null, index: 2, label: "Copy to b@y.com and continue", selected: false },
    { n: null, index: 3, label: "Continue, and don't ask again for a@x.com → b@y.com", selected: false }] });

let n = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const tick = () => new Promise((r) => setTimeout(r, 0));

let active = "HEALTH";
const rows = [{ session_id: "HEALTH", name: "FitBot", mode: "relay", state: "idle" },
  { session_id: "OTTERS", name: "Otters", mode: "relay", state: "needs_attention" }];
const ny = mountNeedsYou({ activeId: () => active, rows: () => rows, row: (sid) => rows.find((r) => r.session_id === sid) || null });
ny.armMs = 0;
globalThis.setInterval = realSetInterval;
const { card, chip } = ny;

test("the words: one line with the agent's proper name", () => {
  assert.equal(chipWords("Otters"), "Otters needs an answer");
  assert.equal(chipWords("[fleet] You have 1 unread fleet inbox message"), "An agent needs an answer");
  assert.equal(chipWords(""), "An agent needs an answer");
});

test("which cards open small: another agent's, unless he asked for it; his own choice wins", () => {
  assert.equal(startsSmall({ popup: true }), true); // another agent's prompt over the one he is in
  assert.equal(startsSmall({ popup: false }), false); // the session he is looking at
  assert.equal(startsSmall({ popup: true, pinned: true }), false); // he tapped its notice to see it here
  assert.equal(startsSmall({ popup: true, asked: true }), false); // he opened it (its need line)
  assert.equal(startsSmall({ popup: false, chosen: true }), true); // he made it small
  assert.equal(startsSmall({ popup: true, chosen: false }), false); // he opened it
});

test("another agent's card (Otters while he is in FitBot) opens small: one line, nothing covered", async () => {
  screens.OTTERS = MENU("Otters", "fp-b1");
  await ny.checkNow();
  assert.equal(card.hidden, true); // not the big card over his conversation
  assert.equal(chip.hidden, false);
  assert.equal(chip.querySelector(".ny-chip-open").textContent, "Otters needs an answer");
  assert.equal(chip.querySelectorAll(".ny-close").length, 1);
  assert.equal(chip.parent, body); // in the page's flow (above the status line on the real page), never a fixed float
  // it stays small on the next checks
  await ny.checkNow();
  assert.equal(card.hidden, true);
  assert.equal(chip.hidden, false);
});

test("one press on the line opens the card, with Minimize and Close in its head; Minimize makes it small again", async () => {
  chip.querySelector(".ny-chip-open").click();
  assert.equal(card.hidden, false);
  assert.equal(chip.hidden, true);
  const head = card.children[0];
  assert.equal(head.className, "ny-head");
  assert.equal(head.querySelector(".ny-min").textContent, "Minimize");
  assert.equal(head.querySelector(".ny-close").textContent, "Close");
  assert.equal(card.querySelectorAll(".ny-btn").filter((b) => b.dataset.choice).length, 4);
  await ny.checkNow(); // his choice holds across checks
  assert.equal(card.hidden, false);
  head.querySelector(".ny-min").click();
  assert.equal(card.hidden, true);
  assert.equal(chip.hidden, false);
  await ny.checkNow();
  assert.equal(card.hidden, true); // still small
  assert.equal(calls.filter((c) => /\/answer$/.test(c.url)).length, 0); // nothing answered by any of it
});

test("going to that agent's session with no choice of his opens it; asking for it (its need line) opens it too", async () => {
  ny.close();
  screens.OTTERS = MENU("Otters", "fp-b2");
  await ny.checkNow();
  assert.equal(chip.hidden, false); // small over FitBot
  active = "OTTERS";
  await ny.checkNow();
  assert.equal(card.hidden, false); // his own session's prompt: open
  assert.equal(chip.hidden, true);
  active = "HEALTH";
  await ny.checkNow();
  assert.equal(card.hidden, true); // back in FitBot: small again
  await ny.open("OTTERS"); // the Sessions list's need line
  assert.equal(card.hidden, false);
});

test("Close on the small line puts that prompt away for good on the first press", async () => {
  ny.close();
  screens.OTTERS = MENU("Otters", "fp-b3");
  await ny.checkNow();
  chip.querySelector(".ny-close").click();
  assert.equal(chip.hidden, true);
  assert.equal(card.hidden, true);
  await ny.checkNow();
  await ny.checkNow();
  assert.equal(chip.hidden, true); // the same prompt stays closed
  assert.equal(card.hidden, true);
});

test("after his answer on an open card, the next question opens too (not small)", async () => {
  ny.close();
  screens.OTTERS = MENU("Otters", "fp-b4");
  await ny.checkNow();
  chip.querySelector(".ny-chip-open").click();
  answerScreen = { ...MENU("Otters", "fp-b5"), title: "Continue this session as b@y.com?", screen_id: "continue_session",
    options: [{ n: null, index: 0, label: "Continue", selected: false }, { n: null, index: 1, label: "Go Back", selected: true }] };
  card.querySelectorAll(".ny-btn").find((b) => b.dataset.choice === "4").click();
  await tick();
  await tick();
  assert.equal(card.hidden, false);
  assert.deepEqual(card.querySelectorAll(".ny-btn").filter((b) => b.dataset.choice).map((b) => b.textContent.split(/(?=[A-Z][a-z]+ this)/)[0]),
    ["Continue", "Go Back"]);
  answerScreen = null;
});

test("the styles: under the Sessions drawer and sheets, head always in view, the small line in the flow", () => {
  const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "styles.css"), "utf8");
  const rule = (sel) => (css.match(new RegExp(`(?:^|\\n)${sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`)) || [])[1] || "";
  const z = Number((/z-index:\s*(\d+)/.exec(rule(".ny-card")) || [])[1]);
  assert.ok(z >= 20 && z <= 45, `the card is a float over the transcript (20-45), got ${z}`);
  assert.ok(z < 55, "under the Sessions drawer (55-56): he can always get to another session");
  assert.match(rule(".ny-card > .ny-head"), /position:\s*sticky/);
  assert.doesNotMatch(rule(".ny-chip"), /position:\s*(?:fixed|absolute)/);
});

for (const [name, fn] of tests) {
  await fn();
  n++;
  console.log(`ok - ${name}`);
}
ny.stop();
console.log(`${n} passed`);
process.exit(0);
