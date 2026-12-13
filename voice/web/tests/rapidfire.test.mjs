import test from "node:test";
import assert from "node:assert/strict";
import { asksHim, heldTurns, questions, decide, visitAfterSwitch, movePending, remember, verdictForHim, newsHeard, NEWS_PAUSE_MS, ANSWER_GRACE_MS, rotate, visitedAdd, skipOf, backFrom, trailAdd, latestForHim, backlogEntry, arrivalSpeech, toggleLabel, countLabel, MANUAL_HOLD_MS, RANK, DONE_MAX, BACKLOG_MS, olderTurns, recBackoffMs, committedNow, unsentNow, withFailed, COMMIT_MS, arrivalReply, wholeSentence, roundComplete, COMPLETE_LINE, verdictWhy, verdictAt, releaseCommits, countReady } from "../rapidfire.js";
import { readFileSync } from "node:fs";

const held = (turn, texts, at = 1000, extra = {}) => texts.map((text, index) => ({ text, meta: { turn_id: turn, index, at }, heard: false, ...extra }));
// News: long, asks nothing (replykind.js: more than SHORT_CHARS, so not an acknowledgement).
const LONG_NEWS = "The quarterly numbers are in and revenue is up eleven percent on last quarter, mostly from the two new storefronts. Returns fell to under two percent. The full table is in the sheet under the December tab, with a chart per store.";

test("a question to him counts; a status update, a rhetorical middle, code and quotes do not", () => {
  assert.equal(asksHim(["The build passed.", "Should I ship it to the phone?"]), true);
  assert.equal(asksHim(["Want me to merge it? I can also wait."]), true); // one of the last two sentences
  assert.equal(asksHim(["Deployed.", "All checks are green."]), false);
  assert.equal(asksHim(["Why did it fail? A stale cache.", "Fixed and pushed.", "Nothing else to do."]), false);
  assert.equal(asksHim(["Run `git status?` to see it."]), false);
  assert.equal(asksHim(['The card says "Are you sure?" and waits.']), false);
  assert.equal(asksHim(["See https://example.com/a?b=1 for the log."]), false);
  assert.equal(asksHim(["I sent a question for Casey to the operator, should it wait?"], "Casey"), false); // about him
  assert.equal(asksHim(["Casey, should I go ahead?"], "Casey"), true); // to him
  assert.equal(asksHim([]), false);
});

test("held replies group by turn, oldest first, heard sentences left out", () => {
  const list = [...held("t2", ["b0", "b1"], 2000), ...held("t1", ["a0"], 1000), { text: "x", meta: { turn_id: "t1", index: 1, at: 1000 }, heard: true }];
  const turns = heldTurns(list);
  assert.deepEqual(turns.map((t) => t.turn), ["t1", "t2"]);
  assert.deepEqual(turns[0].sentences, ["a0"]);
  assert.deepEqual(turns[1].sentences, ["b0", "b1"]);
});

test("ranking: a prompt or hard block first, then an ask, then a reply that asks; one per session", () => {
  const q = questions({
    rows: [
      { session_id: "P", state: "needs_attention", need_at: 50, need: "wants to run a command" },
      { session_id: "W", state: "working" },
      { session_id: "V", state: "blocked", last_active: 40000, need: "pick a board colour" },
    ],
    attention: [
      { id: "A-1", sid: "K", headline: "trailer as a business asset", tier: "routine" },
      { id: "A-2", sid: "H", hard_block: true, headline: "join the Wi-Fi", tier: "urgent" },
      { id: "A-3", sid: "D", headline: "old", done: "dismissed" },
      { id: "A-4", sid: "F", headline: "never said aloud", done: "folded" },
    ],
    held: { R: held("t9", ["Done.", "Should I deploy it?"], 30000), S: held("t8", ["Deployed."], 20000), N: held("t7", [LONG_NEWS], 10000) },
  });
  // An urgent hard block before a prompt; the fleet's verdict ranks with the asks (the one waiting
  // longest first: an ask's time is unknown); a reply that asks; news (N) last, presented but not
  // owed (Dec 6, 12:10 AM); an acknowledgement (S) never.
  assert.deepEqual(q.map((c) => c.sid), ["H", "P", "V", "K", "F", "R", "N"]);
  assert.deepEqual(q.map((c) => c.needs), [true, true, true, true, true, true, false]);
  assert.equal(q[0].kind, "block");
  assert.equal(q[1].kind, "prompt");
  assert.equal(q.find((c) => c.sid === "R").key, "reply:R:t9");
  assert.ok(!q.some((c) => c.sid === "W" || c.sid === "D"), "a working agent and a dismissed ask never count");
  assert.equal(RANK.prompt, 0);
  assert.ok(RANK.verdict < RANK.reply && RANK.reply < RANK.unseen);
});

test("within a rank: urgent first, then the one waiting longest", () => {
  const q = questions({ held: { A: held("a", ["Ok?"], 3000), B: held("b", ["Ok?"], 1000), C: held("c", ["Ok?"], 2000) } });
  assert.deepEqual(q.map((c) => c.sid), ["B", "C", "A"]);
  const u = questions({ attention: [{ id: "1", sid: "X", tier: "routine", headline: "a" }, { id: "2", sid: "Y", tier: "urgent", headline: "b" }] });
  assert.deepEqual(u.map((c) => c.sid), ["Y", "X"]);
});

test("never the session on screen, one offered before, one he cannot open, a quiet or old reply", () => {
  const base = { held: { A: held("a", ["Ship it?"], 5000), B: held("b", ["Ship it?"], 5000), C: held("c", ["Ship it?"], 5000), D: held("d", ["Ship it?"], 500), E: held("e", ["Ship it?"], 5000) } };
  const q = questions({ ...base, activeId: "A", done: new Set(["reply:B:b"]), canGo: (sid) => sid !== "C", fresh: (sid, at) => at > 1000, quiet: (t) => t === "e" });
  assert.deepEqual(q.map((c) => c.sid), []);
});

test("only the newest held reply of a session decides: a later status update ends the question and is not in the rotation", () => {
  const ack = questions({ held: { A: [...held("a1", ["Should I?"], 1000), ...held("a2", ["Done, went ahead."], 2000)] } });
  assert.deepEqual(ack, [], "an acknowledgement after it: shown only");
  const news = questions({ held: { A: [...held("a1", ["Should I?"], 1000), ...held("a2", [LONG_NEWS], 2000)] } });
  assert.deepEqual(news.map((c) => [c.key, c.kind, c.needs]), [["reply:A:a2", "unseen", false]], "news after it: presented last, not a need");
  const needs = questions({ held: { A: [...held("a1", [LONG_NEWS], 1000), ...held("a2", ["Short.", "Ship it?"], 2000)] } });
  assert.deepEqual(needs.map((c) => [c.key, c.kind]), [["reply:A:a2", "reply"]]);
});

test("a session with several questions is one entry carrying all their keys", () => {
  const q = questions({ rows: [{ session_id: "A", state: "needs_attention", need_at: 9 }], attention: [{ id: "x", sid: "A", headline: "go" }], held: { A: held("t", ["Go?"]) } });
  assert.equal(q.length, 1);
  assert.equal(q[0].kind, "prompt");
  assert.deepEqual(q[0].keys.sort(), ["ask:x", "prompt:A:9", "reply:A:t"]);
  assert.equal(q[0].turn, "t");
});

const free = { on: true, visible: true, here: true, settled: true, visit: { by: "free" }, queue: [{ sid: "B" }], now: 100000 };

test("moves to the first in the queue when nothing holds him", () => {
  assert.deepEqual(decide(free), { act: "move", to: "B" });
});

test("never moves while he talks, while words are on their way, or with unsent text", () => {
  for (const k of ["talking", "sending", "unsent"]) assert.deepEqual(decide({ ...free, [k]: true }), { act: "stay", why: k });
});

test("off, hidden, another device, a live handoff, quiet after a reload: stays", () => {
  assert.equal(decide({ ...free, on: false }).why, "off");
  assert.equal(decide({ ...free, visible: false }).why, "hidden");
  assert.equal(decide({ ...free, here: false }).why, "elsewhere");
  assert.equal(decide({ ...free, handoff: true }).why, "handoff");
  assert.equal(decide({ ...free, quiet: true }).why, "quiet"); // a move would be silent: never unannounced
});

test("nobody waiting: he stays where he is (no move to the operator)", () => {
  assert.deepEqual(decide({ ...free, queue: [] }), { act: "stay", why: "empty" });
});

// Casey, Dec 5, 11:40 PM: [the owner's words, omitted]
// 
test("roundComplete: back to zero after the last one is dealt with, once per emptying, never on enabling with zero", () => {
  const last = { ...free, queue: [], visit: { by: "rapid", sid: "C", answeredAt: 0 } };
  assert.equal(roundComplete(last, true), false, "the last one not answered yet");
  assert.equal(roundComplete({ ...last, committed: true }, true), true, "his send there committed: at once");
  assert.equal(roundComplete({ ...last, visit: { ...last.visit, answeredAt: 5 } }, true), true, "his answer delivered");
  assert.equal(roundComplete({ ...last, heard: true }, true), true, "the news heard");
  assert.equal(roundComplete({ ...last, committed: true }, false), false, "not armed: enabled with nobody waiting, or already said");
  assert.equal(roundComplete({ ...last, committed: true, queue: [{ sid: "D" }] }, true), false, "someone still waits");
  assert.equal(roundComplete({ ...last, visit: { ...last.visit, answeredAt: 5 }, playing: { kind: "reply" } }, true), false, "never over a reply he is listening to");
  assert.equal(roundComplete({ ...last, committed: true, pressing: true }, true), false, "a new talk waits");
  assert.equal(roundComplete({ ...last, committed: true, on: false }, true), false, "off");
  assert.equal(roundComplete({ ...last, committed: true, handoff: true }, true), false, "a live handoff");
  // Three answered in turn: the line only after the third (the queue had two, one, then zero).
  let armed = false;
  const said = [];
  for (const [q, f] of [[[{ sid: "B" }, { sid: "C" }], { committed: true }], [[{ sid: "C" }], { committed: true }], [[], { committed: true }], [[], { committed: true }]]) {
    const facts = { ...last, ...f, queue: q };
    if (q.length) armed = true;
    else if (armed && roundComplete(facts, armed)) (armed = false), said.push(COMPLETE_LINE);
  }
  assert.deepEqual(said, ["Lightning round complete."], "once");
});

test("put there for a question: stays until his answer starts the agent working", () => {
  const v = visitAfterSwitch("A", "rapid", 1000);
  assert.equal(decide({ ...free, visit: v, now: 10 * 60 * 1000 }).why, "waiting-answer");
  assert.equal(decide({ ...free, visit: { ...v, answeredAt: 5000 } }).act, "move");
  assert.equal(decide({ ...free, visit: v, gone: true }).act, "move"); // its prompt was answered on the card
});

test("his own switch: held until he sends there or idle; after his message he is moved on (Casey, Dec 5 9:20 PM)", () => {
  const v = visitAfterSwitch("A", "tap", 100000);
  assert.equal(v.by, "manual");
  assert.equal(decide({ ...free, visit: v, now: 100000 + MANUAL_HOLD_MS - 1 }).why, "his-choice");
  // Until Dec 6, 5:40 PM idle for MANUAL_HOLD_MS released him; now only his response does.
  assert.equal(decide({ ...free, visit: v, now: 100000 + MANUAL_HOLD_MS * 5 }).why, "his-choice", "idle is not a response (Dec 6, 5:40 PM)");
  assert.equal(decide({ ...free, visit: { ...v, answeredAt: 100500 }, now: 100600 }).act, "move", "he sent: on to the next, no grace (Dec 5, 10:55 PM)");
  assert.equal(decide({ ...free, visit: { ...v, answeredAt: 100500 }, playing: { kind: "reply" }, now: 100600 }).why, "playing", "never cut");
  assert.equal(decide({ ...free, visit: { ...v, answeredAt: 100500 }, queue: [], now: 100600 }).act, "stay", "nobody else waiting: he stays and hears the reply");
  // His send committed: his own choice no longer holds him.
  assert.deepEqual(decide({ ...free, visit: v, committed: true, now: 100100 }), { act: "move", to: "B" }, "his-choice gives way to his send");
  // His finger on the screen or the agents list open holds any move.
  assert.equal(decide({ ...free, busy: true }).why, "busy");
  assert.equal(visitAfterSwitch("A", "restore").by, "free");
  assert.equal(visitAfterSwitch("A", "agent").by, "manual");
});

test("speech: whatever plays, plays out (nothing is cut any more); then a settle", () => {
  assert.deepEqual(decide({ ...free, playing: { kind: "reply" } }), { act: "stay", why: "playing" });
  assert.equal(decide({ ...free, playing: { kind: "line" } }).why, "playing");
  assert.equal(decide({ ...free, settled: false }).why, "settling");
});

test("a move coming holds the app's own waiting notices back; a hold for his answer does not", () => {
  assert.equal(movePending({ act: "move" }), true);
  assert.equal(movePending({ act: "stay", why: "settling" }), true);
  assert.equal(movePending({ act: "stay", why: "waiting-answer" }), false);
  assert.equal(movePending({ act: "stay", why: "empty" }), false);
});

test("offered keys are remembered, newest last, capped", () => {
  assert.deepEqual(remember(["a", "b"], ["a", "c"]), ["b", "a", "c"]);
  const many = Array.from({ length: DONE_MAX + 5 }, (_, i) => `k${i}`);
  assert.equal(remember(many, ["z"]).length, DONE_MAX);
  assert.equal(remember(many, ["z"]).at(-1), "z");
});

// ---- The backlog (Casey, Dec 5: [the owner's words, omitted]
// ).
const NOW = 1_800_000_000_000;
const rcpt = (turn, texts, minsAgo, extra = {}) => ({ turn_id: turn, texts, sentences: texts.filter(Boolean).length, heard: 0, seen: null, ended: true, t0: (NOW - minsAgo * 60000) / 1000, ...extra });

test("backlog: agents he never wrote to, on any Mac: the ones that need him come up on enabling, news and acks wait", () => {
  const q = questions({
    now: NOW,
    rows: [{ session_id: "A" }, { session_id: "B", machine: "bluemac" }, { session_id: "C", machine: "greenmac" }, { session_id: "D" }],
    receipts: {
      A: [rcpt("a1", [LONG_NEWS], 300)],
      B: [rcpt("b1", ["The board is routed.", "Should I order it?"], 90)],
      C: [rcpt("c1", ["New build is up."], 600)],
      D: [rcpt("d1", ["The scan is done.", "Which folder should the report go in?"], 400)],
    },
  });
  // Needs first, the one waiting longest first; then A (news, presented last); C (an
  // acknowledgement) is not in it.
  assert.deepEqual(q.map((c) => [c.sid, c.kind]), [["D", "reply"], ["B", "reply"], ["A", "unseen"]]);
  assert.deepEqual(q[1].texts, ["The board is routed.", "Should I order it?"]);
});

test("backlog: a declared kind decides; a closing question makes any reply need him", () => {
  const one = (texts, declared) => questions({ now: NOW, receipts: { S: [rcpt("t", texts, 5, declared ? { declared } : {})] } });
  assert.equal(one(["Blocked until the key is in."], "needs")[0]?.kind, "reply", "[needs you] with no question mark");
  assert.deepEqual(one([LONG_NEWS], "news").map((c) => [c.kind, c.needs]), [["unseen", false]], "[news]: presented, not a need");
  assert.deepEqual(one(["The deploy is live.", "Want me to post it?"], "news").map((c) => c.kind), ["reply"], "news with a closing question needs him");
  assert.deepEqual(one(["Got it, deferred."], "ack"), [], "[ack]");
  assert.deepEqual(one([LONG_NEWS], "ack"), [], "[ack] on a long reply: still an acknowledgement");
});

test("news rides along: an agent in the rotation for another reason says its unseen news on arrival", () => {
  const q = questions({ now: NOW, rows: [{ session_id: "V", state: "blocked", last_active: NOW - 1000, need: "pay for the quote" }], receipts: { V: [rcpt("v1", [LONG_NEWS], 30)] } });
  assert.equal(q[0].kind, "verdict");
  assert.deepEqual(q[0].kinds, ["verdict", "unseen"]);
  assert.deepEqual(arrivalSpeech(q[0]), { how: "reply", turn: "v1", texts: [LONG_NEWS] });
  const ackOnly = questions({ now: NOW, rows: [{ session_id: "V", state: "blocked", last_active: NOW - 1000, need: "pay for the quote" }], receipts: { V: [rcpt("v1", ["Noted."], 30)] } });
  assert.deepEqual(arrivalSpeech(ackOnly[0]), { how: "text", text: "Pay for the quote." }, "an acknowledgement never rides: he hears the need");
});

test("backlog: seen, heard (half or more), answered, read here, or too old: not a candidate", () => {
  const base = { now: NOW, rows: [{ session_id: "S", last_user_active: NOW - 10 * 60000 }] };
  const one = (r, extra = {}) => questions({ ...base, receipts: { S: [r] }, ...extra }).length;
  assert.equal(one(rcpt("t", ["Done.", "Ship it?"], 5)), 1);
  assert.equal(one(rcpt("t", ["Done.", "Ship it?"], 5, { seen: true })), 0, "seen on a screen");
  assert.equal(one(rcpt("t", ["Done.", "Ship it?"], 5, { heard: 1 })), 0, "half of it heard");
  assert.equal(one(rcpt("t", ["A.", "B.", "C.", "Ship it?"], 5, { heard: 1 })), 1, "a quarter heard: still waiting");
  assert.equal(one(rcpt("t", ["Done.", "Ship it?"], 20)), 0, "he wrote to it after it came (roster last_user_active)");
  assert.equal(one(rcpt("t", ["Done.", "Ship it?"], 5), { sentAt: () => NOW - 60000 }), 0, "he wrote to it from this device");
  assert.equal(one(rcpt("t", ["Done.", "Ship it?"], 5), { read: () => true }), 0, "read on this device");
  assert.equal(one(rcpt("t", ["Done."], BACKLOG_MS / 60000 + 1)), 0, "older than the backlog reaches");
  assert.equal(BACKLOG_MS, 48 * 3600 * 1000);
});

test("backlog: quiet replies never count, and a quiet one after a real one does not hide it", () => {
  const rec = [rcpt("real", ["Your order shipped.", "Want the tracking link?"], 30), rcpt("q1", [], 20, { quiet: true }), rcpt("q2", ["Checked, no change."], 10)];
  const q = questions({ now: NOW, receipts: { S: rec }, quietRow: (r) => r.turn_id === "q2" });
  assert.deepEqual(q.map((c) => c.key), ["reply:S:real"]);
  assert.equal(questions({ now: NOW, receipts: { S: [rcpt("x", ["Ok?"], 5)] }, quiet: (t) => t === "x" }).length, 0, "a confirm-only reply");
  assert.equal(questions({ now: NOW, receipts: { S: [rcpt("say-1", ["FitBot."], 5), rcpt("handoff-1", ["Hi."], 4)] } }).length, 0, "the app's own lines");
  assert.equal(questions({ now: NOW, receipts: { S: [rcpt("u", ["Writing"], 1, { ended: false })] } }).length, 0, "a reply still being written");
});

test("backlog: a turn he started at the terminal was read there; a later reply counts again", () => {
  const rec = [rcpt("a", ["Should I?"], 30), rcpt("ext-1", ["Done as you said."], 20, { origin: "him" })];
  assert.equal(latestForHim(rec), null);
  assert.equal(questions({ now: NOW, receipts: { S: rec } }).length, 0);
  const later = [...rec, rcpt("ext-2", ["The report is ready.", "Should I send it on?"], 5, { origin: "result" })];
  assert.deepEqual(questions({ now: NOW, receipts: { S: later } }).map((c) => c.key), ["reply:S:ext-2"]);
});

test("backlog: never the session on screen, one he cannot open, or one he answered (done)", () => {
  const receipts = { A: [rcpt("a", ["Ok?"], 5)], B: [rcpt("b", ["Ok?"], 5)], C: [rcpt("c", ["Ok?"], 5)] };
  const q = questions({ now: NOW, receipts, activeId: "A", canGo: (sid) => sid !== "B", done: new Set(["reply:C:c"]) });
  assert.deepEqual(q, []);
});

test("backlog and held agree: one entry, the receipts decide what they know, a newer held reply speaks for itself", () => {
  const receipts = { A: [rcpt("a1", ["Old news."], 30, { seen: true })] };
  const h = { A: held("a2", ["Fresh question?"], NOW - 60000) };
  const q = questions({ now: NOW, receipts, held: h });
  assert.deepEqual(q.map((c) => [c.key, c.kind]), [["reply:A:a2", "reply"]]);
  // The held reply the receipts already know as seen: not again.
  const seenNow = { A: [rcpt("a2", ["Fresh question?"], 1, { seen: true })] };
  assert.equal(questions({ now: NOW, receipts: seenNow, held: h }).length, 0);
});

test("nothing waiting: the queue is empty and he stays where he is", () => {
  const q = questions({ now: NOW, rows: [{ session_id: "A", state: "idle" }], receipts: { A: [rcpt("a", ["Done."], 5, { heard: 1 })] } });
  assert.deepEqual(q, []);
  assert.deepEqual(decide({ ...free, queue: q }), { act: "stay", why: "empty" });
});

test("the evening of Dec 5, 8:47:55 PM: the queue that was empty lists the agents that had something for him", () => {
  // Captured from the live bridge (texts replaced by placeholders): his phone on OperatorLab, the
  // log said rapid-held why=sending waiting=0.
  const f = JSON.parse(readFileSync(new URL("./fixtures/lightning-2026-12-05-2047.json", import.meta.url), "utf8"));
  const byName = Object.fromEntries(f.rows.map((r) => [r.name, r.session_id]));
  const canGo = (sid) => f.rows.some((r) => r.session_id === sid && r.attachable !== false && r.state !== "closed");
  const q = questions({ rows: f.rows, receipts: f.receipts, activeId: byName.OperatorLab, canGo, now: f.T });
  const all = q.map((c) => f.rows.find((r) => r.session_id === c.sid).name);
  const names = q.filter((c) => c.needs).map((c) => f.rows.find((r) => r.session_id === c.sid).name);
  // Reply kinds (Dec 5, 9:40 PM): the agents that need him first. Sketch2CNC, CoinBot,
  // PromoBot and FitBot had news or an acknowledgement for him: news is presented after them
  // (Dec 6, 12:10 AM), never counted as a need.
  assert.deepEqual(names, ["DemoBot", "2DBot", "DeskBot", "OPERATOR"]);
  assert.deepEqual(all.slice(0, 4), names, "needs first");
  for (const n of ["Sketch2CNC", "CoinBot", "PromoBot", "FitBot"]) assert.ok(!names.includes(n), `${n} has only news: not a need`);
  assert.ok(!names.includes("OperatorLab"), "not the one he is on");
  assert.ok(!names.includes("TempBot") && !names.includes("SproutBot"), "heard, answered or too old: not");
  // Order: the fleet's verdicts, then questions, each the one waiting longest first.
  const ranks = q.filter((c) => c.needs).map((c) => c.rank);
  assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b));
  assert.equal(q.find((c) => c.sid === byName.OPERATOR).kind, "reply");
  // Each one he would be taken to has something to say after its name.
  for (const c of q) assert.notEqual(arrivalSpeech(c).how, "none", names[q.indexOf(c)]);
});

// ---- What he hears after the name: never nothing (Casey, Dec 5: [the owner's words, omitted]
// ).
test("arrival: the fleet's verdict with an unheard reply in the receipts plays that reply", () => {
  const q = questions({
    now: NOW,
    rows: [{ session_id: "V", state: "blocked", last_active: NOW - 1000, need: "pay for the quote", last_user_active: NOW - 200 * 60000 }],
    receipts: { V: [rcpt("v1", ["The rule check passed.", "Is the 2.8 mm circle enough?"], 170)] },
  });
  assert.equal(q[0].kind, "verdict");
  assert.deepEqual(arrivalSpeech(q[0]), { how: "reply", turn: "v1", texts: ["The rule check passed.", "Is the 2.8 mm circle enough?"] });
});

test("arrival: an ask or a verdict with no reply reads its own words; a prompt says the blocked line; held sentences first", () => {
  assert.deepEqual(arrivalSpeech({ kind: "ask", text: "Trailer as a business asset" }), { how: "text", text: "Trailer as a business asset." });
  assert.deepEqual(arrivalSpeech({ kind: "verdict", text: "pay for the quote" }), { how: "text", text: "Pay for the quote." });
  assert.equal(arrivalSpeech({ kind: "prompt", text: "wants to run a command" }).how, "prompt");
  assert.equal(arrivalSpeech({ kind: "reply", turn: "t", texts: ["x"] }, [{ text: "x" }]).how, "held");
  assert.equal(arrivalSpeech({ kind: "verdict" }).how, "none"); // nothing known at all: shown only
});

// ---- Skip and back (Casey, Dec 5: [the owner's words, omitted]
// ).
const Q = (...sids) => sids.map((sid, i) => ({ sid, key: `k:${sid}`, keys: [`k:${sid}`], rank: 2, at: i }));
test("skip with three waiting: the skipped one goes behind the other two, then comes round again", () => {
  // He is on A (so A is not in the queue); B and C wait. He skips A at move 4: the move to B makes 5.
  let skipped = skipOf([], "A", ["k:A"], 4);
  assert.deepEqual(rotate(Q("B", "C"), skipped, 4).map((c) => c.sid), ["B", "C"], "A not offered before he moves on");
  assert.deepEqual(rotate(Q("A", "C"), skipped, 5).map((c) => c.sid), ["C", "A"], "on B: C first, A at the bottom");
  assert.deepEqual(rotate(Q("A"), skipped, 6).map((c) => c.sid), ["A"], "the others done: A comes round again");
  // Skipping a second one: the order skipped is kept at the bottom.
  skipped = skipOf(skipped, "C", ["k:C"], 5);
  assert.deepEqual(rotate(Q("A", "C", "D"), skipped, 6).map((c) => c.sid), ["D", "A", "C"]);
});

test("skip with only one waiting: nothing happens until something new arrives or he goes back himself", () => {
  const skipped = skipOf([], "A", ["k:A"], 7);
  assert.deepEqual(rotate(Q("A"), skipped, 7), [], "not offered right back");
  // Something new arrives (B) and he is moved there (move 8): A is at the bottom again.
  assert.deepEqual(rotate(Q("A", "B"), skipped, 7).map((c) => c.sid), ["B"]);
  assert.deepEqual(rotate(Q("A"), skipped, 8).map((c) => c.sid), ["A"]);
});

test("skip: a new higher-rank item goes ahead of a skipped one; anything new from the skipped agent ends its skip", () => {
  const skipped = skipOf([], "A", ["k:A"], 0);
  const q = [{ sid: "A", key: "k:A", keys: ["k:A"], rank: 0 }, { sid: "B", key: "k:B", keys: ["k:B"], rank: 3 }];
  assert.deepEqual(rotate(q, skipped, 1).map((c) => c.sid), ["B", "A"], "even a lower rank goes ahead of a skipped one");
  const fresh = [{ sid: "A", key: "prompt:A", keys: ["k:A", "prompt:A"], rank: 0 }, { sid: "B", key: "k:B", keys: ["k:B"], rank: 3 }];
  assert.deepEqual(rotate(fresh, skipped, 0).map((c) => c.sid), ["A", "B"], "a new prompt from A: its skip ends, it goes by rank");
});

test("back: the agent he was with before, then the one before that", () => {
  let trail = [];
  for (const s of ["A", "B", "B", "C"]) trail = trailAdd(trail, s);
  assert.deepEqual(trail, ["A", "B", "C"]);
  const b1 = backFrom(trail, "C");
  assert.equal(b1.to, "B");
  const b2 = backFrom(b1.trail, "B");
  assert.equal(b2.to, "A");
  assert.equal(backFrom(["A"], "A").to, null);
  assert.equal(backFrom(["A", "X", "C"], "C", (sid) => sid !== "X").to, "A", "one he cannot open is passed over");
});

test("the name he sees is Lightning round; the count shows only with the mode on and someone waiting", () => {
  assert.match(toggleLabel(true), /^Lightning round: on\./);
  assert.match(toggleLabel(false), /^Lightning round: off\./);
  assert.equal(countLabel(true, 3), "3");
  assert.equal(countLabel(true, 0), "");
  assert.equal(countLabel(false, 3), "3", "off: the count still shows (Dec 5, 10:50 PM)");
  assert.equal(countLabel(false, 0), "");
  assert.equal(countLabel(true, 12), "12", "never capped at 9 (Dec 6, 9:47 AM: agents, about 19 at most)");
  assert.equal(countLabel(false, 19), "19");
  assert.equal(countLabel(true, 120), "99+");
});

test("the fleet's verdict counts only as a need of his: with words, not another agent's, after his last message", () => {
  // SproutBot, Dec 5, 8:58 PM: blocked since 8:55 PM, his last message Dec 1: a real need, and it has words to say.
  const g = { session_id: "G", state: "blocked", last_active: NOW, last_user_active: NOW - 4 * 86400e3, need: "Casey must pick a first coaching session day and approve Peter's testimonial." };
  assert.equal(verdictForHim(g, g.last_user_active), true);
  assert.equal(verdictForHim({ ...g, need: "" }, 0), false, "nothing to say: never a silent arrival");
  assert.equal(verdictForHim({ ...g, need: "agent: OperatorLab to confirm the deploy" }, 0), false, "waiting on another agent");
  assert.equal(verdictForHim(g, NOW + 1000), false, "he wrote to it after the verdict");
  // FitBot, Dec 5, 9:03 PM: his message 9:03:16, its verdict at the turn's end 9:03:32: his need.
  const h = { ...g, status_at: NOW - 60000, last_active: NOW };
  assert.equal(verdictForHim(h, NOW - 76000), true);
  assert.equal(verdictForHim(h, NOW - 30000), false, "his message after the verdict's turn ended: answered, not again (no ping-pong)");
  // A7 (Dec 5, 8:42 PM: [the owner's words, omitted]
  // ): busy beside "blocked" is background work (sub-agents), not his answer worked on.
  assert.equal(verdictForHim({ ...h, status: "busy" }, 0), true, "busy with background work: still his need");
  assert.equal(verdictForHim({ ...h, status: "busy", status_at: NOW, verdict_at: (NOW - 60000) / 1000 }, NOW - 30000), false, "his message after the verdict's turn: answered, whatever the busy flag's time");
  assert.equal(verdictForHim({ ...h, status: "busy", status_at: NOW, verdict_at: (NOW - 60000) / 1000 }, NOW - 90000), true, "the verdict after his message: offered while its sub-agents run");
  assert.equal(verdictWhy({ ...h, status: "busy", verdict_at: (NOW - 60000) / 1000 }, NOW - 30000), "answered");
  assert.equal(verdictAt({ ...h, status: "busy", status_at: NOW, verdict_at: (NOW - 60000) / 1000 }), NOW - 60000, "dated by the Stop hook, not the busy flag");
  const q = questions({ now: NOW, rows: [g, { ...g, session_id: "H", need: "" }, { ...g, session_id: "I", last_user_active: NOW + 5 }] });
  assert.deepEqual(q.map((c) => [c.sid, c.kind]), [["G", "verdict"]]);
  const busyQ = questions({ now: NOW, rows: [{ ...g, session_id: "OD", status: "busy", status_at: NOW, verdict_at: (NOW - 60000) / 1000 }] });
  assert.deepEqual(busyQ.map((c) => [c.sid, c.kind, c.needs]), [["OD", "verdict", true]], "an agent whose sub-agents run is offered and counted");
  assert.deepEqual(arrivalSpeech(q[0]), { how: "text", text: wholeSentence(g.need) }, "after the name he hears the need");
});

test("never a silent arrival: an ask with no words and no reply does not qualify", () => {
  assert.deepEqual(questions({ attention: [{ id: "1", sid: "X" }] }), []);
  assert.equal(questions({ attention: [{ id: "1", sid: "X" }], held: { X: held("t", [LONG_NEWS]) } }).length, 1, "its unseen news gives it words");
  assert.equal(questions({ attention: [{ id: "1", sid: "X" }], held: { X: held("t", ["Done."]) } }).length, 0, "an acknowledgement does not");
});

test("brought there for news: once heard and a short pause passes, he may go on; a question still waits for him", () => {
  const f = { kind: "unseen", said: true, playing: false, lastEnd: 1000, now: 1000 + NEWS_PAUSE_MS };
  assert.equal(newsHeard(f), true);
  assert.equal(newsHeard({ ...f, now: 1000 + NEWS_PAUSE_MS - 1 }), false, "time to start talking");
  assert.equal(newsHeard({ ...f, playing: true }), false, "still playing");
  assert.equal(newsHeard({ ...f, said: false }), false, "not said yet");
  assert.equal(newsHeard({ ...f, kind: "reply" }), false, "a question waits for his answer");
  // Until Dec 6, 5:40 PM heard news moved him on; now it only marks the news done and he stays.
  assert.equal(decide({ ...free, visit: { by: "rapid", answeredAt: 0 }, heard: true }).why, "waiting-answer");
});

test("a reply he is listening to is never cut; no grace after his answer", () => {
  // Casey, Dec 5, 9:00 PM: [the owner's words, omitted]
  const answered = { ...free, visit: { by: "rapid", answeredAt: 100000 - 1000 } };
  assert.deepEqual(decide({ ...answered, playing: { kind: "reply" } }), { act: "stay", why: "playing" }, "a reply he stayed for plays to its end");
  assert.deepEqual(decide({ ...answered, playing: { kind: "line" } }), { act: "stay", why: "playing" });
  assert.deepEqual(decide(answered), { act: "move", to: "B" }, "nothing playing: he goes at once (the 4 s grace is gone)");
  assert.equal(ANSWER_GRACE_MS, 0);
});

test("his send commits the move at once (on the button's release)", () => {
  const v = { sid: "A", by: "rapid", at: 99000, answeredAt: 0, sentAt: 100000 };
  const sent = { ...free, visit: v, committed: true };
  assert.deepEqual(decide(sent), { act: "move", to: "B" }, "committed: on to the next");
  // Nothing of the session he leaves holds him: its words on their way, a stored draft, his touch,
  // a reply here (his press stopped it), not yet settled, not yet answered.
  for (const k of ["talking", "sending", "unsent", "busy"]) assert.equal(decide({ ...sent, [k]: true }).act, "move", k);
  assert.equal(decide({ ...sent, playing: { kind: "reply" } }).act, "move", "playing");
  assert.equal(decide({ ...sent, settled: false }).act, "move", "settling");
  // A new press waits; so do the page hidden, another device, a live handoff, quiet.
  assert.deepEqual(decide({ ...sent, pressing: true }), { act: "stay", why: "talking" });
  for (const k of ["handoff", "quiet"]) assert.equal(decide({ ...sent, [k]: true }).act, "stay", k);
  assert.equal(decide({ ...sent, visible: false }).act, "stay");
  // Nobody else needs him: he stays (and hears the reply there).
  assert.deepEqual(decide({ ...sent, queue: [] }), { act: "stay", why: "empty" });
  // Without a commit, a press holds as before.
  assert.equal(decide({ ...free, pressing: true }).why, "talking");
});

test("committedNow: within COMMIT_MS of his send, nothing played there since", () => {
  const v = { sentAt: 100000 };
  assert.equal(committedNow(v, 100001), true);
  assert.equal(committedNow(v, 100000 + COMMIT_MS), false, "too long ago: the usual rules again");
  assert.equal(committedNow({ ...v, playedAfterSend: true }, 100001), false, "he stayed and heard the reply: a later arrival never cuts it");
  assert.equal(committedNow({ sentAt: 0 }, 100001), false);
  assert.equal(committedNow(null), false);
});

test("unsentNow: only what he typed in this visit holds him (Dec 5 log: a stored draft held moves)", () => {
  assert.equal(unsentNow({ text: "old draft", draft0: "old draft" }), false, "the draft he came with");
  assert.equal(unsentNow({ text: "old draft more", draft0: "old draft" }), true, "he added to it");
  assert.equal(unsentNow({ text: "typed", draft0: "" }), true);
  assert.equal(unsentNow({ text: "  ", draft0: "" }), false);
  assert.equal(unsentNow({ text: "", files: 1, files0: 0 }), true, "a file added");
  assert.equal(unsentNow({ text: "", files: 1, files0: 1 }), false, "files already in its tray");
});

test("withFailed: a send that failed after he was moved on comes first", () => {
  const q = [{ sid: "B", key: "reply:B:1" }, { sid: "C", key: "reply:C:1" }];
  const out = withFailed(q, [{ sid: "C", text: "Couldn't send." }], "D");
  assert.deepEqual(out.map((x) => x.sid), ["C", "B"], "first, and once");
  assert.equal(out[0].kind, "failed");
  assert.deepEqual(arrivalSpeech(out[0]), { how: "text", text: "Couldn't send." }, "said on arrival");
  assert.equal(withFailed(q, [{ sid: "D" }], "D"), q, "not the one he is on");
  assert.equal(withFailed(q, [], "D"), q);
});

test("one pass: an agent he dealt with waits behind the ones he has not been to, even with something new (no ping-pong)", () => {
  // 8:51 to 8:54 PM: OperatorLab and AntiChat alternated 5 moves while others waited.
  const q = [
    { sid: "OD", key: "reply:OD:2", keys: ["reply:OD:2"], rank: 2, at: 1 },
    { sid: "AS", key: "reply:AS:2", keys: ["reply:AS:2"], rank: 2, at: 2 },
    { sid: "D3", key: "unseen", keys: ["unseen"], rank: 3, at: 3 },
  ];
  let visited = visitedAdd([], "OD");
  visited = visitedAdd(visited, "AS");
  assert.deepEqual(rotate(q, [], 0, visited).map((c) => c.sid), ["D3", "OD", "AS"], "2DBot first, then the two again, oldest visit first");
  assert.deepEqual(visitedAdd(visited, "OD"), ["AS", "OD"], "dealt with again: last");
  // A prompt (blocked) still goes by rank.
  const blocked = [{ sid: "OD", key: "prompt:OD", keys: ["prompt:OD"], rank: 0 }, ...q.slice(2)];
  assert.deepEqual(rotate(blocked, [], 0, visited).map((c) => c.sid), ["OD", "D3"]);
});

test("an answered verdict is done: its key is its need, not the row's activity", () => {
  const row = { session_id: "D", state: "blocked", status_at: NOW - 5000, last_active: NOW, need: "one outside strip or three" };
  const k1 = questions({ now: NOW, rows: [row] })[0].key;
  const k2 = questions({ now: NOW, rows: [{ ...row, last_active: NOW + 60000 }] })[0].key;
  assert.equal(k1, k2, "the agent doing anything else does not make it new");
  assert.equal(questions({ now: NOW, rows: [row], done: new Set([k1]) }).length, 0);
  assert.notEqual(questions({ now: NOW, rows: [{ ...row, need: "pick a colour" }] })[0].key, k1, "a new need is new");
});

test("a reply he did not hear to the end stays unheard: its question stays in the queue", () => {
  // 8:57 PM: OPERATOR's question was cut after one sentence and then marked offered for good.
  const rec = [rcpt("op1", ["A lead came in.", "Should I reply to it?"], 10, { heard: 0 })];
  const q = questions({ now: NOW, receipts: { OP: rec } });
  assert.deepEqual(q.map((c) => c.key), ["reply:OP:op1"]);
  // He left without answering: to the bottom, still there (rotate), not done.
  const skipped = skipOf([], "OP", q[0].keys, 0);
  assert.deepEqual(rotate(q, skipped, 1).map((c) => c.key), ["reply:OP:op1"]);
});

test("the reply to what he just said, in a session he was moved away from: needs comes back in turn, news waits, an ack is shown only", () => {
  // He wrote to A 5 minutes ago and was moved on; A replied 2 minutes ago, while he was with B.
  const rows = [{ session_id: "A", last_user_active: NOW - 5 * 60000 }, { session_id: "C" }];
  const c1 = rcpt("c1", ["New numbers are in.", "Should I post them?"], 30);
  const run = (a2) => questions({ now: NOW, rows, receipts: { A: [a2], C: [c1] }, activeId: "B" });
  // Needs: in the rotation as any other; A was dealt with this round, so C first, then A.
  const q = run(rcpt("a2", ["The page is live.", "Should I tell the list?"], 2));
  const a = q.find((c) => c.sid === "A");
  assert.ok(a && a.turn === "a2", "A's question is waiting");
  assert.equal(arrivalSpeech(a).how, "reply", "name, then the reply itself");
  assert.deepEqual(rotate(q, [], 0, visitedAdd([], "A")).map((c) => c.sid), ["C", "A"]);
  assert.deepEqual(rotate([a], [], 0, ["A"]).map((c) => c.sid), ["A"], "nobody else waiting: he is brought to it");
  // News: presented after every need (Dec 6, 12:10 AM), not a need itself.
  assert.deepEqual(run(rcpt("a2", [LONG_NEWS], 2)).map((c) => [c.sid, c.needs]), [["C", true], ["A", false]]);
  assert.deepEqual(run(rcpt("a2", ["Done, deferred."], 2, { declared: "news" })).map((c) => c.sid), ["C", "A"], "declared news, however short");
  // An acknowledgement: shown only.
  assert.deepEqual(run(rcpt("a2", ["Done, the page is live."], 2)).map((c) => c.sid), ["C"]);
  assert.deepEqual(run(rcpt("a2", [LONG_NEWS], 2, { declared: "ack" })).map((c) => c.sid), ["C"]);
  // The same through the held replies (the away watch), before the receipts know it.
  const h = (texts, declared) => questions({ now: NOW, rows, held: { A: held("a3", texts, NOW - 60000).map((x) => ({ ...x, meta: { ...x.meta, declared } })) }, activeId: "B" });
  assert.deepEqual(h(["Got it."], "ack"), []);
  assert.deepEqual(h([LONG_NEWS], "news").map((c) => [c.sid, c.needs]), [["A", false]]);
  assert.deepEqual(h(["Blocked on the login."], "needs").map((c) => c.sid), ["A"]);
});

test("the arrival's reply supersedes the session's older replies (FitBot, Dec 5, 9:58 PM)", () => {
  // 44f1842c9803 at 9:32:54 PM, ext-9d7a443f37 at 9:41:42 PM: the arrival played the newer one.
  const rows = [
    { turn_id: "44f1842c9803", t0: 1765000374 },
    { turn_id: "ext-9d7a443f37", t0: 1765000902 },
    { turn_id: "later", t0: 1765001000 },
  ];
  assert.deepEqual(olderTurns(rows, "ext-9d7a443f37"), ["44f1842c9803"], "the older one is left, the newer one is not touched");
  assert.deepEqual(olderTurns(rows, "44f1842c9803"), []);
  assert.deepEqual(olderTurns(rows, "nope"), [], "unknown turn: none");
  assert.deepEqual(olderTurns([{ turn_id: "a" }, { turn_id: "b" }], "b"), ["a"], "no times: the row order");
  assert.deepEqual(olderTurns([], null), []);
});

test("the batched receipts read backs off after failures, at most a minute", () => {
  assert.equal(recBackoffMs(0), 0);
  assert.equal(recBackoffMs(1), 2000);
  assert.equal(recBackoffMs(2), 4000);
  assert.equal(recBackoffMs(3), 8000);
  assert.equal(recBackoffMs(20), 60000);
});

test("arrival: the newest reply to him from its first sentence, whatever its seen or heard marks (CoinBot and DeskBot, Dec 5)", () => {
  // 10:41 PM CoinBot: turn e1ba095599ec, fully heard at 10:24, seen; his next message there 10:43:41.
  const answeredAt = Date.parse("2026-12-05T22:23:59-08:00");
  const t0 = Date.parse("2026-12-05T22:24:01-08:00") / 1000;
  const pb = { turn_id: "e1ba095599ec", t0, heard: 2, seen: true, texts: ["Nothing to rebuild: the handoff file carried everything over.", "I only need your answer on one thing: should Looked at mark a charge as reviewed?"] };
  const verdict = { sid: "PB", kind: "verdict", text: 'should "Looked at" mark a charge reviewed, or stay separate?' };
  const a = arrivalReply(verdict, pb, null, answeredAt);
  assert.deepEqual(a, { turn: "e1ba095599ec", texts: pb.texts });
  assert.deepEqual(arrivalSpeech({ ...verdict, ...a }), { how: "reply", turn: "e1ba095599ec", texts: pb.texts }, "the reply, not the summary line");
  // 10:43 PM DeskBot: turn a38feb857680, seen, never heard, four sentences: all four, from index 0.
  const biz = { turn_id: "a38feb857680", t0, heard: 0, seen: true, texts: ["One.", "Two.", "Three?", "Four."] };
  assert.deepEqual(arrivalReply({ kind: "verdict", text: "x" }, biz, null, answeredAt).texts, biz.texts);
  // He answered it since: no reply, the summary line, read as a whole sentence.
  const after = arrivalReply(verdict, pb, null, t0 * 1000 + 1000);
  assert.deepEqual(after, { turn: null, texts: [] });
  assert.deepEqual(arrivalSpeech({ ...verdict, ...after }), { how: "text", text: 'Should "Looked at" mark a charge reviewed, or stay separate?' });
  // A backlog entry wins as before; a prompt and a failed send keep their own words.
  assert.deepEqual(arrivalReply(verdict, pb, { turn: "e", texts: ["E."] }, answeredAt), { turn: "e", texts: ["E."] });
  assert.equal(arrivalSpeech({ kind: "prompt", ...arrivalReply({ kind: "prompt" }, pb, null, 0) }).how, "prompt");
  assert.equal(arrivalReply({ kind: "failed", text: "Not sent." }, pb, null, 0).turn, null);
  // No reply at all (a pure ask): the line.
  assert.deepEqual(arrivalReply({ kind: "ask", text: "trailer as an asset" }, null, null, 0), { turn: null, texts: [] });
});

test("wholeSentence: a capital and an end mark, no words added", () => {
  assert.equal(wholeSentence("pay for the quote"), "Pay for the quote.");
  assert.equal(wholeSentence("Is it ready?"), "Is it ready?");
  assert.equal(wholeSentence('say "yes"'), 'Say "yes"');
  assert.equal(wholeSentence("  "), "");
});

test("A3: a hold's release commits the move only when its live words are surely a message", () => {
  const isApp = (t) => /^hey command\b|^(cancel|never mind)\.?$/i.test(t);
  assert.deepEqual(releaseCommits("Blue for the header", { isApp }), { commit: true, why: "message" });
  assert.deepEqual(releaseCommits("", { isApp }), { commit: false, why: "no-words" }, "noise, or words not in yet: the transcript decides");
  assert.deepEqual(releaseCommits(null, { isApp }), { commit: false, why: "no-words" });
  assert.deepEqual(releaseCommits("Hey FitBot, log my walk", { isApp }), { commit: false, why: "wake" }, "his own switch, never the round's move");
  assert.deepEqual(releaseCommits("hey, operator", { isApp }), { commit: false, why: "wake" });
  assert.deepEqual(releaseCommits("Never mind.", { isApp }), { commit: false, why: "command" });
  assert.deepEqual(releaseCommits("Heyday plans are fine", { isApp }), { commit: true, why: "message" }, "a word that only begins with hey");
});

test("A6: the bolt's number waits for every source of the open list after a reload", () => {
  assert.deepEqual(countReady({ roster: true, receipts: true, attention: true, restored: true }), { ready: true, missing: [] });
  assert.deepEqual(countReady({ roster: true, attention: true, restored: true }), { ready: false, missing: ["receipts"] }, "Dec 6, 12:46 AM: 2 before the receipts, then 1");
  assert.deepEqual(countReady({}).missing, ["roster", "receipts", "attention", "restored"]);
});

test("A4: no move at app open or back from the background until his first action (Dec 5, approved design)", () => {
  // Dec 6, 12:18 AM: the relaunch moved him 0.8 s after boot; study 2: four moves the instant the app opened or came back.
  assert.deepEqual(decide({ ...free, firstAction: true }), { act: "stay", why: "first-action" });
  assert.deepEqual(decide({ ...free, firstAction: true, visit: { by: "rapid", sid: "A", answeredAt: 5 } }), { act: "stay", why: "first-action" }, "even a visit already answered");
  assert.deepEqual(decide({ ...free, firstAction: false }), { act: "move", to: "B" }, "after his first action: as before");
  const done = { ...free, queue: [], visit: { by: "rapid", sid: "A", answeredAt: 5 } };
  assert.equal(roundComplete({ ...done, firstAction: true }, true), false, "never 'complete' before his first action");
  assert.equal(roundComplete(done, true), true);
});
