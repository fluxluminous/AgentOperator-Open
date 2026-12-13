// Run: node web/tests/roster.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sortSessions, hasMine, age, settleNeed, uniqueName, rosterShows, stateText, SORTS } from "../roster.js";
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
  assert.deepEqual(parseVoiceCommand("Sort by recent."), { kind: "sort", by: "recent" });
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
console.log(`${passed} passed`);
