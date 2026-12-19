// owedanswers.test.mjs: every reply that answers a message he sent is owed to his ears until heard,
// a summary covering it is heard, his send cuts it, or he skips it (Casey, Dec 6, about 3:10 AM:
// The case from his phone's client.log (Dec 6), OperatorLab (56e90419) and 1b1dad0f:
//   3:01:22 his message to OperatorLab (turn c194ce85b698 delivered 3:01:23);
//   3:02:29 the Lightning round moves him to 1b1dad0f while OperatorLab works ("watch-away turns 2
//           pending 0");
//   3:02:34 to 3:02:38 the answer to HIS message arrives there, declared [news], 14 sentences: a news
//           notice, last, not counted ("notice-added kind unseen needs false");
//   3:03:42 a newer self-started turn (ext-ead7faf34e, needs) supersedes it ("notice-cleared why
//           superseded"); 3:03:45 the arrival plays only the newer one ("rapid-older-left n 8").
//   node --test web/tests/owedanswers.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { isHisTurn, owesReply, ackVerdict, ackMayBeSilent, heardAll, hasUnheard, receiptClose, closedBySend, pendingCount, ACK_MAX_WORDS, macOwed, MAC_CLOSES } from "../owedanswers.js";
import { KeptUnheard, KEPT_MAX_AGE_MS } from "../keptunheard.js";
import { openItems, decide, newsHeard, NEWS_PAUSE_MS } from "../rapidfire.js";
import { mountPileView } from "../pileview.js";

const T = (h, m, s) => new Date(2026, 11, 6, h, m, s).getTime();
const OPDEV = "56e90419-0000-ca48-2430-2e7c823bac77";
const OTHER = "1b1dad0f-0000-cb37-b2da-50c5102efcaf";
const HIS = "c194ce85b698";
const mem = () => {
  const m = new Map();
  return { get: (k, d) => (m.has(k) ? JSON.parse(m.get(k)) : d), set: (k, v) => m.set(k, JSON.stringify(v)) };
};
const rcpt = (turn, texts, at, extra = {}) => ({ turn_id: turn, texts, sentences: texts.filter(Boolean).length, heard: 0, seen: null, ended: true, t0: at / 1000, ...extra });
const HEADLINE = "Looking into the reply that never played.";
const ANSWER = [HEADLINE, "Found it.", "The answer to your message was marked news.", "News waits at the bottom and a newer turn replaced it.", "So you only heard my headline.", "It is fixed on the branch."];
const LATER = ["[needs you] The task finished.", "Should I deploy it now?"];

test("his turn: decided from the bridge's facts, never the label", () => {
  assert.equal(isHisTurn({ turn_id: HIS }), true, "a bridge turn id with no origin: his message from the phone or the app");
  assert.equal(isHisTurn({ turn_id: HIS, origin: "him" }), true);
  for (const turn_id of ["ext-ead7faf34e", "auto-1", "say-2", "handoff-3", "latest-4"]) assert.equal(isHisTurn({ turn_id }), false, turn_id);
  assert.equal(isHisTurn({ turn_id: "ext-1", origin: "him" }), false, "typed at the Mac's terminal: he read it there");
  assert.equal(isHisTurn({ turn_id: "abc", origin: "routine" }), false, "a task notification or timer");
  assert.equal(isHisTurn({ turn_id: "abc", origin: "agent" }), false, "a fleet message");
  assert.equal(owesReply({ turnId: HIS }), true);
  assert.equal(owesReply({ turnId: HIS, confirmOnly: true }), false, "he asked for no speech");
  assert.equal(owesReply({ turnId: HIS, brief: true }), false, "a Briefly X: its line is said where he is");
  assert.equal(owesReply({}), false);
});

test("a declared [ack] that answers him stays silent only when bare: at most 5 words, one sentence, no question", () => {
  assert.equal(ACK_MAX_WORDS, 5);
  assert.equal(ackVerdict({ texts: ["Got it, deployed."], declared: "ack" }).verdict, "silent");
  assert.equal(ackVerdict({ texts: ["One two three four five."], declared: "ack" }).verdict, "silent", "five words");
  assert.equal(ackVerdict({ texts: ["One two three four five six."], declared: "ack" }).verdict, "overridden", "six words");
  assert.equal(ackVerdict({ texts: ["One two.", "Three four."], declared: "ack" }).verdict, "overridden", "a second sentence");
  const long = ackVerdict({ texts: ["Done, I moved the three files and updated the readme and the tests too."], declared: "ack" });
  assert.equal(long.verdict, "overridden", "content is an answer");
  assert.equal(long.words, 14);
  const asks = ackVerdict({ texts: ["Done. Want me to push?"], declared: "ack" });
  assert.deepEqual([asks.verdict, asks.question], ["overridden", true], "a question is never an ack");
  assert.equal(ackVerdict({ texts: ["Got it."], declared: "news" }), null, "not a declared ack");
  assert.equal(ackMayBeSilent(["Got it."]), true);
  assert.equal(ackMayBeSilent(["Got it.", "I also found two more problems in the arrival code and fixed both."]), false);
});

test("heard: every sentence with words, only once the turn ended; a headline alone heard is not the answer heard", () => {
  const e = { texts: ["", ...ANSWER.slice(1)], heard: [], ended: false };
  assert.equal(heardAll(e), false);
  assert.equal(heardAll({ ...e, heard: [1, 2, 3, 4, 5] }), false, "more may come until the turn ends");
  assert.equal(heardAll({ ...e, heard: [1, 2, 3, 4, 5], ended: true }), true, "a suppressed headline (index 0 empty) is not owed");
  assert.equal(hasUnheard({ texts: [HEADLINE], heard: [0] }), false, "only the headline so far, heard: nothing to bring him back for");
  assert.equal(hasUnheard({ texts: ANSWER, heard: [0] }), true);
});

test("the receipts close an owed answer: a summary heard, every sentence heard anywhere, no words, not his", () => {
  const e = { texts: ANSWER };
  assert.equal(receiptClose(e, rcpt(HIS, ANSWER, T(3, 2, 34), { summary_heard: true, heard: 1 })), "summary");
  assert.equal(receiptClose(e, rcpt(HIS, ANSWER, T(3, 2, 34), { heard: ANSWER.length })), "heard");
  assert.equal(receiptClose(e, rcpt(HIS, ANSWER, T(3, 2, 34), { heard: 1 })), null, "the headline heard: still owed");
  assert.equal(receiptClose(e, rcpt(HIS, ANSWER, T(3, 2, 34), { heard: ANSWER.length, ended: false })), null, "still coming");
  assert.equal(receiptClose({ texts: [] }, rcpt(HIS, [], T(3, 2, 34))), "none");
  assert.equal(receiptClose(e, rcpt(HIS, ANSWER, T(3, 2, 34), { origin: "routine" })), "not-his");
  assert.equal(receiptClose({ texts: ["Shh."] }, rcpt(HIS, [], T(3, 2, 34), { quiet: true })), null, "a [quiet] answer: its words are the page's");
});

test("his send ends only the reply it cut; every other owed answer stays owed", () => {
  const owed = [{ turn: "a", owed: true }, { turn: "b", owed: true }, { turn: "k" }];
  assert.deepEqual(closedBySend(owed, "a"), ["a"]);
  assert.deepEqual(closedBySend(owed, "k"), [], "a kept reply (not owed) is the kept rule's");
  assert.deepEqual(closedBySend(owed, null), [], "nothing playing: nothing closes");
  assert.equal(pendingCount(owed), 2);
});

test("the store: owed from delivery, words as they come, heard per sentence, closed only by the owed ways, never owed again", () => {
  let now = T(3, 1, 23);
  const st = mem();
  const k = new KeptUnheard(st, () => now);
  assert.equal(k.expect(OPDEV, HIS), true);
  assert.equal(k.expect(OPDEV, HIS), false, "once");
  assert.equal(k.owed(OPDEV).length, 1);
  now = T(3, 2, 34);
  ANSWER.forEach((t, i) => k.sentence(OPDEV, HIS, i, t));
  assert.equal(k.get(OPDEV, HIS).at, T(3, 2, 34), "dated by its first words");
  k.heardIndex(OPDEV, HIS, 0);
  assert.deepEqual(k.get(OPDEV, HIS).heard, [0]);
  assert.equal(k.close(OPDEV, HIS, "seen"), null, "seen on a screen does not close it");
  assert.equal(k.close(OPDEV, HIS, "half-heard"), null, "half heard does not");
  assert.equal(k.closeByKeys(OPDEV, [`t:${HIS}`], "seen").length, 0);
  const again = new KeptUnheard(st, () => now);
  assert.deepEqual(again.get(OPDEV, HIS).heard, [0], "a reload keeps what was heard");
  assert.ok(again.close(OPDEV, HIS, "heard"));
  assert.equal(again.expect(OPDEV, HIS), false, "a closed answer is never owed again");
  assert.equal(new KeptUnheard(st, () => now).expect(OPDEV, HIS), false, "not after a reload either");
  k.map = null;
  k.closedOwed = null;
  assert.equal(k.expect(OPDEV, "old"), true);
  now += KEPT_MAX_AGE_MS + 1;
  assert.deepEqual(k.prune().map((g) => [g.turn, g.owed]), [["old", true]], "expired after the backlog's reach");
});

// ---- the 3:02 AM case, on the one open list (notice, bolt, Lightning round) ----

const owedEntry = (texts, heard = [], extra = {}) => ({ turn: HIS, at: T(3, 2, 34), texts, declared: "news", keys: [`t:${HIS}`], why: "answer", owed: true, ended: true, heard, ...extra });

test("3:02 AM: the answer to his message, declared [news], needs him (an answer, counted, above news), not news last", () => {
  const now = T(3, 2, 40);
  const receipts = { [OPDEV]: [rcpt(HIS, ANSWER, T(3, 2, 34), { heard: 1, declared: "news" })], A: [rcpt("a1", ["The board is routed.", "Both layers are uploaded.", "It is sixty five dollars."], T(2, 50, 0))] };
  const kept = { [OPDEV]: [owedEntry(ANSWER, [0])] };
  const list = openItems({ now, receipts, kept, activeId: OTHER });
  const op = list.find((c) => c.sid === OPDEV);
  assert.ok(op, "OperatorLab is in the list");
  assert.equal(op.kind, "answer");
  assert.equal(op.needs, true, "counted on the bolt and a needs notice (was: unseen, needs false)");
  assert.equal(list[0].sid, OPDEV, "ranked with needs, above news");
  assert.equal(op.keptNeeds?.[0]?.turn, HIS);
});

test("3:02 AM: the agent still working after its headline is no reason to bring him back; the answer is, once it ended", () => {
  const now = T(3, 2, 30);
  const working = { [OPDEV]: [owedEntry([HEADLINE], [0], { ended: false })] };
  assert.equal(openItems({ now, kept: working, activeId: OTHER }).length, 0, "the round may move him away while the agent he messaged works");
  // Since Dec 6, 10:34 PM (the round came for a 7-word headline of a 198-word answer still being
  // written, then the rest arrived by the kept offer): an answer still in progress is not a stop yet.
  const arriving = { [OPDEV]: [owedEntry(ANSWER.slice(0, 3), [0], { ended: false })] };
  assert.equal(openItems({ now, kept: arriving, activeId: OTHER }).length, 0, "still being written: not yet");
  const ended = { [OPDEV]: [owedEntry(ANSWER, [0], { ended: true })] };
  assert.equal(openItems({ now, kept: ended, activeId: OTHER })[0]?.kind, "answer", "ended: in the list, from its first sentence");
});

test("3:03 AM: a newer self-started turn does not supersede it, an earlier send of his does not answer it, the offered keys do not drop it", () => {
  const now = T(3, 3, 44);
  const receipts = { [OPDEV]: [rcpt(HIS, ANSWER, T(3, 2, 34), { heard: 1, declared: "news" }), rcpt("ext-ead7faf34e", LATER, T(3, 3, 17), { origin: "routine", declared: "needs" })] };
  const kept = { [OPDEV]: [owedEntry(ANSWER, [0])] };
  const args = { now, receipts, kept, activeId: OTHER, done: new Set([`answer:${OPDEV}:${HIS}`, `reply:${OPDEV}:ext-ead7faf34e`]), sentAt: (sid) => (sid === OPDEV ? T(3, 1, 22) : 0) };
  const op = openItems(args).find((c) => c.sid === OPDEV);
  assert.ok(op, "still open");
  assert.ok(op.kinds.includes("answer"));
  assert.deepEqual(op.keptNeeds.map((k) => k.turn), [HIS], "said first on arrival, from its first sentence");
  assert.equal(op.keptNeeds[0].texts[0], HEADLINE, "from the first sentence after the agent's name");
});

test("3:03:44 AM: he answers 1b1dad0f and the round brings him back to OperatorLab for the answer", () => {
  const now = T(3, 3, 44);
  // Another agent's newer news waits too: news goes newest first, so only "needs" puts OperatorLab first.
  const receipts = { [OPDEV]: [rcpt(HIS, ANSWER, T(3, 2, 34), { heard: 1, declared: "news" })], C: [rcpt("c1", ["The nightly backup finished.", "Nothing failed tonight.", "All eleven jobs are green."], T(3, 3, 30))] };
  const queue = openItems({ now, receipts, kept: { [OPDEV]: [owedEntry(ANSWER, [0])] }, activeId: OTHER });
  const f = { on: true, visible: true, here: true, committed: true, queue, now, visit: { sid: OTHER, by: "rapid", at: T(3, 2, 29) } };
  assert.deepEqual(decide(f), { act: "move", to: OPDEV });
  const before = openItems({ now, receipts, kept: {}, activeId: OTHER });
  assert.equal(before[0]?.needs, false, "without the owed entry it was news only (presented last, not counted)");
});

test("heard to its end on another device, or a summary covering it heard: closed; a [quiet] answer is still owed", () => {
  const now = T(3, 4, 0);
  const kept = { [OPDEV]: [owedEntry(ANSWER, [0])] };
  const heard = { [OPDEV]: [rcpt(HIS, ANSWER, T(3, 2, 34), { heard: ANSWER.length })] };
  assert.equal(openItems({ now, receipts: heard, kept, activeId: OTHER }).length, 0);
  // (The bridge also counts every sentence heard then: receipts mark_summary_heard. The flag alone ends the answer.)
  const summary = { [OPDEV]: [rcpt(HIS, ANSWER, T(3, 2, 34), { heard: 1, summary_heard: true })] };
  assert.equal(openItems({ now, receipts: summary, kept, activeId: OTHER }).filter((c) => c.kinds.includes("answer")).length, 0);
  const quiet = { [OPDEV]: [rcpt(HIS, [], T(3, 2, 34), { quiet: true })] };
  const q = openItems({ now, receipts: quiet, kept: { [OPDEV]: [owedEntry(["Noted, the build is green and I pushed it."], [], { declared: null })] }, activeId: OTHER, quiet: (t) => t === HIS });
  assert.equal(q[0]?.kind, "answer", "quiet by its label, his answer by its facts");
});

test("two owed answers of one session: both said, oldest first", () => {
  const now = T(3, 10, 0);
  const a = owedEntry(["First answer, about the logs."], [], { turn: "t1", at: T(3, 5, 0) });
  const b = owedEntry(["Second answer, about the deploy."], [], { turn: "t2", at: T(3, 8, 0) });
  const c = openItems({ now, kept: { [OPDEV]: [b, a] }, activeId: OTHER })[0];
  assert.deepEqual(c.keptNeeds.map((k) => k.turn), ["t1", "t2"]);
  assert.equal(c.n, 2);
});

test("brought back for an answer that asks nothing: heard to its end, then a pause, he may go on; one that asks waits for him", () => {
  const now = T(3, 4, 0);
  assert.equal(newsHeard({ kind: "answer", said: true, playing: false, lastEnd: now - NEWS_PAUSE_MS, now }), true);
  assert.equal(newsHeard({ kind: "answer", asks: true, said: true, playing: false, lastEnd: now - NEWS_PAUSE_MS, now }), false);
  assert.equal(newsHeard({ kind: "answer", said: true, playing: true, lastEnd: 0, now }), false);
});

test("the summary path: hearing a pile's summary to its end reports every turn it covered (pileview onHeard)", async () => {
  const turns = ["t1", "t2", "t3"].map((turn_id, i) => ({ turn_id, t0: T(3, 5 + i, 0) / 1000, quiet: false, headline: `Answer ${i + 1}.`, needs: false, text: `Answer ${i + 1}.` }));
  const pile = { hash: "h1", count: 3, needs: false, settled: true, turns, state: "ready", summary: { text: "I fixed the logs. The deploy is done.", spoken: "I fixed the logs. The deploy is done." } };
  const said = [];
  const heard = [];
  const posts = [];
  const pv = mountPileView({
    transcript: () => null,
    activeId: () => OPDEV,
    speak: (text, sid, meta) => said.push({ text, sid, meta }),
    fetchImpl: async (url, opts) => {
      if (opts?.method === "POST") return void posts.push(url);
      return { ok: true, json: async () => ({ pile }) };
    },
    onHeard: (sid, hash, list) => heard.push({ sid, hash, list }),
  });
  // Since the summary overhaul (Dec 6 evening) the arrival's plan hands the pile over (arrival.js) and
  // the page says the drawn bubble (sayBubble, lit in it); here, with no page, its two clips' meta.
  pv.arrive(OPDEV, { pile });
  assert.equal(pv.suppresses(OPDEV, { turn_id: "t2" }), true, "the replies it covers are not said by themselves");
  const clip = (i) => ({ sid: OPDEV, pile: "h1", pileKind: "summary", pileRun: 1, pileIndex: i, pileLast: i === 1 });
  pv.spoken(clip(0), true);
  assert.equal(heard.length, 0, "not before its last sentence");
  pv.spoken(clip(1), true);
  assert.deepEqual(heard, [{ sid: OPDEV, hash: "h1", list: ["t1", "t2", "t3"] }]);
  assert.equal(posts.length, 1, "the bridge marks them summary_heard");
});

test("Mac-typed: the reply to a message he typed at the Mac is owed once it no longer counts as read there", () => {
  const end = T(3, 10, 0);
  const mac = (extra = {}) => rcpt("ext-a1b2c3", ["[news] Pushed the fix.", "The build is green."], end - 20000, { origin: "him", ts: end / 1000, declared: "news", ...extra });
  const at = (m) => T(3, 10 + m, 0);
  assert.equal(macOwed(mac(), { now: at(1) }), "waiting", "for 3 minutes it counts as read where he typed it");
  assert.equal(macOwed(mac(), { now: at(4) }), "owe", "then it is owed, whatever its declared kind (news here)");
  assert.equal(macOwed(mac({ origin: "agent" }), { now: at(4) }), "not-mac", "a fleet message typed into the pane is not his");
  assert.equal(macOwed(mac({ origin: "routine" }), { now: at(4) }), "not-mac", "a task notification or timer is not his");
  assert.equal(macOwed({ ...mac(), turn_id: "c194ce85b698" }, { now: at(4) }), "not-mac", "a phone send is owed by its delivery, not here");
  assert.equal(macOwed(mac({ ended: false }), { now: at(4) }), "open");
  assert.equal(macOwed(mac({ seen: true }), { now: at(4) }), "seen");
  assert.equal(macOwed(mac({ heard: 1 }), { now: at(4) }), "heard", "half heard on a device of his");
  assert.equal(macOwed(mac(), { now: at(4), read: () => true }), "read");
  assert.equal(macOwed(mac(), { now: at(4), answeredAt: at(2) }), "answered", "a message of his after it");
  assert.equal(macOwed(mac({ quiet: true, texts: [] }), { now: at(4) }), "quiet");
  assert.equal(macOwed(mac(), { now: at(4), since: at(0) + 1 }), "before", "no flood of old Mac replies at the first run");
  assert.equal(macOwed(mac(), { now: at(4) + 49 * 3600 * 1000 }), "old");
  assert.equal(macOwed(mac({ texts: ["Done."], sentences: 1, declared: "ack" }), { now: at(4) }), "ack", "a short declared [ack] stays silent");
  assert.equal(macOwed(mac({ summary_heard: true }), { now: at(4) }), "summary");
  for (const w of ["seen", "heard", "read", "answered", "summary"]) assert.ok(MAC_CLOSES.has(w), w);
  assert.ok(!MAC_CLOSES.has("waiting"));
  // The store: owed like a phone send, closed "elsewhere" (never by "seen" for a phone one).
  const k = new KeptUnheard(mem(), () => at(4));
  assert.equal(k.expect(OPDEV, "ext-a1b2c3", end), true);
  k.update(OPDEV, "ext-a1b2c3", { texts: mac().texts, ended: true, declared: "news", mac: true });
  assert.equal(k.get(OPDEV, "ext-a1b2c3").mac, true);
  const items = openItems({ rows: [{ session_id: OPDEV, state: "idle" }], receipts: { [OPDEV]: [mac()] }, kept: k.all(), activeId: OTHER, now: at(4) });
  assert.equal(items[0]?.sid, OPDEV);
  assert.ok(items[0].kinds.includes("answer") && items[0].needs, "an answer: it needs him, ranked with the needs");
  assert.ok(k.close(OPDEV, "ext-a1b2c3", "elsewhere"));
  assert.equal(k.expect(OPDEV, "ext-a1b2c3", end), false, "never owed again");
});
