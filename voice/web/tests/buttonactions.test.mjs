// Run: node web/tests/buttonactions.test.mjs
// The one button catalogue (web/buttonactions.js): the same table in the app
// (ios/native/App/App/ButtonActionsPure.swift) and read by the bridge (app/settings.py); the
// pickers' groups, the defaults, the Action button's slot kinds.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CATALOGUE, action, allowed, pickerGroups, lockedNote, defaultSlots, slotKinds, DICTATION_IDS, TALK_IDS, defaultPress, pressFor, pressRole } from "../buttonactions.js";

const here = dirname(fileURLToPath(import.meta.url));
let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    failed++;
    console.log(`FAIL ${name}\n    ${String(err.message).split("\n").join("\n    ")}`);
  }
}

test("the app's Swift table is the same JSON as this one", () => {
  const swift = readFileSync(join(here, "../../ios/native/App/App/ButtonActionsPure.swift"), "utf8");
  const m = swift.match(/static let table = """\n([\s\S]*?)\n\s*"""/);
  assert.ok(m, "the Swift table is found");
  assert.deepEqual(JSON.parse(m[1]), CATALOGUE);
  const js = readFileSync(join(here, "../buttonactions.js"), "utf8").match(/\/\/ catalogue:begin\nexport const CATALOGUE = ([\s\S]*?);\n\/\/ catalogue:end/);
  assert.ok(js, "the JS table is strict JSON between its markers (the bridge reads it so)");
  assert.deepEqual(JSON.parse(js[1]), CATALOGUE);
});

test("every action he asked for, each in a known group, each saying whether it works locked", () => {
  for (const id of ["talk", "toggle", "send", "sendQuiet", "cancel", "text", "stop", "repeat", "pin1", "pin2", "pin3", "operator", "lastSpoke", "next", "prev", "handsfree", "micoff", "flashlight", "none"]) assert.ok(action(id), id);
  for (const a of CATALOGUE.actions) {
    assert.ok(CATALOGUE.groups.includes(a.group), a.id);
    assert.ok(["yes", "switch", "no"].includes(a.locked), a.id);
    if (a.locked !== "yes") assert.ok(a.note.length > 20, `${a.id} says why`);
  }
  assert.equal(new Set(CATALOGUE.actions.map((a) => a.id)).size, CATALOGUE.actions.length);
  assert.deepEqual([...DICTATION_IDS].sort(), ["cancel", "send", "sendQuiet", "text"]);
  assert.deepEqual([...TALK_IDS].sort(), ["quiet", "talk"]);
});

test("places: talk holds, tap to start presses, flashlight only on the Action button", () => {
  assert.ok(allowed("talk", "hold") && !allowed("talk", "press"));
  assert.ok(allowed("toggle", "press") && !allowed("toggle", "hold"));
  assert.ok(!allowed("flashlight", "press") && !allowed("flashlight", "hold"));
  assert.ok(!allowed("none", "press") && !allowed(null, "hold") && !allowed("fly", "press"));
  assert.equal(action(null).id, "none");
});

test("picker groups: Nothing is apart, pinned agents 4 to 9 only when chosen, no slot-only kinds", () => {
  const g = pickerGroups("press");
  assert.deepEqual(g.map((x) => x.group), ["Talk", "This dictation", "Voice", "Who to talk to", "Hands-free and mic"]);
  const ids = g.flatMap((x) => x.items.map((a) => a.id));
  assert.ok(!ids.includes("none") && !ids.includes("talk") && !ids.includes("current") && !ids.includes("agent") && !ids.includes("pin4"));
  assert.ok(pickerGroups("hold", "pin7").flatMap((x) => x.items.map((a) => a.id)).includes("pin7"));
  assert.equal(pickerGroups("hold")[0].items[0].id, "talk");
});

test("notes: plain words only where it matters", () => {
  assert.equal(lockedNote("cancel"), "");
  assert.equal(lockedNote(null), "");
  assert.match(lockedNote("text"), /^Needs the app open/);
  assert.match(lockedNote("talk"), /lock screen talk is on \(Settings > Lock screen\)/);
  assert.ok(!/button on/.test(lockedNote("talk")), "no switch to turn on");
});

test("defaults modelled on the swipes", () => {
  assert.deepEqual(defaultSlots([{ key: "ptt", main: true }, { key: "ch_up" }, { key: "ch_down" }, { key: "x" }]), {
    ptt: { press: null, hold: "talk" }, ch_up: { press: "playPrev", hold: "speedDown", presses: { 2: "msgPrev" } }, ch_down: { press: "playNext", hold: "speedUp", presses: { 2: "msgNext" } }, x: { press: null, hold: null },
  });
  assert.deepEqual(defaultSlots([{ key: "only" }]), { only: { press: null, hold: "talk" } });
});

test("side keys (2026-11-19): counts from 2 up are Nothing by default; speed steps go on a press or a hold", () => {
  assert.equal(defaultPress(2, "side"), null);
  assert.equal(pressFor(undefined, 3, "side"), null);
  assert.equal(pressFor({ 2: "stop" }, 2, "side"), "stop");
  assert.equal(defaultPress(2), "nextUrgent", "a talk button's double press: the next agent (Dec 17)");
  assert.equal(pressRole("talk"), "talk");
  assert.equal(pressRole("speedUp"), "side");
  assert.equal(pressRole(null), "side");
  for (const id of ["speedUp", "speedDown"]) assert.ok(allowed(id, "press") && allowed(id, "hold"), id);
});

test("slot kinds: the Action button's part, in its order", () => {
  const k = slotKinds();
  assert.deepEqual(Object.keys(k), CATALOGUE.slots);
  assert.deepEqual(k.stop, { agent: false, label: "Stop speaking", word: "Stop" });
  assert.deepEqual(k.flashlight, { agent: false, label: "Flashlight", word: "Flashlight", shortcutOnly: true });
  assert.equal(k.operator.agent, true);
});

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
