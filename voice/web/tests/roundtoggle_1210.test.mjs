// Lightning round's sound when it turns on or off, and the triple press that leaves it (Dec 10).
//   node --test web/tests/roundtoggle_1210.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { roundTogglePlan, playRoundToggle, toggleChoice, TOGGLE_DEFAULT, warmRoundToggle, toggleCueName as cueName, renderToggleSound } from "../roundsound.js";
import { talkPressAction } from "../buttonmap.js";
import { CATALOGUE } from "../buttonactions.js";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const body = (head) => {
  const i = app.indexOf(head);
  assert.ok(i >= 0, head);
  return app.slice(i, app.indexOf("\n}\n", i));
};

// Since Dec 10, about 1:00 PM the switch has its own setting (roundToggleSound, default j, no bell);
// the round-cleared sound (roundCompleteSound, his h) is no longer played on the switch.
test("the switch sound is its own setting; unset is the default j; off is silence", () => {
  assert.equal(toggleChoice("j"), "j");
  assert.equal(toggleChoice("e"), "e");
  assert.equal(TOGGLE_DEFAULT, "j");
  assert.equal(toggleChoice("off"), "off");
  assert.equal(toggleChoice("h"), "j", "h (with its bell) is not a switch option");
  assert.equal(toggleChoice(undefined), "j");
});

test("roundTogglePlan: every way the mode changes plays it, with the existing rules", () => {
  for (const how of ["tap", "button", "button-triple", "list"]) assert.deepEqual(roundTogglePlan({ how, choice: "j", complete: "h" }), { play: true, which: "j", why: "" }, how);
  assert.equal(roundTogglePlan({ how: "init", choice: "j" }).play, false, "a reload restoring the mode: no sound");
  assert.equal(roundTogglePlan({ how: "synced", choice: "j", here: true }).play, true, "an agent's setting, on the device he uses");
  assert.deepEqual(roundTogglePlan({ how: "synced", choice: "j", here: false }), { play: false, which: "j", why: "elsewhere" });
  assert.deepEqual(roundTogglePlan({ how: "tap", choice: "j", muted: true }), { play: false, which: "j", why: "muted" });
  // Dec 10, 4:35 PM: his talk or a reply playing never holds it (it was "talking" / "speaking", a wait).
  assert.deepEqual(roundTogglePlan({ how: "tap", choice: "j", talking: true }), { play: true, which: "j", why: "" });
  assert.deepEqual(roundTogglePlan({ how: "tap", choice: "j", speaking: true }), { play: true, which: "j", why: "" });
  assert.deepEqual(roundTogglePlan({ how: "tap", choice: "off", complete: "h" }), { play: false, which: "off", why: "off" });
  // One sound per event: the round for one agent ending plays the round-complete sound at that moment.
  assert.deepEqual(roundTogglePlan({ how: "round-end", choice: "j", complete: "h" }), { play: false, which: "j", why: "complete-sound" });
  assert.deepEqual(roundTogglePlan({ how: "round-end", choice: "j", complete: "off" }), { play: true, which: "j", why: "" }, "complete silent (off): the switch sound plays");
});

function fakeCues() {
  const played = [];
  return { played, raw: {}, chime: (name, o) => (played.push([name, o]), Promise.resolve()) };
}

test("playRoundToggle: at once through the cue player, forced; logged; ms is the sound's length", () => {
  const cues = fakeCues();
  const logs = [];
  const p = playRoundToggle({ cues, on: true, how: "tap", choice: "j", log: (ev, d) => logs.push([ev, d]) });
  assert.deepEqual(cues.played, [[cueName("j"), { force: true }]]);
  assert.ok(cues.raw[cueName("j")]?.samples?.length, "rendered");
  assert.equal(p.play, true);
  assert.equal(p.ms, Math.round((renderToggleSound("j").samples.length / renderToggleSound("j").rate) * 1000));
  assert.deepEqual(logs, [["round-toggle-sound", { on: true, how: "tap", which: "j", lower: undefined, played: true, why: undefined, over: undefined, waitedMs: 0 }]]);
  const m = fakeCues();
  const q = playRoundToggle({ cues: m, on: false, how: "button-triple", choice: "j", facts: () => ({ muted: true }) });
  assert.deepEqual(m.played, [], "muted: silent");
  assert.equal(q.ms, 0);
});

test("playRoundToggle: never waits for a gap; a reply or his talk is only logged (over)", () => {
  const cues = fakeCues();
  const logs = [];
  const timers = [];
  const p = playRoundToggle({ cues, on: true, how: "tap", choice: "j", facts: () => ({ speaking: true, talking: true }), log: (ev, d) => logs.push(d), timer: (fn) => timers.push(fn) });
  assert.equal(p.play, true);
  assert.equal(cues.played.length, 1, "played at once, over the reply");
  assert.equal(timers.length, 0, "nothing scheduled for later");
  assert.equal(logs[0].over, "speech");
  assert.equal(logs[0].waitedMs, 0);
});

test("warmRoundToggle renders ahead, so the switch never waits on it", () => {
  const cues = { raw: {} };
  assert.deepEqual(warmRoundToggle(cues, undefined), [cueName("j")], "unset: the default");
  assert.ok(cues.raw[cueName("j")]);
  assert.deepEqual(warmRoundToggle({ raw: {} }, "off"), [], "off: nothing to render");
  const both = { raw: {} };
  assert.deepEqual(warmRoundToggle(both, "i", "lower"), [cueName("i"), cueName("i", true)], "the lower exit too when chosen");
});

test("no mode forces a press count (Dec 17): in a round too, double and triple do what they are set to", () => {
  const his = { 2: "operator", 3: "swap" };
  assert.equal(talkPressAction(his, 2, "none", { rapid: true }), "operator");
  assert.equal(talkPressAction(his, 3, "none", { rapid: true }), "swap");
  assert.equal(talkPressAction({ ...his, 3: "rapidFire" }, 3, "none"), "rapidFire", "set to Lightning round: enters or leaves it");
  assert.equal(talkPressAction({}, 2, "none"), "nextUrgent", "unset: the next agent");
});

test("app.js: every switch goes through rapidSet, which plays the sound first, before the round's own work", () => {
  const f = body("function rapidSet(");
  const i = f.indexOf("playRoundToggle(");
  assert.ok(i > f.indexOf("if (Boolean(r.round) === on && why !== \"init\") return renderRapid();"), "only on a real change");
  assert.ok(f.lastIndexOf('if (why !== "init" && why !== "idle") {', i) > 0, "never on a reload");
  assert.ok(i < f.indexOf("rapidFirstAction("), "before anything else of the round");
  assert.ok(i < f.indexOf("rapidLiveBegin(why)"), "before the live round begins");
  assert.ok(i < f.indexOf("rapidScan(\"enter\")"), "before the backlog scan");
  assert.doesNotMatch(f, /stale: state\.rapid\.on !== on/, "no waiting, so nothing to go stale");
  assert.match(f, /muted: mutedBlocks\(state\.talkMuted\)/);
  assert.match(f, /here: speakHere\(\)/);
  assert.match(app, /rapidExit: \(\{ speech = "none" \} = \{\}\) => \{\n\s+if \(!state\.rapid\?\.round\) return false;[^\n]*\n\s+rapidSet\(false, "button-triple"\);/);
  assert.match(app, /rapidFire: \(\) => \(rapidSet\(!state\.rapid\.round, "button"\)/, "the button action: the same rapidSet");
});

test("the button action reads plainly: Lightning round, enter or exit", () => {
  const a = CATALOGUE.actions.find((x) => x.id === "rapidFire");
  assert.equal(a.label, "Lightning round: enter, or exit when in one");
  assert.equal(a.press, true, "on a press count");
});
