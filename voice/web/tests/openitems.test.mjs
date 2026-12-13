// openitems.test.mjs: THE one list of what is still open for him (rapidfire.js openItems), from
// which both the notices at the top ("X has something") and the Lightning round queue (and the
// bolt's count) are read (Casey, Dec 5, 11:10 PM: [the owner's words, omitted]
// ).
//   node web/tests/openitems.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { openItems, questions, openRun } from "../rapidfire.js";

const NOW = 1_800_000_000_000;
const MIN = 60000;
const rcpt = (turn, texts, minsAgo, extra = {}) => ({ turn_id: turn, texts, sentences: texts.filter(Boolean).length, heard: 0, seen: null, ended: true, t0: (NOW - minsAgo * MIN) / 1000, ...extra });
const NEWS = ["The board is routed.", "Both layers are uploaded.", "The quote stands at sixty five dollars a board."];
const ASK = ["The board is routed.", "Should I order it?"];
const open = (receipts, extra = {}) => openItems({ now: NOW, receipts, ...extra });
const kinds = (list) => list.map((c) => [c.sid, c.needs ? "needs" : "news"]);

test("a question and news: two open items, needs first; the queue is the same list, news last (Dec 6, 12:10 AM)", () => {
  const args = { now: NOW, receipts: { A: [rcpt("a1", NEWS, 30)], B: [rcpt("b1", ASK, 10)] } };
  assert.deepEqual(kinds(openItems(args)), [["B", "needs"], ["A", "news"]]);
  assert.deepEqual(questions(args).map((c) => c.sid), openItems(args).map((c) => c.sid));
});

test("answered elsewhere closes it: a message of his after the reply, from any client", () => {
  const receipts = { B: [rcpt("b1", ASK, 10)] };
  assert.equal(open(receipts, { rows: [{ session_id: "B", last_user_active: NOW - 5 * MIN }] }).length, 0, "the roster: the Mac app, a terminal, Remote Control, bluemac");
  assert.equal(open(receipts, { sentAt: () => NOW - 5 * MIN }).length, 0, "this device");
  const term = { B: [rcpt("b1", ASK, 10), rcpt("ext-1", ["Done as you said."], 5, { origin: "him" })] };
  assert.equal(open(term).length, 0, "a turn he typed at the terminal");
  assert.equal(open(receipts, { rows: [{ session_id: "B", last_user_active: NOW - 20 * MIN }] }).length, 1, "a message from before the reply does not");
});

test("an [ack] from the agent closes its earlier question (no notice, not in the queue)", () => {
  const receipts = { B: [rcpt("b1", ASK, 10), rcpt("b2", ["Got it, I will wait."], 5)] };
  assert.deepEqual(open(receipts), []);
  const declared = { B: [rcpt("b1", ASK, 10), rcpt("b2", NEWS, 5, { declared: "ack" })] };
  assert.deepEqual(open(declared), [], "a declared [ack], however long");
});

test("superseded: a newer reply speaks for the session (the notice shows the newer one)", () => {
  const receipts = { V: [rcpt("v1", ASK, 30), rcpt("v2", NEWS, 5)] };
  const [c] = open(receipts);
  assert.equal(c.needs, false, "the newer news replaces the older question");
  assert.equal(c.turn, "v2");
  assert.equal(c.texts[0], "The board is routed.");
  assert.equal(c.n, 2, "two replies wait in the open run");
  // The newer reply heard to the end: the whole session is closed, the older question with it.
  assert.deepEqual(open({ V: [rcpt("v1", ASK, 30), rcpt("v2", NEWS, 5, { heard: 3 })] }), []);
});

test("news heard, seen or read closes it; half heard is the read rule", () => {
  assert.equal(open({ A: [rcpt("a1", NEWS, 5)] }).length, 1);
  assert.equal(open({ A: [rcpt("a1", NEWS, 5, { heard: 3 })] }).length, 0, "heard to the end");
  assert.equal(open({ A: [rcpt("a1", NEWS, 5, { heard: 2 })] }).length, 0, "half or more heard");
  assert.equal(open({ A: [rcpt("a1", NEWS, 5, { heard: 1 })] }).length, 1, "a third heard: still news");
  assert.equal(open({ A: [rcpt("a1", NEWS, 5, { seen: true })] }).length, 0, "seen on a screen");
  assert.equal(open({ A: [rcpt("a1", NEWS, 5)] }, { read: () => true }).length, 0, "read on this device");
});

test("quiet never appears: [quiet], folded, a quiet routine row, a confirm-only turn, the app's own lines", () => {
  assert.deepEqual(open({ A: [rcpt("q", NEWS, 5, { quiet: true })] }), []);
  assert.deepEqual(open({ A: [rcpt("q", NEWS, 5)] }, { quietRow: () => true }), []);
  assert.deepEqual(open({ A: [rcpt("q", ASK, 5)] }, { quiet: (t) => t === "q" }), []);
  assert.deepEqual(open({ A: [rcpt("say-1", ASK, 5), rcpt("handoff-1", NEWS, 4)] }), []);
  assert.deepEqual(open({}, { held: { A: [{ text: "x", meta: { turn_id: "h1", index: 0, at: NOW - MIN }, heard: false }] }, quiet: (t) => t === "h1" }), []);
});

test("held replies (the page's own, before the receipts know them) follow the same rules", () => {
  const held = (turn, texts, at, heard = false) => texts.map((text, index) => ({ text, meta: { turn_id: turn, index, at }, heard }));
  assert.deepEqual(kinds(open({}, { held: { A: held("h1", NEWS, NOW - MIN) } })), [["A", "news"]]);
  assert.deepEqual(open({}, { held: { A: held("h1", ["Got it."], NOW - MIN) } }), [], "an acknowledgement: no notice");
  assert.deepEqual(open({}, { held: { A: held("h1", NEWS, NOW - MIN, true) } }), [], "held as heard: no notice");
  assert.deepEqual(open({}, { held: { A: held("h1", NEWS, NOW - 10 * MIN) }, rows: [{ session_id: "A", last_user_active: NOW - 5 * MIN }] }), [], "answered from the Mac after it");
  // The receipts know that turn: they decide (here it was seen on the Mac).
  assert.deepEqual(open({ A: [rcpt("h1", NEWS, 1, { seen: true })] }, { held: { A: held("h1", NEWS, NOW - MIN) } }), []);
});

test("never the session on screen, one he cannot open (a session gone from the roster), or a question he answered this round", () => {
  const receipts = { A: [rcpt("a", ASK, 5)], B: [rcpt("b", ASK, 5)], C: [rcpt("c", ASK, 5)] };
  assert.deepEqual(open(receipts, { activeId: "A", canGo: (sid) => sid !== "B", done: new Set(["reply:C:c"]) }), []);
});

test("a verdict or an ask needs him; the notice line is the reply when there is one, else its own words", () => {
  const rows = [{ session_id: "G", state: "blocked", need: "pick a coaching day", status_at: (NOW - MIN) / 1000 }];
  const [g] = openItems({ now: NOW, rows });
  assert.equal(g.needs, true);
  assert.equal(g.text, "pick a coaching day");
  const [a] = openItems({ now: NOW, attention: [{ id: "x1", sid: "K", headline: "Approve the post?" }] });
  assert.equal(a.needs, true);
  assert.equal(a.kind, "ask");
});

test("the open run: the newest open reply and the open ones just before it", () => {
  const q = () => false;
  assert.equal(openRun([rcpt("1", NEWS, 30), rcpt("2", NEWS, 20), rcpt("3", ASK, 10)], q, { now: NOW }), 3);
  assert.equal(openRun([rcpt("1", NEWS, 30), rcpt("2", NEWS, 20, { seen: true }), rcpt("3", ASK, 10)], q, { now: NOW }), 1, "a seen reply ends the run");
  assert.equal(openRun([rcpt("1", NEWS, 30), rcpt("2", ["Noted."], 20), rcpt("3", ASK, 10)], q, { now: NOW }), 1, "an acknowledgement ends it");
  assert.equal(openRun([rcpt("1", NEWS, 30), rcpt("3", ASK, 10)], q, { now: NOW, answeredAt: NOW - 20 * MIN }), 1, "his message ends it");
  assert.equal(openRun([rcpt("1", NEWS, 30, { heard: 3 })], q, { now: NOW }), 0);
});

test("Dec 5, 11:09 PM: FitBot's notice was stale, Sketch2CNC's is one news notice, and nothing counts as needing him", () => {
  // From the bridge's receipts that night (texts shortened). FitBot: its newest reply for him
  // (9:41 PM) was heard to the end when Lightning round brought him there at 9:58 PM; the 10:00 PM
  // turn is quiet. The page still showed [the owner's words, omitted]
  // (an 8:59 PM reply he had answered at 9:03 PM).
  const T = (h, m) => new Date(2026, 11, 5, h, m).getTime() / 1000;
  const now = new Date(2026, 11, 5, 23, 9).getTime();
  const health = [
    { turn_id: "bde94a50cc1f", texts: ["I logged Friday morning as 7, 3, 8, and congrats on the video taking off.", "Energy at 3 fits.", "4 check-ins open."], sentences: 3, heard: 0, seen: null, ended: true, t0: T(20, 59) },
    { turn_id: "44f1842c9803", texts: ["I've started a sub-agent on the bookkeeper site.", "Privacy: password.", "Nobody sees it.", "What's on it?"], sentences: 8, heard: 1, seen: null, ended: true, t0: T(21, 32) },
    { turn_id: "ext-9d7a443f37", texts: ["The bookkeeper site is built but not live yet.", "I sent Zest Stuff the request.", "It is a password page."], sentences: 10, heard: 10, seen: null, ended: true, t0: T(21, 41), origin: "result" },
    { turn_id: "ext-9b5250775a", texts: [], sentences: 0, heard: 0, quiet: true, ended: true, t0: T(22, 0), origin: "agent" },
  ];
  // Sketch2CNC: a needs reply answered at 10:29 PM, then an [ack] (shown as "2 replies" with a 4:26 PM first line), then [news] at 10:48 PM.
  const sketch = [
    { turn_id: "061b7593206d", texts: ["I didn't catch which option.", "Did you mean C or D?"], sentences: 2, heard: 1, seen: true, ended: true, t0: T(22, 29), declared: "needs" },
    { turn_id: "cb72d82c93b1", texts: ["Got it: the Flower keeps the circle.", "Nothing changes."], sentences: 2, heard: 0, seen: true, ended: true, t0: T(22, 29) + 4, declared: "ack" },
    { turn_id: "ext-dba7a4b323", texts: ["FABCO is now building the Y sixteen card order.", "Nora took my reply as approval.", "Both parts will be mounted."], sentences: 8, heard: 0, seen: null, ended: true, t0: T(22, 48), origin: "agent", declared: "news" },
  ];
  const rows = [
    { session_id: "health", last_user_active: new Date(2026, 11, 5, 21, 32, 2).getTime() },
    { session_id: "sketch", last_user_active: new Date(2026, 11, 5, 22, 29, 46).getTime() },
  ];
  const items = openItems({ now, rows, receipts: { health, sketch } });
  assert.deepEqual(kinds(items), [["sketch", "news"]]);
  assert.equal(items[0].texts[0], "FABCO is now building the Y sixteen card order.");
  assert.equal(items[0].n, 1, "one reply, not 2 (the [ack] is not one)");
  assert.deepEqual(questions({ now, rows, receipts: { health, sketch } }).filter((c) => c.needs), [], "nothing needs him: the count is 0");
});

test("the notices are ordered by priority: a prompt, then asks and verdicts, then replies that need him (oldest first), then news (newest first)", () => {
  // Casey, Dec 5, 11:50 PM: [the owner's words, omitted]
  // 
  const items = openItems({
    now: NOW,
    rows: [
      { session_id: "P", state: "needs_attention", need: "Allow the edit?", need_at: (NOW - 2 * MIN) / 1000 },
      { session_id: "V", state: "blocked", need: "pick a day", status_at: (NOW - 50 * MIN) / 1000 },
    ],
    attention: [{ id: "k1", sid: "K", headline: "Approve the post?" }],
    receipts: {
      R1: [rcpt("r1", ASK, 40)],
      R2: [rcpt("r2", ASK, 90)],
      N1: [rcpt("n1", NEWS, 100)],
      N2: [rcpt("n2", NEWS, 3)],
    },
  });
  assert.deepEqual(items.map((c) => c.sid), ["P", "V", "K", "R2", "R1", "N2", "N1"]);
});

test("a question in a turn he started from the Mac reaches the queue and the notices after the wait, unless shown, heard or answered", () => {
  // OperatorLab, Dec 5, 10:37 PM: [the owner's words, omitted] in a turn he started on the Mac.
  const mac = (minsAgo, extra = {}) => ({ turn_id: "ext-op1", origin: "him", texts: ["The fix is ready.", "Which agent should I pass it to?"], sentences: 2, heard: 0, seen: null, ended: true, t0: (NOW - (minsAgo + 1) * MIN) / 1000, ts: (NOW - minsAgo * MIN) / 1000, ...extra });
  const rows = [{ session_id: "op", last_user_active: NOW - (5 + 1) * MIN }];
  const q = (r) => questions({ now: NOW, rows, receipts: { op: [rcpt("o0", ASK, 30), r] } });
  const got = q(mac(5));
  assert.deepEqual(got.map((c) => [c.sid, c.needs, c.turn, c.n]), [["op", true, "ext-op1", 1]], "after the wait: it needs him (the earlier question was answered by his Mac turn)");
  assert.deepEqual(q(mac(0.5)), [], "within the wait: still taken as being read on the Mac");
  assert.deepEqual(q(mac(2)), [], "two minutes: still within the three-minute wait (Dec 6)");
  assert.deepEqual(q(mac(5, { seen: true })), [], "shown on a screen");
  assert.deepEqual(q(mac(5, { heard: 2 })), [], "heard");
  assert.deepEqual(questions({ now: NOW, rows: [{ session_id: "op", last_user_active: NOW - 2 * MIN }], receipts: { op: [mac(5)] } }), [], "answered after it");
});
