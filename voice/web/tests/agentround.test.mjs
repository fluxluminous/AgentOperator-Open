// A round for one agent (agentround.js, H-034, Dec 6 2026). Each test here fails on the code
// before it: the module did not exist, and rapidfire.js decide had no agentRound or tapWindow fact.
import test from "node:test";
import assert from "node:assert/strict";
import { createAgentRound, agentItems, boltTap, inTapWindow, classify, nextWord, loopIdOf, isConversation, badgeLabel, badgeText, badgeCount, BOT, BADGE } from "../agentround.js";
import { decide, roundComplete } from "../rapidfire.js";

const DEC6 = new Date(2026, 11, 6, 11).getTime();
const item = (id, extra = {}) => ({ ref: `DeskBot@redmac/${id}`, id, agent: "DeskBot", machine: "redmac", sid: "b", line: `Question ${id}?`, source: "question", sig: `s-${id}`, due: "", since: "2026-12-01", ...extra });
const mk = () => {
  const logs = [];
  let t = DEC6;
  const r = createAgentRound({ now: () => t, log: (ev, f) => logs.push({ ev, ...f }) });
  return { r, logs, tick: (ms) => (t += ms) };
};

test("the bolt: off -> regular (everyone); regular -> the selected agents; selected -> off (Dec 8, H-048)", () => {
  assert.deepEqual(boltTap({ on: false }), { mode: "regular", how: "tap", why: "cycle" });
  assert.deepEqual(boltTap({ on: true, selected: false }), { mode: "select", how: "tap", why: "cycle" }); // no 2 s window since Dec 8; within 10 s since Dec 9 (bolt_1209.test.mjs)
  assert.deepEqual(boltTap({ on: true, selected: true }), { mode: "off", how: "tap", why: "cycle" }); // a round for one agent is the selected round
  assert.deepEqual(boltTap({ on: false, selected: true }), { mode: "regular", how: "tap", why: "cycle" }); // off always comes on as everyone
  assert.equal(inTapWindow(DEC6, DEC6 + 1999), true);
  assert.equal(inTapWindow(DEC6, DEC6 + 2000), false);
  assert.equal(inTapWindow(0, DEC6), false);
  assert.equal(BADGE, "1\u2009\u{1F916}");
  assert.equal(badgeLabel("DeskBot"), "One agent: DeskBot.");
});

test("the pill under the bolt says the count and a robot emoji, no word (Casey, Dec 9 12:50 PM)", () => {
  // [the owner's words, omitted].
  // The digits, a thin space, U+1F916; the same for one and many ("2 agents" until then).
  const R = "\u2009\u{1F916}";
  assert.equal(BOT, "\u{1F916}");
  assert.equal(badgeText(1), `1${R}`);
  assert.equal(badgeText(2), `2${R}`);
  assert.equal(badgeText(3), `3${R}`);
  assert.equal(badgeText(12), `12${R}`);
  assert.equal(badgeText(99), `99${R}`);
  assert.equal(badgeText(100), `99+${R}`);
  assert.equal(badgeText(0), `0${R}`);
  assert.equal(badgeText("2"), `2${R}`);
  assert.equal(badgeText(undefined), `0${R}`);
  assert.equal(badgeCount(1234), "99+");
  for (const n of [1, 2, 12, 100]) assert.doesNotMatch(badgeText(n), /agent/); // the word is gone from the pill
  assert.equal(badgeLabel("DeskBot"), "One agent: DeskBot."); // the label keeps the words (the pill is aria-hidden)
});

test("the regular round holds any move for the 2 s after the tap that turned it on, then moves", () => {
  const f = { on: true, visible: true, here: true, settled: true, queue: [{ sid: "x" }], visit: { by: "free" } };
  assert.deepEqual(decide({ ...f, tapWindow: true }), { act: "stay", why: "second-tap-window" });
  assert.deepEqual(decide({ ...f, tapWindow: false }), { act: "move", to: "x" });
  assert.equal(roundComplete({ on: true, visible: true, here: true, committed: true, queue: [], tapWindow: true }, true), false);
});

test("no move to another agent while the round for one agent runs, even right after his send", () => {
  const f = { on: true, visible: true, here: true, settled: true, queue: [{ sid: "other", kind: "ask" }], visit: { by: "free", answeredAt: 1 } };
  assert.deepEqual(decide({ ...f, agentRound: true }), { act: "stay", why: "agent-round" });
  assert.deepEqual(decide({ ...f, agentRound: true, committed: true }), { act: "stay", why: "agent-round" });
  assert.equal(decide({ ...f, agentRound: false, committed: true }).act, "move");
  assert.equal(roundComplete({ on: true, visible: true, here: true, committed: true, queue: [], agentRound: true }, true), false);
});

test("the agent's loops, in the standard order, every one (no batch of 5), answered ones left out", () => {
  const items = [
    item("L-1"), item("L-2", { due: "2026-12-06" }), item("L-3", { since: "2026-11-01" }), item("L-4"), item("L-5"), item("L-6"), item("L-7"),
    { ...item("L-9"), agent: "Zest", sid: "f", ref: "Zest@redmac/L-9" },
  ];
  const got = agentItems(items, { sid: "b", agent: "DeskBot", machine: "redmac", pending: { "DeskBot@redmac/L-4": { sig: "s-L-4", at: DEC6 } }, now: DEC6 });
  assert.deepEqual(got.map((x) => x.id), ["L-2", "L-3", "L-1", "L-5", "L-6", "L-7"]); // due today first, then oldest
  // By name and Mac when the item has no session of its own.
  assert.equal(agentItems([{ ...item("L-8"), sid: null }], { sid: "b", agent: "deskbot", machine: "redmac", now: DEC6 }).length, 1);
});

test("next question with no wait while his answer is still on its way: the tag rides with the utterance", () => {
  const { r, logs } = mk();
  r.start({ sid: "b", agent: "DeskBot", items: [item("L-1"), item("L-2"), item("L-3")], how: "second-tap" });
  assert.equal(r.advance("start").item.id, "L-1");
  // His hold let go: committed. Nothing has been transcribed, sent or delivered yet.
  const c1 = r.commit({ uid: "u1", words: "matte please", how: "release" });
  assert.equal(c1.advance, true);
  assert.equal(r.advance("answer").item.id, "L-2"); // the next question, at once
  const c2 = r.commit({ uid: "u2", words: "yes", how: "release" });
  assert.equal(c2.advance, true);
  assert.equal(r.advance("answer").item.id, "L-3");
  // The late transcripts land on their own loops, never the one he is on now.
  assert.equal(r.takeTag("b", "u2").loop.id, "L-2");
  assert.equal(r.takeTag("b", "u1").loop.id, "L-1");
  assert.equal(r.takeTag("b", "u1"), null); // once
  assert.equal(r.takeTag("other", "u3"), null);
  assert.ok(logs.some((e) => e.ev === "agent-round-start" && e.loops === 3));
  assert.equal(logs.filter((e) => e.ev === "agent-round-item").length, 3);
});

test("a follow-up is inserted next, not last; several keep their order, oldest first", () => {
  const { r, logs } = mk();
  r.start({ sid: "b", items: [item("L-1"), item("L-2"), item("L-3"), item("L-4")] });
  r.advance("start"); // L-1
  r.commit({ uid: "u1", words: "a" });
  r.advance("answer"); // L-2: he is hearing it
  r.delivered("t1", "[loop L-1] a");
  assert.equal(r.holds("b"), true);
  r.hold("t1", 0, "Matte or satin matte?", null);
  const res = r.turnEnded("t1", { name: "Casey" });
  assert.equal(res.kind, "followup");
  assert.equal(res.position, 0);
  r.hold("t2", 0, "And which supplier, A or B?", "needs");
  r.turnEnded("t2", { name: "Casey" });
  r.commit({ uid: "u2", words: "b" });
  const n1 = r.advance("answer");
  assert.equal(n1.type, "followup");
  assert.equal(n1.turn, "t1");
  assert.equal(n1.loopId, "L-1"); // the loop it is about
  r.commit({ uid: "u3", words: "satin" });
  assert.equal(r.takeTag("b", "u3").loopId, "L-1"); // his answer to it goes tagged with that loop
  assert.equal(r.advance("answer").turn, "t2");
  r.commit({ uid: "u4", words: "A" });
  assert.equal(r.advance("answer").item.id, "L-3"); // then the loops go on
  const fu = logs.filter((e) => e.ev === "agent-round-followup");
  assert.equal(fu.length, 2);
  assert.equal(fu[0].inserted, "next");
  assert.equal(fu[0].after, "DeskBot@redmac/L-2");
});

test("replies: a question comes next, news waits for the end, a declared [ack] stays silent", () => {
  assert.equal(classify(["Done. Which color do you want?"]), "followup");
  assert.equal(classify(["I need your call on this."], { declared: "needs" }), "followup");
  assert.equal(classify(["Ordered the stencil. It ships Monday and arrives Wednesday, tracking is in the sheet."], { declared: "news" }), "news");
  assert.equal(classify(["Got it."]), "news"); // unlabeled: owed to his ears, as today
  assert.equal(classify(["Got it."], { declared: "ack" }), "ack");
  assert.equal(classify(["Got it, and one thing: matte or gloss?"], { declared: "ack", overridden: true }), "followup");
  assert.equal(classify(["Noted it in the log."], { declared: "quiet" }), "news");
  const { r } = mk();
  r.start({ sid: "b", items: [item("L-1"), item("L-2")] });
  r.advance("start");
  r.hold("t9", 0, "Ordered the stencil. It ships Monday and arrives Wednesday, tracking is in the sheet.", "news");
  assert.equal(r.turnEnded("t9", { declared: "news" }).kind, "news");
  r.commit({ uid: "u1", words: "x" });
  assert.equal(r.advance("answer").item.id, "L-2"); // news does not jump the queue
  r.commit({ uid: "u2", words: "y" });
  assert.equal(r.advance("answer"), null);
  const out = r.end("done");
  assert.equal(out.news.length, 1);
  assert.equal(out.news[0].turn, "t9");
});

test("next or skip passes the item (no tag); a transcript of next drops the answer tag", () => {
  assert.equal(nextWord("Next."), true);
  assert.equal(nextWord(" skip "), true);
  assert.equal(nextWord("next time use matte"), false);
  const { r } = mk();
  r.start({ sid: "b", items: [item("L-1"), item("L-2"), item("L-3")] });
  r.advance("start");
  const p = r.commit({ uid: "u1", words: "next" });
  assert.equal(p.pass, true);
  assert.equal(r.takeTag("b", "u1"), null);
  r.advance("pass");
  r.commit({ uid: "u2", words: "hmm" });
  assert.equal(r.dropTag("u2"), true);
  assert.equal(r.takeTag("b", "u2"), null);
  assert.equal(r.state.passed, 2);
});

test("a conversation loop pauses the round: his messages go there tagged, replies are not held, next resumes", () => {
  const { r } = mk();
  r.start({ sid: "b", items: [item("L-1", { loop_kind: "conversation" }), item("L-2")] });
  assert.equal(isConversation(r.advance("start").item), true);
  const c = r.commit({ uid: "u1", words: "let's talk it through" });
  assert.equal(c.advance, false);
  assert.equal(r.holds("b"), false); // he talks with the agent normally
  assert.equal(r.takeTag("b", "u1").loop.id, "L-1");
  assert.equal(r.commit({ uid: "u2", words: "and another thing" }).advance, false);
  assert.equal(r.commit({ uid: "u3", words: "next" }).advance, true);
  assert.equal(r.advance("pass").item.id, "L-2");
});

test("typed answers take the typed slot; the loop of a turn comes from its [loop] tag", () => {
  assert.equal(loopIdOf("[loop L-12] matte"), "L-12");
  assert.equal(loopIdOf("matte"), null);
  const { r } = mk();
  r.start({ sid: "b", items: [item("L-1")] });
  r.advance("start");
  r.commit({ uid: null, words: "Matte." , how: "typed" });
  assert.equal(r.takeTag("b", null).loop.id, "L-1");
  assert.equal(r.takeTag("b", null), null);
});

test("an empty start stays on (nothing to ask yet), logs agent-round-empty, and a loop that comes is asked", () => {
  const { r, logs } = mk();
  assert.equal(r.start({ sid: "b", items: [] }), 0);
  assert.ok(logs.some((e) => e.ev === "agent-round-empty"));
  assert.equal(r.advance("start"), null);
  assert.equal(r.on(), true);
  assert.equal(r.holds("b"), false); // nothing asked: his agent's replies play as usual
  assert.equal(r.refresh([item("L-5")]), 1);
  assert.equal(r.refresh([item("L-5")]), 0); // never twice
  assert.equal(r.advance("arrived").item.id, "L-5");
});

test("owed answers are asked first, oldest first; the end returns what it still held", () => {
  const { r, logs } = mk();
  r.start({ sid: "b", items: [item("L-1")], owed: [{ turn: "o2", texts: ["Second?"], at: 2 }, { turn: "o1", texts: ["First?"], at: 1, loopId: "L-7" }] });
  const a = r.advance("start");
  assert.equal(a.turn, "o1");
  assert.equal(a.loopId, "L-7");
  r.commit({ uid: "u1", words: "x" });
  assert.equal(r.advance("answer").turn, "o2");
  r.hold("t5", 0, "Half a reply", null);
  const out = r.end("off");
  assert.equal(out.open.length, 1);
  assert.equal(r.on(), false);
  assert.equal(r.holds("b"), false);
  const end = logs.find((e) => e.ev === "agent-round-end");
  assert.equal(end.why, "off");
  assert.equal(end.loopsLeft, 1); // L-1 was never asked (logged, then cleared)
});

test("owed news at the start waits for the end; only owed news is not an empty round", () => {
  const { r, logs } = mk();
  const n = r.start({ sid: "b", items: [], owed: [{ turn: "n1", texts: ["Ordered.", "It ships Monday."], at: 1, declared: "news" }, { turn: "q1", texts: ["Matte or satin?"], at: 2 }] });
  assert.equal(n, 2);
  assert.equal(r.advance("start").turn, "q1"); // the question first
  assert.equal(r.advance("answer"), null);
  assert.ok(!logs.some((e) => e.ev === "agent-round-empty"));
  assert.deepEqual(r.end("done").news.map((e) => e.turn), ["n1"]);
});
