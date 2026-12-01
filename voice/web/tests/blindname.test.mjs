import test from "node:test";
import assert from "node:assert/strict";
import { BLIND, SIGHTED, NAME_LINE, nameLine, isBlind, speaksName, arrivalPlaysHeld } from "../blindname.js";

test("sighted reasons never speak the name", () => {
  for (const by of SIGHTED) assert.equal(speaksName({ by }), false, by);
  assert.equal(speaksName(), false); // no reason given: a tap
  assert.equal(speaksName({ by: "something-new" }), false); // unknown and visible: silent
});

test("blind reasons speak it once", () => {
  for (const by of BLIND) assert.equal(speaksName({ by }), true, by);
  for (const by of BLIND) assert.equal(speaksName({ by, justSaid: true }), false, by);
});

test("a hidden page makes a switch blind, except the app's own restore and create", () => {
  assert.equal(isBlind("tap", true), true);
  assert.equal(speaksName({ by: "chip", hidden: true }), true);
  assert.equal(speaksName({ by: "something-new", hidden: true }), true);
  assert.equal(speaksName({ by: "restore", hidden: true }), false);
  assert.equal(speaksName({ by: "create", hidden: true }), false);
});

test("blind, but nothing is said: he is talking, asked for quiet, or the reply speaks", () => {
  assert.equal(speaksName({ by: "wake", words: true }), false); // "Hey X, do this"
  assert.equal(speaksName({ by: "button", words: true }), false); // a hold to talk
  assert.equal(speaksName({ by: "wake", silent: true }), false); // "Quietly X"
  assert.equal(speaksName({ by: "button", silent: true }), false); // a provisional pick
  assert.equal(speaksName({ by: "voice", replyComing: true }), false);
  assert.equal(speaksName({ by: "intent", replyComing: true }), false);
});

test("no reason is both blind and sighted", () => {
  assert.deepEqual(BLIND.filter((x) => SIGHTED.includes(x)), []);
});

test("the line: the name, short", () => {
  assert.equal(NAME_LINE, "{name}.");
  assert.equal(nameLine("Operator"), "Operator.");
  assert.equal(nameLine("  Atlas Bot "), "Atlas Bot.");
  assert.equal(nameLine("Ready?"), "Ready?"); // a name's own end mark is kept, never doubled
  assert.equal(nameLine("Dr. Quill."), "Dr. Quill.");
});

test("\"Hey X\" and an agent's switch arrive silently: waiting replies keep their place; every other switch plays them", () => {
  assert.equal(arrivalPlaysHeld("wake"), false);
  assert.equal(arrivalPlaysHeld("agent"), false);
  for (const by of [...BLIND, ...SIGHTED].filter((b) => b !== "wake" && b !== "agent")) assert.equal(arrivalPlaysHeld(by), true, by);
  assert.equal(arrivalPlaysHeld(), true); // no reason given: a tap
});
