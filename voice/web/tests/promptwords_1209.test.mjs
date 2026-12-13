// Run: node web/tests/promptwords_1209.test.mjs
// The card's words after Casey used it live (Dec 9, 2026, 4:29 to 4:45 AM): [the owner's words, omitted]
// , "wording that just is not going to fly with non-technical users", [the owner's words, omitted]
// A known screen has its own plain title, one sentence of facts and a line
// under every option; only the usual option stands out; switches are never buttons; a screen the app
// could not read says what he can do; his held message says why in plain words. Tiny fake page.
import assert from "node:assert/strict";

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
  before() {}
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
const screens = {};
globalThis.fetch = async (url) => {
  const m = /api\/sessions\/([^/]+)\/(screen|answer)/.exec(url);
  const out = m[2] === "screen" ? screens[decodeURIComponent(m[1])] || { state: "empty", kind: "box" } : { taken: true };
  return { status: 200, json: async () => out };
};
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = () => 0;
const { mountNeedsYou, cardModel, unclearWords, heldMenuWords, expiredMenuWords, UNREAD_WORDS, matchSpoken } = await import("../needsyou.js");

// What the bridge sends for Otters's account menu under the wake nudge (fleet/tests/fixtures/panes/
// menu_account_nudge.txt, read by fleet/paneprompt.py and fleet/menuscreens.py).
const ACCOUNT = { state: "none", kind: "choice", numbered: false, name: "Otters", machine: "bluemac", fingerprint: "fp-a", prompt_key: "fp-a",
  title: "This session belongs to another account", screen_id: "account_mismatch", gate: false, about: null, phone: "choice", can_answer: true,
  question: "Started as    owner@example.com Logged in as  fleet@example.com",
  context: ["This session belongs to another account", "Started as    owner@example.com", "Logged in as  fleet@example.com"],
  body: ["Started as    owner@example.com\nLogged in as  fleet@example.com"], lines: ["..."], screen_say: "was started under a different Claude account",
  help: { title: "this agent was started under a different Claude account", say: "was started under a different Claude account",
    text: "It was started as owner@example.com; this Mac is now signed in as fleet@example.com.",
    options: ["Stops this agent.", "Signs this Mac in to a different account.", "Makes a new copy of this agent. It loses its name and voice. Avoid.",
      "Keeps this agent as it is."], usual: [false, false, false, true] },
  options: [{ n: null, index: 0, label: "Exit Claude Code", selected: true, caution: true, at_mac: false },
    { n: null, index: 1, label: "Change login", selected: false, caution: false, at_mac: true, mac_say: "This signs in to an account." },
    { n: null, index: 2, label: "Copy to fleet@example.com and continue", selected: false, caution: false, at_mac: false },
    { n: null, index: 3, label: "Continue, and don't ask again for owner@example.com → fleet@example.com", selected: false, caution: true, at_mac: false }] };

// HouseKit's "Teach auto mode about your environment?" (menu_auto_mode_teach.txt).
const TEACH = { state: "none", kind: "choice", numbered: false, name: "HouseKit", machine: "graymac", fingerprint: "fp-t", prompt_key: "fp-t",
  title: "Teach auto mode about your environment?", screen_id: "auto_mode_teach", gate: false, about: null, phone: "choice", can_answer: true,
  can_cancel: true, question: "Teach auto mode about your environment?", context: ["Teach auto mode about your environment?"], lines: ["..."],
  body: ["Claude Code reads this project, ..."],
  help: { title: "", say: "offers to study this project to make its automatic mode smarter",
    text: "Claude offers to study this project and your recent sessions to make its automatic mode smarter. Optional. Cancel skips it.",
    options: ["", "", "", "Starts the study with the switches as shown."], usual: [false, false, false, false] },
  options: [{ n: null, index: 0, label: "How you use Claude here     Mixed", selected: false, toggle: { name: "How you use Claude here", value: "Mixed" } },
    { n: null, index: 1, label: "Also scan shell history     on", selected: true, toggle: { name: "Also scan shell history", value: "on" } },
    { n: null, index: 2, label: "Also scan your other repos  off", selected: false, toggle: { name: "Also scan your other repos", value: "off" } },
    { n: null, index: 3, label: "Continue", selected: false, toggle: null }] };

let n = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test("a known screen: its own plain title and one sentence of facts, never 'asking for permission'", () => {
  const m = cardModel(ACCOUNT);
  assert.equal(m.title, "Otters: this agent was started under a different Claude account");
  assert.equal(m.helpText, "It was started as owner@example.com; this Mac is now signed in as fleet@example.com.");
  assert.doesNotMatch(m.title, /permission/);
});

test("every option has its line, only the usual one is marked, nothing in the warning colour", () => {
  const m = cardModel(ACCOUNT);
  assert.deepEqual(m.options.map((o) => o.help), ACCOUNT.help.options);
  assert.deepEqual(m.options.map((o) => o.usual), [false, false, false, true]);
  assert.deepEqual(m.options.map((o) => o.caution), [false, false, false, false]); // Exit and Continue were both drawn so
  // An unknown screen keeps its caution marks (a permission's "don't ask again").
  assert.equal(cardModel({ ...ACCOUNT, screen_id: null, help: null }).options[0].caution, true);
});

test("a known screen with option lines and no screen line still shows the lines (the account menu's second screen)", () => {
  const m = cardModel({ ...ACCOUNT, screen_id: "continue_session", title: "Continue this session as b@y.com?",
    help: { text: "", title: "", options: ["Keeps this agent as it is, under the account you are signed in to now.", "Returns to the previous choices."], usual: [true, false] },
    options: [{ n: null, index: 0, label: "Continue", selected: false }, { n: null, index: 1, label: "Go Back", selected: true }] });
  assert.equal(m.title, "Otters: Continue this session as b@y.com?");
  assert.deepEqual(m.options.map((o) => o.help), ["Keeps this agent as it is, under the account you are signed in to now.", "Returns to the previous choices."]);
  assert.deepEqual(m.options.map((o) => o.usual), [true, false]);
});

test("switches are shown with their value, never as buttons, and never picked by voice", () => {
  const m = cardModel(TEACH);
  assert.equal(m.title, "HouseKit: Teach auto mode about your environment?");
  assert.deepEqual(m.options.filter((o) => o.toggle).map((o) => [o.toggle.name, o.toggle.value]),
    [["How you use Claude here", "Mixed"], ["Also scan shell history", "on"], ["Also scan your other repos", "off"]]);
  assert.equal(matchSpoken("continue", m.options.filter((o) => !o.toggle)), 4);
  assert.equal(matchSpoken("also scan shell history", m.options.filter((o) => !o.toggle)), null);
});

test("a screen the app could not read says what he can do", () => {
  const m = cardModel({ state: "none", kind: "text", name: "Sketch2CNC", lines: ["?"] }, { asked: true });
  assert.equal(m.title, "Sketch2CNC is asking something");
  assert.equal(m.text, "This agent's screen is asking something the app could not read. Open it to see the screen and answer with the keys below.");
  assert.equal(UNREAD_WORDS, m.text);
  assert.equal(unclearWords({ options: [] }), "Part of this agent's screen could not be read. Open it to see the whole screen. Answer it there.");
});

test("his held message says why in plain words, with the agent's proper name", () => {
  assert.equal(heldMenuWords("Sketch2CNC"),
    "Not delivered yet: Sketch2CNC is waiting for an answer to a question on its screen. Answer it above and this sends itself.");
  assert.match(heldMenuWords("[fleet] You have 1 unread"), /^Not delivered yet: The agent is waiting/);
});

test("a send the 24-hour cap ended behind a question says so, never that the agent stopped (Dec 12)", () => {
  assert.equal(expiredMenuWords("FitBot"),
    "Not sent: it waited a day behind a question on FitBot's screen.");
  assert.equal(expiredMenuWords("[fleet] You have 1 unread"),
    "Not sent: it waited a day behind a question on the agent's screen.");
});

const ny = mountNeedsYou({ activeId: () => "B", rows: () => [{ session_id: "B", name: "Otters", mode: "relay", state: "needs_attention" }],
  row: () => ({ session_id: "B", name: "Otters", mode: "relay", state: "needs_attention" }) });
ny.armMs = 0;
globalThis.setInterval = realSetInterval;
const card = ny.card;

test("on the page: the facts in view, the raw lines only under Details, one outlined usual button", async () => {
  screens.B = ACCOUNT;
  await ny.checkNow();
  assert.equal(card.hidden, false);
  assert.equal(card.querySelector(".ny-title").textContent, "Otters: this agent was started under a different Claude account");
  assert.equal(card.querySelector(".ny-help").parent, card);
  for (const raw of card.querySelectorAll("ny-ctx, ny-cmd")) assert.equal(raw.parent.className, "ny-all-body"); // Details only
  assert.equal(card.children.some((c) => c.className.includes("ny-ctx") || c.className === "ny-cmdbox"), false);
  assert.equal(card.querySelectorAll("ny-caution").length, 0);
  assert.deepEqual(card.querySelectorAll("ny-btn").filter((b) => b.dataset.choice).map((b) => b.classList.contains("ny-usual-btn")),
    [false, false, false, true]);
  assert.equal(card.textContent.includes("Please read and act on them"), false);
});

test("on the page: switches as rows with their value; Continue and Cancel are the only answers", async () => {
  ny.close();
  screens.B = TEACH;
  await ny.checkNow();
  const toggles = card.querySelectorAll("ny-toggle");
  assert.deepEqual(toggles.map((t) => t.textContent), ["How you use Claude hereMixed", "Also scan shell historyon", "Also scan your other reposoff"]);
  assert.equal(toggles.some((t) => t.tagName === "BUTTON"), false);
  const answers = card.querySelectorAll("ny-btn").filter((b) => b.dataset.choice || b.dataset.act === "cancel");
  assert.deepEqual(answers.map((b) => b.dataset.choice || b.dataset.act), ["4", "cancel"]);
  assert.equal(card.querySelector(".ny-help").textContent, TEACH.help.text);
});

for (const [name, fn] of tests) {
  await fn();
  n++;
  console.log(`ok - ${name}`);
}
ny.stop();
console.log(`${n} passed`);
process.exit(0);
