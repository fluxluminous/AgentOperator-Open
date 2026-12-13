// Run: node web/tests/driving.test.mjs
import assert from "node:assert/strict";
import { stripNavPhrases, removedNote, DRIVING_NOTE, drivingLockStep } from "../driving.js";
import { stripBridgeNote } from "../receipts.js";
import { BRIEF_NOTE } from "../wake.js";
import { parseVoiceCommand } from "../commands.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}
const strip = (t) => stripNavPhrases(t);

test("a prompt at the start is taken off, with what was removed", () => {
  const cases = [
    ["In 500 feet, turn right onto Main Street. Can you check the build?", "Can you check the build?", ["In 500 feet, turn right onto Main Street."]],
    ["In a quarter mile, turn left. What did the deploy say?", "What did the deploy say?", ["In a quarter mile, turn left."]],
    ["Continue for 2 miles. Send the summary to Theo.", "Send the summary to Theo.", ["Continue for 2 miles."]],
    ["Continue on I-5 North for 10 miles, ask the operator about lunch", "ask the operator about lunch", ["Continue on I-5 North for 10 miles,"]],
    ["Turn right onto Broadway. Any news from FitBot?", "Any news from FitBot?", ["Turn right onto Broadway."]],
    ["in 500 feet turn right onto main street can you check the build", "can you check the build", ["in 500 feet turn right onto main street"]],
    ["In two hundred feet, keep left to stay on US 101 South. Okay, next item.", "Okay, next item.", ["In two hundred feet, keep left to stay on US 101 South."]],
    ["At the roundabout, take the second exit. Then read me the list.", "Then read me the list.", ["At the roundabout, take the second exit."]],
    ["Turn left. Then turn right onto Oak Avenue. Remind me at five.", "Remind me at five.", ["Turn left.", "Then turn right onto Oak Avenue."]],
    ["Rerouting. What time is it in Tokyo?", "What time is it in Tokyo?", ["Rerouting."]],
    ["In 1.5 miles, take exit 23. Is the test green?", "Is the test green?", ["In 1.5 miles, take exit 23."]],
  ];
  for (const [input, text, removed] of cases) assert.deepEqual(strip(input), { text, removed }, input);
});

test("a prompt at the end is taken off", () => {
  const cases = [
    ["Can you check the build? Your destination is on the left.", "Can you check the build?", ["Your destination is on the left."]],
    ["Tell Theo I'm running late. In 300 feet, turn right.", "Tell Theo I'm running late.", ["In 300 feet, turn right."]],
    ["check the build in 500 feet turn right", "check the build", ["in 500 feet turn right"]],
    ["What's next on the list, you have arrived", "What's next on the list", ["you have arrived"]],
    ["Send it to the operator. Make a U-turn when possible.", "Send it to the operator.", ["Make a U-turn when possible."]],
  ];
  for (const [input, text, removed] of cases) assert.deepEqual(strip(input), { text, removed }, input);
});

test("both ends, and a dictation that is all navigation", () => {
  assert.deepEqual(strip("In 400 feet, turn left. How is the deploy going? Continue straight for 3 miles."),
    { text: "How is the deploy going?", removed: ["In 400 feet, turn left.", "Continue straight for 3 miles."] });
  assert.deepEqual(strip("In 500 feet, turn right onto Elm Street."), { text: "", removed: ["In 500 feet, turn right onto Elm Street."] });
});

test("his own words are never touched", () => {
  for (const t of [
    "Turn on the lights in the office.",
    "Continue with the plan.",
    "In 5 minutes remind me to call Theo.",
    "Keep going, that sounds right.",
    "Take the exit criteria from the doc and turn them into tests.",
    "Should I turn right onto Elm",
    "Turn left at the light, then tell me the weather.",
    "Merge the branch when the tests pass.",
    "Can you exit the session?",
    "The arrow should turn left. Fix that.",
    "What does the turn right onto Main Street test cover?",
    "We drove 500 feet and then turned right.",
    "In a mile we stop for gas",
    "head of the class",
    "Continue",
    "Exit plan mode and do it.",
  ]) {
    assert.deepEqual(strip(t), { text: t, removed: [] }, t);
  }
});

test("the middle of a dictation is left alone", () => {
  const t = "First do the build. In 500 feet, turn right. Then tell me how it went.";
  assert.deepEqual(strip(t), { text: t, removed: [] });
});

test("the bubble note", () => {
  assert.equal(removedNote(["In 500 feet, turn right."]), "Left out as navigation audio: “In 500 feet, turn right.”");
  assert.equal(removedNote([]), "");
});

test("the bridge's driving note is stripped from his bubbles", () => {
  assert.equal(stripBridgeNote(`check the build\n${DRIVING_NOTE}`), "check the build");
  assert.equal(stripBridgeNote(`check the build ${DRIVING_NOTE}`), "check the build"); // the relay types one line
  assert.equal(stripBridgeNote(`[Casey has not seen or heard your last reply] ok ${DRIVING_NOTE}`), "ok");
  assert.equal(stripBridgeNote(`see /tmp/a.jpg ${DRIVING_NOTE}`), "see /tmp/a.jpg");
  assert.equal(stripBridgeNote("plain words"), "plain words");
});

test("a Briefly message's one-line note is stripped too, alone or before the driving note", () => {
  assert.equal(stripBridgeNote(`I just had two eggs\n${BRIEF_NOTE}`), "I just had two eggs");
  assert.equal(stripBridgeNote(`I just had two eggs ${BRIEF_NOTE}`), "I just had two eggs"); // one line in the terminal
  assert.equal(stripBridgeNote(`and a coffee ${BRIEF_NOTE} ${DRIVING_NOTE}`), "and a coffee");
});

test("driving mode by voice", () => {
  for (const t of ["driving mode on", "Driving mode on.", "turn on driving mode", "turn driving mode on", "start driving mode", "ok, driving mode", "switch to driving mode"])
    assert.deepEqual(parseVoiceCommand(t), { kind: "driving", on: true }, t);
  for (const t of ["driving mode off", "Driving mode off.", "turn off driving mode", "turn driving mode off", "stop driving mode", "end driving mode", "exit driving mode"])
    assert.deepEqual(parseVoiceCommand(t), { kind: "driving", on: false }, t);
  for (const t of ["what is driving mode", "I'm driving mode crazy", "driving mode is broken, fix it"])
    assert.equal(parseVoiceCommand(t), null, t);
});

test("driving mode switches the audio mode to callPlain and back to the one before", () => {
  let st = { lock: "call", before: null };
  st = drivingLockStep({ driving: true, ...st });
  assert.deepEqual(st, { lock: "callPlain", before: "call", changed: true });
  // again (a reload, another settings change): nothing more
  assert.equal(drivingLockStep({ driving: true, lock: st.lock, before: st.before }).changed, false);
  st = drivingLockStep({ driving: false, lock: st.lock, before: st.before });
  assert.deepEqual(st, { lock: "call", before: null, changed: true });
  assert.equal(drivingLockStep({ driving: false, lock: "call", before: null }).changed, false);
  // from app audio only, it comes back to app audio only
  st = drivingLockStep({ driving: true, lock: "callSolo", before: null });
  assert.equal(st.before, "callSolo");
  assert.equal(drivingLockStep({ driving: false, lock: st.lock, before: st.before }).lock, "callSolo");
});

test("a pick by hand while driving stays until driving mode turns off", () => {
  let st = drivingLockStep({ driving: true, lock: "call", before: null });
  const hand = drivingLockStep({ driving: true, lock: "callSolo", before: st.before });
  assert.deepEqual(hand, { lock: "callSolo", before: "call", changed: false });
  assert.deepEqual(drivingLockStep({ driving: false, lock: "callSolo", before: "call" }), { lock: "call", before: null, changed: true });
});

console.log(`${passed} passed`);
