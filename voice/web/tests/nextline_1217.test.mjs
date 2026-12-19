// nextline_1217.test.mjs: what was in his line before an update is in his line after it, same order
// (L-299, Dec 17, 2026)
// From his phone's client.log: at each update reload the agent whose reply had begun on the phone
// left the line. 11:59:28 deploy: line a11898e4, 16c182a2, 64b2ff9d, 97a4a924; 11:59:45 after the
// boot rapid-reason-dropped a11898e4 plan-empty "every reply refused" (refused reload-started).
// 12:58:18 deploy: line a11898e4 alone; 1:00:09 PM dropped the same way, next found nobody. 1:18:15 PM
// deploy: a11898e4 (2 owed replies, 1 of 14 sentences heard) dropped at 1:18:42 PM, notice shown but
// the line empty. The bridge's state (receipts.json, written atomically) came back whole each time:
// the other agents were in the line before and after. The loss was the page's reload hold
// (reloadsilent.js) applied to the line itself; a fresh reply (his repoke) is a new turn the hold
// does not cover, which is why messaging the agent again brought it back.
//   node --test web/tests/nextline_1217.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { planArrival, presents, linePlan } from "../arrival.js";
import { ReloadSilence } from "../reloadsilent.js";
import { nextUrgent, walkedAdd } from "../nexturgent.js";
import { reachAll, lineOf } from "../nextline.js";

const A = "a11898e4-0000-4000-8000-3a39e9acb80f";
const B = "16c182a2-0000-4000-8000-c576c5bf99a2";
const C = "64b2ff9d-0000-4000-8000-dc9c1a793428";
const TEXTS = ["The fix is in the branch.", "Tests pass on both Macs.", "Shall I land it now?"];
const brief = (turn, t0) => ({ turns: [{ turn_id: turn, t0, needs: true, kind: "needs", texts: TEXTS }] });
const BRIEFS = { [A]: brief("89ad08394431", 1797538300), [B]: brief("5617ad0d244f", 1797538100), [C]: brief("b2f5f6251772", 1797538200) };
// The waiting agents in his order (the queue rapidQueue builds before the presents filter).
const ORDER = [{ sid: A, kind: "answer", key: `answer:${A}:89ad08394431` }, { sid: B, kind: "verdict", key: `verdict:${B}` }, { sid: C, kind: "answer", key: `answer:${C}:b2f5f6251772` }];

/** His line as app.js rapidQueue filters it (rapidPresents: arrivalPlanFor(sid, "round", { line: true })). */
function line(rs, spokenKeys = []) {
  const spoken = (t, i) => spokenKeys.includes(`${t}:${i}`);
  return ORDER.filter((c) => presents(linePlan({ sid: c.sid, brief: BRIEFS[c.sid], spoken, reloadHeld: (t) => rs.holds(c.sid, t) })));
}
/** The line as it was built until Dec 17 (the reload hold inside the line's plan). */
function oldLine(rs, spokenKeys = []) {
  const spoken = (t, i) => spokenKeys.includes(`${t}:${i}`);
  return ORDER.filter((c) => presents(planArrival({ sid: c.sid, route: "round", canSpeak: true, brief: BRIEFS[c.sid], spoken, reloadHeld: (t) => rs.holds(c.sid, t) })));
}

test("the reload hold took the agent whose reply had begun out of his line (the fault, reproduced)", () => {
  const begun = ["89ad08394431:0"]; // sentence 1 of 3 begun on the phone when the update reloaded it
  const before = oldLine(new ReloadSilence([]), begun);
  const after = oldLine(new ReloadSilence(begun), begun);
  assert.deepEqual(before.map((c) => c.sid), [A, B, C]);
  assert.deepEqual(after.map((c) => c.sid), [B, C], "the old line lost A after the reload");
});

test("after a reload his line is the same agents in the same order", () => {
  const begun = ["89ad08394431:0", "5617ad0d244f:0", "5617ad0d244f:1"];
  const before = line(new ReloadSilence([]), begun).map((c) => c.sid);
  const after = line(new ReloadSilence(begun), begun).map((c) => c.sid);
  assert.deepEqual(before, [A, B, C]);
  assert.deepEqual(after, before);
});

test("double press next finds the same agent after a restart and reload", () => {
  const begun = ["89ad08394431:0"];
  const here = "02bc8a53-0000-4000-8000-b9e01c996324"; // the agent on screen, as at 1:18:42 PM
  const before = nextUrgent(line(new ReloadSilence([]), begun), [], { activeId: here });
  // The reload: a new page, its walk empty, the spoken record kept (localStorage).
  const after = nextUrgent(line(new ReloadSilence(begun), begun), [], { activeId: here });
  assert.equal(before.to?.sid, A);
  assert.equal(after.to?.sid, A, "the press finds A, not nobody");
  assert.equal(after.left, before.left);
});

test("the only waiting agent stays the next one after the reload (12:58 PM and 1:18 PM)", () => {
  const begun = ["89ad08394431:0"];
  const rs = new ReloadSilence(begun);
  const q = line(rs, begun).filter((c) => c.sid === A);
  assert.equal(nextUrgent(q, [], { activeId: "" }).to?.sid, A);
});

test("the reload still keeps it silent by itself; his press there lets it play (the Dec 10 rule unchanged)", () => {
  const begun = ["89ad08394431:0"];
  const spoken = (t, i) => begun.includes(`${t}:${i}`);
  const rs = new ReloadSilence(begun);
  rs.arrived(A, "restore"); // the reload reopened on it: still held
  const reload = planArrival({ sid: A, route: "reload", brief: BRIEFS[A], spoken, reloadHeld: (t) => rs.holds(A, t) });
  assert.equal(reload.say.length, 0);
  assert.equal(reload.log.refused["reload-started"], 1);
  rs.arrived(A, "rapid"); // his next press brings him there (selectSession by "rapid")
  const there = planArrival({ sid: A, route: "round", canSpeak: true, brief: BRIEFS[A], spoken, reloadHeld: (t) => rs.holds(A, t) });
  assert.deepEqual(there.say.filter((x) => x.kind === "reply").map((x) => x.turn), ["89ad08394431"]);
});

test("linePlan keeps every other guard: a reply heard to its end or behind his place is no stop", () => {
  const all = (t, i) => i < TEXTS.length;
  assert.equal(presents(linePlan({ sid: A, brief: BRIEFS[A], spoken: all })), false, "heard to its end");
  assert.equal(linePlan({ sid: A, brief: BRIEFS[A] }).log.route, "round");
});

test("app.js: the line (rapidPresents) and the next stop's clips ask for the line plan", () => {
  const src = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  assert.match(src, /arrivalPlanFor\(sid, "round", \{ canSpeak: true, line: true \}\)/);
  assert.match(src, /arrivalPlanFor\(c\.sid, "round", \{ line: true \}\)/);
  assert.match(src, /line \? arrivalLinePlan\(args\) : planArrival\(args\)/);
});

// At 1:22:36 PM and 1:23:29 PM his pills showed a11898e4 (owed answer,
// reload hold) and 339dd16f (verdict, its reply refused before-send) while the line was empty and the
// next button hidden (rapid-next-shown false, rapid-queue-empty).
const needs = (c) => c.kind !== "unseen" && c.kind !== "loop";
const S = (sid, kind) => ({ sid, kind, key: `${kind}:${sid}`, keys: [`${kind}:${sid}`] });

test("reachAll: an agent needing him that the presents filter or a fresh skip took out is at the back", () => {
  const line = [S("b", "answer")];
  const cands = [S("b", "answer"), S("v", "verdict"), S("n", "unseen"), S("l", "loop"), S("a", "answer")];
  const out = reachAll(line, cands, needs);
  assert.deepEqual(out.map((c) => c.sid), ["b", "v", "a"], "news and loops are not added; order kept");
  assert.equal(out[1].reach, true);
  assert.equal(out[0].reach, undefined);
  assert.deepEqual(reachAll([], [S("v", "verdict"), S("v", "verdict")], needs).map((c) => c.sid), ["v"], "once per agent");
});

test("keep double tapping: N agents needing him are each visited, cycled, and nobody only at zero", () => {
  const all = ["a", "b", "c", "d"].map((x) => S(x, x === "c" ? "verdict" : "answer"));
  // b presents something; a, c, d are only reachable (refused replies, a reload hold, a skip).
  let walked = [];
  let here = "x";
  let t = 1797538000000;
  const visits = [];
  for (let i = 0; i < 8; i++) {
    const q = reachAll([all[1]], all, needs);
    const p = nextUrgent(lineOf(q, { activeId: here }), walked, { activeId: here, now: t });
    assert.ok(p.to, `press ${i + 1} found somebody (${4} need him)`);
    visits.push(p.to.sid);
    walked = walkedAdd(walked, p.to, t);
    here = p.to.sid;
    t += 10000;
  }
  assert.deepEqual(new Set(visits.slice(0, 4)), new Set(["a", "b", "c", "d"]), "the first four presses reach every one");
  assert.deepEqual(new Set(visits.slice(4, 8)), new Set(["a", "b", "c", "d"]), "visited without an answer: they come round again");
  // Answered one by one: nobody only when none is left (the one on screen aside).
  let left = [...all];
  while (left.length) {
    const p = nextUrgent(lineOf(reachAll([], left, needs), { activeId: here }), walked, { activeId: here, now: t });
    if (left.some((c) => c.sid !== here)) assert.ok(p.to, "somebody still needs him: next finds them");
    else assert.equal(p.to, null);
    left = left.filter((c) => c.sid !== (p.to?.sid ?? here));
    here = p.to?.sid ?? here;
  }
  assert.equal(nextUrgent([], walked, { activeId: here, now: t }).to, null, "zero: nobody");
});

test("app.js: rapidQueue adds the reachable ones, and the round never carries him to one by itself", () => {
  const src = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  assert.match(src, /const qr = lineReachAll\(q, \[\.\.\.q0, \.\.\.merged, \.\.\.loops\(\)\.liveHeld\(\)\]/);
  // Dec 17 evening (poolcomplete_1217): in Flow a reach entry with a live need is carried to (nextline.js reachMoves).
  assert.match(src, /c\.sid === d\.to && c\.reach && \(c\.once \|\| !\(inFlow\(\) && lineReachMoves\(c, \{ cut: sendCutOf \}\)\)\)\)\) d = \{ \.\.\.d, act: "stay", why: "reach-only" \}/);
});
