// reloadsilent.test.mjs: after a reload, a crash relaunch or an update reload, a reply that had
// already started playing on this device stays silent until his press (Casey, Dec 10, 2026, 9:00 AM:
// "It should not pick up after a crash"; about 11:00 AM: [the owner's words, omitted]).
// The cases from his phone's client.log:
//   Dec 10, 7:50:08 AM: 57a5d867 ext-b0a8fb2771 (81 words) said by the reload arrival (plan-reload),
//     granted 7:50:09; 7:51:13 the web view dies (crash-report-prev at 7:51:18, gap 5.7 s);
//     7:51:19 arrival-plan route reload "1 in full", autoplay-start from 0, why plan-reload: said
//     again from its first sentence. The same at 7:54:06 AM after the next relaunch.
//   Dec 9, 8:56:18 PM: operator c93786e4 d046ac89775f (9 sentences) said by a notice arrival; 8:56:41
//     "Update now" reload at a sentence end, 6 of 9 heard; 8:56:44 arrival-plan route reload said it
//     from sentence 0, and 8:56:45 reload-replay {play: true, why: "cut"} queued it from 0 again.
//   node --test web/tests/reloadsilent.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ReloadSilence, startedTurns, turnOfKey, automaticReply, notePlace, placeFor, pressOffset, PLACE_MAX } from "../reloadsilent.js";
import { planArrival, lateReplies } from "../arrival.js";
import { reloadReplay, replayCount } from "../updategap.js";

const SID = "57a5d867-0000-c7f2-9251-dabcd8031786";
const TURN = "ext-b0a8fb2771";
const TEXTS = ["The board files are ready for your review.", "I changed the via sizes to match the fab rules.",
  "Two nets were rerouted around the connector.", "The drill file now has the right units.",
  "Do you want me to send the order to the fab?"];

test("turnOfKey and startedTurns read the spoken record (turn:index), without the app's latest- numbering", () => {
  assert.equal(turnOfKey("ext-b0a8fb2771:3"), "ext-b0a8fb2771");
  assert.equal(turnOfKey("a:b:12"), "a:b", "a colon in a turn id is kept");
  assert.equal(turnOfKey("nocolon"), null);
  const s = startedTurns(["t1:0", "t1:1", "t2:4", "latest-unheard-x:0", "bad"]);
  assert.deepEqual([...s].sort(), ["t1", "t2"]);
});

test("only what the app starts by itself is held: his press, a replay and the app's lines never", () => {
  const rs = new ReloadSilence([`${TURN}:0`]);
  const m = { turn_id: TURN, index: 0, sid: SID };
  assert.equal(rs.block(m, SID), "begun-before-reload");
  assert.equal(rs.block({ ...m, index: 4 }, SID), "begun-before-reload", "a later sentence of the same reply too (the reply is one thing)");
  assert.equal(rs.block({ ...m, fromStart: true, planned: "reload" }, SID), "begun-before-reload");
  assert.equal(rs.block({ ...m, force: true }, SID), null, "his press");
  assert.equal(rs.block({ ...m, replay: { el: null } }, SID), null, "a replay");
  assert.equal(rs.block({ ...m, system: true }, SID), null, "the app's own line");
  assert.equal(rs.block({ ...m, sysVoice: true }, SID), null);
  assert.equal(rs.block({ index: 0 }, SID), null, "no turn: not a reply");
  assert.equal(automaticReply({ turn_id: "x" }), true);
});

test("a reply that arrived and was never started before the load is untouched (owed once, From earlier)", () => {
  const rs = new ReloadSilence([`${TURN}:0`]);
  assert.equal(rs.block({ turn_id: "ext-new", index: 0, heldNeverHeard: true }, SID), null);
  assert.equal(rs.holds(SID, "ext-new"), false);
});

test("his own switch to a session after the load hands it back to the reopen rule (Dec 5); the restore does not", () => {
  const rs = new ReloadSilence([`${TURN}:0`, "op-turn:2"]);
  rs.arrived(SID, "restore");
  assert.equal(rs.holds(SID, TURN), true, "the reload's own restore is not his switch");
  rs.arrived("c93786e4", "notice");
  assert.equal(rs.holds("c93786e4", "op-turn"), false, "he went to the operator: its part-heard reply plays from the start as before");
  assert.equal(rs.holds(SID, TURN), true, "the session he has not switched to is still held");
  rs.arrived(SID, "rapid");
  assert.equal(rs.holds(SID, TURN), false, "back by the round: the reopen rule");
});

test("one log line per reply per load, and his press takes the place once", () => {
  const rs = new ReloadSilence([`${TURN}:0`]);
  assert.equal(rs.firstBlock(TURN), true);
  assert.equal(rs.firstBlock(TURN), false);
  assert.equal(rs.takePress(TURN), true);
  assert.equal(rs.takePress(TURN), false, "a second press is an ordinary replay from the top");
  assert.equal(rs.takePress("never-started"), false);
});

// ---------- the logged cases, replayed ----------

const brief = (turn, texts, t0 = 1796877453) => ({ turns: [{ turn_id: turn, t0, needs: true, kind: "needs", texts }] });

test("Dec 10, 7:51:19 AM (crash relaunch): the reload arrival no longer says ext-b0a8fb2771 again", () => {
  // The first load said sentences 0 to 2 before the web view died (spoken record survives in localStorage).
  const keys = [`${TURN}:0`, `${TURN}:1`, `${TURN}:2`];
  const spoken = (t, i) => keys.includes(`${t}:${i}`);
  const before = planArrival({ sid: SID, route: "reload", brief: brief(TURN, TEXTS), spoken });
  assert.deepEqual(before.say.map((x) => x.turn), [TURN], "before: said in full from sentence 0 (the logged arrival-plan '1 in full')");
  const rs = new ReloadSilence(keys);
  rs.arrived(SID, "restore");
  const plan = planArrival({ sid: SID, route: "reload", brief: brief(TURN, TEXTS), spoken, reloadHeld: (t) => rs.holds(SID, t) });
  assert.deepEqual(plan.say, [], "now: nothing said");
  assert.deepEqual(plan.log.refused, { "reload-started": 1 });
  assert.equal(plan.log.why, "every reply refused");
  // And any other path that tries (the owed-answer offer, a catch-up, its later sentences) is stopped in speak.
  for (let i = 0; i < TEXTS.length; i++) assert.equal(rs.block({ turn_id: TURN, index: i, fromStart: true }, SID), "begun-before-reload");
});

test("Dec 9, 8:56:44 PM (update reload, 6 of 9 heard): neither the arrival nor reload-replay says it again", () => {
  const turn = "d046ac89775f";
  const op = "c93786e4-0000-cde2-2cc1-1ac2b8a790da";
  const nine = Array.from({ length: 9 }, (_, i) => `Sentence ${i + 1} of the operator's answer.`);
  const keys = [0, 1, 2, 3, 4, 5, 6].map((i) => `${turn}:${i}`); // 6 heard, the 7th begun when the reload landed
  const last = { sid: op, turn, startedAt: 1796874978897, at: 1796875001400, n: replayCount([], 9), done: [0, 1, 2, 3, 4, 5], stopped: false };
  assert.deepEqual(reloadReplay(last, { activeId: op, now: 1796875005381 }), { play: false, why: "cut-silent" }, "was {play: true, why: 'cut'}");
  const rs = new ReloadSilence(keys);
  const plan = planArrival({ sid: op, route: "reload", brief: brief(turn, nine), spoken: (t, i) => keys.includes(`${t}:${i}`), reloadHeld: (t) => rs.holds(op, t) });
  assert.deepEqual(plan.say, []);
});

test("a reload with one begun reply and one never started: only the new one is said", () => {
  const keys = [`${TURN}:0`];
  const rs = new ReloadSilence(keys);
  const b = { turns: [
    { turn_id: TURN, t0: 100, needs: false, texts: TEXTS },
    { turn_id: "ext-fresh", t0: 200, needs: true, texts: ["A new answer came while the app was down."] },
  ] };
  const plan = planArrival({ sid: SID, route: "reload", brief: b, spoken: (t, i) => keys.includes(`${t}:${i}`), reloadHeld: (t) => rs.holds(SID, t), fold: false });
  assert.deepEqual(plan.say.filter((x) => x.kind === "reply").map((x) => x.turn), ["ext-fresh"]);
  assert.deepEqual(plan.log.refused, { "reload-started": 1 });
});

test("a later brief while he is there does not bring the begun reply back either (lateReplies)", () => {
  const rs = new ReloadSilence([`${TURN}:1`]);
  const plan = planArrival({ sid: SID, route: "reload", brief: { turns: [] } });
  const late = lateReplies({ plan, brief: brief(TURN, TEXTS), reloadHeld: (t) => rs.holds(SID, t) });
  assert.deepEqual(late, []);
  assert.equal(lateReplies({ plan, brief: brief(TURN, TEXTS) }).length, 1, "without the hold it would be said");
});

// ---------- his press: from where it stopped ----------

const SHOWN = TEXTS.join(" ");

test("notePlace keeps the last sentence begun per reply and whether it was heard to its end", () => {
  let p = {};
  p = notePlace(p, { turn_id: TURN, index: 0, sid: SID }, TEXTS[0], { now: 1 });
  p = notePlace(p, { turn_id: TURN, index: 0, sid: SID }, TEXTS[0], { heard: true, now: 2 });
  assert.deepEqual(p[TURN], { sid: SID, i: 0, t: TEXTS[0], h: true, at: 2 });
  p = notePlace(p, { turn_id: TURN, index: 1, sid: SID }, TEXTS[1], { now: 3 });
  assert.equal(p[TURN].i, 1);
  assert.equal(p[TURN].h, false);
  const same = notePlace(p, { turn_id: TURN, index: 0, sid: SID }, TEXTS[0], { heard: true, now: 4 });
  assert.equal(same, p, "an older sentence ending late never moves the place back");
  assert.equal(notePlace(p, { turn_id: TURN, index: 2, system: true }, "x"), p, "the app's lines are not places");
  assert.equal(notePlace(p, { turn_id: "latest-x", index: 2 }, "x"), p);
  let many = {};
  for (let k = 0; k < PLACE_MAX + 5; k++) many = notePlace(many, { turn_id: `t${k}`, index: 0 }, "x", { now: k + 1 });
  assert.equal(Object.keys(many).length, PLACE_MAX, "newest kept");
  assert.ok(!many.t0 && many[`t${PLACE_MAX + 4}`]);
});

test("pressOffset: the sentence where it stopped, whole; the next one if it was heard; else the start", () => {
  const stopAt = SHOWN.indexOf(TEXTS[2]);
  assert.deepEqual(pressOffset(SHOWN, { i: 2, t: TEXTS[2], h: false }), { offset: stopAt, from: "stop" });
  const r = pressOffset(SHOWN, { i: 2, t: TEXTS[2], h: true });
  assert.equal(r.from, "next");
  assert.ok(r.offset >= stopAt + TEXTS[2].length - 1 && r.offset <= SHOWN.indexOf(TEXTS[3]), "after sentence 2");
  assert.deepEqual(pressOffset(SHOWN, null), { offset: 0, from: "start" }, "place unknown");
  assert.deepEqual(pressOffset(SHOWN, { i: 0, t: TEXTS[0], h: false }), { offset: 0, from: "start" }, "stopped in the first sentence");
  assert.deepEqual(pressOffset(SHOWN, { i: 4, t: TEXTS[4], h: true }), { offset: 0, from: "start" }, "heard to its very end: from the top");
  assert.deepEqual(pressOffset(SHOWN, { i: 1, t: "Words this bubble does not hold.", h: false }), { offset: 0, from: "start" });
});

test("placeFor: by turn id, else a history bubble (no turn id) by its words, only for a held reply", () => {
  const places = { [TURN]: { sid: SID, i: 2, t: TEXTS[2], h: false, at: 5 }, other: { sid: SID, i: 0, t: "Something else entirely.", at: 9 } };
  assert.equal(placeFor(places, { sid: SID, turn: TURN, shown: SHOWN }).turn, TURN);
  assert.equal(placeFor(places, { sid: SID, turn: "unknown-turn", shown: SHOWN }), null, "a known turn id with no place: none");
  assert.equal(placeFor(places, { sid: SID, shown: SHOWN, held: (t) => t === TURN }).turn, TURN, "found by its words");
  assert.equal(placeFor(places, { sid: SID, shown: SHOWN, held: () => false }), null, "not held: an ordinary press");
  assert.equal(placeFor(places, { sid: "another", shown: SHOWN }), null, "another session's place");
});

// ---------- the wiring in app.js ----------

test("app.js: one hold in speak, the plan, the owed offer, his switch, his press, the place records", () => {
  const src = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const speak = src.slice(src.indexOf("function speak(text, sessionId"), src.indexOf("function noteHeardAgain("));
  const hold = speak.indexOf("reloadSilence.block(meta, sessionId)");
  assert.ok(hold > 0, "speak asks the hold");
  assert.ok(hold < speak.indexOf("if (state.bgArmed && !meta.force)"), "before the shell, the talk hold and the quiet hold");
  assert.ok(hold > speak.indexOf("return holdForSession(sessionId, text, meta)"), "after another session's replies are held for it (his switch there plays them by the reopen rule)");
  assert.match(speak, /clog\("speech-reload-silent", \{ why: silentWhy/, "logged with why");
  assert.match(src, /const reloadSilence = new ReloadSilence\(spokenKeys\);/, "judged from the spoken record at load");
  assert.match(src, /reloadSilence\.arrived\(id, by\)/, "his switch");
  assert.match(src, /spoken: spokenHere, reloadHeld: \(t\) => reloadSilence\.holds\(sid, t\), cut: sendCutOf\(sid\)/, "the arrival plan");
  assert.match(src, /spoken: spokenHere, reloadHeld: \(t\) => reloadSilence\.holds\(sid, t\),\s*known:/, "the late look");
  const kept = src.slice(src.indexOf("function keptToOffer("), src.indexOf("function releaseHeld("));
  assert.match(kept, /if \(reloadSilence\.holds\(sid, e\.turn\)\) continue;/, "the owed-answer offer");
  assert.match(src, /readFrom\(el, reloadPressOffset\(el\) \?\? 0, \{ single: true \}\)/, "his bubble press");
  assert.match(src, /tpRead\(el, reloadPressOffset\(el\) \?\? 0\)/, "the transport's play");
  assert.match(src, /readFrom\(p\.els\[0\], reloadPressOffset\(p\.els\[0\]\) \?\? 0, \{ group: p\.els \}\)/, "play latest (a button, AirPods)");
  assert.match(src, /markSpoken\(speechKey\(item\?\.meta\)\);\n\s*notePlayPlace\(item\);/, "the place as each sentence begins");
  assert.match(src, /if \(heard\) notePlayPlace\(item, true\);/, "and heard to its end");
  const rar = src.slice(src.indexOf("function replayAfterReload("), src.indexOf("function restoreUpdateExtras("));
  assert.doesNotMatch(rar, /speak\(/, "the update reload never queues the cut reply");
});
