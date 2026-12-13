// loopcontext_1209.test.mjs: his words at a loop's question always tell the agent which loop, and a
// question back is never taken as his answer (Casey, Dec 9, 2026, about 1:15 PM: [the owner's words, omitted]
//
//
// ).
//
// Fixture from the phone's client.log, Dec 9 (ids and times only; his words from the screenshot):
//   13:11:30.871 rapid-list-stop todos loop:coinbot@goldmac/L-14, OperatorLab -> CoinBot b7db408e
//   13:11:31.049 listround-item (one item), 13:11:31.052 round-line-shown (loop null): CoinBot L-14's
//                stored Question line [the owner's words, omitted]
//                
//   13:11:37.619 his hold began; 13:11:39.282 bolt tap (select), 13:11:40.984 bolt tap (off):
//                listround-close why off, rapid-list-done why off. The line stayed on screen.
//   13:11:45.181 send 30 chars to b7db408e, "Which iPhone? The test iPhone?": no [loop L-14] tag, no
//                app note (the list line was not a loop question to loopShownNote).
//   CoinBot: [the owner's words, omitted].
//   node web/tests/loopcontext_1209.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createLoopFeed } from "../loopfeed.js";
import { ASKED_BACK, LAST_NOTE_MAX, NOTE_PREFIX, QUICK_DONE, QUOTE_CUT, TITLE_MAX, contextFor, isQuestionBack, loopEntries, loopNote } from "../loopround.js";
import { loopText, answerBody } from "../listround.js";
import { createListRound } from "../listroundrun.js";
import { stripBridgeNote } from "../receipts.js";

const Q14 = "Next time you're at redmac, could you plug in your iPhone and unlock it so I can install the new app build?";
const T14 = "Timer location: install on his iPhone";
const N14 = "2026-12-02 CoinBot: re-vet: not a question. Default is cable install as on Nov 4; he only needs to plug in and unlock the iPhone on redmac when convenient. Operator told.";
const WORDS = "Which iPhone? The test iPhone?";

// The one rule, shared with fleet/loopfeed.py asked_back (fleet/tests/test_loopfeed.py has the same table).
export const QBACK_CASES = [
  ["Which iPhone? The test iPhone?", true],
  ["Which iPhone?", true],
  ["the test one?  ", true],
  ['he said "which one?"', true],
  ["(which build?)", true],
  ["Which iPhone？", true],
  ["Yes, the test iPhone.", false],
  ["Which iPhone is fine, either.", false],
  ["Do it", false],
  ["No.", false],
  ["What? No, ship it.", false],
  ["", false],
];

test("a question back: his words end with a question mark (trailing quotes, brackets and spaces aside)", () => {
  for (const [w, want] of QBACK_CASES) assert.equal(isQuestionBack(w), want, w);
});

test("the note carries the question, the loop's title and its latest note, on one line hidden from his bubble", () => {
  const note = loopNote({ id: "L-14", line: Q14, name: "Casey", how: "at", title: T14, last: N14 });
  assert.equal(note, `${NOTE_PREFIX}Casey said this at your loop L-14 stop, right after the app asked him its question: "${Q14}". Its title: "${T14}". Its latest note: "${N14}")`);
  assert.ok(!note.includes("\n"));
  assert.equal(stripBridgeNote(`[loop L-14] Yes.\n${note}`).trim(), "[loop L-14] Yes.");
  // Unchanged without them (the Dec 7 form, byte for byte).
  assert.equal(loopNote({ id: "L-4", line: "A L-4 line.", how: "at", name: "Casey" }), `${NOTE_PREFIX}Casey said this at your loop L-4 stop, right after the app asked him its question: "A L-4 line.")`);
  // A title the question already starts with is not repeated; long ones are trimmed.
  assert.ok(!loopNote({ id: "L-1", line: "Ship it today?", title: "Ship it" }).includes("Its title"));
  // Since Dec 10 (Casey: [the owner's words, omitted]):
  // cut at a whole word and marked, never mid-word with bare dots.
  const long = loopNote({ id: "L-1", line: "Q?", title: "t".repeat(400), last: "no ".repeat(400) });
  assert.ok(long.includes(`"${"t".repeat(TITLE_MAX)}${QUOTE_CUT}"`));
  const last = long.split('Its latest note: "')[1].split('"')[0];
  assert.ok(last.endsWith(`no${QUOTE_CUT}`) && last.length <= LAST_NOTE_MAX + QUOTE_CUT.length && !last.includes("..."));
});

test("a question back is said to be one, never with the quick close; the shown and reply notes carry it too", () => {
  const at = loopNote({ id: "L-14", line: Q14, how: "at", title: T14, quick: true, asked: true });
  assert.ok(at.endsWith(`. ${ASKED_BACK})`), at);
  assert.ok(!at.includes(QUICK_DONE), "a question back never closes a quick loop");
  assert.ok(loopNote({ id: "L-14", line: Q14, how: "at", quick: true }).includes(QUICK_DONE), "an answer still does");
  assert.ok(loopNote({ id: "L-14", line: Q14, how: "shown", agoMs: 14000, asked: true, title: T14 }).includes(`. Its title: "${T14}". ${ASKED_BACK})`));
  assert.ok(loopNote({ id: "L-14", line: Q14, how: "reply", asked: true }).endsWith(`instead. ${ASKED_BACK})`));
});

function feedAt(items, t0 = 1_000_000) {
  const logs = [];
  const posts = [];
  const clock = { t: t0 };
  const store = {};
  const fetcher = async (url, opts) => (posts.push([url, opts?.body ? JSON.parse(opts.body) : null]), { ok: true, json: async () => ({}) });
  const feed = createLoopFeed({ on: () => true, round: () => true, clog: (e, f) => logs.push([e, f]), fetcher, now: () => clock.t, prefs: { get: (k, d) => store[k] ?? d, set: (k, v) => (store[k] = v) } });
  feed.state.items = items;
  return { feed, logs, posts, clock };
}
const flush = () => new Promise((r) => setTimeout(r, 0));
const pb = { ref: "coinbot@goldmac/L-14", id: "L-14", agent: "coinbot", machine: "goldmac", sid: "b7db408e", line: Q14, sig: "c5eb", source: "question", title: T14, note: N14 };

test("Lightning round: the stop's entry carries the loop's title and note, and his answer's note has them", async () => {
  const { feed, posts } = feedAt([pb]);
  const { entries } = loopEntries([pb], {});
  assert.equal(entries[0].loop.title, T14);
  assert.equal(entries[0].loop.note, N14);
  const v = { sid: pb.sid };
  feed.arrived(entries[0], v);
  const sent = feed.answer(pb.sid, "Yes, the test one.", v, { name: "Casey" });
  assert.equal(sent, `[loop L-14] Yes, the test one.\n${loopNote({ id: "L-14", line: Q14, name: "Casey", how: "at", title: T14, last: N14 })}`);
  await flush();
  assert.ok(posts.some(([u, b]) => u === "api/loops/answered" && b.ref === pb.ref), "an answer is recorded as before");
});

test("Lightning round: a question back goes tagged with the loop and says so, is not recorded, and his next words there still carry the loop", async () => {
  const { feed, posts, logs } = feedAt([pb]);
  const { entries } = loopEntries([pb], {});
  const v = { sid: pb.sid };
  feed.arrived(entries[0], v);
  const first = feed.answer(pb.sid, WORDS, v, { name: "Casey" });
  assert.ok(first.startsWith(`[loop L-14] ${WORDS}\n${NOTE_PREFIX}`));
  assert.ok(first.includes(`Its latest note: "${N14}"`) && first.endsWith(`${ASKED_BACK})`));
  assert.equal(feed.state.taken, null, "not taken as his answer (its bubble stays the question waiting)");
  await flush();
  assert.ok(!posts.some(([u]) => u === "api/loops/answered"), "never recorded: no 24-hour hold, no note of his words in the loop");
  assert.ok(!feed.state.pending?.[pb.ref], "nor held on this device");
  assert.ok(logs.some(([e, f]) => e === "loop-asked-back" && f.ref === pb.ref));
  // His follow-up there, before he leaves the stop: tagged again (the arm stayed).
  const second = feed.answer(pb.sid, "The test iPhone, then. Go ahead.", v, { name: "Casey", replyAfter: () => true });
  assert.ok(second.startsWith("[loop L-14] The test iPhone, then. Go ahead.\n(App note: Casey said this at your loop L-14 stop, after the app asked him its question"));
  await flush();
  assert.ok(posts.some(([u, b]) => u === "api/loops/answered" && b.ref === pb.ref), "his answer, once it is one, is recorded");
});

test("Lightning round: moved on at release (committed), a late question back still finds its loop", () => {
  const other = { ...pb, ref: "sketch2cnc@goldmac/L-17", id: "L-17", agent: "sketch2cnc", sid: "54feedb7", line: "Order the boards?", title: "", note: "" };
  const { feed, clock } = feedAt([pb, other]);
  const { entries } = loopEntries([pb, other], {});
  const v = { sid: pb.sid };
  feed.arrived(entries.find((e) => e.sid === pb.sid), v);
  v.sentAt = clock.t += 1000;
  const v2 = { sid: other.sid };
  feed.arrived(entries.find((e) => e.sid === other.sid), v2);
  clock.t += 600;
  assert.ok(feed.answer(pb.sid, WORDS, v2).endsWith(`${ASKED_BACK})`));
});

test("a list stop (the list round) sends a fleet loop's answer with its title and latest note; a question back says so", () => {
  const item = { feed: "todos", id: `loop:${pb.ref}`, line: Q14, title: T14, kind: "quick", loop: { ref: pb.ref, sig: pb.sig, id: "L-14", agent: "coinbot", machine: "goldmac", note: N14 } };
  const ans = loopText(item, "Yes, the test one.");
  assert.equal(ans, `[loop L-14] Yes, the test one.\n${loopNote({ id: "L-14", line: Q14, how: "at", title: T14, last: N14 })}`);
  const back = answerBody("todos", item, { decision: "answer", arg: WORDS });
  assert.ok(back.text.startsWith(`[loop L-14] ${WORDS}\n`) && back.text.endsWith(`${ASKED_BACK})`));
  assert.equal(back.arg, WORDS, "the bridge judges the same words (fleet loopfeed.py asked_back) and does not record it");
});

test("the list stop's line carries its loop to the page, so his words after the stop ended still go with it", async () => {
  const item = { feed: "todos", id: `loop:${pb.ref}`, line: Q14, title: T14, kind: "quick", loop: { ref: pb.ref, sig: pb.sig, id: "L-14", agent: "coinbot", machine: "goldmac", note: N14 } };
  const said = [];
  const r = createListRound({
    fetcher: async (url) => (url === "api/listround" ? { ok: true, json: async () => ({ on: true, todos: { ok: true, agent: "okrbot", items: [item] }}) } : { ok: true, json: async () => ({ ok: true, sent: true }) }),
    say: (text, meta) => (said.push({ text, meta }), true),
    now: () => Date.parse("2026-12-09T13:11:31-07:00"),
    setTimer: () => 0,
    clearTimer: () => {},
    mode: () => "both",
  });
  await r.startOne("todos", { id: item.id }, { onDone: () => {} });
  for (let i = 0; i < 4; i++) await new Promise((res) => setTimeout(res, 0));
  const line = said.find((s) => s.text === Q14);
  assert.ok(line, "the question line is said");
  assert.deepEqual(line.meta.listround.loop, { id: "L-14", ref: pb.ref, title: T14, note: N14 });
  // The round switched off 10 s later (the incident): the stop ends; the page's shown note then applies
  // (contextFor: shown 14 s before his message, nothing after it).
  r.leave("off");
  assert.deepEqual(contextFor({ at: 0, replyAfter: false, hisAfter: false }, 14000), { how: "shown", agoMs: 14000 });
  const shown = loopNote({ id: "L-14", line: Q14, name: "Casey", how: "shown", agoMs: 14000, title: T14, last: N14, asked: isQuestionBack(WORDS) });
  assert.equal(shown, `${NOTE_PREFIX}the app had shown Casey your loop L-14 question just before this message: "${Q14}". Its title: "${T14}". Its latest note: "${N14}". ${ASKED_BACK})`);
});

test("app.js wires it: the list line is kept per session (presented.js) and presentedNote reads it with the question-back rule", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const fn = src.split("function presentedNote(")[1].split("\nfunction ")[0];
  assert.ok(fn.includes("presented().get(sid)") && fn.includes("loopQ().current(sid)"), "a fleet loop's list line and a Lightning loop question both count");
  assert.ok(fn.includes("loopIsQuestionBack(text)") && fn.includes("title: info.title"), "with title, note and the question-back rule");
  assert.ok(src.includes("presentedNote(id, bubble, text)"), "sendText passes his words");
  const say = src.split("function listRound() {")[1].split("\nfunction ")[0];
  assert.ok(say.includes("presentedFromListLine(meta, text") && say.includes("presentedShow(state.activeId, it, shown.lineEl)"), "the list round say hook records the loop's line (presented.js fromListLine)");
  const art = src.split("function agentRoundText(")[1].split("\nfunction ")[0];
  assert.ok(art.includes("if (!asked && ") && art.includes("asked }"), "a round for one agent: a question back is not recorded");
});
