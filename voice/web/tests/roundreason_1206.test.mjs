// roundreason_1206.test.mjs: the Lightning round never brings him to an agent for a reply that a
// guard will refuse (Casey, Dec 6, 2026, 6:04 PM)
//
// Fixtures from the audit (.agent/handoff/summary-overhaul-design-2026-12-06.md, groups G1 and G2),
// ids and times from the phone's client.log, no message text:
//  A3  5:29:38 PM OperatorLab 56e90419, round: reason 6f916e88d372 (an owed answer from about
//      3:29 PM, 1 of 19 sentences heard) and five older owed answers; a newer reply (ext-e7326ca6ec,
//      3:58 PM) was already spoken there, so the forward gate refused every clip: name, then nothing.
//  A19 5:39:49 PM OperatorLab, notice chip: the same reply, after ext-938891d7c5 (5:38:26 PM) was
//      spoken: 80 sentences refused by the forward gate.
//  A20 5:43:50 PM 1b1dad0f, round: reason 54a7cfd0ce47 already heard to its end on the phone, every
//      clip refused by the restart guard: name, then nothing, moved on after 6.4 s.
//  A21 5:43:58 PM 09da4c22, round: reason c93d58d88f94 heard in A18 (5:39:43 PM): name, 6.2 s of
//      silence.
// Every test fails on the code before the fix: roundreason.js did not exist, newsHeard counted a
// stop heard with no clip sounded, and the round's list and arrival never asked the guards.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { refusedBy, stopPresents, rowHeardAll, REPLY_KINDS } from "../roundreason.js";
import { newsHeard, NEWS_PAUSE_MS } from "../rapidfire.js";
import { restartBlock } from "../restartguard.js";
import { backwardBlock } from "../forwardgate.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const app = readFileSync(join(root, "app.js"), "utf8");

const T_329 = 1796596140000; // 3:29 PM MST: 6f916e88d372 began
const T_358 = 1796597905000; // 3:58:25 PM: ext-e7326ca6ec, spoken at OperatorLab
const T_538 = 1796603906000; // 5:38:26 PM: ext-938891d7c5, spoken in A15
const sents = (n) => Array.from({ length: n }, (_, i) => `s${i}.`);
const spokenSet = (pairs) => (t, i) => pairs.has(`${t}:${i}`);
const allSpoken = (turn, n) => new Set(Array.from({ length: n }, (_, i) => `${turn}:${i}`));

test("A3: the owed answer older than a reply already spoken there is refused by the forward gate, never a reason", () => {
  const mark = { turn: "ext-e7326ca6ec", at: T_358 };
  const reason = { turn: "6f916e88d372", at: T_329, texts: sents(19) };
  // what the gate itself does at play time (the same judgment)
  assert.ok(backwardBlock({ turn_id: reason.turn, at: reason.at, index: 1 }, mark));
  assert.equal(refusedBy(reason, { mark, spoken: spokenSet(new Set(["6f916e88d372:0"])) }), "forward-gate");
  const older = [1, 2, 3, 4, 5].map((k) => ({ turn: `owed-${k}`, at: T_329 - k * 600000, texts: sents(6) }));
  const got = stopPresents({ kind: "answer", sid: "56e90419", turn: reason.turn }, [reason, ...older], { mark });
  assert.equal(got.ok, false, "a stop with nothing that would play is not a stop");
  assert.deepEqual(got.refused, { "forward-gate": 6 });
});

test("A19: the tapped notice for the same reply after A15 is refused the same way", () => {
  const mark = { turn: "ext-938891d7c5", at: T_538 };
  assert.equal(refusedBy({ turn: "6f916e88d372", at: T_329, texts: sents(19) }, { mark }), "forward-gate");
});

test("A20: a reply already heard to its end here is never the reason (restart guard)", () => {
  const texts = sents(5);
  const spoken = spokenSet(allSpoken("54a7cfd0ce47", 5));
  // what the guard itself does at speak time
  assert.equal(restartBlock({ turn_id: "54a7cfd0ce47", index: 0, fromStart: true }, { spoken, texts }), "heard-to-end");
  assert.equal(refusedBy({ turn: "54a7cfd0ce47", texts }, { spoken }), "heard-to-end");
  assert.equal(stopPresents({ kind: "reply", turn: "54a7cfd0ce47" }, [{ turn: "54a7cfd0ce47", texts }], { spoken }).ok, false);
});

test("A21: heard in A18 (on the bridge's receipt, heard to its end): not a stop", () => {
  const row = { turn_id: "c93d58d88f94", sentences: 3, heard: 3, texts: sents(3) };
  assert.equal(rowHeardAll(row), true);
  assert.equal(rowHeardAll({ sentences: ["a.", "", "b."], heard: [0, 2] }), true, "the raw row form");
  assert.equal(rowHeardAll({ sentences: 3, heard: 2 }), false, "partly heard still plays");
  assert.equal(refusedBy({ turn: "c93d58d88f94", texts: row.texts }, { heardAll: rowHeardAll(row) }), "heard-to-end");
  assert.equal(stopPresents({ kind: "unseen", turn: "c93d58d88f94" }, [{ turn: "c93d58d88f94", texts: row.texts, heardAll: true }]).ok, false);
});

test("a stop stays when one of its replies would play, and stops with their own words always stay", () => {
  const mark = { turn: "ext-e7326ca6ec", at: T_358 };
  const got = stopPresents({ kind: "answer", turn: "6f916e88d372" }, [{ turn: "6f916e88d372", at: T_329, texts: sents(19) }, { turn: "ext-new", at: T_538, texts: sents(2) }], { mark });
  assert.equal(got.ok, true);
  assert.deepEqual(got.playable, ["ext-new"]);
  for (const kind of ["prompt", "loop", "ask", "block", "failed", "verdict"]) {
    assert.ok(!REPLY_KINDS.has(kind));
    assert.equal(stopPresents({ kind }, []).ok, true, kind);
  }
  assert.equal(refusedBy({ turn: "x", texts: ["", ""] }), "no-text");
  assert.equal(refusedBy({ turn: "x", texts: sents(2) }, { spoken: spokenSet(new Set(["x:0"])) }), null, "partly said here: still plays");
});

test("nothing counts as heard when no clip of the stop sounded (A3: rapid-news-heard after 6.2 s of silence)", () => {
  const now = 1796603378000 + 6200;
  const lastEnd = now - NEWS_PAUSE_MS - 1; // the name's own end
  assert.equal(newsHeard({ kind: "unseen", said: true, playing: false, lastEnd, since: lastEnd - 10, now, sounded: false }), false);
  assert.equal(newsHeard({ kind: "unseen", said: true, playing: false, lastEnd, since: lastEnd - 10, now, sounded: true }), true);
});

test("the app asks the guards: the round's list, the arrival before it lands, kept answers, and logs arrival-silent", () => {
  const q = app.slice(app.indexOf("function rapidQueue("), app.indexOf("function rapidNoOperator("));
  assert.match(q, /filter\(\(c\) => (!c\.heard && )?rapidPresents\(c\)\.ok( && !askOnceOnly\(c\))?( && !c\.skipped)?\)/, "the list (and the bolt's count) drops a stop with nothing that would play");
  const say = app.slice(app.indexOf("async function rapidSayQuestion("), app.indexOf("function sayKeptFirst("));
  const refuse = say.indexOf("rapidRefused(sid, turn");
  assert.ok(refuse > 0 && refuse < say.indexOf("landOnReply(sid, { turn, text, at }"), "refused before the view lands on it");
  const keptFn = app.slice(app.indexOf("function sayKeptFirst("), app.indexOf("function rapidSupersede("));
  assert.match(keptFn, /rapidRefused\(sid, e\.turn/);
  assert.match(app, /clog\("arrival-silent"/);
  assert.match(app, /sounded: Boolean\(v\.soundedAt\)/, "newsHeard gets whether a clip sounded");
});
