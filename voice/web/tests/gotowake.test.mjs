// Run: node web/tests/gotowake.test.mjs
// "Go to <agent>" and "Show <agent>" switch only (Casey, 2026-12-09: [the owner's words, omitted]
// ; [the owner's words, omitted]).
// The page's pure parts: the kind of a goto match, the control phrase for the echo filter, the early
// check, the Lightning round release rule, and the leave and command boundaries.
import assert from "node:assert/strict";
import { GOTO_WORDS, gotoWakeWords, gotoPhrase, wakeKind, wakeSwitches, wakeOnlySwitches, isControlPhrase, isLeavePhrase, stripLeavePhrase, wakeSafetyNet } from "../wake.js";
import { earlyMatchUsable } from "../wakeprobe.js";
import { releaseCommits } from "../rapidfire.js";
import { commandWakeRest, parseVoiceCommand } from "../commands.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

const NAMES = ["FitBot", "Operator", "Agent Operator", "SproutBot", "CoinProjects"];
const GOTO = { id: "hb", name: "FitBot", rest: "", score: 1, via: "goto", goto: true, word: "show" };

test("the words, and how Settings writes them", () => {
  assert.deepEqual(GOTO_WORDS, ["go to", "show"]);
  assert.deepEqual(gotoWakeWords(), ["Go to", "Show"]);
});

test("a goto match switches only; Hey, Quietly and Briefly are unchanged", () => {
  assert.equal(wakeKind(GOTO), "goto");
  assert.equal(wakeSwitches(GOTO), true);
  assert.equal(wakeOnlySwitches(GOTO), true);
  for (const m of [{ id: "hb", via: "hey" }, { id: "hb", via: "word", quiet: true }, { id: "hb", via: "word", brief: true }]) {
    assert.equal(wakeOnlySwitches(m), false, JSON.stringify(m));
  }
  assert.equal(wakeKind({ id: "hb", via: "hey" }), "hey");
  assert.equal(wakeSwitches({ id: "hb", via: "word", quiet: true }), false);
});

test("gotoPhrase: the whole utterance, a known name, filler and politeness allowed", () => {
  for (const t of ["Go to FitBot", "Show FitBot.", "um, go to fit bot please", "goto operator", "Show Agent Operator, thanks", "Go to sproutbot now"]) {
    assert.ok(gotoPhrase(t, NAMES), t);
  }
  assert.equal(gotoPhrase("Show FitBot", NAMES).word, "show");
  assert.equal(gotoPhrase("go to FitBot", NAMES).word, "go to");
  for (const t of ["Show FitBot the logs", "go to the store", "show me the logs", "Go to standby", "Go to FitBot and log my walk", "I want to go to FitBot", "Showing FitBot", "Go to", ""]) {
    assert.equal(gotoPhrase(t, NAMES), null, t);
  }
  assert.equal(gotoPhrase("Go to FitBot", []), null, "no names: nothing to match");
});

test("the echo filter never drops a goto phrase (isControlPhrase with the agents' names)", () => {
  assert.equal(isControlPhrase("Show FitBot", { wakeNames: NAMES }), true);
  assert.equal(isControlPhrase("Go to operator.", { wakeNames: NAMES }), true);
  // An agent's spoken line like "Go to the settings page." stays filterable as echo.
  assert.equal(isControlPhrase("Go to the settings page.", { wakeNames: NAMES }), false);
  assert.equal(isControlPhrase("Show me the logs", { wakeNames: NAMES }), false);
});

test("go to standby still leaves the conversation, never a goto", () => {
  for (const t of ["go to standby", "Go to standby.", "go to stand by"]) {
    assert.ok(isLeavePhrase(t), t);
    assert.equal(gotoPhrase(t, [...NAMES, "Standby"]), null, t);
  }
  assert.deepEqual(stripLeavePhrase("go to standby"), { body: "", ended: true });
  assert.deepEqual(parseVoiceCommand("go to standby"), { kind: "idle" });
  assert.equal(isLeavePhrase("Go to FitBot"), false);
});

test("Hey Command, go to FitBot is a command, not a goto", () => {
  assert.equal(commandWakeRest("Hey Command, go to FitBot"), "go to FitBot");
});

test("the early check never acts on a goto (the whole clip decides)", () => {
  assert.equal(earlyMatchUsable(GOTO), false);
  assert.equal(earlyMatchUsable({ id: "hb", via: "hey" }), true);
});

test("Lightning round: a short goto at release waits for the transcript (H-030)", () => {
  const isApp = () => false;
  assert.deepEqual(releaseCommits("Go to FitBot", { isApp }), { commit: false, why: "wake" });
  assert.deepEqual(releaseCommits("Show FitBot", { isApp }), { commit: false, why: "wake" });
  assert.deepEqual(releaseCommits("show", { isApp }), { commit: false, why: "wake" });
  assert.deepEqual(releaseCommits("Show me the logs from the build today please", { isApp }), { commit: true, why: "message" });
  assert.deepEqual(releaseCommits("Shower thoughts are fine", { isApp }), { commit: true, why: "message" });
  assert.deepEqual(releaseCommits("Blue for the header", { isApp }), { commit: true, why: "message" });
});

test("a gated goto (hands-free detector gate) is asked about, never sent", () => {
  const net = wakeSafetyNet({ gated: { ...GOTO, rest: "" } });
  assert.equal(net.action, "ask");
});

console.log(`\n${passed} passed`);
