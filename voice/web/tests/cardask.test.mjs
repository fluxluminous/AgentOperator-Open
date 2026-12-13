// Run: node web/tests/cardask.test.mjs
// "Ask about this" on every prompt card (cardask.js, L-211, Casey, Dec 9, 2026, 4:48 AM: [the owner's words, omitted]
//
// ). A tiny fake page (no Chrome): the control is on every card kind (terminal
// prompts, approvals, Mac dialogs), a question carries the card's context, the answer lands on the card,
// the card's own buttons stay usable while it waits, one press on an answer still closes the card and
// ends the chat, Minimize keeps the thread, failure says why and Try again asks again.
import assert from "node:assert/strict";

// ---------- a tiny fake DOM ----------
class El {
  constructor(tag) {
    Object.assign(this, { tagName: tag.toUpperCase(), children: [], parent: null, className: "", hidden: false, dataset: {}, attrs: {},
      listeners: {}, style: {}, _text: "", value: "", focused: 0 });
  }
  get classList() {
    const self = this;
    const list = () => self.className.split(/\s+/).filter(Boolean);
    return { contains: (c) => list().includes(c), add: (c) => (self.className = [...new Set([...list(), c])].join(" ")),
      remove: (c) => (self.className = list().filter((x) => x !== c).join(" ")),
      toggle: (c, on) => ((on ?? !list().includes(c)) ? this.classList.add(c) : this.classList.remove(c)) };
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
  replaceWith(n) {
    const p = this.parent;
    if (!p) return;
    p.children.splice(p.children.indexOf(this), 1, n);
    n.parent = p;
    this.parent = null;
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  addEventListener(t, fn) {
    (this.listeners[t] ||= []).push(fn);
  }
  fire(t, ev = {}) {
    for (const fn of this.listeners[t] || []) fn({ target: this, preventDefault() {}, stopPropagation() {}, ...ev });
  }
  click() {
    this.fire("click");
  }
  focus() {
    this.focused++;
  }
  scrollIntoView() {}
  all() {
    return this.children.flatMap((c) => (c instanceof El ? [c, ...c.all()] : []));
  }
  querySelectorAll(sel) {
    const want = sel.split(",").map((x) => x.trim().replace(/^main/, "").split(".").filter(Boolean));
    return this.all().filter((e) => want.some((w) => w.every((c) => e.classList.contains(c))));
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
}
class Text_ {
  constructor(t) {
    this.textContent = String(t);
    this.parent = null;
  }
}
const body = new El("body");
const main = new El("main");
main.className = "main";
body.append(main);
globalThis.document = { body, visibilityState: "visible", createElement: (t) => new El(t), createTextNode: (t) => new Text_(t),
  querySelector: (s) => (s === "main.main" ? main : null), addEventListener() {}, getElementById: () => null };
const store = { "agentoperator.deviceToken": "tok" };
globalThis.localStorage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => (store[k] = v), removeItem: (k) => delete store[k] };
globalThis.window = globalThis;

// ---------- a fake bridge ----------
const calls = [];
const screens = {};
let askReply = (body) => ({ status: 200, body: { ok: true, id: `ca-0000000${calls.filter((c) => c.path === "api/cardask").length}`, state: "waiting" } });
const asks = {}; // id -> what GET answers
globalThis.fetch = async (url, init = {}) => {
  const path = String(url);
  const body = init.body ? JSON.parse(init.body) : null;
  calls.push({ path, method: init.method, body, auth: init.headers?.Authorization });
  let out = { status: 200, body: {} };
  if (path === "api/cardask") out = askReply(body);
  else if (/^api\/cardask\/[^/]+$/.test(path)) out = asks[decodeURIComponent(path.split("/")[2])] || { status: 200, body: { state: "waiting" } };
  else if (/\/close$/.test(path)) out = { status: 200, body: { ok: true } };
  else if (/\/screen$/.test(path)) out = { status: 200, body: screens[decodeURIComponent(path.split("/")[2])] || { state: "empty", kind: "box" } };
  else if (/\/answer$/.test(path)) out = { status: 200, body: { taken: true, screen: { state: "empty", kind: "box" } } };
  else if (/api\/approvals$/.test(path)) out = { status: 200, body: { approvals: [] } };
  else if (/api\/approvals\/.+\/answer$/.test(path)) out = { status: 200, body: { ok: true } };
  return { status: out.status, json: async () => out.body };
};
// Timers run only when a test says so.
const timers = [];
globalThis.setTimeout = (fn, ms) => (timers.push({ fn, ms }), timers.length);
globalThis.clearTimeout = () => {};
globalThis.setInterval = () => 0;
globalThis.clearInterval = () => {};
const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => queueMicrotask(r));
};
const runTimers = async () => {
  const due = timers.splice(0);
  for (const t of due) await t.fn();
  await flush();
};

const { cardAsk, terminalContext, approvalContext, macDialogContext, stateLine, ASK_WORDS, fmtSecs, SHOW_SECS_AFTER } = await import("../cardask.js");
const { mountNeedsYou } = await import("../needsyou.js");
const { mountApprovals } = await import("../approvals.js");
const { macCardModel } = await import("../macdialogs.js");

let n = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const cardPosts = () => calls.filter((c) => c.path === "api/cardask");

const PERM = { state: "none", kind: "choice", numbered: true, name: "Comets", machine: "bluemac", fingerprint: "fp-perm", prompt_key: "pk-perm",
  gate: true, phone: "choice", can_answer: true, question: "Do you want to proceed?", context: ["rm -rf build && make all"], lines: ["..."],
  about: { kind: "command", what: "wants to run a command", command: "rm -rf build && make all", target: "Clean and rebuild",
    hint: "This may change things: it deletes files.", risk: "change" },
  explain: { state: "ready", what: "It wants to delete the build folder and build again.", why: "You asked for a clean build.", risk: "Little can go wrong." },
  options: [{ n: 1, index: 0, label: "Yes", selected: true }, { n: 2, index: 1, label: "No", selected: false }] };
const KEYS = { state: "none", kind: "choice", name: "Comets", fingerprint: "fp-keys", prompt_key: "pk-keys", phone: "keys", mac_say: "Use the keys below.",
  lines: ["Pick one", "  ❯ A", "    B"], options: [] };
const SECRET = { state: "none", kind: "text", name: "Comets", fingerprint: "fp-pw", prompt_key: "pk-pw", phone: "secret", mac_say: "It asks for a password.",
  ask: "Password:", lines: ["Password:"] };
const TEXT = { state: "none", kind: "text", name: "Comets", fingerprint: "fp-text", prompt_key: "pk-text", lines: ["Press any key"] };
const MENU = { state: "none", kind: "choice", numbered: false, name: "Comets", fingerprint: "fp-acct", prompt_key: "pk-acct", phone: "choice",
  question: "Continue?", context: ["This session belongs to another account"], title: "This session belongs to another account",
  screen_id: "account_mismatch", help: { title: "this agent was started under a different Claude account", text: "Pick how to go on.",
    options: ["Stops this agent.", "Keeps this agent as it is."], usual: [false, true] }, gate: true, about: null, can_answer: true, lines: ["..."],
  options: [{ n: null, index: 0, label: "Exit Claude Code" }, { n: null, index: 1, label: "Continue, and don't ask again" }] };

const ny = mountNeedsYou({ activeId: () => "BRO", rows: () => [{ session_id: "BRO", name: "Comets", mode: "relay", state: "needs_attention" }],
  row: () => ({ session_id: "BRO", name: "Comets", mode: "relay", state: "needs_attention" }), log: (ev, d) => logs.push([ev, d]) });
ny.armMs = 0;
const logs = [];
const card = ny.card;
const show = async (view) => {
  ny.close();
  screens.BRO = view;
  if (view === TEXT) await ny.open("BRO"); // a screen not read as options: a card when he asks for it
  else await ny.checkNow();
};
const openAsk = () => card.querySelector(".ask-open").click();
const askField = () => card.querySelector(".ask-text");
const typeAndAsk = async (text) => {
  const f = askField();
  f.value = text;
  f.fire("input");
  card.querySelector(".ask-send").click();
  await flush();
};

test("every terminal card kind has one 'Ask about this', closed until he presses it", async () => {
  for (const v of [PERM, KEYS, SECRET, TEXT, MENU]) {
    await show(v);
    assert.equal(card.hidden, false, v.fingerprint);
    const b = card.querySelectorAll(".ask-open");
    assert.equal(b.length, 1, v.fingerprint);
    assert.equal(b[0].textContent, "Ask about this");
    assert.equal(card.querySelectorAll(".ask-text").length, 0); // no field until he asks for it
  }
});

test("the control sits below the answers, so the chat never moves a button under his finger", async () => {
  await show(PERM);
  const kids = card.children.map((c) => c.className);
  assert.ok(kids.indexOf("ny-actions") < kids.indexOf("ask-box"));
  assert.ok(kids.indexOf("ask-box") < kids.indexOf("ny-all"));
});

test("a question carries the card's full context, and nothing is sent as a message to any session", async () => {
  await show(PERM);
  openAsk();
  assert.equal(askField().attrs["aria-label"], ASK_WORDS.placeholder);
  assert.equal(askField().placeholder, "Ask the operator about this");
  await typeAndAsk("Is this safe?");
  const p = cardPosts().at(-1);
  assert.equal(p.method, "POST");
  assert.equal(p.auth, "Device tok");
  assert.equal(p.body.question, "Is this safe?");
  const c = p.body.card;
  assert.equal(c.family, "terminal");
  assert.equal(c.who, "Comets");
  assert.equal(c.machine, "bluemac");
  assert.equal(c.sid, "BRO");
  assert.equal(c.key, "pk-perm");
  assert.equal(c.title, "Comets wants to run a command");
  assert.ok(c.text.includes("It wants to delete the build folder and build again. You asked for a clean build. Little can go wrong."));
  assert.deepEqual(c.options.map((o) => o.label), ["Yes", "No"]);
  assert.ok(c.details.includes("rm -rf build && make all"));
  assert.equal(calls.filter((x) => /\/send$|\/answer$|\/keys$/.test(x.path)).length, 0);
});

test("waiting: the state line with the elapsed time; the card's buttons stay usable meanwhile", async () => {
  await show(PERM);
  openAsk();
  await typeAndAsk("What does it delete?");
  const line = () => card.querySelector(".ask-state").textContent;
  assert.equal(line(), "Asking the operator...");
  const item = { state: "waiting", at: Date.now() - 12_000 };
  assert.equal(stateLine(item), "Waiting for the operator, 12 s. It may be busy.");
  assert.equal(stateLine({ state: "waiting", at: Date.now() - (SHOW_SECS_AFTER - 1) * 1000 }), "Asking the operator...");
  assert.equal(fmtSecs(65), "1:05");
  // The answer buttons are there, enabled and not waiting for the chat.
  const yes = card.querySelectorAll(".ny-btn").find((b) => b.dataset.choice === "1");
  assert.ok(yes && !yes.disabled);
  assert.equal(ny.current.sending, false);
});

test("the answer lands on the card as the thread; a follow-up carries the thread", async () => {
  await show(PERM);
  openAsk();
  await typeAndAsk("What does it delete?");
  const id = cardPosts().at(-1).body && "ca-0000000" + cardPosts().length;
  asks[id] = { status: 200, body: { ok: true, id, state: "answered", answer: "Only the build folder. The build makes it again.", secs: 9 } };
  await runTimers();
  const a = card.querySelector(".ask-a");
  assert.equal(a.textContent, "Operator: Only the build folder. The build makes it again.");
  assert.equal(card.querySelector(".ask-q").textContent, "You: What does it delete?");
  assert.equal(card.querySelectorAll(".ask-state").length, 0);
  await typeAndAsk("Should I allow it?");
  assert.deepEqual(cardPosts().at(-1).body.thread, [{ q: "What does it delete?", a: "Only the build folder. The build makes it again." }]);
  assert.ok(logs.some(([ev, d]) => ev === "prompt-ask" && d.what === "answered" && d.id === id));
});

test("one press on an answer closes the card at once and ends the chat (its questions closed at the bridge)", async () => {
  await show(PERM);
  openAsk();
  await typeAndAsk("Hmm?");
  const id = "ca-0000000" + cardPosts().length;
  card.querySelectorAll(".ny-btn").find((b) => b.dataset.choice === "1").click();
  assert.equal(card.hidden, true); // the first press
  await flush();
  assert.ok(calls.some((c) => c.path === `api/cardask/${id}/close` && c.body.why === "answered"));
  const before = calls.length;
  asks[id] = { status: 200, body: { state: "answered", answer: "late" } };
  await runTimers();
  assert.equal(calls.filter((c, i) => i >= before && c.path === `api/cardask/${id}`).length, 0); // no more polling
});

test("Close ends the chat too; the same prompt shown again starts with no thread", async () => {
  await show(MENU);
  openAsk();
  await typeAndAsk("Which one?");
  const id = "ca-0000000" + cardPosts().length;
  card.querySelector(".ny-head").children.find((b) => b.dataset?.act !== "minimize" && b.classList?.contains("ny-close")).click();
  await flush();
  assert.ok(calls.some((c) => c.path === `api/cardask/${id}/close` && c.body.why === "closed"));
  await ny.open("BRO"); // he opens that prompt again himself (its need line)
  assert.equal(card.hidden, false);
  assert.equal(card.querySelectorAll(".ask-q").length, 0);
  assert.ok(card.querySelector(".ask-open")); // closed again, no thread
});

test("Minimize keeps the thread: opened again, the question and its answer are still there", async () => {
  await show({ ...MENU, fingerprint: "fp-acct-min", prompt_key: "pk-acct-min" });
  openAsk();
  await typeAndAsk("What is this?");
  const id = "ca-0000000" + cardPosts().length;
  asks[id] = { status: 200, body: { state: "answered", answer: "It asks which account to use." } };
  await runTimers();
  ny.minimize();
  assert.equal(card.hidden, true);
  ny.expand();
  assert.equal(card.querySelector(".ask-a").textContent, "Operator: It asks which account to use.");
  assert.ok(card.querySelector(".ask-text")); // still open
});

test("failure says why in plain words, and Try again asks the same question again", async () => {
  await show(PERM);
  openAsk();
  askReply = () => ({ status: 200, body: { ok: true, id: "ca-fail0001", state: "failed", why: "no_operator" } });
  await typeAndAsk("Hello?");
  assert.equal(card.querySelector(".ask-state").textContent, "Not sent: the operator is not running.");
  assert.ok(card.querySelector(".ask-state").classList.contains("ask-failed"));
  askReply = () => ({ status: 0, body: null });
  card.querySelector(".ask-retry").click();
  await flush();
  assert.equal(cardPosts().at(-1).body.question, "Hello?");
  assert.equal(card.querySelector(".ask-state").textContent, "Not sent: the operator could not be reached.");
  askReply = () => ({ status: 200, body: { ok: true, id: "ca-retry002", state: "waiting" } });
  card.querySelector(".ask-retry").click();
  await flush();
  assert.equal(card.querySelectorAll(".ask-q").length, 1); // the same question, not a second one
  asks["ca-retry002"] = { status: 200, body: { state: "failed", why: "no_answer" } };
  await runTimers();
  assert.equal(card.querySelector(".ask-state").textContent, "No answer from the operator in 3 minutes. It may be busy.");
  asks["ca-retry002"] = { status: 200, body: { state: "answered", answer: "Here now." } };
  await runTimers(); // a late answer still lands while the card is up
  assert.equal(card.querySelector(".ask-a").textContent, "Operator: Here now.");
  for (const [why, words] of Object.entries(ASK_WORDS.failed)) assert.equal(stateLine({ state: "failed", why }), words);
  askReply = (b) => ({ status: 200, body: { ok: true, id: `ca-0000000${cardPosts().length}`, state: "waiting" } });
});

test("an unpaired device sees no control (the bridge would refuse it)", async () => {
  delete store["agentoperator.deviceToken"];
  await show(PERM);
  assert.equal(card.querySelectorAll(".ask-open").length, 0);
  store["agentoperator.deviceToken"] = "tok";
});

test("terminal context for each kind names what each button does", () => {
  const keys = terminalContext({ kind: "keys", who: "B", keys: [["up", "Up"], ["enter", "Enter"]], lines: ["x"] });
  assert.deepEqual(keys.options.map((o) => o.label), ["Up", "Enter"]);
  const secret = terminalContext({ kind: "secret", who: "B", ask: "Password:", lines: [] });
  assert.deepEqual(secret.options.map((o) => o.label), ["Send", "Cancel"]);
  assert.ok(secret.text.includes("It asks: Password:"));
  const menu = terminalContext({ kind: "choice", who: "B", helpText: "Pick how to go on.", options: [{ label: "Continue", help: "Keeps it.", usual: true }, { label: "On", toggle: { name: "x" } }] });
  assert.deepEqual(menu.options, [{ label: "Continue", about: "Keeps it.", usual: true }]);
});

// ---------- the approvals strip: approval requests and Mac dialog cards ----------
const REC = { id: "appr-1", kind: "message_grant", title: "Let FitBot message DemoBot", question: "FitBot asks to send messages to DemoBot.",
  machine: "redmac", requested_by: "FitBot", timeout: 300, state: "pending" };
const MAC = { id: "mac-1", machine: "redmac", card: { badge: "redmac · Privacy", title: '"python3" wants your Downloads folder',
  sections: [{ label: "What this is", text: "A program asks to open files." }], at_mac: "Answer it at redmac.", words_label: "The Mac's own words",
  buttons_label: "Its buttons" }, words: ["python3 would like to access files."], buttons: ["Don't Allow", "Allow"] };
main.children = [];
const ap = mountApprovals({ mock: true, macCards: () => true, log() {} });

test("an approval card and a Mac dialog card each have 'Ask about this' with their own context", async () => {
  ap.onEvent({ type: "approval", ...REC });
  ap.onEvent({ type: "mac_dialog", ...MAC });
  const cards = main.querySelectorAll(".appr-card");
  assert.equal(cards.length, 2);
  for (const c of cards) assert.equal(c.querySelectorAll(".ask-open").length, 1);
  const [a, m] = cards;
  a.querySelector(".ask-open").click();
  const f = a.querySelector(".ask-text");
  f.value = "Who is DemoBot?";
  f.fire("input");
  a.querySelector(".ask-send").click();
  await flush();
  const p = cardPosts().at(-1).body;
  assert.equal(p.card.family, "approval");
  assert.equal(p.card.title, REC.title);
  assert.equal(p.card.who, "FitBot");
  assert.deepEqual(p.card.options.map((o) => o.label), ["Deny", "Allow", "Not now"]);
  // The Allow and Deny buttons are still there and still answer.
  assert.equal(a.querySelectorAll(".appr-btn").length, 2);
  const mctx = macDialogContext(macCardModel(MAC));
  assert.equal(mctx.family, "mac_dialog");
  assert.deepEqual(mctx.options.map((o) => o.label), ["Don't Allow", "Allow"]);
  assert.ok(mctx.details.includes("would like to access files"));
  assert.equal(approvalContext(REC).text[0], REC.question);
});

test("the approval's one press (Allow) takes the card away and ends its chat", async () => {
  const a = main.querySelectorAll(".appr-card").find((c) => c.dataset.id === "appr-1");
  const id = "ca-0000000" + cardPosts().length;
  ap.cards.get("appr-1").shownAt = 0; // past the arm delay (a tap right after it appeared is ignored)
  a.querySelectorAll(".appr-btn").find((b) => b.dataset.decision === "allow").click();
  await flush();
  assert.equal(main.querySelectorAll(".appr-card").some((c) => c.dataset.id === "appr-1"), false);
  assert.ok(calls.some((c) => c.path === `api/cardask/${id}/close` && c.body.why === "answered"));
  assert.ok(calls.some((c) => c.path === "api/approvals/appr-1/answer"));
});

test("Not now on a Mac dialog card ends its chat (dismissed)", async () => {
  const m = main.querySelectorAll(".appr-card").find((c) => c.dataset.id === "mac-1");
  m.querySelector(".ask-open").click();
  const f = m.querySelector(".ask-text");
  f.value = "Is this the fleet?";
  f.fire("input");
  m.querySelector(".ask-send").click();
  await flush();
  const id = "ca-0000000" + cardPosts().length;
  m.querySelector(".appr-later").click();
  await flush();
  assert.ok(calls.some((c) => c.path === `api/cardask/${id}/close` && c.body.why === "dismissed"));
});

test("cardAsk alone: end() stops it and a later answer is never drawn", async () => {
  const box = new El("div");
  const ch = cardAsk({ context: () => ({ family: "terminal", kind: "choice", who: "X" }) });
  ch.mount(box);
  box.querySelector(".ask-open").click();
  await ch.ask("Q?");
  ch.end("gone");
  const before = box.textContent;
  await runTimers();
  assert.equal(box.textContent, before);
  assert.equal(ch.state.ended, true);
});

for (const [name, fn] of tests) {
  await fn();
  n++;
  console.log(`ok - ${name}`);
}
console.log(`${n} passed`);
process.exit(0);
