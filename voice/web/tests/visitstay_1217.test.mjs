// visitstay_1217.test.mjs: TRIAL (Dec 17, visitNeedsStay): a quick pass through an agent (swipe, tap,
// hey-name jump) is not a visit; his next (double press, next button, the move after his send) is.
//   node --test voice/web/tests/visitstay_1217.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { visitCounts, leaveIsPass, pend, takePend, STAY_SEC_DEFAULT } from "../visitstay.js";
import { rotate } from "../rapidfire.js";
import { leaveSettles } from "../jumpcut.js";

const T = 1_800_000_000_000;
const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const settingsJs = readFileSync(new URL("../settings.js", import.meta.url), "utf8");

test("his next always counts: the double press and next button (skip-next, skip-button), the move after his send", () => {
  for (const why of ["skip-next", "skip-button", "sent", "auto-news", "rapid", ""]) {
    assert.deepEqual(visitCounts({ jump: false, why, at: T, now: T + 500 }), { counts: true, why: "next" }, why);
  }
});

test("a swipe, tap or wake jump of 3 s with nothing heard and nothing sent is not a visit", () => {
  assert.equal(leaveIsPass({ why: "skip-swipe" }), true);
  assert.equal(leaveIsPass({ jump: true }), true);
  assert.deepEqual(visitCounts({ why: "skip-swipe", at: T, now: T + 3000 }), { counts: false, why: "quick" });
  assert.deepEqual(visitCounts({ jump: true, at: T, now: T + 3000 }), { counts: false, why: "quick" });
});

test("a pass counts after visitStaySec (20 by default), half heard, or a send", () => {
  assert.equal(STAY_SEC_DEFAULT, 20);
  assert.equal(visitCounts({ jump: true, at: T, now: T + 19_900 }).counts, false);
  assert.deepEqual(visitCounts({ jump: true, at: T, now: T + 20_000 }), { counts: true, why: "stayed" });
  assert.deepEqual(visitCounts({ jump: true, at: T, now: T + 5000, staySec: 5 }), { counts: true, why: "stayed" });
  assert.deepEqual(visitCounts({ jump: true, at: T, now: T + 1000, half: true }), { counts: true, why: "half" });
  assert.deepEqual(visitCounts({ why: "skip-swipe", at: T, now: T + 1000, sent: true }), { counts: true, why: "sent" });
});

test("setting off: every leave counts, as before", () => {
  assert.deepEqual(visitCounts({ on: false, jump: true, at: T, now: T + 100 }), { counts: true, why: "off" });
});

test("a pass keeps the agent's place: not skipped to the bottom, not visited, so the line order is unchanged", () => {
  const q = [{ sid: "a", key: "a1", rank: 1 }, { sid: "b", key: "b1", rank: 1 }, { sid: "c", key: "c1", rank: 1 }];
  // Before the trial a swipe away from "a" sent it to the bottom (rapidToBottom); a pass leaves skipped and visited as they were.
  assert.deepEqual(rotate(q, [], 1, []).map((c) => c.sid), ["a", "b", "c"]);
  const bottom = rotate(q, [{ sid: "a", keys: ["a1"], seq: 0, forced: true }], 1, ["a"]).map((c) => c.sid);
  assert.notEqual(bottom[0], "a", "what a counted leave does");
});

test("pending arrival marks are kept per agent and taken at its leave", () => {
  let p = pend(null, "a", "retire", "rapid");
  p = pend(p, "b", "retire", "swipe"); // the arrival at b runs before the leave of a (selectSession order)
  p = pend(p, "a", "done");
  const { got, rest } = takePend(p, "a");
  assert.deepEqual(got, { retire: "rapid", done: true });
  assert.deepEqual(rest, { b: { retire: "swipe" } });
  assert.equal(takePend(rest, "z").got, null);
});

test("jumpcut's settle rule is untouched; the pass skips settleStop altogether", () => {
  assert.deepEqual(leaveSettles({ how: "next", presented: ["1"] }), { settle: ["1"], owed: [] });
  assert.match(app, /if \(settle\) settleStop\(v, why, \{ jump \}\)/);
  assert.match(app, /rapidLeaveLog\(left, id, [^;]*settle: !pass \}\)/);
  assert.match(app, /if \(leaving && !pass && !left\.answeredAt/);
});

test("app.js wiring: the setting, the swipe pass in rapidSkip, the deferred verdict and empty-stop marks", () => {
  assert.match(app, /prefs\.get\("visitNeedsStay", true\) !== false/);
  assert.match(app, /prefs\.get\("visitStaySec", VISIT_STAY_SEC\)/);
  assert.match(app, /how === "swipe" && r\.on && r\.visit\?\.sid === sid && !visitCountOf\(r\.visit, \{ why: "skip-swipe" \}\)\.counts/);
  assert.match(app, /if \(!now && r\.on && visitTrialOn\(\)\) return void \(r\.visitPend = visitPendAdd\(r\.visitPend, sid, "retire", by\)\)/);
  assert.match(app, /visitPendAdd\(state\.rapid\.visitPend, c\.sid, "done"\)/);
  assert.match(app, /clog\("visit-not-counted"/);
  assert.match(settingsJs, /visitNeedsStay: "global"/);
  assert.match(settingsJs, /visitStaySec: "global"/);
});
