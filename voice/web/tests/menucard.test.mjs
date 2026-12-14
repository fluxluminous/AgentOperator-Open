// Run: node web/tests/menucard.test.mjs
// A Claude Code selection menu on the needs-you card (needsyou.js, 2026-12-07): one button per
// option with the terminal's own words, an option that signs in his to tap (2026-12-09), the
// screen's own words only behind menuCardPlain (off until Casey approves the look), approved
// plain words when there are some, one press closes the card. A tiny fake page (no Chrome).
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
  replaceWith(n) {
    const p = this.parent;
    if (!p) return;
    if (n.parent) n.parent.children = n.parent.children.filter((x) => x !== n);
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
const screens = {};
let answerScreen = null;
const keyScreens = [];
let secretReply = null;
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : null });
  const m = /api\/sessions\/([^/]+)\/(screen|answer|keys|secret)/.exec(url);
  const sid = decodeURIComponent(m[1]);
  const out = m[2] === "screen" ? screens[sid] || { state: "empty", kind: "box", name: sid }
    : m[2] === "secret" && secretReply ? secretReply
    : m[2] === "keys" ? { sent: true, key: "x", screen: keyScreens.shift() || { state: "empty", kind: "box" } }
    : { taken: true, label: "x", screen: answerScreen || { state: "empty", kind: "box" } };
  return { status: 200, json: async () => out };
};
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = () => 0;

const { mountNeedsYou, cardModel, matchSpoken } = await import("../needsyou.js");

// What the bridge answers for the account screen (fleet/tests/fixtures/panes/menu_account.txt).
const ACCOUNT = { state: "none", kind: "choice", numbered: false, name: "1999 Core", machine: "bluemac", fingerprint: "fp-acct",
  question: "Started as    a@x.com Logged in as  b@y.com",
  context: ["This session belongs to another account", "Started as    a@x.com", "Logged in as  b@y.com"],
  title: "This session belongs to another account", body: ["Started as    a@x.com\nLogged in as  b@y.com"],
  screen_id: "account_mismatch", help: null, owner_only: true, gate: true, about: null, can_answer: true, can_cancel: false, phone: "choice",
  lines: ["..."],
  options: [{ n: null, index: 0, label: "Exit Claude Code", selected: true, caution: true, at_mac: false },
    { n: null, index: 1, label: "Change login", selected: false, caution: false, at_mac: true },
    { n: null, index: 2, label: "Copy to b@y.com and continue", selected: false, caution: false, at_mac: false },
    { n: null, index: 3, label: "Continue, and don't ask again for a@x.com → b@y.com", selected: false, caution: true, at_mac: false }] };

let n = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test("the account screen is a choice card: every option in its own words, the sign-in one his to tap (2026-12-09)", () => {
  const m = cardModel(ACCOUNT);
  assert.equal(m.kind, "choice");
  assert.equal(m.title, "1999 Core: This session belongs to another account"); // who, and what it needs
  assert.equal(m.menu, false);
  assert.deepEqual(m.options.map((o) => [o.choice, o.label, o.macOnly]), [[1, "Exit Claude Code", false], [2, "Change login", false],
    [3, "Copy to b@y.com and continue", false], [4, "Continue, and don't ask again for a@x.com → b@y.com", false]]);
  assert.equal(m.helpText, "");
  assert.equal(m.screen, "account_mismatch");
  assert.equal(cardModel({ ...ACCOUNT, screen_id: null }).title, "1999 Core is asking"); // an unknown screen: as before
  // An old bridge (no "phone") still refuses the sign-in option: it stays a shown-only line there.
  const { phone, ...old } = ACCOUNT;
  assert.equal(cardModel(old).options[1].macOnly, true);
});

test("menuCardPlain on: the screen's own title and paragraphs; a permission card is never changed by it", () => {
  const m = cardModel({ ...ACCOUNT, plain_menu: true });
  assert.equal(m.menu, true);
  assert.equal(m.title, "This session belongs to another account");
  assert.deepEqual(m.body, ["Started as    a@x.com\nLogged in as  b@y.com"]);
  assert.equal(cardModel(ACCOUNT, { plainMenus: true }).menu, true); // the page's own copy of the setting
  const perm = cardModel({ ...ACCOUNT, plain_menu: true, about: { kind: "trust", what: "asks if you trust this folder" } });
  assert.equal(perm.menu, false);
  assert.equal(perm.title, "1999 Core asks if you trust this folder");
});

test("approved plain words: the screen's line and each option's line under its button", () => {
  const m = cardModel({ ...ACCOUNT, help: { text: "Screen words.", options: ["Closes it.", "", "Copies it.", ""] } });
  assert.equal(m.helpText, "Screen words.");
  assert.deepEqual(m.options.map((o) => o.help), ["Closes it.", "", "Copies it.", ""]);
});

const UNSURE_SAY = "The app could not read this menu for sure. Use the keys below to answer it.";
const UNSURE = { ...ACCOUNT, fingerprint: "fp-unsure", needs_mac: true, mac_why: "unsure_partial", phone: "keys", can_answer: false,
  mac_say: UNSURE_SAY, lines: ["This session belongs to another account", "  ❯ Exit Claude Code", "    Change login"] };

test("a menu the bridge is not sure of: its own lines and his keys (it said 'at the Mac' before 2026-12-09)", () => {
  const m = cardModel(UNSURE);
  assert.equal(m.kind, "keys");
  assert.equal(m.text, UNSURE_SAY);
  assert.deepEqual(m.keys.map((k) => k[0]), ["up", "down", "enter", "escape"]);
  assert.deepEqual(m.lines, UNSURE.lines);
  // an older bridge with no "phone": the words as before
  const { phone, ...old } = UNSURE;
  assert.equal(cardModel({ ...old, mac_say: "" }).text, "This needs you at the Mac.");
  assert.equal(cardModel(old).kind, "mac");
});

test("Esc that exits the agent is not on the pad (review fix, 2026-12-09)", () => {
  // The account menu: "Esc to exit" means Exit Claude Code. The bridge says so (esc_exits), or the footer does.
  assert.deepEqual(cardModel({ ...UNSURE, esc_exits: true }).keys.map((k) => k[0]), ["up", "down", "enter"]);
  assert.deepEqual(cardModel({ ...UNSURE, footer: "Enter to confirm · Esc to exit" }).keys.map((k) => k[0]), ["up", "down", "enter"]);
  assert.equal(cardModel({ ...UNSURE, esc_exits: true }).escExits, true);
  // "Esc to cancel" (the copy confirmation): Esc stays.
  assert.deepEqual(cardModel({ ...UNSURE, footer: "Enter to confirm · Esc to cancel", esc_exits: false }).keys.map((k) => k[0]),
    ["up", "down", "enter", "escape"]);
});

test("the card never names an agent by its first prompt", () => {
  const m = cardModel({ ...ACCOUNT, name: "[fleet] You have 1 unread fleet inbox message; they arrive with this prompt." });
  assert.equal(m.who, "An agent");
  assert.equal(m.title, "An agent: This session belongs to another account");
});

// What the bridge sends for the account screen (fleet/menuscreens.py HELP): Casey's approved words of
// 2026-12-07, with the sign-in line changed 2026-12-09 now that it is answered here.
const APPROVED_ACCOUNT = { text: "This conversation was started under a different Claude account than the one this Mac is signed in to now. Pick how to go on.",
  options: ["Stops this agent. Nothing is copied or changed.", "Signs this Mac in to a different account.",
    "Makes a new copy of this agent under the new account. Avoid: the copy loses its name and voice.",
    "Keeps this agent as it is, under the new account."], usual: [false, false, false, true] };

test("the login menu is a choice card with its line", () => {
  const m = cardModel({ ...ACCOUNT, needs_mac: true, mac_why: "secret", mac_say: "This signs in to an account.", screen_id: "login_method",
    help: { text: "This session wants to sign in. Pick how; the next screen gives a sign-in link.", options: [] } });
  assert.equal(m.kind, "choice");
  assert.equal(m.helpText, "This session wants to sign in. Pick how; the next screen gives a sign-in link.");
});

test("an option that signs in without its own line shows the plain reason", () => {
  const opts = ACCOUNT.options.map((o) => ({ ...o, mac_say: o.at_mac ? "This signs in to an account." : "" }));
  const m = cardModel({ ...ACCOUNT, options: opts });
  assert.deepEqual(m.options.map((o) => o.help), ["", "This signs in to an account.", "", ""]);
  const withHelp = cardModel({ ...ACCOUNT, options: opts, help: APPROVED_ACCOUNT });
  assert.deepEqual(withHelp.options.map((o) => o.help), APPROVED_ACCOUNT.options); // the screen's own line wins
});

test("a spoken answer may pick any option he can tap", () => {
  const opts = cardModel(ACCOUNT).options;
  assert.equal(matchSpoken("change login", opts.filter((o) => !o.macOnly)), 2);
});

const readDetails = [];
const ny = mountNeedsYou({ onReadDetails: (sid, text) => readDetails.push({ sid, text }), activeId: () => "CORE", rows: () => [{ session_id: "CORE", name: "1999 Core", mode: "relay", state: "needs_attention" }],
  row: () => ({ session_id: "CORE", name: "1999 Core", mode: "relay", state: "needs_attention" }) });
ny.armMs = 0;
globalThis.setInterval = realSetInterval;
const card = ny.card;
const answers = () => calls.filter((c) => /\/answer$/.test(c.url));
const keyCalls = () => calls.filter((c) => /\/keys$/.test(c.url));
const btns = () => card.querySelectorAll(".ny-btn");
const tick = () => new Promise((r) => setTimeout(r, 0));

test("on the page: one button per option, compact, the details closed below the buttons", async () => {
  screens.CORE = { ...ACCOUNT, help: APPROVED_ACCOUNT };
  await ny.checkNow();
  assert.equal(card.hidden, false);
  assert.deepEqual(btns().map((b) => b.textContent.replace(/[A-Z][a-z].*\.$/, "")).length, ACCOUNT.options.length);
  const login = btns().find((b) => b.dataset.choice === "2");
  assert.equal(login.disabled, undefined); // his to tap
  const kids = card.children.map((c) => c.className);
  assert.ok(kids.indexOf("ny-explain ny-help") < kids.indexOf("ny-actions")); // what the menu means, in view
  assert.ok(kids.indexOf("ny-actions") < kids.indexOf("ny-all")); // the answers first, Details below
  assert.equal(card.querySelector(".ny-all").open, false);
  assert.equal(card.querySelector(".ny-help").textContent, APPROVED_ACCOUNT.text);
  // "Usually this one" on exactly the option that is usually right (Casey, 2026-12-09).
  assert.deepEqual(btns().map((b) => Boolean(b.querySelector(".ny-usual"))), [false, false, false, true]);
  assert.equal(btns()[3].querySelector(".ny-usual").textContent, "Usually this one");
  assert.equal(card.querySelectorAll(".ny-cancel").length, 0); // "Esc to exit" is no Cancel here
});

test("one press: the tap sends that option with the fingerprint and the card goes at once; the confirmation is the next card", async () => {
  answerScreen = { ...ACCOUNT, fingerprint: "fp-copy", title: "Copy this session to b@y.com?", screen_id: "copy_session",
    question: "Copy this session to b@y.com?", context: ["Copy this session to b@y.com?"], body: [],
    options: [{ n: null, index: 0, label: "Continue", selected: false }, { n: null, index: 1, label: "Go Back", selected: true }] };
  const copy = btns().find((b) => b.dataset.choice === "3");
  copy.click();
  copy.click(); // a double tap sends one answer
  assert.equal(card.hidden, true); // gone at the tap
  await tick();
  await tick();
  assert.equal(answers().length, 1);
  assert.deepEqual(answers()[0].body, { fingerprint: "fp-acct", choice: 3 });
  assert.equal(card.hidden, false); // the follow-up screen, as the next card
  assert.deepEqual(btns().map((b) => b.textContent), ["Continue", "Go Back"]);
});

test("his tap on Change login is sent (2026-12-09)", async () => {
  ny.close();
  answerScreen = null;
  screens.CORE = { ...ACCOUNT, fingerprint: "fp-acct-login" };
  await ny.checkNow();
  btns().find((b) => b.dataset.choice === "2").click();
  await tick();
  assert.deepEqual(answers().at(-1).body, { fingerprint: "fp-acct-login", choice: 2 });
});

test("the plain menu look draws the screen's paragraphs and no terminal block", async () => {
  ny.close();
  screens.CORE = { ...ACCOUNT, fingerprint: "fp-acct-2", plain_menu: true };
  await ny.checkNow();
  assert.equal(card.querySelector(".ny-title").textContent, "This session belongs to another account");
  assert.equal(card.querySelectorAll(".ny-body").length, 1);
  assert.equal(card.querySelectorAll(".ny-ctx").length, 0);
});

test("the plain menu look with his approved words: the screen line first, each option's line under its button", async () => {
  ny.close();
  screens.CORE = { ...ACCOUNT, fingerprint: "fp-acct-3", plain_menu: true, help: APPROVED_ACCOUNT };
  await ny.checkNow();
  assert.equal(card.querySelector(".ny-title").textContent, "This session belongs to another account");
  assert.equal(card.querySelector(".ny-help").textContent, APPROVED_ACCOUNT.text);
  assert.equal(card.querySelector(".ny-help").parent, card); // the plain line in view
  assert.equal(card.querySelector(".ny-body").parent.className, "ny-all-body"); // the screen's own words under Details
  assert.deepEqual(btns().map((b) => b.querySelector(".ny-detail")?.textContent || ""), APPROVED_ACCOUNT.options);
  assert.equal(card.querySelectorAll(".ny-ctx").length, 0);
});

// A permission prompt with no description (review fix, 2026-12-09; since 11:00 AM only the fallback): he never approves a command he cannot see. The
// command and the warning line are on the compact card, not under the closed Details.
const PERM = { state: "none", kind: "choice", numbered: true, name: "1999 Core", fingerprint: "fp-perm", gate: true, phone: "choice",
  can_answer: true, question: "Do you want to proceed?", context: ["rm -rf build && make all"], lines: ["..."],
  about: { kind: "command", what: "wants to run a command", command: "rm -rf build && make all", target: "Clean and rebuild",
    hint: "This may change things: it deletes files.", risk: "change" },
  options: [{ n: 1, index: 0, label: "Yes", selected: true }, { n: 2, index: 1, label: "No", selected: false }] };

test("a permission card with no description shows the command and the warning in view, the rest under Details", async () => {
  ny.close();
  screens.CORE = PERM;
  await ny.checkNow();
  assert.equal(card.hidden, false);
  const cmd = card.querySelector(".ny-cmd");
  assert.equal(cmd.textContent, "rm -rf build && make all");
  assert.equal(cmd.parent.parent, card); // in view: not inside the closed Details
  assert.equal(cmd.classList.contains("ny-clamp"), false); // short: whole, no "Show the whole command"
  assert.equal(card.querySelectorAll(".ny-cmd-more").length, 0);
  const hint = card.querySelector(".ny-hint");
  assert.equal(hint.parent, card);
  assert.equal(hint.classList.contains("ny-hint-change"), true);
  const kids = card.children.map((c) => c.className);
  assert.ok(kids.indexOf("ny-cmdbox") < kids.indexOf("ny-actions")); // above the buttons
  assert.equal(card.querySelector(".ny-all").open, false);
  assert.equal(card.querySelector(".ny-all-body").textContent.includes("Clean and rebuild"), true); // Claude's note: Details
});

test("a long command is cut after a few lines with Show the whole command; a gate with no plain words shows its text too", async () => {
  ny.close();
  const long = Array.from({ length: 9 }, (_, i) => `echo line ${i}`).join("\n");
  screens.CORE = { ...PERM, fingerprint: "fp-perm-long", about: { ...PERM.about, command: long } };
  await ny.checkNow();
  const cmd = card.querySelector(".ny-cmd");
  assert.equal(cmd.textContent, long); // all of it is there, clamped by the style
  assert.equal(cmd.classList.contains("ny-clamp"), true);
  const more = card.querySelector(".ny-cmd-more");
  assert.equal(more.textContent, "Show the whole command");
  more.click();
  assert.equal(cmd.classList.contains("ny-clamp"), false);
  assert.equal(card.querySelectorAll(".ny-cmd-more").length, 0);
  ny.close();
  screens.CORE = { ...PERM, fingerprint: "fp-perm-raw", about: null, context: ["curl -X DELETE https://x/y"] };
  await ny.checkNow();
  assert.equal(card.querySelector(".ny-cmd").textContent, "curl -X DELETE https://x/y");
  assert.equal(card.querySelector(".ny-cmd").parent.parent, card);
  assert.equal(card.querySelector(".ny-q").textContent, "Do you want to proceed?");
  // A known screen (the account menu, also a gate) keeps its compact look: no command block.
  ny.close();
  screens.CORE = { ...ACCOUNT, fingerprint: "fp-acct-cmd" };
  await ny.checkNow();
  assert.equal(card.querySelectorAll(".ny-cmd").length, 0);
});

test("his keys on a menu not read for sure: each key goes at once, the card follows the screen, and goes with the prompt", async () => {
  ny.close();
  screens.CORE = UNSURE;
  await ny.checkNow();
  assert.equal(card.dataset.kind, "keys");
  assert.equal(card.querySelector(".ny-screen").textContent, UNSURE.lines.join("\n"));
  const down = () => card.querySelectorAll(".ny-key").find((b) => b.dataset.key === "down");
  keyScreens.push({ ...UNSURE, lines: ["This session belongs to another account", "    Exit Claude Code", "  ❯ Change login"] });
  down().click();
  await tick();
  await tick();
  assert.deepEqual(keyCalls().at(-1).body, { fingerprint: "fp-unsure", key: "down" });
  assert.equal(card.hidden, false); // still asking: the card stays, with the new screen
  assert.equal(card.querySelector(".ny-screen").textContent.includes("❯ Change login"), true);
  keyScreens.push({ state: "empty", kind: "box" });
  card.querySelectorAll(".ny-key").find((b) => b.dataset.key === "enter").click();
  await tick();
  await tick();
  assert.deepEqual(keyCalls().at(-1).body, { fingerprint: "fp-unsure", key: "enter" });
  assert.equal(card.hidden, true); // the prompt is gone: so is the card
});

test("Close keeps the same prompt closed while the screen around it moves on, on the first press", async () => {
  ny.close();
  const SECRETISH = { state: "none", kind: "text", name: "1999 Core", fingerprint: "fp-t1", prompt_key: "pk-1", needs_mac: true,
    mac_why: "secret", phone: "secret", mac_say: "This asks for a password or code.", lines: ["a", "Password:"] };
  screens.CORE = SECRETISH;
  await ny.checkNow();
  assert.equal(card.hidden, false);
  card.querySelector(".ny-close").click(); // one press
  assert.equal(card.hidden, true);
  screens.CORE = { ...SECRETISH, fingerprint: "fp-t2", lines: ["a", "b", "Password:"] }; // more output above it
  await ny.checkNow();
  assert.equal(card.hidden, true); // the same prompt: it stays closed
  screens.CORE = { ...SECRETISH, fingerprint: "fp-t3", prompt_key: "pk-2", lines: ["Passphrase:"] }; // a new prompt
  await ny.checkNow();
  assert.equal(card.hidden, false);
});

test("a password or code: a masked field, Show, one tap sends it to /secret and nowhere else", async () => {
  ny.close();
  const logged = [];
  const LOGIN = { state: "none", kind: "text", name: "1999 Core", machine: "bluemac", fingerprint: "fp-pw", prompt_key: "pk-pw",
    needs_mac: true, mac_why: "secret", phone: "secret", ask: "Paste code here if prompted >", links: ["https://claude.ai/oauth/x", "javascript:x"],
    mac_say: "This asks for a password or code. Type it here; it goes straight to the terminal and is never saved.", lines: ["Paste code here if prompted >"] };
  const m = cardModel(LOGIN);
  assert.equal(m.kind, "secret");
  assert.deepEqual(m.links, ["https://claude.ai/oauth/x"]); // only https links
  const ny2 = mountNeedsYou({ activeId: () => "PW", rows: () => [{ session_id: "PW", name: "1999 Core", mode: "relay", state: "needs_attention" }],
    row: () => ({ session_id: "PW", name: "1999 Core", mode: "relay", state: "needs_attention" }), log: (ev, d) => logged.push([ev, d]) });
  ny2.armMs = 0;
  screens.PW = LOGIN;
  await ny2.checkNow();
  const c2 = ny2.card;
  assert.equal(c2.dataset.kind, "secret");
  const input = c2.querySelector(".ny-secret");
  assert.equal(input.type, "password");
  assert.equal(c2.querySelector(".ny-link").textContent, "Open the sign-in page (claude.ai)");
  c2.querySelector(".ny-show").click();
  assert.equal(input.type, "text");
  c2.querySelector(".ny-show").click();
  assert.equal(input.type, "password");
  input.value = "s3cret-Code";
  const send = c2.querySelectorAll(".ny-btn").find((b) => b.dataset.act === "send-secret");
  send.click();
  send.click(); // one press: a second tap sends nothing
  assert.equal(c2.hidden, true); // gone at the tap
  assert.equal(input.value, ""); // the field is emptied at once
  await tick();
  await tick();
  const sent = calls.filter((x) => /\/secret$/.test(x.url));
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body, { fingerprint: "pk-pw", secret: "s3cret-Code" });
  assert.equal(JSON.stringify(logged).includes("s3cret-Code"), false); // never in the app's log
  assert.equal(JSON.stringify(ny2.current || {}).includes("s3cret-Code"), false);
  ny2.stop();
});

test("a password the terminal was no longer asking for: 'Not sent', and the card follows the screen", async () => {
  const ny3 = mountNeedsYou({ activeId: () => "PW3", rows: () => [{ session_id: "PW3", name: "1999 Core", mode: "relay", state: "needs_attention" }],
    row: () => ({ session_id: "PW3", name: "1999 Core", mode: "relay", state: "needs_attention" }) });
  ny3.armMs = 0;
  screens.PW3 = { state: "none", kind: "text", name: "1999 Core", fingerprint: "fp-pw3", prompt_key: "pk-pw3", phone: "secret",
    mac_say: "Type it here.", ask: "Password:", lines: ["Password:"] };
  await ny3.checkNow();
  secretReply = { taken: false, sent: false, detail: "not sent: the terminal was no longer asking for it", cleared: true,
    screen: { ...ACCOUNT, fingerprint: "fp-after-pw3" } };
  ny3.card.querySelector(".ny-secret").value = "pw";
  ny3.card.querySelectorAll(".ny-btn").find((b) => b.dataset.act === "send-secret").click();
  await tick();
  await tick();
  secretReply = null;
  assert.equal(ny3.card.hidden, false);
  assert.equal(ny3.card.dataset.kind, "choice"); // the screen as it is now
  assert.equal(ny3.card.querySelector(".ny-status").textContent, "Not sent. The terminal was no longer asking for it.");
  ny3.stop();
});

// ---------- the description first, the actual text under Details (Casey, Dec 9, about 11:00 AM) ----------
const EXPLAINED = { state: "ready", what: "It wants to delete the build folder and build the app again. That rewrites files in its own project.",
  why: "You asked it to fix the failing build.", risk: "Little can go wrong: the folder is made again by the build." };
const SUMMARY = { state: "ready", said: "Clean and rebuild", warning: "Command contains a deletion", hint: "This may change things: it deletes files.", risk: "change" };
const desc = () => card.querySelectorAll(".ny-explain").find((e) => !e.classList.contains("ny-help"));
const details = () => card.querySelector(".ny-all-body");
const inDetails = (e) => {
  for (let p = e?.parent; p; p = p.parent) if (p.className === "ny-all-body") return true;
  return false;
};

test("a described permission card: title, the description in view, the options, then the whole command under closed Details", async () => {
  ny.close();
  const long = Array.from({ length: 9 }, (_, i) => `echo line ${i}`).join("\n");
  screens.CORE = { ...PERM, fingerprint: "fp-desc", about: { ...PERM.about, command: long }, explain: EXPLAINED, summary: SUMMARY };
  await ny.checkNow();
  assert.equal(card.querySelector(".ny-title").textContent, "1999 Core wants to run a command"); // what it is
  assert.equal(desc().parent, card); // the description, in view
  assert.equal(desc().textContent, `${EXPLAINED.what} ${EXPLAINED.why} ${EXPLAINED.risk}`);
  assert.equal(card.querySelector(".ny-hint").parent, card); // the risk line is a description: in view
  const cmd = card.querySelector(".ny-cmd");
  assert.equal(inDetails(cmd), true); // the actual text, under Details
  assert.equal(cmd.textContent, long); // whole: no clamp, no "Show the whole command"
  assert.equal(cmd.classList.contains("ny-clamp"), false);
  assert.equal(card.querySelectorAll(".ny-cmd-more").length, 0);
  assert.equal(card.querySelector(".ny-all").open, false);
  const kids = card.children.map((c) => c.className);
  assert.ok(kids.indexOf("ny-title") < kids.indexOf("ny-explain"));
  assert.ok(kids.indexOf("ny-explain") < kids.indexOf("ny-actions"));
  assert.ok(kids.indexOf("ny-actions") < kids.indexOf("ny-all"));
  // Under Details only the actual text: the agent's own words and Claude Code's warning; no machine words.
  const d = details().textContent;
  assert.ok(d.includes('It says: "Clean and rebuild"') && d.includes("Warning: Command contains a deletion"));
  assert.equal(details().querySelectorAll(".ny-hint").length, 0);
  assert.equal(details().querySelectorAll(".ny-explain").length, 0);
  assert.ok(!card.textContent.includes("No description available."));
  // One summary-or-explanation block on the card, not two.
  assert.equal(card.querySelectorAll(".ny-explain").length, 1);
  // Not spoken by itself; a tap on it reads it aloud (Casey, Dec 13, 9:36 PM).
  assert.equal(readDetails.length, 0);
  desc().click();
  assert.deepEqual(readDetails, [{ sid: "CORE", text: `${EXPLAINED.what} ${EXPLAINED.why} ${EXPLAINED.risk}` }]);
  assert.ok(card.querySelector(".ny-title")); // the card stays
});

test("while the description is written: 'Explaining...' in view, the command already under Details; it lands in place", async () => {
  ny.close();
  screens.CORE = { ...PERM, fingerprint: "fp-desc-wait", explain: { state: "pending" }, summary: { state: "ready", none: true, hint: SUMMARY.hint, risk: "change" } };
  await ny.checkNow();
  assert.equal(desc().textContent, "Explaining...");
  assert.equal(desc().parent, card);
  assert.equal(inDetails(card.querySelector(".ny-cmd")), true);
  assert.ok(!card.textContent.includes("No description available.")); // machine words: not under Details
  screens.CORE = { ...screens.CORE, explain: EXPLAINED };
  await ny.checkNow();
  assert.equal(desc().textContent.startsWith("It wants to delete the build folder"), true);
  assert.equal(desc().parent, card);
  assert.equal(card.querySelectorAll(".ny-explain").length, 1);
});

test("no description (failed, skipped, off): the actual text in view, so he never answers blind", async () => {
  for (const explain of [{ state: "failed" }, { state: "skipped" }, null]) {
    ny.close();
    screens.CORE = { ...PERM, fingerprint: `fp-nodesc-${explain?.state || "off"}`, explain };
    await ny.checkNow();
    const cmd = card.querySelector(".ny-cmd");
    assert.equal(cmd.parent.parent, card, String(explain?.state));
    assert.equal(desc(), undefined);
  }
  // Written, then failed: the card is drawn again with the command in view.
  ny.close();
  screens.CORE = { ...PERM, fingerprint: "fp-desc-fail", explain: { state: "pending" } };
  await ny.checkNow();
  assert.equal(inDetails(card.querySelector(".ny-cmd")), true);
  screens.CORE = { ...screens.CORE, explain: { state: "failed" } };
  await ny.checkNow();
  assert.equal(card.querySelector(".ny-cmd").parent.parent, card);
  assert.equal(desc(), undefined);
});

test("a menu with no description shows its question in view; a known screen's plain line keeps the question under Details", async () => {
  ny.close();
  const MODEL = { state: "none", kind: "choice", numbered: true, name: "1999 Core", fingerprint: "fp-model", phone: "choice", can_answer: true,
    question: "Select model", context: ["Switch between Claude models."], lines: ["..."], gate: false, about: null,
    options: [{ n: 1, index: 0, label: "Opus 5.5", selected: true }, { n: 2, index: 1, label: "Sonnet", selected: false }] };
  screens.CORE = MODEL;
  await ny.checkNow();
  assert.equal(card.querySelectorAll(".ny-q").find((p) => p.textContent === "Select model").parent, card);
  assert.equal(inDetails(card.querySelector(".ny-ctx")), true); // the screen's own lines
  ny.close();
  screens.CORE = { ...ACCOUNT, fingerprint: "fp-acct-desc", help: APPROVED_ACCOUNT };
  await ny.checkNow();
  assert.equal(card.querySelector(".ny-help").parent, card);
  assert.equal(inDetails(card.querySelectorAll(".ny-q").find((p) => p.textContent === ACCOUNT.question)), true);
});

for (const [name, fn] of tests) {
  await fn();
  n++;
  console.log(`ok - ${name}`);
}
console.log(`${n} passed`);
process.exit(0);
