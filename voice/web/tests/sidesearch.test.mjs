// Run: node web/tests/sidesearch.test.mjs
// Search in the Sessions list (sidesearch.js, V-152; Casey, Dec 8 and Dec 9, 2026): matching and
// ranking, the "/" and Cmd-K keys, and the page's wiring (the field, Esc, clear, a pick, the list).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { queryWords, searchText, matchTier, searchRows, isSearchKey, NO_MATCH_TEXT } from "../sidesearch.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

// Rows in the order the list shows them (pinned first, then the sort).
const ROWS = [
  { session_id: "p1", name: "Operator", machine: "redmac", machine_display: "Red Mac", nicknames: ["ops"] },
  { session_id: "a", name: "DemoBot", machine: "bluemac", summary: "Formats email templates" },
  { session_id: "b", name: "FitBot", machine: "goldmac", nicknames: ["doc"], need: "Waiting on your lunch log" },
  { session_id: "c", name: "Sketch to CNC", machine: "graymac", summary: "FABCO order for the ring board" },
  { session_id: "d", name: "OKRbot", machine: "redmac", nicknames: ["coach"] },
  { session_id: "e", name: "My DemoBot notes", machine: "greenmac" },
];
const textOf = (s) => searchText(s, { name: s.name, nicknames: s.nicknames || [], machine: s.machine_display || s.machine });
const find = (q) => (searchRows(ROWS, q, textOf) || []).map((s) => s.session_id).join(",");

test("words: lower case, split on any space, empties dropped", () => {
  assert.deepEqual(queryWords("  Demo   BOT "), ["demo", "bot"]);
  assert.deepEqual(queryWords(""), []);
  assert.deepEqual(queryWords(null), []);
});

test("an empty query is the full list, unchanged (null)", () => {
  assert.equal(searchRows(ROWS, "", textOf), null);
  assert.equal(searchRows(ROWS, "   ", textOf), null);
});

test("matches the name, a nickname, the Mac and the summary line, case-insensitive", () => {
  assert.equal(find("fitbot"), "b", "name");
  assert.equal(find("COACH"), "d", "nickname");
  assert.equal(find("graymac"), "c", "Mac");
  assert.equal(find("red mac"), "p1,d", "the Mac's display name, and its id (redmac) by word");
  assert.equal(find("email"), "a", "summary");
  assert.equal(find("lunch"), "b", "the need line under the name");
});

test("every typed word must match somewhere, each by substring", () => {
  assert.equal(find("ske cnc"), "c");
  assert.equal(find("ring fabco"), "c", "any order, across the summary");
  assert.equal(find("bot gold"), "b", "one word in the name, one in the Mac");
  assert.equal(find("bot zebra"), "", "one word with no match: no row");
});

test("best first: name prefix, then name contains, then the rest; ties keep the list's order", () => {
  // "demo": DemoBot starts with it; "My DemoBot notes" contains it.
  assert.equal(find("demo"), "a,e");
  // "bot": no name starts with it; contained in DemoBot, FitBot, OKRbot, My DemoBot notes (list order).
  assert.equal(find("bot"), "a,b,d,e");
  // "ops": only the Operator's nickname, a "rest" match; "op" also starts the name.
  assert.equal(find("op"), "p1");
  // A name prefix beats an earlier row that only matches elsewhere.
  const rows = [{ session_id: "x", name: "Zed", summary: "health checks" }, { session_id: "y", name: "Health" }];
  assert.equal(searchRows(rows, "health", textOf).map((s) => s.session_id).join(","), "y,x");
  assert.equal(matchTier(textOf(rows[1]), ["health"]), 0);
  assert.equal(matchTier(textOf(ROWS[5]), ["demo"]), 1);
  assert.equal(matchTier(textOf(rows[0]), ["health"]), 2);
  assert.equal(matchTier(textOf(rows[0]), ["nope"]), -1);
  assert.equal(matchTier(textOf(rows[0]), []), -1);
});

test("no match: an empty list and the words he sees", () => {
  assert.deepEqual(searchRows(ROWS, "qqq", textOf), []);
  assert.equal(NO_MATCH_TEXT, "No agents found");
});

test("keys: / when not typing, Cmd-K on a Mac, Ctrl-K elsewhere; never while composing", () => {
  assert.equal(isSearchKey({ key: "/" }), true);
  assert.equal(isSearchKey({ key: "/" }, { typing: true }), false, "a / typed in a field is a /");
  assert.equal(isSearchKey({ key: "/", metaKey: true }), false);
  assert.equal(isSearchKey({ key: "k", metaKey: true }, { mac: true }), true);
  assert.equal(isSearchKey({ key: "K", metaKey: true }, { mac: true, typing: true }), true, "Cmd-K works from the message field too");
  assert.equal(isSearchKey({ key: "k", ctrlKey: true }, { mac: true }), false);
  assert.equal(isSearchKey({ key: "k", ctrlKey: true }, { mac: false }), true);
  assert.equal(isSearchKey({ key: "k", metaKey: true, shiftKey: true }, { mac: true }), false);
  assert.equal(isSearchKey({ key: "k" }), false);
  assert.equal(isSearchKey({ key: "/", isComposing: true }), false);
});

// ---------- the page ----------
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");

test("the page: a magnifier labelled Search at the top of the list, its field and clear control in the head", () => {
  const head = html.slice(html.indexOf('<div class="roster-head">'), html.indexOf('<label class="sort-row">'));
  assert.match(head, /<button id="rosterSearchBtn"[^>]*aria-label="Search"[^>]*><svg/);
  assert.match(head, /<div id="rosterSearch" class="roster-search" role="search" hidden>/);
  assert.match(head, /<input id="rosterSearchInput" type="search"[^>]*placeholder="Search agents"/);
  assert.match(head, /<button id="rosterSearchClear"[^>]*aria-label="Clear search"/);
  assert.ok(head.indexOf("rosterSearchBtn") < head.indexOf("refreshRoster"), "beside the heading, before Refresh");
  assert.match(css, /\.roster-search\[hidden\] \{ display: none; \}/);
  assert.match(css, /\.roster-search input \{[^}]*user-select: text/, "its text selectable");
  assert.match(css, /\.line\.search-none \{[^}]*user-select: text/);
});

test("no other key uses / or Cmd-K (checked before taking them)", () => {
  const keys = [...app.matchAll(/e\.key === "([^"]+)"/g)].map((m) => m[1]);
  assert.ok(!keys.includes("/") && !keys.includes("k") && !keys.includes("K"), keys.join(" "));
  assert.equal((app.match(/isSearchKey\(/g) || []).length, 1, "one global listener");
});

test("renderRoster: the search's rows, best first, no Mac headings, no drag handle; the pin numbers of the full list", () => {
  const rr = app.slice(app.indexOf("function renderRoster("), app.indexOf("/** Everything waiting on him from each agent"));
  assert.match(rr, /const full = visibleSorted\(\);\n\s*const pinned = pinMap\(full, state\.pins\);\n\s*const numbers = pinNumbers\(full, state\.pins\);/);
  assert.match(rr, /const found = searchRows\(searchSource\(full\), state\.rosterQuery, rowSearchText\);\n\s*const list = found \|\| full;/);
  assert.match(rr, /if \(found && !found\.length\) \{[^}]*li\.textContent = NO_MATCH_TEXT;/);
  assert.match(rr, /const heads = !found && by === "machine"/);
  assert.match(rr, /if \(isPinned && !found\) \{/);
  // A pick: the search closes, then the same selectSession a row press makes.
  assert.match(rr, /b\.addEventListener\("click", \(\) => \(found && closeRosterSearch\("pick"\), selectSession\(s\.session_id, \{ by: "row" \}\)\)\);/);
  assert.match(app, /\n  bindRosterSearch\(\); \/\/ V-152/);
});

// The app's own search functions, run against a small fake page.
function page({ sessions = ROWS, showTest = false, phone = false } = {}) {
  const src = app.slice(app.indexOf("function searchSource("), app.indexOf("function renderRoster("));
  const els = {};
  const mk = (id, extra = {}) => {
    const ls = {};
    return (els[id] = {
      id, hidden: false, value: "", scrollTop: 50, attrs: {}, focused: false, ls,
      setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener(t, f) { (ls[t] ||= []).push(f); },
      focus() { this.focused = true; doc.activeElement = this; },
      blur() { this.focused = false; doc.activeElement = null; },
      select() {},
      fire(t, e = {}) { const ev = { preventDefault() { ev.prevented = true; }, stopPropagation() { ev.stopped = true; }, ...e }; for (const f of ls[t] || []) f(ev); return ev; },
      ...extra,
    });
  };
  const doc = { activeElement: null, ls: {}, addEventListener(t, f) { (this.ls[t] ||= []).push(f); }, querySelector: () => null,
    body: { classList: { contains: (c) => c === "roster-open" && drawer.open } } };
  const drawer = { open: false };
  const firstClicks = [];
  mk("rosterSearch").hidden = true;
  mk("rosterSearchInput");
  mk("rosterSearchClear").hidden = true;
  mk("rosterSearchBtn");
  mk("roster");
  mk("sessionList", { querySelector: () => ({ click: () => firstClicks.push(1) }) });
  const log = [];
  const renders = [];
  const state = { sessions, showTest, rosterQuery: "" };
  const fn = new Function("$", "state", "document", "window", "renderRoster", "openDrawer", "clog", "isTyping", "IS_MAC", "searchText", "displayName", "nicknamesOf", "machineLabel", "isSearchKey",
    `${src}\nreturn { searchSource, rowSearchText, openRosterSearch, closeRosterSearch, bindRosterSearch, setRosterQuery };`);
  const api = fn((id) => els[id], state, doc, { matchMedia: () => ({ matches: phone }) }, () => renders.push(state.rosterQuery), () => (drawer.open = true),
    (ev, d) => log.push([ev, d]), (e) => Boolean(e.target?.typing), true, searchText, (s) => s.name, (s) => s.nicknames || [], (s) => s.machine, isSearchKey);
  api.bindRosterSearch();
  return { api, els, doc, state, renders, log, drawer, firstClicks };
}

test("search source: the list's rows in order, then the hidden ones it can show (closed scratch), never internal runs", () => {
  const sessions = [...ROWS, { session_id: "s", name: "old scratch", scratch: true, state: "closed" }, { session_id: "i", name: "internal run", internal: true }];
  const { api } = page({ sessions });
  const shown = sessions.slice(0, 3);
  assert.deepEqual(api.searchSource(shown).map((s) => s.session_id), ["p1", "a", "b", "c", "d", "e", "s"]);
  assert.ok(page({ sessions, showTest: true }).api.searchSource(shown).some((s) => s.session_id === "i"), "behind Show test sessions, as the list");
});

test("the magnifier opens the field and focuses it; typing filters at once; a second press closes and restores", () => {
  const p = page({ phone: true });
  p.els.rosterSearchBtn.fire("click");
  assert.equal(p.els.rosterSearch.hidden, false);
  assert.equal(p.els.rosterSearchInput.focused, true);
  assert.equal(p.els.rosterSearchBtn.attrs["aria-expanded"], "true");
  p.els.rosterSearchInput.value = "demo";
  p.els.rosterSearchInput.fire("input");
  assert.equal(p.state.rosterQuery, "demo");
  assert.deepEqual(p.renders, ["demo"], "drawn at once");
  assert.equal(p.els.rosterSearchClear.hidden, false);
  assert.equal(p.els.roster.scrollTop, 0, "the results in view");
  p.els.rosterSearchBtn.fire("click");
  assert.equal(p.els.rosterSearch.hidden, true);
  assert.equal(p.state.rosterQuery, "");
  assert.equal(p.els.rosterSearchInput.value, "");
  assert.deepEqual(p.renders, ["demo", ""], "the full list again");
});

test("clear and Esc empty the field and restore the list; Esc on an empty field closes it; Enter picks the best match", () => {
  const p = page();
  p.api.openRosterSearch("button");
  const input = p.els.rosterSearchInput;
  input.value = "bot";
  input.fire("input");
  p.els.rosterSearchClear.fire("click");
  assert.equal(input.value, "");
  assert.equal(p.state.rosterQuery, "");
  assert.equal(input.focused, true, "still ready to type");
  input.value = "health";
  input.fire("input");
  const esc = input.fire("keydown", { key: "Escape" });
  assert.ok(esc.stopped, "the field's own Esc, not the talk's cancel");
  assert.equal(p.state.rosterQuery, "");
  assert.equal(p.els.rosterSearch.hidden, false, "first Esc only empties it");
  input.fire("keydown", { key: "Escape" });
  assert.equal(p.els.rosterSearch.hidden, true, "a second Esc closes it");
  p.api.openRosterSearch("button");
  input.fire("keydown", { key: "Enter" });
  assert.equal(p.firstClicks.length, 0, "nothing typed: Enter does nothing");
  input.value = "vec";
  input.fire("input");
  input.fire("keydown", { key: "Enter" });
  assert.equal(p.firstClicks.length, 1, "the first row, as a press on it");
});

test("/ and Cmd-K open it from anywhere (the drawer on a phone); / typed in a field stays a /", () => {
  const p = page({ phone: true });
  const key = (e) => { const ev = { preventDefault() { ev.prevented = true; }, ...e }; for (const f of p.doc.ls.keydown) f(ev); return ev; };
  assert.equal(key({ key: "/", target: { typing: true } }).prevented, undefined);
  assert.equal(p.els.rosterSearch.hidden, true);
  assert.ok(key({ key: "/" }).prevented);
  assert.equal(p.els.rosterSearch.hidden, false);
  assert.equal(p.drawer.open, true, "the phone's drawer opens to show it");
  p.api.closeRosterSearch("test");
  assert.ok(key({ key: "k", metaKey: true, target: { typing: true } }).prevented);
  assert.equal(p.els.rosterSearch.hidden, false);
  assert.ok(p.log.some(([ev, d]) => ev === "roster-search" && d.act === "open" && d.by === "key"), "logged");
});

test("a pick closes the search", () => {
  const p = page();
  p.api.openRosterSearch("button");
  p.els.rosterSearchInput.value = "doc";
  p.els.rosterSearchInput.fire("input");
  p.api.closeRosterSearch("pick");
  assert.equal(p.els.rosterSearch.hidden, true);
  assert.equal(p.state.rosterQuery, "");
  assert.ok(p.log.some(([ev, d]) => ev === "roster-search" && d.why === "pick" && d.typed === 3));
});

console.log(`# ${passed} passed`);
