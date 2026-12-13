// Run: node web/tests/blockedpopup.test.mjs
// The needs-you card as a pop-up for a prompt in a session he is not looking at (needsyou.js,
// 2026-11-26): a blocked session pops up whichever session is open, it clears when answered or
// gone, Close puts it away without answering, several take turns, the setting turns it off.
// A tiny fake page stands in for the browser (no Chrome needed); tests/needsyou.check.mjs and
// tests/blockedpopup.check.mjs show it on a real page.
import assert from "node:assert/strict";

// ---------- a tiny fake DOM: just what needsyou.js touches ----------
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
let answerScreen = null; // what the answer's own screen read says (default: the prompt is gone)
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : null });
  const m = /api\/sessions\/([^/]+)\/(screen|answer)/.exec(url);
  const sid = decodeURIComponent(m[1]);
  const out = m[2] === "screen" ? screens[sid] || { state: "empty", kind: "box", name: sid } : { taken: true, label: "Yes", screen: answerScreen || { state: "empty", kind: "box" } };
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
// Another session's card opens small since 2026-12-09 ("This pop-up blocked everything"): one line
// in the page's flow (tests/cardminimize.test.mjs). Here he opens it with one press, as he would,
// and the card's behaviour is checked as before.
const chip = ny.chip;
const shown = () => {
  if (card.hidden && !chip.hidden) chip.querySelector(".ny-chip-open").click();
  return card.hidden ? null : card.dataset.sid;
};
// Close on whichever is up, the card or its small line: the same one press.
const closeNow = () => (card.hidden ? chip : card).querySelector(".ny-close").click();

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
  // One press (Casey, Dec 6): the pop-up is gone at the tap; no [the owner's words, omitted] card to close.
  assert.equal(shown(), null);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(shown(), null);
});

test("one press: a read that still shows the answered prompt does not bring it back; a double tap sends one answer", async () => {
  screens.BOT = prompt("BOT", "fp-bot-onepress");
  answerScreen = screens.BOT; // the Mac took it; its screen has not redrawn yet
  await ny.checkNow();
  assert.equal(shown(), "BOT");
  const before = answers().length;
  const b = card.querySelectorAll(".ny-btn").find((x) => x.dataset.choice === "2");
  b.click();
  b.click(); // the second tap of a double tap
  assert.equal(shown(), null); // gone at the tap, before the Mac answers
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(answers().length, before + 1);
  for (let i = 0; i < 2; i++) await ny.checkNow(); // the terminal has not redrawn yet
  assert.equal(shown(), null);
  screens.BOT = { state: "empty", kind: "box", name: "BOT" };
  answerScreen = null;
  await ny.checkNow();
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
  closeNow();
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
  closeNow();
});

test("several blocked sessions take turns: closing one shows the next", async () => {
  rows.push(row("BOT2", "needs_attention"));
  screens.BOT2 = prompt("BOT2", "fp-bot2-1");
  for (let i = 0; i < 3 && shown() !== "BOT2"; i++) await ny.checkNow();
  assert.equal(shown(), "BOT2");
  closeNow();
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

// ---------- the self-blocking countdown (2026-12-04, Sketch2CNC: [the owner's words, omitted]) ----------
// Claude Code counts down in an unattended session's permission prompt. The bridge leaves the
// countdown out of the prompt's fingerprint and gives it apart (paneprompt.py), so the card is one
// card for the whole wait: its line ticks in place, Close holds, and an answer is sent.
const { countdownWords } = await import("../needsyou.js");
const ticking = (left, fp = "fp-cd", question = "Do you want to proceed?") => ({ ...prompt("CD", fp, question),
  about: { kind: "command", what: "wants to run a command to delete files (rm ...)", command: "rm -f out/front_cu.pdf",
    target: "Export the front copper as PDF and PNG on greenmac", hint: "Heads up: it looks like this may delete files (rm).", risk: "change" },
  countdown: { seconds: left, exact: true, text: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` } });
const cdLine = () => card.querySelector(".ny-countdown");

test("the countdown in plain words", () => {
  assert.equal(countdownWords({ seconds: 82, exact: true, text: "1:22" }, 82000), "Blocks itself in 1:22");
  assert.equal(countdownWords({ seconds: 82, exact: true, text: "1:22" }, 8500), "Blocks itself in 0:09");
  assert.equal(countdownWords({ seconds: 2, exact: true, text: "0:02" }, -50), "Blocks itself now");
  assert.equal(countdownWords({ seconds: 120, exact: false, text: "about 2 minutes" }, 0), "Blocks itself in about 2 minutes");
  assert.equal(countdownWords(null, 0), "");
});

test("a counting-down prompt is one card: never redrawn, its countdown line changes in place", async () => {
  ny.close();
  rows = [row("OPEN"), row("CD", "needs_attention")];
  screens.CD = ticking(82);
  await ny.checkNow();
  assert.equal(shown(), "CD");
  const yes = card.querySelectorAll(".ny-btn")[0];
  assert.equal(cdLine().textContent, "Blocks itself in 1:22");
  assert.ok(!cdLine().hidden);
  assert.doesNotMatch(card.querySelector(".ny-q").textContent, /automatically|unattended/); // not in the body
  const actions = card.querySelector(".ny-actions").children;
  assert.equal(actions[actions.length - 1], cdLine()); // under the buttons: it never moves them
  screens.CD = ticking(81);
  await ny.checkNow();
  assert.equal(card.querySelectorAll(".ny-btn")[0], yes); // the same card, the same buttons
  assert.equal(cdLine().textContent, "Blocks itself in 1:21");
  screens.CD = ticking(80);
  await ny.checkNow();
  yes.click(); // answered while it counts: sent with the prompt's one fingerprint
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(answers().at(-1).body, { fingerprint: "fp-cd", choice: 1 });
  ny.close();
});

test("the countdown gone while the same prompt stays: its line keeps its row, nothing moves", async () => {
  ny.close();
  screens.CD = ticking(30, "fp-cd-keep");
  await ny.checkNow();
  assert.equal(shown(), "CD");
  const yes = card.querySelectorAll(".ny-btn")[0];
  screens.CD = { ...ticking(30, "fp-cd-keep"), countdown: null };
  await ny.checkNow();
  assert.equal(card.querySelectorAll(".ny-btn")[0], yes); // the same card
  assert.ok(!cdLine().hidden); // not collapsed: a scrolled card never shifts under his finger
  assert.equal(cdLine().style.visibility, "hidden");
  screens.CD = ticking(20, "fp-cd-keep");
  await ny.checkNow();
  assert.equal(cdLine().style.visibility, "");
  assert.equal(cdLine().textContent, "Blocks itself in 0:20");
  ny.close();
});

test("Close closes it at once and it stays closed while the countdown ticks; nothing is answered", async () => {
  screens.CD = ticking(70, "fp-cd2");
  await ny.checkNow();
  assert.equal(shown(), "CD");
  const before = answers().length;
  closeNow();
  assert.equal(shown(), null);
  for (const left of [69, 66, 63, 60]) {
    screens.CD = ticking(left, "fp-cd2");
    await ny.checkNow();
    assert.equal(shown(), null);
  }
  assert.equal(answers().length, before);
});

test("a read on its way when he closes never brings the card back", async () => {
  await ny.open("CD"); // he opened it himself (the need line)
  assert.equal(shown(), "CD");
  const going = ny.checkNow(); // reads the terminal again
  closeNow();
  await going;
  assert.equal(shown(), null);
  await ny.checkNow();
  assert.equal(shown(), null);
});

test("the prompt gone from the terminal: the card goes by itself, and the same prompt asked again shows", async () => {
  screens.CD = { state: "empty", kind: "box", name: "CD", fingerprint: "fp-empty" }; // auto-blocked, or answered at the Mac
  await ny.checkNow();
  assert.equal(shown(), null);
  screens.CD = ticking(90, "fp-cd2"); // the agent asks the very same thing again
  await ny.checkNow();
  assert.equal(shown(), "CD");
  screens.CD = { state: "empty", kind: "box", name: "CD", fingerprint: "fp-empty" };
  await ny.checkNow();
  assert.equal(shown(), null); // up and not closed: it goes as soon as the prompt is gone
});

test("closed, then the session moved on (its row no longer waits): the same prompt later shows again", async () => {
  screens.CD = ticking(50, "fp-cd3");
  await ny.checkNow();
  closeNow();
  rows.find((r) => r.session_id === "CD").state = "working";
  await ny.checkNow();
  await ny.checkNow();
  rows.find((r) => r.session_id === "CD").state = "needs_attention";
  screens.CD = ticking(90, "fp-cd3");
  await ny.checkNow();
  assert.equal(shown(), "CD");
});

test("a really different prompt: refused, and the card shows that one with 'The terminal changed'", async () => {
  const first = ticking(40, "fp-cd-other");
  const other = { ...first, about: { ...first.about, command: "rm -rf out && make front-copper" } }; // another command came up
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => /\/answer$/.test(url)
    ? (calls.push({ url: String(url), method: init.method, body: JSON.parse(init.body) }),
      { status: 409, json: async () => ({ detail: "the terminal no longer shows that prompt", code: "changed", screen: other }) })
    : real(url, init);
  try {
    card.querySelectorAll(".ny-btn")[0].click();
    await new Promise((r) => setTimeout(r, 0));
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(shown(), "CD");
  assert.match(card.textContent, /rm -rf out && make front-copper/);
  assert.equal(card.querySelector(".ny-status").textContent, "The terminal changed. Check it again.");
  assert.equal(cdLine().textContent, "Blocks itself in 0:40");
  ny.close();
});

for (const [name, fn] of tests) {
  await fn();
  n++;
  console.log(`ok - ${name}`);
}
console.log(`\n${n} passed`);
