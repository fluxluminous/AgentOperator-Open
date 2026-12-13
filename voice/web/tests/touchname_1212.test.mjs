// The touch trial (Dec 12, 2026): a switch by touch says the agent's name once, before anything is
// read there; a blind switch is not named twice; the setting off is silent. Spoken names drop a
// leading "The" (blindname.js spokenName), the shown names do not change.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TOUCH, BLIND, SIGHTED, TOUCH_SETTING, spokenName, nameLine, nameCause, speaksName } from "../blindname.js";

test("spokenName drops only a leading The followed by more text", () => {
  assert.equal(spokenName("The Operator"), "Operator");
  assert.equal(spokenName("The Curator"), "Curator");
  assert.equal(spokenName("the taskmaster"), "taskmaster");
  assert.equal(spokenName("THE   Surveyor"), "Surveyor");
  assert.equal(spokenName(" DeskBot "), "DeskBot");
  assert.equal(spokenName("The"), "The"); // nothing after it: kept
  assert.equal(spokenName("Theodore"), "Theodore");
  assert.equal(spokenName("Other The Thing"), "Other The Thing");
  assert.equal(spokenName("Sketch2CNC"), "Sketch2CNC");
  assert.equal(spokenName(null), "");
});

test("every name announcement says it without The (one helper)", () => {
  assert.equal(nameLine("The Operator"), "Operator.");
  assert.equal(nameLine("The Taskmaster"), "Taskmaster.");
  assert.equal(nameLine("FitBot"), "FitBot.");
});

test("a touch arrival names the agent with the trial on, even when its reply comes next", () => {
  for (const by of ["row", "chip", "banner", "swipe", "tap"]) {
    assert.equal(nameCause({ by, touch: true }), "touch", by);
    assert.equal(nameCause({ by, touch: true, replyComing: true }), "touch", by);
  }
  assert.ok(TOUCH.every((x) => SIGHTED.includes(x)));
  assert.equal(TOUCH_SETTING, "touchSwitchName");
});

test("a touch arrival names it once: not twice for the same switch, not without a switch", () => {
  assert.equal(nameCause({ by: "chip", touch: true, justSaid: true }), null);
  assert.equal(nameCause({ by: "row", touch: true, same: true }), null);
});

test("the setting off: touch arrivals are silent, as before", () => {
  for (const by of TOUCH) assert.equal(speaksName({ by, touch: false }), false, by);
});

test("blind switches keep their own rule and are never named twice", () => {
  for (const by of BLIND) {
    assert.equal(nameCause({ by, touch: true }), "blind", by);
    assert.equal(nameCause({ by, touch: true, justSaid: true }), null, by);
    assert.equal(nameCause({ by, touch: true, replyComing: true }), null, by); // unchanged: its reply speaks
  }
  // "Hey X" with words, "Quietly X": unchanged by the trial
  assert.equal(nameCause({ by: "wake", words: true, touch: true }), null);
  assert.equal(nameCause({ by: "wake", silent: true, touch: true }), null);
  // the app's own opening and creating name nothing
  assert.equal(nameCause({ by: "restore", touch: true }), null);
  assert.equal(nameCause({ by: "create", touch: true }), null);
  assert.equal(nameCause({ by: "mirror", touch: true }), null);
});

test("app.js: one announce per touch path, after the flush, setting on by default", () => {
  const src = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  assert.match(src, new RegExp(`const touchNameOn = \\(\\) => prefs\\.get\\("${TOUCH_SETTING}", true\\) !== false;`));
  // the notice: after its flush, before its reply is read
  const notice = src.slice(src.indexOf("async function openNotice("), src.indexOf("rapidSayQuestion(c, s, \"notice\")"));
  assert.ok(/queue\.flush\(\);\s*announceAgent\(s, "chip", \{ same \}\)/.test(notice));
  // the plain switch: one announce, with the switch's own "same"
  assert.match(src, /if \(announce\) announceAgent\(s, by, \{ replyComing: offer && heldWillSpeak\(id\), same \}\);/);
  // a read right after the arrival keeps the name (readFrom)
  assert.match(src, /if \(name\) speak\(name\.text, sid, \{ \.\.\.name\.meta \}\);/);
});
