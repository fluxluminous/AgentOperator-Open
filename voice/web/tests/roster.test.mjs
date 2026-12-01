// Run: node web/tests/roster.test.mjs
import assert from "node:assert/strict";
import { sortSessions, hasMine, age, settleNeed, uniqueName, rosterShows, stateText } from "../roster.js";
import { parseVoiceCommand } from "../commands.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}
const now = 1_000_000_000;
const S = [
  { session_id: "1", name: "Zed", machine: "studiomac", state: "idle", last_active: now - 60_000 },
  { session_id: "2", name: "alpha", machine: "kitchenmac", state: "blocked", last_active: now - 3_600_000 },
  { session_id: "3", name: "Mid", machine: "studiomac", state: "working", last_active: now - 10_000 },
  { session_id: "4", name: "Bee", machine: "workmac", state: "needs_attention", last_active: now - 5_000 },
  { session_id: "5", name: "Old", machine: "studiomac", state: "closed", last_active: now - 86_400_000 * 3 },
  { session_id: "6", name: "Fin", machine: "workmac", state: "done", last_active: now },
];
const ids = (l) => l.map((s) => s.session_id).join("");

test("needs attention: blocked/needs_attention, working, idle, done, closed; ties by recency", () => {
  assert.equal(ids(sortSessions(S, "attention")), "423165");
});
test("recent, name, machine", () => {
  assert.equal(ids(sortSessions(S, "recent")), "643125");
  // My latest interaction: the owner's own turns only; never addressed last, by Recent; old bridge: Recent.
  const M = S.map((r) => ({ ...r, last_user_active: { 1: 50, 3: 90 }[r.session_id] ?? null }));
  assert.equal(ids(sortSessions(M, "mine")), "31" + ids(sortSessions(S, "recent")).replace(/[13]/g, ""));
  assert.equal(ids(sortSessions(S, "mine")), ids(sortSessions(S, "recent")));
  assert.ok(hasMine(M) && !hasMine(S));
  assert.equal(ids(sortSessions(S, "name")), "246351");
  assert.equal(ids(sortSessions(S, "machine", "studiomac")), "351246");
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
  assert.equal(parseVoiceCommand("sort by priority the overdue list"), null);
});
test("a need of none is no need (W39)", () => {
  const b = (need, state = "blocked") => settleNeed({ session_id: "x", state, need }).state;
  assert.equal(b("none, the bot only lists new arrivals"), "idle");
  assert.equal(b("Nothing to do here"), "idle");
  assert.equal(b("NONE"), "idle");
  assert.equal(b(""), "idle");
  assert.equal(b("none", "needs_attention"), "idle");
  assert.equal(b("", "needs_attention"), "needs_attention"); // a prompt may say nothing yet
  assert.equal(b("Confirm the rye flour order"), "blocked");
  assert.equal(b("nonetheless pick a cover"), "blocked");
  assert.equal(b("none", "done"), "done");
  assert.equal(settleNeed({ state: "blocked", need: "none" }).reported_state, "blocked");
});
test("a new session never reuses a name (W10)", () => {
  assert.equal(uniqueName("notes", ["AtlasBot"]), "notes");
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
console.log(`${passed} passed`);
