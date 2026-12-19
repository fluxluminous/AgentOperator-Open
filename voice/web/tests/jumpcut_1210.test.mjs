// jumpcut_1210.test.mjs: a reply cut by his own jump to another session is not finished.
// His ruling, about 4:05 PM, on a return: "It should start over."
// The two logged cases (his phone, client.log and the spoken log; neutral names):
//   TideOS ext-b5e225746e (2 sentences, news): the round moved him there 3:27:39 PM; sentence 0 began
//     3:27:41.6; at 3:27:42.6 he tapped The Surveyor's row: sentence 0 cut at 1.2 of 3.6 s, sentence 1
//     dropped; "stop-settled how switch"; his return 3:28:27 by his own tap: "nothing new", silence.
//   AntiChat answer 8cb57108b195 (5 sentences, owed): sentences 0 to 3 heard, sentence 4 cut at 0.9 s
//     by his tap on TideOS's row (3:28:26.9): "answer-closed how skipped, heard 4 of 5, by settled-switch".
//   node --test web/tests/jumpcut_1210.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { cutByJump, leaveSettles, isJump, heardThrough } from "../jumpcut.js";
import { KeptUnheard, heldAsOld, JUMP_CLOSES } from "../keptunheard.js";
import { planArrival } from "../arrival.js";
import { restartBlock } from "../restartguard.js";
import { heardRefusal } from "../heardagain.js";
import { openItems } from "../rapidfire.js";
import { hasUnheard } from "../owedanswers.js";
import { refusedBy } from "../roundreason.js";

const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "..", "app.js"), "utf8");

const TIDE = "5b0391fe-0000-4000-8000-000000000001";
const SURVEYOR = "4931ef6d-0000-4000-8000-000000000002";
const ANTI = "89e8b92f-0000-4000-8000-000000000003";
const T_TIDE = "ext-b5e225746e";
const T_ANTI = "8cb57108b195";
const TIDE_TEXTS = ["Theo has not commented on the simulator test build yet.",
  "His new message is about something else: a club bricked a second time during the update this afternoon, and he asked which unit and which firmware it was running when it happened."];
const ANTI_TEXTS = ["The fix is in.", "It now waits for the upload.", "The draft is saved.", "The post is ready.", "I'll tell you when that and the clip fix are on your phone."];
const AT_TIDE = Date.parse("2026-12-10T15:27:30-07:00");
const AT_ANTI = Date.parse("2026-12-10T15:28:10-07:00");

/** A fresh prefs store for KeptUnheard. */
const store = () => {
  const m = new Map();
  return { get: (k, d) => (m.has(k) ? m.get(k) : d), set: (k, v) => m.set(k, v) };
};
/** The page's sentence records: begun (spokenKeys), cut before the end (cutSentences), this visit's heard. */
function records() {
  const begun = new Set();
  const cut = new Set();
  return {
    begun,
    cut,
    play: (t, i, heard = true) => (begun.add(`${t}:${i}`), heard ? cut.delete(`${t}:${i}`) : cut.add(`${t}:${i}`)),
    heardEnd: (t, i) => begun.has(`${t}:${i}`) && !cut.has(`${t}:${i}`),
    spokenOld: (t, i) => begun.has(`${t}:${i}`), // before Dec 10: begun counted as heard
  };
}
const clip = (sid, turn, index, text, at) => ({ text, meta: { sid, turn_id: turn, index, at } });

test("TideOS: cut in sentence 0 by his row tap stays owed and is said from the start on his return", () => {
  const r = records();
  r.play(T_TIDE, 0, false); // began 3:27:41.6, cut at 1.2 s by his tap
  const playing = clip(TIDE, T_TIDE, 0, TIDE_TEXTS[0], AT_TIDE);
  const items = [clip(TIDE, T_TIDE, 1, TIDE_TEXTS[1], AT_TIDE)];
  const heard = (t) => heardThrough(TIDE_TEXTS, (i) => r.heardEnd(t, i));
  const cut = cutByJump({ by: "row", from: TIDE, to: SURVEYOR, playing, items, cut: 0, heard });
  assert.deepEqual(cut.map((c) => [c.turn, c.cutAt]), [[T_TIDE, 0]]);
  assert.deepEqual(cut[0].texts, TIDE_TEXTS);
  // The round stop he left: not settled by his jump (before: settled "switch").
  assert.deepEqual(leaveSettles({ how: "switch", jump: true, presented: [T_TIDE], heard }), { settle: [], owed: [T_TIDE] });
  assert.deepEqual(leaveSettles({ how: "switch", jump: false, presented: [T_TIDE], heard }).settle, [T_TIDE]); // a round move: as before
  // Kept flagged jump: on the row, the notice, the bolt and the round, as news (counted as before the cut).
  const kept = new KeptUnheard(store(), () => AT_TIDE + 15000);
  kept.keep(TIDE, { turn: T_TIDE, at: AT_TIDE, texts: cut[0].texts, why: "jump" });
  kept.update(TIDE, T_TIDE, { jump: true });
  const items2 = openItems({ kept: kept.all(), activeId: SURVEYOR, read: () => true, now: AT_TIDE + 20000 });
  const mine = items2.find((c) => c.sid === TIDE);
  assert.ok(mine, "TideOS is open again");
  assert.equal(mine.kind, "unseen");
  assert.equal(mine.turn, T_TIDE);
  // Seen or half heard never closes it.
  assert.equal(kept.close(TIDE, T_TIDE, "seen"), null);
  assert.equal(kept.close(TIDE, T_TIDE, "half-heard"), null);
  assert.ok(kept.get(TIDE, T_TIDE));
  // His return by his own tap (route hand): planned in full, from its first sentence.
  const brief = { turns: [{ turn_id: T_TIDE, t0: AT_TIDE, texts: TIDE_TEXTS, needs: false }] };
  const plan = planArrival({ sid: TIDE, route: "hand", brief, spoken: r.heardEnd, cut: 0 });
  assert.deepEqual(plan.say.map((x) => [x.kind, x.turn]), [["reply", T_TIDE]]);
  assert.deepEqual(plan.say[0].texts, TIDE_TEXTS);
  // Before: the settled turn was taken out of the brief (arrivalInputs), so "nothing new".
  const old = planArrival({ sid: TIDE, route: "hand", brief: { turns: [] }, spoken: r.spokenOld });
  assert.equal(old.log.why, "nothing new");
  // Each sentence passes the choke point and the restart guard (a return is a new visit).
  for (let i = 0; i < 2; i++) {
    const meta = { turn_id: T_TIDE, index: i, fromStart: true, planned: "hand" };
    assert.equal(heardRefusal({ visit: false, owed: false, passed: false, reopen: true }), null);
    assert.equal(restartBlock(meta, { spoken: r.spokenOld, heardEnd: r.heardEnd, texts: TIDE_TEXTS }), null);
  }
});

test("AntiChat: cut in its last sentence (4 of 5 heard) is not a skip; the round brings it back from sentence 0", () => {
  const r = records();
  for (let i = 0; i < 4; i++) r.play(T_ANTI, i, true);
  r.play(T_ANTI, 4, false); // cut at 0.9 of 3.2 s by his tap on TideOS's row
  const kept = new KeptUnheard(store(), () => AT_ANTI + 20000);
  kept.expect(ANTI, T_ANTI, AT_ANTI);
  ANTI_TEXTS.forEach((t, i) => kept.sentence(ANTI, T_ANTI, i, t));
  kept.update(ANTI, T_ANTI, { ended: true });
  for (let i = 0; i < 4; i++) kept.heardIndex(ANTI, T_ANTI, i);
  const owedHeard = (t, i) => (kept.get(ANTI, t)?.heard || []).includes(i);
  const heard = (t) => heardThrough(ANTI_TEXTS, (i) => owedHeard(t, i) || r.heardEnd(t, i));
  assert.equal(heard(T_ANTI), false, "a sentence begun and cut is not heard");
  assert.equal(heardThrough(ANTI_TEXTS, (i) => r.spokenOld(T_ANTI, i)), true, "before: every sentence had begun, so heard to its end");
  const cut = cutByJump({ by: "row", from: ANTI, to: TIDE, playing: clip(ANTI, T_ANTI, 4, ANTI_TEXTS[4], AT_ANTI), items: [], cut: AT_ANTI - 15000, heard });
  assert.deepEqual(cut.map((c) => [c.turn, c.cutAt]), [[T_ANTI, 4]]);
  assert.deepEqual(leaveSettles({ how: "switch", jump: true, presented: [T_ANTI], heard }).owed, [T_ANTI]);
  kept.update(ANTI, T_ANTI, { jump: true });
  // Still owed: an answer on the bolt and in the round.
  assert.ok(hasUnheard(kept.get(ANTI, T_ANTI)));
  const open = openItems({ kept: kept.all(), activeId: TIDE, now: AT_ANTI + 30000 });
  assert.equal(open.find((c) => c.sid === ANTI)?.kind, "answer");
  // The round brings him back (route round): planned; before, refused "heard-to-end".
  const brief = { turns: [{ turn_id: T_ANTI, t0: AT_ANTI, texts: ANTI_TEXTS, needs: false }] };
  const plan = planArrival({ sid: ANTI, route: "round", brief, spoken: r.heardEnd });
  assert.deepEqual(plan.say.map((x) => x.turn), [T_ANTI]);
  const old = planArrival({ sid: ANTI, route: "round", brief, spoken: r.spokenOld });
  assert.deepEqual(old.log.refused, { "heard-to-end": 1 });
  assert.equal(refusedBy({ turn: T_ANTI, texts: ANTI_TEXTS, at: AT_ANTI }, { spoken: r.heardEnd }), null);
  // From sentence 0: the owed grade yields to the arrival (reopen), the restart guard lets it start over.
  const queued = [];
  for (let i = 0; i < 5; i++) {
    const meta = { turn_id: T_ANTI, index: i, fromStart: true, planned: "round" };
    const refused = heardRefusal({ visit: false, owed: owedHeard(T_ANTI, i), passed: false, reopen: true })
      || restartBlock(meta, { spoken: r.spokenOld, heardEnd: r.heardEnd, inQueue: () => false, texts: ANTI_TEXTS });
    if (!refused) queued.push(i);
  }
  assert.deepEqual(queued, [0, 1, 2, 3, 4]);
  // Before (no heardEnd): the restart guard refused it as heard to its end.
  assert.equal(restartBlock({ turn_id: T_ANTI, index: 0, fromStart: true }, { spoken: r.spokenOld, texts: ANTI_TEXTS }), "heard-to-end");
  // Heard to its end on the return: closed heard (an owed close).
  assert.ok(JUMP_CLOSES.has("heard"));
});

test("jump away, message the same agent, return: the old reply is over", () => {
  const kept = new KeptUnheard(store(), () => AT_TIDE + 60000);
  kept.keep(TIDE, { turn: T_TIDE, at: AT_TIDE, texts: TIDE_TEXTS, why: "jump" });
  kept.update(TIDE, T_TIDE, { jump: true });
  const sent = AT_TIDE + 50000; // his message to TideOS
  // supersedeOld: older than his message there, closed "superseded" (a close a jump entry takes).
  assert.ok(heldAsOld(kept.get(TIDE, T_TIDE), { start: sent }));
  assert.ok(kept.close(TIDE, T_TIDE, "superseded"));
  assert.equal(kept.get(TIDE, T_TIDE), null);
  // The arrival's own cut leaves it out too.
  const brief = { turns: [{ turn_id: T_TIDE, t0: AT_TIDE, texts: TIDE_TEXTS }] };
  assert.equal(planArrival({ sid: TIDE, route: "hand", brief, cut: sent }).log.why, "nothing new");
  // A reply that was playing as he sent there was ended by the send: a jump after it owes nothing.
  assert.deepEqual(cutByJump({ by: "row", from: TIDE, to: SURVEYOR, playing: clip(TIDE, T_TIDE, 0, TIDE_TEXTS[0], AT_TIDE), cut: sent }), []);
});

test("jump away, message another agent, return: the old reply starts over", () => {
  const r = records();
  r.play(T_TIDE, 0, false);
  const kept = new KeptUnheard(store(), () => AT_TIDE + 60000);
  kept.keep(TIDE, { turn: T_TIDE, at: AT_TIDE, texts: TIDE_TEXTS, why: "jump" });
  kept.update(TIDE, T_TIDE, { jump: true });
  // His message went to The Surveyor: TideOS's own cut (its latest message) is unchanged (none).
  assert.equal(heldAsOld(kept.get(TIDE, T_TIDE), { start: 0 }), null);
  assert.ok(kept.get(TIDE, T_TIDE));
  const brief = { turns: [{ turn_id: T_TIDE, t0: AT_TIDE, texts: TIDE_TEXTS }] };
  const plan = planArrival({ sid: TIDE, route: "round", brief, spoken: r.heardEnd, cut: 0 });
  assert.deepEqual(plan.say.map((x) => x.turn), [T_TIDE]);
  assert.equal(plan.say[0].texts.findIndex(Boolean), 0, "from its first sentence");
});

test("later unheard replies of that agent follow in order; the forward gate never holds the cut one back", () => {
  const r = records();
  r.play(T_TIDE, 0, false);
  const later = "ext-later00001";
  const brief = { turns: [{ turn_id: later, t0: AT_TIDE + 30000, texts: ["Theo answered."] }, { turn_id: T_TIDE, t0: AT_TIDE, texts: TIDE_TEXTS }] };
  const mark = { turn: "ext-newer", at: AT_TIDE + 20000 }; // a newer reply began here meanwhile
  const without = planArrival({ sid: TIDE, route: "hand", brief, spoken: r.heardEnd, mark });
  assert.deepEqual(without.log.refused, { "forward-gate": 1 });
  const plan = planArrival({ sid: TIDE, route: "hand", brief, spoken: r.heardEnd, mark, forwardExempt: (t) => t === T_TIDE });
  assert.deepEqual(plan.say.map((x) => x.turn), [T_TIDE, later]);
  // Queued behind it as he left: owed too.
  const cut = cutByJump({ by: "wake", from: TIDE, to: SURVEYOR, playing: clip(TIDE, T_TIDE, 0, TIDE_TEXTS[0], AT_TIDE),
    items: [clip(TIDE, T_TIDE, 1, TIDE_TEXTS[1], AT_TIDE), clip(TIDE, later, 0, "Theo answered.", AT_TIDE + 30000)], heard: () => false });
  assert.deepEqual(cut.map((c) => [c.turn, c.cutAt]), [[T_TIDE, 0], [later, null]]);
});

test("press next on it: passed, not owed", () => {
  const kept = new KeptUnheard(store());
  kept.keep(TIDE, { turn: T_TIDE, at: AT_TIDE, texts: TIDE_TEXTS, why: "jump" });
  kept.update(TIDE, T_TIDE, { jump: true });
  // His next at the stop settles all it presented, as before; owedSkip closes the jump entry "skipped".
  assert.deepEqual(leaveSettles({ how: "next", jump: false, presented: [T_TIDE], heard: () => false }), { settle: [T_TIDE], owed: [] });
  assert.ok(kept.close(TIDE, T_TIDE, "skipped"));
  assert.equal(kept.get(TIDE, T_TIDE), null);
  // A settled stop closes it too.
  kept.keep(TIDE, { turn: "t2", at: AT_TIDE, texts: TIDE_TEXTS, why: "jump" });
  kept.update(TIDE, "t2", { jump: true });
  assert.ok(kept.close(TIDE, "t2", "settled"));
});

test("not a jump: the round's moves, a reload, the mirror; heard to its very end is never owed", () => {
  for (const by of ["rapid", "restore", "mirror"]) assert.equal(isJump(by), false, by);
  for (const by of ["tap", "row", "chip", "notice", "swipe", "button", "wake", "voice", "banner", "agent", "loops-list"]) assert.equal(isJump(by), true, by);
  const playing = clip(TIDE, T_TIDE, 1, TIDE_TEXTS[1], AT_TIDE);
  assert.deepEqual(cutByJump({ by: "rapid", from: TIDE, to: ANTI, playing }), []);
  assert.deepEqual(cutByJump({ by: "restore", from: TIDE, to: ANTI, playing }), []);
  assert.deepEqual(cutByJump({ by: "row", from: TIDE, to: ANTI, playing, heard: () => true }), []);
  assert.deepEqual(leaveSettles({ how: "switch", jump: true, presented: [T_TIDE], heard: () => true }), { settle: [T_TIDE], owed: [] });
  // The app's own lines and other sessions' clips are never a cut reply.
  assert.deepEqual(cutByJump({ by: "row", from: TIDE, to: ANTI, playing: { text: "x", meta: { sid: TIDE, turn_id: "s", index: 0, system: true } } }), []);
  assert.deepEqual(cutByJump({ by: "row", from: TIDE, to: ANTI, playing: clip(ANTI, T_ANTI, 0, "x", AT_ANTI) }), []);
  // A live round opening is the round's own line: the live round presents it again itself.
  assert.deepEqual(cutByJump({ by: "row", from: TIDE, to: ANTI, playing: { text: "x", meta: { sid: TIDE, turn_id: "handoff-r-1", index: 0, rapidText: true, roundOpening: true } } }), []);
});

test("wiring: selectSession keeps the cut, the leave passes jump, the guards read heard to its end", () => {
  const sel = app.slice(app.indexOf("async function selectSession("), app.indexOf("async function attachAndStream("));
  assert.ok(sel.indexOf("keepCutByJump(state.activeId, id, by)") > 0 && sel.indexOf("keepCutByJump(state.activeId, id, by)") < sel.indexOf("queue.flush()"), "kept before the flush");
  assert.ok(sel.indexOf("leftVisit = {") < sel.indexOf("arrivalHeard.clear()"), "the left visit is kept before the clear");
  assert.match(app, /rapidLeaveLog\(left, id, by === "rapid" \? r\.leaveWhy \|\| "rapid" : by, \{ jump: isJump\(by\)(, settle: !pass)? \}\)/); // settle: the visitNeedsStay trial (Dec 17)
  assert.match(app, /leaveSettles\(\{ how, jump, presented: v\.presented, heard: \(t\) => turnHeardThrough\(v\.sid, t\), half \}\)/);
  assert.match(app, /const spokenHere = \(t, i\) => heardEndHere\(t, i\);/);
  assert.match(app, /heardEnd: heardEndHere/);
  assert.match(app, /noteCutSentence\(item, heard\)/);
  assert.match(app, /if \(jumpOwed\(sid, m\.turn_id\)\) return true;/);
  assert.match(app, /forwardExempt: \(t\) => jumpOwed\(sid, t\)/);
  assert.match(app, /e\.jump && !settled\(e\.turn\)/); // arrivalInputs plans it
  assert.match(app, /else if \(e\?\.jump\) keptClose\(sid, \[`t:\$\{t\}`\], "skipped"\)/); // owedSkip
  // The heard choke point's "visit" and "passed" grades are cleared at every switch (a return is a new visit).
  assert.ok(sel.includes("arrivalHeard.clear()") && sel.includes("visitFloor.clear()"));
});

// Merged with the round's move at the send (roundsend.js, b71beeb7) and its auto-next after an update
// (roundautonext.js, 57023f7c): both are the round's moves, so the stop is passed, never owed.
test("merge: the move at the send, the auto-next and the circle back are the round's, not his jump", () => {
  // (a) Every round move (after his send, his next, an auto-next, a circle back) switches with by "rapid".
  const move = app.slice(app.indexOf("async function rapidMove("), app.indexOf("async function rapidMove(") + 4000);
  assert.match(move, /selectSession\(c\.sid, \{ by: "rapid"/);
  const auto = app.slice(app.indexOf("function roundAutoMove("), app.indexOf("function rapidHolds("));
  assert.match(auto, /r\.leaveWhy = "auto-news"/);
  assert.match(auto, /rapidMove\(next, "auto"\)/);
  // Its leave is passed as his next: the stop is done, whatever was heard.
  assert.match(app, /\/\^auto\/\.test\(String\(why\)\)/);
  assert.deepEqual(leaveSettles({ how: "next", jump: false, presented: [T_TIDE], heard: () => false }), { settle: [T_TIDE], owed: [] });
  // A round move is never a cut by his jump.
  const playing = clip(TIDE, T_TIDE, 0, TIDE_TEXTS[0], AT_TIDE);
  assert.deepEqual(cutByJump({ by: "rapid", from: TIDE, to: ANTI, playing }), []);
  // His own jump right after a committed round answer, before the bridge has it: the reply his answer cut
  // is over (his message there), not owed; a reply after his answer is.
  const commit = AT_TIDE + 5000;
  assert.deepEqual(cutByJump({ by: "row", from: TIDE, to: ANTI, playing, cut: commit }), []);
  assert.equal(cutByJump({ by: "row", from: TIDE, to: ANTI, playing: clip(TIDE, "after", 0, "x", commit + 1000), cut: commit }).length, 1);
  assert.match(app, /cut: Math\.max\(sendCutOf\(from\) \|\| 0, committed\)/);
  assert.match(app, /roundSends\.list\.filter\(\(e\) => e\.sid === from\)/);
  // (b) The circle back's line is the round's own words (a failed stop's text, said with rapidText, even
  // when a line view gives it a turn), never a reply clip owed by a jump.
  assert.match(app, /speak\(plan\.text, sid, \{ rapidText: true,/);
  assert.deepEqual(cutByJump({ by: "row", from: TIDE, to: ANTI, playing: { text: "Your answer to TideOS did not go through.", meta: { sid: TIDE, turn_id: "line-1", index: 0, rapidText: true } } }), []);
  // (c) The auto-next waits for its words played to their end: a cut sentence of what the plan said blocks it.
  const facts = app.slice(app.indexOf("function roundAutoFacts("), app.indexOf("function roundAutoMove("));
  assert.match(facts, /cutSentences\.has\(`\$\{x\.turn\}:\$\{i\}`\)/);
});
