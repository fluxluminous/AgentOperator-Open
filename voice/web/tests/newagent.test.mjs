// Run: node web/tests/newagent.test.mjs
// New agent sheet: the name he types, why Create waits, the preselected model, the permission
// modes in plain words (whatever list the Mac sends) and why one is preselected.
import assert from "node:assert/strict";
import { tidyName, problem, newestModel, folderName, MODE_TEXT, modeOptions, modeSource, NAME_RE, lastUsedText, splitAdoptable, ADOPT_NOTE, ADOPT_CAUTION, OUTSIDE_TEXT_LABEL, outsideTextHint } from "../newagent.js";
import { pairSteps } from "../approvals.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

test("a typed name becomes a valid agent name", () => {
  assert.equal(tidyName("Garden bot"), "Garden-bot");
  assert.equal(tidyName("  my  notes!"), "my-notes");
  assert.equal(tidyName("-_.x"), "x");
  assert.equal(tidyName("a".repeat(60)).length, 40);
  for (const n of ["Garden-bot", "a", "R2.D2_x"]) assert.ok(NAME_RE.test(tidyName(n)));
});

test("Create waits for a name and a folder, and says why", () => {
  assert.equal(problem({}), "Give the agent a name.");
  assert.equal(problem({ name: "Garden" }), "Choose a folder.");
  assert.equal(problem({ name: "Garden", cwd: "/x", names: ["garden"] }), "That name is already in use.");
  assert.match(problem({ name: "bad name", cwd: "/x" }), /letters/);
  assert.equal(problem({ name: "Garden", cwd: "/x", names: ["Other"] }), "");
});

test("the newest model is preselected, whatever the list order", () => {
  const models = { top: [{ id: "old-top", created_at: "2026-01-01T00:00:00Z" }, { id: "newest", created_at: "2026-11-09T18:30:00Z" }],
    more: [{ id: "older", created_at: "2025-05-01T00:00:00Z" }] };
  assert.equal(newestModel(models), "newest");
  assert.equal(newestModel({ top: [{ id: "first" }, { id: "second" }] }), "first"); // no dates: the list's own order
  assert.equal(newestModel({}), "");
  assert.equal(newestModel(null), "");
});

test("a folder shows by its last part", () => {
  assert.equal(folderName("/Users/me/code/garden"), "garden");
  assert.equal(folderName("/Users/me/code/garden/"), "garden");
  assert.equal(folderName("/"), "/");
});

const CLI = ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"]; // claude --help order, 2.1.3xx

test("the picker shows exactly the modes the Mac sent, careful first, without asking last", () => {
  const rows = modeOptions(CLI);
  assert.deepEqual(rows.map((r) => r.id), ["manual", "plan", "acceptEdits", "auto", "dontAsk", "bypassPermissions"]);
  assert.equal(rows[0].label, "Ask before risky actions");
  assert.equal(rows.at(-1).label, "Work without asking");
  assert.ok(rows.at(-1).warn && rows.filter((r) => r.warn).length === 1);
  // an older Claude: its own name for asking, and no mode it does not have
  assert.deepEqual(modeOptions(["acceptEdits", "bypassPermissions", "default", "plan"]).map((r) => [r.id, r.label]),
    [["default", "Ask before risky actions"], ["plan", "Plan first, change nothing"], ["acceptEdits", "Edit files without asking"], ["bypassPermissions", "Work without asking"]]);
  assert.deepEqual(modeOptions([]), []);
  assert.deepEqual(modeOptions(null), []);
  assert.deepEqual(modeOptions(["plan", "plan", "", 7]).map((r) => r.id), ["plan"]);
});

test("every mode reads in plain words, with no jargon and no em dash", () => {
  for (const [id, t] of Object.entries(MODE_TEXT)) {
    assert.ok(t.label && t.hint, id);
    assert.ok(!/\u2014|tmux|terminal|bypass|flag/i.test(t.label + t.hint), id);
  }
  assert.equal(MODE_TEXT.manual, MODE_TEXT.default); // one mode under two names
});

test("a mode this app has never heard of still shows, under Claude's own name", () => {
  const rows = modeOptions(["manual", "superCareful", "bypassPermissions"]);
  assert.deepEqual(rows.map((r) => r.id), ["manual", "superCareful", "bypassPermissions"]); // never after "without asking"
  assert.equal(rows[1].label, "Super careful");
  assert.match(rows[1].hint, /no description/);
  assert.equal(rows[1].warn, false);
});

test("why a mode is preselected, in a sentence", () => {
  assert.equal(modeSource({ machine: "redmac", source: "last_created", from: "Garden", from_machine: "redmac" }), "Same as your last agent, Garden.");
  assert.equal(modeSource({ machine: "bluemac", source: "last_created", from: "Garden", from_machine: "redmac" }), "Same as your last agent, Garden on redmac.");
  assert.equal(modeSource({ machine: "bluemac", source: "last_started", from: "DeskBot" }), "Same as the last agent started on bluemac, DeskBot.");
  assert.equal(modeSource({ machine: "bluemac", source: "last_started", from: "" }), "Same as the last agent started on bluemac.");
  assert.equal(modeSource({ machine: "bluemac", source: "launcher_default" }), "The default on bluemac.");
  assert.equal(modeSource(null), "");
});

test("pairing says which Macs show the window and what to do away from them", () => {
  const one = pairSteps("4821", ["redmac"], true);
  assert.match(one, /^Confirm on a Mac: a window asking to pair this device is open on redmac\. Check it shows 4821, then click Allow\./);
  assert.match(one, /Not at a Mac\? Use Screen Sharing, or tap Cancel and pair later\.$/);
  assert.match(pairSteps("4821", ["redmac", "bluemac", "graymac"], true), /open on any of your Macs \(redmac, bluemac, graymac\)/);
  assert.match(pairSteps("4821", ["redmac"], false), /Or choose Allow on a device that is already paired\./);
  assert.match(pairSteps("4821", "", undefined), /open on your Mac\./);
});

test("last used reads in 12-hour time, today and yesterday by word", () => {
  const now = new Date(2026, 10, 11, 21, 30).getTime();
  assert.equal(lastUsedText(new Date(2026, 10, 11, 15, 42).getTime(), now), "today 3:42 PM");
  assert.equal(lastUsedText(new Date(2026, 10, 10, 9, 5).getTime(), now), "yesterday 9:05 AM");
  assert.equal(lastUsedText(new Date(2026, 10, 9, 0, 7).getTime(), now), "Nov 9, 12:07 AM");
  assert.equal(lastUsedText(0, now), "");
  assert.doesNotMatch(lastUsedText(new Date(2026, 10, 11, 15, 42).getTime(), now), /15:/);
});

test("existing sessions: ready ones and the rest, each newest first", () => {
  const rows = [{ session_id: "a", addable: true, last_active: 1 }, { session_id: "b", addable: false, last_active: 5 },
    { session_id: "c", addable: true, last_active: 9 }, { session_id: "d", addable: false, last_active: 2 }];
  const { ready, blocked } = splitAdoptable(rows);
  assert.deepEqual(ready.map((r) => r.session_id), ["c", "a"]);
  assert.deepEqual(blocked.map((r) => r.session_id), ["b", "d"]);
  assert.deepEqual(splitAdoptable(undefined), { ready: [], blocked: [] });
});

test("the add note promises both apps and warns against two copies, in plain words", () => {
  assert.match(ADOPT_NOTE, /keeps its name/);
  assert.match(ADOPT_NOTE, /stays in the Claude desktop app's list/);
  assert.match(ADOPT_CAUTION, /Don't open it in the Claude desktop app at the same time/);
  for (const t of [ADOPT_NOTE, ADOPT_CAUTION]) assert.doesNotMatch(t, /tmux|terminal|fork|\u2014/);
});


test("the outside-text switch (F-148): plain words, one line under it that is true for this Mac", () => {
  assert.equal(OUTSIDE_TEXT_LABEL, "This agent reads email, messages or web pages from other people");
  assert.equal(outsideTextHint(true, true), "It asks you before risky steps.");
  assert.equal(outsideTextHint(true, false), "It will ask you before risky steps once that protection is on for this Mac.");
  assert.equal(outsideTextHint(true, undefined), outsideTextHint(true, false)); // unknown counts as off
  assert.equal(outsideTextHint(false, true), "No extra questions. Choose this only if it never reads them.");
  for (const t of [OUTSIDE_TEXT_LABEL, outsideTextHint(true, true), outsideTextHint(true, false), outsideTextHint(false, false)]) {
    assert.ok(!/[\u2014\u2013]/.test(t));
    assert.ok(!/terminal|tmux|hook|bypass|permission mode|outside text/i.test(t), t);
  }
});

console.log(`${passed} passed`);
