// A switch's name is said at the switch or not at all (the owner, 2026-12-14). On Dec 14, 9:35 AM he
// tapped The Surveyor's row, held the talk button 1.5 s later; the name was due only after the
// session attached (4.8 s), waited behind his talk (speak-held-for-hold) and was said after his send.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { nameTooLate } from "../blindname.js";

const src = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const fn = (name) => {
  const at = src.indexOf(name);
  assert.ok(at >= 0, name);
  return src.slice(at, src.indexOf("\n}\n", at));
};

test("a due name is dropped once he talks or has sent since the switch began", () => {
  assert.equal(nameTooLate({}), null);
  assert.equal(nameTooLate({ talking: true }), "talking");
  assert.equal(nameTooLate({ sentAt: 2000, switchAt: 1000 }), "sent");
  assert.equal(nameTooLate({ sentAt: 1000, switchAt: 1000 }), "sent"); // the same moment counts
  assert.equal(nameTooLate({ sentAt: 900, switchAt: 1000 }), null); // a send before the switch does not
  assert.equal(nameTooLate({ sentAt: 2000, switchAt: 0 }), null); // no switch recorded: nothing to compare
});

test("the 9:35 AM case: his talk began before the name was due, so it is dropped, never said after", () => {
  // row tap 09:35:47.5, his talk 09:35:49.0, the name due at 09:35:52.4, his send 09:35:55.3
  assert.equal(nameTooLate({ talking: true, sentAt: 0, switchAt: 47_500 }), "talking");
  assert.equal(nameTooLate({ talking: false, sentAt: 55_300, switchAt: 47_500 }), "sent");
});

test("selectSession says the name at the switch, before it waits for the attach", () => {
  const sel = fn("async function selectSession(");
  const name = sel.indexOf("if (announce) announceAgent(s, by, { replyComing: offer && heldWillSpeak(id), same });");
  const wait = sel.indexOf("await state.selecting;");
  assert.ok(name > 0 && wait > 0 && name < wait);
  assert.equal(sel.split("announceAgent(").length - 1, 1); // said once, not again after the attach
  assert.match(sel, /if \(!same\) state\.switchAt = Date\.now\(\);/);
});

test("announceAgent drops a late switch name; a bare wake's greeting and a pocket confirmation are untouched", () => {
  const a = fn("function announceAgent(");
  assert.match(a, /if \(!meta\.greeting && !meta\.force\)/);
  assert.match(a, /nameTooLate\(\{ talking: talkOpen\(\)/);
  assert.match(a, /clog\("name-announce-dropped"/);
  assert.ok(a.indexOf("name-announce-dropped") < a.indexOf('clog("name-announce", {'));
});

test("speak never keeps a switch name for after his talk", () => {
  const sp = src.indexOf('return speakNot("name-late");');
  const held = src.indexOf('clog("speak-held-for-hold"');
  assert.ok(sp > 0 && held > 0 && sp < held);
  assert.match(src, /if \(talkOpen\(\) && !state\.holdFlush && meta\.agentName && !meta\.greeting && !meta\.force\)/);
});
