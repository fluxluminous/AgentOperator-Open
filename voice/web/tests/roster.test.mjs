// Run: node web/tests/roster.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sortSessions, hasMine, age, settleNeed, uniqueName, rosterShows, stateText, SORTS, rosterSections, sectionOrder, parseArrange, encodeArrange, parseCollapsed, encodeCollapsed, placeRows, placeSections, liftNeeds, arrangeKey } from "../roster.js";
import { parseVoiceCommand } from "../commands.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}
const now = 1_000_000_000;
const S = [
  { session_id: "1", name: "Zed", machine: "redmac", state: "idle", last_active: now - 60_000 },
  { session_id: "2", name: "alpha", machine: "graymac", state: "blocked", last_active: now - 3_600_000 },
  { session_id: "3", name: "Mid", machine: "redmac", state: "working", last_active: now - 10_000 },
  { session_id: "4", name: "Bee", machine: "bluemac", state: "needs_attention", last_active: now - 5_000 },
  { session_id: "5", name: "Old", machine: "redmac", state: "closed", last_active: now - 86_400_000 * 3 },
  { session_id: "6", name: "Fin", machine: "bluemac", state: "done", last_active: now },
];
const ids = (l) => l.map((s) => s.session_id).join("");

test("needs attention: blocked/needs_attention, working, idle, done, closed; ties by recency", () => {
  assert.equal(ids(sortSessions(S, "attention")), "423165");
});
test("recent, name, machine", () => {
  assert.equal(ids(sortSessions(S, "recent")), "643125");
  // My latest interaction: his own turns only; never addressed last, by Recent; old bridge: Recent.
  const M = S.map((r) => ({ ...r, last_user_active: { 1: 50, 3: 90 }[r.session_id] ?? null }));
  assert.equal(ids(sortSessions(M, "mine")), "31" + ids(sortSessions(S, "recent")).replace(/[13]/g, ""));
  assert.equal(ids(sortSessions(S, "mine")), ids(sortSessions(S, "recent")));
  assert.ok(hasMine(M) && !hasMine(S));
  assert.equal(ids(sortSessions(S, "name")), "246351");
  assert.equal(ids(sortSessions(S, "machine", "redmac")), "351462");
});
test("my latest interaction: a mix of rows with and without times, local and remote (Dec 9, 2026)", () => {
  // PromoBot on goldmac: talked to six minutes ago, idle since; the bridge keeps its time
  // (himmarks.py) even when the probe no longer finds it. Rows never talked to follow, by Recent.
  const rows = [
    { session_id: "a", machine: "redmac", last_active: now - 1_000, last_user_active: now - 3_600_000 },
    { session_id: "b", machine: "goldmac", last_active: now - 2_000, last_user_active: null },
    { session_id: "mkt", machine: "goldmac", last_active: now - 900_000, last_user_active: now - 360_000 },
    { session_id: "c", machine: "goldmac", last_active: now - 500, last_user_active: undefined },
    { session_id: "d", machine: "redmac", last_active: now - 9_000, last_user_active: now - 7_200_000 },
  ];
  assert.deepEqual(sortSessions(rows, "mine").map((s) => s.session_id), ["mkt", "a", "d", "c", "b"]);
});
test("open loops: most waiting on him first; none and ties keep the Needs attention order (V-147)", () => {
  const attention = ids(sortSessions(S, "attention")); // 423165
  assert.equal(ids(sortSessions(S, "loops")), attention); // no counts: the default order
  assert.equal(ids(sortSessions(S, "loops", null, new Map())), attention);
  // 5 (closed) has 3, 1 and 6 tie at 1 (1 idle before 6 done, as attention), the rest have none.
  const m = new Map([["5", 3], ["1", 1], ["6", 1], ["3", 0]]);
  assert.equal(ids(sortSessions(S, "loops", null, m)), "516" + attention.replace(/[516]/g, ""));
  assert.equal(ids(sortSessions(S, "attention", null, m)), attention, "other orders ignore the counts");
  assert.equal(ids(sortSessions(S, "name", null, m)), "246351");
});
test("open loops is offered with his label, in the page, the setting and the bridge (V-147)", () => {
  assert.equal(SORTS.loops, "Open loops");
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /<option value="loops">Open loops<\/option>/);
  const py = readFileSync(new URL("../../bridge/app/settings.py", import.meta.url), "utf8");
  assert.match(py, /"rosterSort": \{[^}]*"values": \[[^\]]*"loops"/);
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const vs = app.slice(app.indexOf("function visibleSorted("), app.indexOf("function renderRoster("));
  assert.match(vs, /rowLoopsCounts\(\)/, "the sort reads the rows' own numbers");
  const rl = app.slice(app.indexOf("function renderRowLoops("), app.indexOf("function rowLoopsStart("));
  // V-152: not while a search shows its own order (the results are never re-sorted by the loops).
  assert.match(rl, /state\.rosterSort === "loops" && !state\.rosterQuery && !rowPress && !pinDrag/, "re-sorts on a count change, never under his finger");
  assert.match(rl, /renderRoster\(\)/);
});
test("age labels", () => {
  assert.deepEqual([age(now - 3000, now), age(now - 45_000, now), age(now - 180_000, now), age(now - 7_200_000, now), age(now - 86_400_000 * 5, now)],
    ["now", "45s", "3m", "2h", "5d"]);
});
test("sort voice commands", () => {
  assert.deepEqual(parseVoiceCommand("sort by attention"), { kind: "sort", by: "attention" });
  assert.deepEqual(parseVoiceCommand("Sort by recent."), { kind: "sort", by: "mine" }); // Recent is his own interaction since Dec 17 (V-180)
  assert.deepEqual(parseVoiceCommand("sort by activity"), { kind: "sort", by: "recent" });
  assert.deepEqual(parseVoiceCommand("sort the sessions by name"), { kind: "sort", by: "name" });
  assert.deepEqual(parseVoiceCommand("sort by machine"), { kind: "sort", by: "machine" });
  assert.equal(parseVoiceCommand("sort by priority the vendor list"), null);
});
test("a need of none is no need (W39)", () => {
  const b = (need, state = "blocked") => settleNeed({ session_id: "x", state, need }).state;
  assert.equal(b("none, the assistant only reports logged items"), "idle");
  assert.equal(b("Nothing to do here"), "idle");
  assert.equal(b("NONE"), "idle");
  assert.equal(b(""), "idle");
  assert.equal(b("none", "needs_attention"), "idle");
  assert.equal(b("", "needs_attention"), "needs_attention"); // a prompt may say nothing yet
  assert.equal(b("Pay the $16 invoice"), "blocked");
  assert.equal(b("nonetheless pick a board"), "blocked");
  assert.equal(b("none", "done"), "done");
  assert.equal(settleNeed({ state: "blocked", need: "none" }).reported_state, "blocked");
});
test("a new session never reuses a name (W10)", () => {
  assert.equal(uniqueName("notes", ["FitBot"]), "notes");
  assert.equal(uniqueName("  notes  ", []), "notes");
  assert.equal(uniqueName("Notes", ["notes"]), "Notes 2");
  assert.equal(uniqueName("notes", ["notes", "notes 2", "NOTES 3"]), "notes 4");
  assert.equal(uniqueName("", ["x"]), "");
  assert.equal(uniqueName("   ", []), "");
});
test("internal fleet runs hide by default, live or closed; the test toggle shows them", () => {
  const run = { session_id: "f1", internal: true, state: "closed" };
  const live = { session_id: "f2", internal: true, state: "working" };
  const plain = { session_id: "p", state: "closed" };
  const scratchDone = { session_id: "s", scratch: true, state: "done" };
  const scratchLive = { session_id: "s2", scratch: true, state: "working" };
  assert.equal(rosterShows(run), false);
  assert.equal(rosterShows(live), false);
  assert.equal(rosterShows(run, { showTest: true }), true);
  assert.equal(rosterShows(run, { activeId: "f1" }), true); // the open one never vanishes
  assert.equal(rosterShows(plain), true);
  assert.equal(rosterShows(scratchDone), false);
  assert.equal(rosterShows(scratchLive), true);
  assert.equal(rosterShows(scratchDone, { showTest: true }), true);
});

test("a resting hosted session shows, and says why; a new one says new", () => {
  // The bridge sends a hosted session with no process as idle + resting, never closed.
  const rest = { session_id: "h", scratch: true, state: "idle", resting: "idle" };
  const fresh = { session_id: "n", scratch: true, state: "idle", resting: "new" };
  assert.equal(rosterShows(rest), true);
  assert.equal(rosterShows(fresh), true);
  assert.equal(stateText(rest)[0], "resting");
  assert.match(stateText(rest)[1], /resumes when you open it/);
  assert.match(stateText({ ...rest, resting: "restart" })[1], /restarted/);
  assert.equal(stateText(fresh)[0], "new");
  assert.equal(stateText({ state: "closed" })[0], "closed");
  assert.equal(stateText({ state: "idle", stopped: true })[0], "Stopped");
  assert.equal(stateText({ state: "idle", resting: "later-reason" })[0], "resting"); // a newer bridge's reason
});
test("a session the fleet is moving says so in existing words; a failed move says why", () => {
  const moving = { name: "2DBot", state: "closed", move: { state: "moving", to: "bluemac" } };
  assert.deepEqual(stateText(moving), ["resting", "Starting 2DBot on bluemac. This can take up to a minute."]);
  const failed = { name: "2DBot", state: "closed", move: { state: "failed", to: "bluemac", why: "it did not start on bluemac" } };
  assert.deepEqual(stateText(failed), ["Stopped", "it did not start on bluemac"]);
  assert.equal(stateText({ state: "needs_attention", starting: { what: "trust" } })[0], "needs you");
});
test("sections by kind: unlinked code bases first (their own bucket since Dec 17), then Projects (code bases under them), Specialists, Services, Other (Dec 17)", () => {
  const L = [
    { session_id: "v", name: "The Mailman", agent_kind: "service" },
    { session_id: "a", name: "The Surveyor", agent_kind: "codebase" },
    { session_id: "x", name: "InkBot" },
    { session_id: "c", name: "Comets code", persona: "CometsCode", agent_kind: "codebase", project: "Comets" },
    { session_id: "p", name: "Comets", persona: "Comets", agent_kind: "project" },
    { session_id: "s", name: "2DBot", agent_kind: "specialist" },
    { session_id: "q", name: "Thistle Alley", persona: "thistle", agent_kind: "project" },
    { session_id: "o", name: "Lost code", agent_kind: "codebase", project: "Nowhere" },
    { session_id: "k", name: "Odd", agent_kind: "robot" },
  ];
  const got = rosterSections(L).map((it) => (it.head ? `[${it.head}]` : `${it.under ? ">" : ""}${it.s.session_id}`)).join(" ");
  assert.equal(got, "[Code bases] a o [Projects] p >c q [Specialists] s [Services] v [Other] x k");
  assert.equal(sectionOrder(L).map((s) => s.session_id).join(""), "aopcqsvxk");
  // the project is found by its shown name too, and pinned order (the order given) holds inside a section
  const by = rosterSections([{ session_id: "c", agent_kind: "codebase", project: "the comets" },
    { session_id: "p2", name: "Zed", agent_kind: "project" }, { session_id: "p", name: "The Comets", agent_kind: "project" }]);
  assert.equal(by.map((it) => it.head || `${it.under ? ">" : ""}${it.s.session_id}`).join(" "), "Projects p2 p >c");
  // a code base on another Mac than its project (Dec 17: COMETS on bluemac, Comets on goldmac), and a
  // project of the same name on the code base's own Mac: the stored project Mac decides
  const x = rosterSections([
    { session_id: "c", name: "COMETS", persona: "COMETS-BLUEMAC", machine: "bluemac", agent_kind: "codebase", project: "Comets", project_machine: "goldmac" },
    { session_id: "pb", name: "Comets", persona: "comets", machine: "bluemac", agent_kind: "project" },
    { session_id: "pd", name: "Comets", persona: "Comets", machine: "goldmac", agent_kind: "project" }]);
  assert.equal(x.map((it) => it.head || `${it.under ? ">" : ""}${it.s.session_id}`).join(" "), "Projects pb pd >c");
  // no row with a kind: drawn as before; empty sections left out
  assert.equal(rosterSections([{ session_id: "1" }, { session_id: "2", agent_kind: "nope" }]), null);
  assert.equal(sectionOrder([{ session_id: "1" }]).length, 1);
  assert.deepEqual(rosterSections([{ session_id: "1", agent_kind: "service" }]).map((it) => it.head || it.s.session_id), ["Services", "1"]);
});
test("project members of any kind, code bases first, and a project led by an existing session under its name (Dec 17)", () => {
  const L = [
    { session_id: "mm", name: "The Mailman", persona: "PostBot", agent_kind: "service", project: "TheExaminer", project_machine: "goldmac" },
    { session_id: "aud", name: "The Examiner", persona: "TheExaminer", machine: "goldmac", agent_kind: "service", leads_project: "ZestFX Audit" },
    { session_id: "fx", name: "ZestFX", persona: "ZestFX", machine: "bluemac", agent_kind: "codebase", project: "TheExaminer", project_machine: "goldmac" },
    { session_id: "disc", name: "ZestFX", persona: "ZestFX-Discord", machine: "goldmac" },
    { session_id: "plain", name: "Plain", persona: "Plain", project: "TheExaminer" },
    { session_id: "ta", name: "Thistle Alley", persona: "ThistleAlley", agent_kind: "project" },
    { session_id: "sv", name: "FitBot", agent_kind: "service" },
  ];
  const items = rosterSections(L);
  const got = items.map((it) => it.head || `${it.under ? ">" : ""}${it.s.session_id}`).join(" ");
  assert.equal(got, "Projects aud >fx >mm >plain ta Services sv Other disc");
  const lead = items.find((it) => it.s?.session_id === "aud");
  assert.equal(lead.project, "ZestFX Audit");
  assert.equal(items.find((it) => it.s?.session_id === "ta").project, undefined);
  // a member whose project is gone stays in its own section; only a leader with no kind still opens Projects
  const lone = rosterSections([{ session_id: "l", name: "Lead", leads_project: "P" }, { session_id: "z", name: "Z", agent_kind: "service", project: "Gone" }]);
  assert.equal(lone.map((it) => it.head || it.s.session_id).join(" "), "Projects l Services z");
});
test("arranged by hand: section order, a row's place among its siblings, collapse lifts the needs (Dec 17)", () => {
  const L = [
    { session_id: "s1", name: "2DBot", agent_kind: "specialist", machine: "m" },
    { session_id: "s2", name: "DeskBot", agent_kind: "specialist", machine: "m" },
    { session_id: "p", name: "Comets", persona: "Comets", agent_kind: "project", machine: "m" },
    { session_id: "q", name: "Thistle", agent_kind: "project", machine: "m" },
    { session_id: "c1", name: "Web", agent_kind: "codebase", project: "Comets", machine: "m", state: "blocked" },
    { session_id: "c2", name: "App", agent_kind: "codebase", project: "Comets", machine: "m" },
    { session_id: "h", name: "Helper", project: "Comets", machine: "m", state: "needs_attention" }, // any linked session is a member
  ];
  const draw = (items) => items.map((it) => (it.head ? `[${it.head}${it.collapsed ? "*" : ""}]` : `${it.under ? ">" : ""}${it.s.session_id}${it.collapsed ? "*" : ""}`)).join(" ");
  assert.equal(draw(rosterSections(L)), "[Projects] p >c1 >c2 >h q [Specialists] s1 s2");
  const order = parseArrange("sections:specialists,project; rows:deskbot@m|thistle@m|app@m");
  assert.deepEqual(order.sections, ["specialist", "project"]);
  assert.equal(draw(rosterSections(L, undefined, { order })), "[Specialists] s2 s1 [Projects] q p >c2 >c1 >h");
  const shut = parseCollapsed("comets@m");
  const items = rosterSections(L, undefined, { order, collapsed: shut });
  assert.equal(draw(items), "[Specialists] s2 s1 [Projects] q p*");
  const proj = items.find((it) => it.collapsed);
  const needs = liftNeeds(proj.hidden, { markOf: (sid) => (sid === "c2" ? "reply for you" : ""), countOf: (sid) => (sid === "h" ? 2 : 0) });
  assert.deepEqual(needs.map((x) => `${x.name}:${x.word}:${x.n}:${x.red}`), ["Web:blocked:0:true", "App:reply for you:0:false", "Helper:needs you:2:false"]);
  const sec = rosterSections(L, undefined, { collapsed: parseCollapsed("section:project") });
  assert.equal(draw(sec), "[Projects*] [Specialists] s1 s2");
  assert.equal(sec[0].hidden.length, 5);
  assert.equal(sectionOrder(L, undefined, order).map((s) => s.session_id).join(" "), "s2 s1 q p c2 c1 h"); // collapsed rows still swipe
  assert.equal(encodeArrange(placeRows(order, ["comets@m", "thistle@m"])), "sections:specialist,project; rows:deskbot@m|app@m|comets@m|thistle@m");
  assert.deepEqual(placeSections({ sections: [], rows: [] }, ["service", "project"]).sections, ["service", "project", "codebase", "specialist", "other"]);
  assert.equal(encodeCollapsed(new Set()), "none");
  assert.equal(parseCollapsed("none").size, 0);
  assert.equal(arrangeKey({ persona: "The  Mailman", machine: "bluemac" }), "the mailman@bluemac");
});
console.log(`${passed} passed`);
