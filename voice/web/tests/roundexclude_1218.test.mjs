// Agents he left out of his group stay out of every Lightning round (H-048, Dec 18, 2026). At the shop
// he had TeamClip and FelixBot unticked (roundPick "except:teamclip@greenmac|felixbot@greenmac"), yet
// after stepping to One at 10:22:10 and back to the Lightning round at 10:24:40 (a resume, rapidAgent
// left off) the round ran over everyone: TeamClip was asked to prepare at 10:24:41, he was moved to it
// at 10:28:18 and next took him to FelixBot at 10:29:42. Each test fails on the code before the fix.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as rp from "../roundpick.js";

const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "..", "app.js"), "utf8");
const ROWS = [
  { session_id: "cv", persona: "TeamClip", name: "TeamClip", machine: "greenmac" },
  { session_id: "eb", persona: "FelixBot", name: "FelixBot", machine: "greenmac" },
  { session_id: "pb", persona: "CoinBot", name: "CoinBot", machine: "goldmac" },
];
const SAVED = rp.parsePick("except:teamclip@greenmac|felixbot@greenmac");

test("a Lightning round outside the selected state follows his saved selection", () => {
  assert.equal(typeof rp.pickInForce, "function");
  const p = rp.pickInForce({ on: true, picking: false, agentRound: false, saved: SAVED });
  const got = rp.pickedList([{ sid: "cv" }, { sid: "eb" }, { sid: "pb" }], p, ROWS);
  assert.deepEqual(got.list.map((c) => c.sid), ["pb"]);
  const out = rp.pickedLoopOut(p, ROWS);
  assert.equal(out({ sid: "cv", agent: "TeamClip", machine: "greenmac" }), true, "no prepare for TeamClip");
  assert.equal(out({ agent: "FelixBot", machine: "greenmac" }), true, "no prepare for FelixBot by name");
  assert.equal(out({ sid: "pb", agent: "CoinBot", machine: "goldmac" }), false);
});

test("the selected round, Flow and never chosen keep their meaning", () => {
  const all = (p) => p.mode === rp.ALL;
  assert.equal(rp.pickInForce({ on: true, picking: true, saved: SAVED }), SAVED);
  assert.ok(all(rp.pickInForce({ on: true, saved: rp.parsePick(rp.FIRST) })), "never chosen is everyone");
  assert.ok(all(rp.pickInForce({ on: false, saved: SAVED })), "nothing running: no line");
  assert.ok(all(rp.pickInForce({ on: true, agentRound: true, saved: SAVED })), "a round for one agent has its own wall");
});

test("app.js: every round's line, count and prepare read the selection in force", () => {
  assert.match(app, /const rapidPick = \(\) => roundPickInForce\(\{ on: Boolean\(state\.rapid\?\.on\), picking: rapidPicking\(\), agentRound: agentRoundOn\(\), saved: savedPick\(\) \}\)/);
  const fg = app.match(/const flowGroupOn = \(\) => ([^;]+);/)?.[1] || "";
  assert.ok(!/^inFlow\(\)$/.test(fg.trim()), "the loop filter no longer stops at Flow");
  assert.match(fg, /state\.rapid\?\.on/);
});

test("app.js: a round resumed from One is his picked group's again", () => {
  const i = app.indexOf('rapidSet(true, "resume")');
  assert.ok(i > 0);
  assert.match(app.slice(i, i + 400), /flowPickSelect\("resume"\)/);
  assert.match(app, /function flowPickSelect\(how = "tap"\) \{[\s\S]{0,400}rapidSelect\(how\)/);
});
