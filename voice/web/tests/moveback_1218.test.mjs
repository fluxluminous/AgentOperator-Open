// Run: node --test web/tests/moveback_1218.test.mjs
// Dec 18, 2026 (Casey): a talk press right as the app moves him to another agent is meant for the
// agent he was on. Within moveBackSec (2 s by default, 0: off) after an automatic move, the press
// takes him back there, its name is said again and the same press records for it (moveback.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { backPlan, moveRecord, backWindowMs, isBackAuto, BACK_DEFAULT_SEC, BACK_BY } from "../moveback.js";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const T = 1_000_000;
const roundMove = (o = {}) => moveRecord({ prev: null, from: "A", to: "B", by: "rapid", at: T, windowMs: 2000, ...o });

test("the window: 2 s by default, seconds from the setting, 0 is off, clamped", () => {
  assert.equal(BACK_DEFAULT_SEC, 2);
  assert.equal(backWindowMs(undefined), 2000);
  assert.equal(backWindowMs(null), 2000);
  assert.equal(backWindowMs("x"), 2000);
  assert.equal(backWindowMs(1.5), 1500);
  assert.equal(backWindowMs(0), 0);
  assert.equal(backWindowMs(-3), 0);
  assert.equal(backWindowMs(99), 10000);
});

test("a press inside the window after an automatic move goes back to the agent he was on", () => {
  for (const by of ["rapid", "auto", "flow", "one", "agent"]) {
    const p = backPlan({ move: roundMove({ by }), sid: "B", pressAt: T + 1200, windowMs: 2000 });
    assert.equal(p.back, true, by);
    assert.equal(p.to, "A");
    assert.equal(p.ms, 1200);
    assert.deepEqual([p.log.from, p.log.to, p.log.ms, p.log.back], ["B", "A", 1200, true]); // logged with both agents and the ms
  }
});

test("outside the window: he stays, the press is still logged", () => {
  const p = backPlan({ move: roundMove(), sid: "B", pressAt: T + 2000, windowMs: 2000 });
  assert.equal(p.back, false);
  assert.equal(p.why, "outside");
  assert.equal(p.log.back, false);
  assert.equal(backPlan({ move: roundMove(), sid: "B", pressAt: T + 60000, windowMs: 2000 }).log, null);
});

test("off at 0", () => {
  const p = backPlan({ move: roundMove(), sid: "B", pressAt: T + 10, windowMs: backWindowMs(0) });
  assert.equal(p.back, false);
  assert.equal(p.why, "off");
});

test("a move he made himself never takes him back", () => {
  for (const by of ["tap", "swipe", "row", "chip", "button", "wake", "voice", "skip", "banner", "block-card", BACK_BY]) {
    assert.equal(isBackAuto(by), false, by);
    const p = backPlan({ move: roundMove({ by }), sid: "B", pressAt: T + 100, windowMs: 2000 });
    assert.equal(p.back, false, by);
  }
});

test("only the first press inside the window counts", () => {
  const move = roundMove();
  move.backUsed = true;
  assert.equal(backPlan({ move, sid: "B", pressAt: T + 300, windowMs: 2000 }).why, "used");
});

test("a press on another agent, or with the old agent gone, does nothing", () => {
  assert.equal(backPlan({ move: roundMove(), sid: "C", pressAt: T + 300, windowMs: 2000 }).back, false);
  assert.equal(backPlan({ move: roundMove(), sid: "B", pressAt: T + 300, windowMs: 2000, known: () => false }).why, "home-gone");
});

test("chained automatic moves go back to the agent before the chain", () => {
  const first = roundMove();
  const second = moveRecord({ prev: first, from: "B", to: "C", by: "rapid", at: T + 800, windowMs: 2000 });
  assert.equal(second.home, "A");
  assert.equal(backPlan({ move: second, sid: "C", pressAt: T + 1500, windowMs: 2000 }).to, "A");
  // He stayed past the window at B: B is his agent now.
  const late = moveRecord({ prev: first, from: "B", to: "C", by: "rapid", at: T + 9000, windowMs: 2000 });
  assert.equal(late.home, "B");
  // His own move in between ends the chain.
  const own = moveRecord({ prev: first, from: "B", to: "C", by: "swipe", at: T + 500, windowMs: 2000 });
  const third = moveRecord({ prev: own, from: "C", to: "D", by: "rapid", at: T + 900, windowMs: 2000 });
  assert.equal(third.home, "C");
});

test("app.js: every hold and the app's own button talk check the window before the name-first rule", () => {
  assert.match(app, /moveBackHold\(h, h\.button \? "button" : "page"\);[^\n]*\n\s*if \(nameFirstHold\(h\)\)/);
  assert.match(app, /state\.hold = h;\n\s*moveBackHold\(h, "native"\);/);
  assert.match(app, /prefs\.get\("moveBackSec", MOVE_BACK_DEFAULT_SEC\)/);
  assert.match(app, /h\.startSid = plan\.to;/); // the same press records for the agent he went back to
  assert.match(app, /speak\(nameLine\(displayName\(s\)\), plan\.to, \{ system: true, agentName: true, force: true, nameFirst: true \}\)/);
  assert.match(app, /clog\("talk-back", \{ \.\.\.plan\.log, path \}\)/);
  assert.match(app, /move\.backUsed = true;/);
});

test("app.js: the stop he was taken back from stays for the round (not heard, not skipped, its asks not offered)", () => {
  assert.match(app, /const back = by === MOVE_BACK_BY;\n\s*const pass = Boolean\(vc && !vc\.counts\) \|\| \(leaving && back\);/);
  assert.match(app, /if \(leaving && !back\) visitLeft\(left, vc, id, by\);/);
  assert.match(app, /if \(leaving && !pass && [^\n]*rapidToBottom/); // a pass is never put to the bottom
  assert.match(app, /askOnceDrop\(state\.moveBackAsks\?\.sid === left\.sid \? state\.moveBackAsks\.keys : \[\]\)/);
  assert.match(app, /state\.moveBackAsks = \{ sid: id, keys: askOnceAdd\(id\) \|\| \[\] \}/);
});

test("app.js: a handoff's arrival is not said at the agent he went back to", () => {
  assert.match(app, /if \(state\.activeId !== s\.session_id && state\.lastMove\?\.by === MOVE_BACK_BY\) return void clog\("switch-left"/);
});
