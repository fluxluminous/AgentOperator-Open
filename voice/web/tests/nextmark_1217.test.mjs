// nextmark_1217.test.mjs: his next marks the agent read (V-176, Dec 17), every press, also when next
// cannot move him; only something new brings the agent back; the mark survives a reload.
//   node --test voice/web/tests/nextmark_1217.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { markAdd, markDrop, markView, markedOut, MARK_MAX_AGE_MS, skipStays, skippedLast, quietLanded } from "../nextmark.js";
import { lineOf } from "../nextline.js";
import { openItems } from "../rapidfire.js";

const T = 1_800_000_000_000;
const FLEX = "a11898e4-0000-4000-8000-3a39e9acb80f";
const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");

// The live case of Dec 17, 7:50 PM: ZESTFX with one old ask open in the fleet's ledger and a reply
// already heard as an owed answer (here: a kept reply), nobody else waiting.
const rows = [{ session_id: FLEX, name: "ZESTFX", state: "working", ledger_ask: { id: "ask-flex-1", at: T / 1000 - 600, text: "want to do a 15 minute hand trial tonight?" } }];
const kept = (turns) => ({ [FLEX]: turns.map((t, i) => ({ turn: t, at: T - 60_000 + i, texts: ["Want to do a hand trial tonight, stepping the tablet map?"] })) });
const pool = (marks, k = kept(["t1"])) => openItems({ rows, kept: k, activeId: "", now: T, marked: marks ? markView(marks) : null });

test("before: ZESTFX is in the pool (the ledger ask and its reply)", () => {
  const got = pool(null);
  assert.equal(got.length, 1);
  assert.equal(got[0].sid, FLEX);
});

test("next with nobody else waiting marks the agent read: it is not offered again", () => {
  const keys = pool(null).flatMap((c) => c.keys || [c.key]);
  assert.ok(keys.includes("ask:ask-flex-1"));
  const marks = markAdd([], FLEX, keys, T);
  // Its open ask stays in his list (pill, row, count), flagged skipped: only the automatic return is held.
  const got = pool(marks);
  assert.equal(got.length, 1);
  assert.equal(got[0].skipped, true);
  assert.deepEqual(got[0].kinds, ["ask"], "the heard reply is out; the ask stays");
});

test("a later new reply from it brings it back; an old ask or the same reply does not", () => {
  const marks = markAdd([], FLEX, pool(null).flatMap((c) => c.keys || [c.key]), T);
  assert.equal(pool(marks, kept(["t1"]))[0].skipped, true);
  const back = pool(marks, kept(["t1", "t2"]));
  assert.equal(back.length, 1);
  assert.equal(back[0].skipped, undefined, "a new reply: a stop again");
  assert.equal(back[0].sid, FLEX);
  assert.ok((back[0].keys || [back[0].key]).includes(`reply:${FLEX}:t2`));
});

test("a new ask from it brings it back", () => {
  const marks = markAdd([], FLEX, pool(null).flatMap((c) => c.keys || [c.key]), T);
  const r2 = [{ ...rows[0], ledger_ask: { id: "ask-flex-2", at: T / 1000 + 60, text: "new question" } }];
  const got = openItems({ rows: r2, kept: kept(["t1"]), activeId: "", now: T, marked: markView(marks) });
  assert.equal(got.length, 1);
  assert.equal(got[0].skipped, undefined);
});

test("a mark made by next survives a reload (stored as JSON in localStorage, read back)", () => {
  const marks = markAdd([], FLEX, pool(null).flatMap((c) => c.keys || [c.key]), T);
  const reloaded = JSON.parse(JSON.stringify(marks));
  assert.deepEqual(pool(reloaded).map((c) => [c.kinds, c.skipped]), [[["ask"], true]], "the same skip after a reload");
});

test("a verdict re-worded from before the mark stays out; one after it is new", () => {
  const v = markView(markAdd([], FLEX, [], T));
  assert.equal(markedOut({ sid: FLEX, kind: "verdict", key: "verdict:x", at: T / 1000 - 5 }, v), true);
  assert.equal(markedOut({ sid: FLEX, kind: "verdict", key: "verdict:x", at: T + 5000 }, v), false);
  assert.equal(markedOut({ sid: "other", kind: "verdict", key: "verdict:x", at: 1 }, v), false);
});

test("marks age out, repeat marks keep one entry per key, and a bounced send lifts them", () => {
  let m = markAdd([], FLEX, ["a", "b"], T);
  m = markAdd(m, FLEX, ["a", "c"], T + 1000);
  assert.deepEqual(m.filter((x) => x.key).map((x) => x.key), ["a", "b", "c"]);
  assert.equal(m.filter((x) => !x.key).length, 1);
  assert.deepEqual(markAdd(m, "x", [], T + MARK_MAX_AGE_MS + 5000).filter((x) => x.sid === FLEX), []);
  assert.deepEqual(markDrop(m, FLEX), []);
});

test("wiring: every next press marks the agent read before anything else, also when it cannot move", () => {
  assert.match(app, /on\("\.tp-agent"[^\n]*nextMarkRead\("screen"\)[^\n]*nextMarkRead\("screen", nextNoMoveWhy\(\)\)/);
  assert.match(app, /nextMarkRead\("one-next", to \? "moved" : nextNoMoveWhy\(\)\);[^\n]*\n\s*if \(!to\) return/);
  assert.match(app, /if \(blocked\) return \(nextMarkRead\("next-urgent", blocked\)/);
  assert.match(app, /nextMarkRead\("next-urgent", c \?/);
  assert.match(app, /if \(dir === "next"\) nextMarkRead\("button-step"/);
  assert.match(app, /nextMarkRead\("button-presses", rapidSkipTarget\(\) \? "moved" : nextNoMoveWhy\(\)\);[^\n]*\n\s*if \(rapidSkipTarget\(\)\) return \(rapidSkip\(null, "button"\), true\);/);
  assert.match(app, /clog\("next-marked-read", \{ sid: sid\.slice\(0, 8\), how, why/);
  assert.match(app, /prefs\.set\("nextMarks", list\)/);
  assert.match(app, /marked: nextMarkView\(\)/);
  assert.match(app, /done: new Set\(\), marked: null \}/); // rapidKeysOf: every key, marked or not
});

// The Bright Beacon (Dec 17, 7:55 to 8:10 PM): after each of his sends the round carried him back for its
// old ledger ask and replayed a [quiet] reply he had heard at 8:00 PM.
import { offeredOnce, onceAdd, allHeard } from "../nextmark.js";
import { quietReply } from "../arrival.js";
const RING = "7b620107-0000-4000-8000-0239540b4f65";

test("an ask the round already took him to is no stop of its own; a reply after it is", () => {
  const seen = new Set(onceAdd([], ["ask:A-749"], T).map((m) => m.key));
  assert.equal(offeredOnce({ sid: RING, kind: "ask", kinds: ["ask"], key: "ask:A-749" }, seen), true);
  assert.equal(offeredOnce({ sid: RING, kind: "ask", kinds: ["ask", "reply"], keys: ["ask:A-749", `reply:${RING}:t9`] }, seen), false);
  assert.equal(offeredOnce({ sid: RING, kind: "ask", kinds: ["ask"], key: "ask:A-750" }, seen), false);
  assert.equal(offeredOnce({ sid: RING, kind: "prompt", key: "prompt:x" }, new Set(["prompt:x"])), false);
});

test("wiring: the round never carries him to an ask offered once (reach, once), his next still can", () => {
  assert.match(app, /rapidPresents\(c\)\.ok && !askOnceOnly\(c\)/);
  assert.match(app, /c\.reach && \(askOnceOnly\(c\) \|\| c\.skipped \|\| c\.heard\) \? \{ \.\.\.c, once: true \}/);
  assert.match(app, /c\.reach && \(c\.once \|\| !\(inFlow\(\) && lineReachMoves/);
  assert.match(app, /!c\.reach \|\| \(!c\.once && lineReachMoves/);
  assert.match(app, /if \(by === "rapid" && id && leaving\) state\.moveBackAsks = \{ sid: id, keys: askOnceAdd\(id\) \|\| \[\] \}/);
  assert.match(app, /prefs\.set\("askOffered", askOnce\.list\)/);
});

test("a reply heard to the end is not played again on arrival; one unknown is", () => {
  const heard = new Set(["ext-df70937836"]);
  assert.equal(allHeard(["ext-df70937836"], (t) => heard.has(t)), true);
  assert.equal(allHeard(["ext-df70937836", "ext-new"], (t) => heard.has(t)), false);
  assert.equal(allHeard([null], () => true), false);
  assert.equal(allHeard([], () => true), false);
  assert.match(app, /if \(land\?\.group\?\.length && ownWordsHeardBefore\(sid, land\.group, c, la\)\) return "none";/);
  assert.match(app, /prefs\.set\("roundHeard", \[\.\.\.h\]\)/);
});

test("a [quiet] reply is never unheard on arrival and never played", () => {
  assert.equal(quietReply({ text: "[quiet] BeaconFirmware reports that no beacon firmware exists yet." }), true);
  assert.equal(quietReply({ kind: "quiet", text: "x" }), true);
  assert.equal(quietReply({ text: "Should The Bright Beacon Firmware session lead?" }), false);
  assert.match(app, /round-own-words-quiet/);
});

// Correction (Dec 17, follow-up): a blocked agent next passed stays visible, red, counted and reachable.
const BLK = "b10cced0-0000-4000-8000-000000000001";
const OTHER = "0be4e700-0000-4000-8000-000000000002";
test("a prompt next passed stays in the pool, red (kind prompt), flagged skipped; a new prompt clears the flag", () => {
  const r = [{ session_id: BLK, name: "Blocked", state: "needs_attention", need_at: 1797563000, need: "Allow Bash?" }];
  const before = openItems({ rows: r, now: T });
  assert.equal(before.length, 1);
  const marks = markAdd([], BLK, before.flatMap((c) => c.keys), T);
  const got = openItems({ rows: r, now: T, marked: markView(marks) });
  assert.equal(got.length, 1, "still visible");
  assert.deepEqual(got[0].kinds, ["prompt"], "still red");
  assert.equal(got[0].needs, true, "still counted as needing him");
  assert.equal(got[0].skipped, true);
  const fresh = openItems({ rows: [{ ...r[0], need_at: 1797563999 }], now: T, marked: markView(marks) });
  assert.equal(fresh[0].skipped, undefined);
  assert.ok(skipStays({ kind: "prompt" }) && skipStays({ kind: "block" }) && skipStays({ kind: "ask" }) && !skipStays({ kind: "reply" }) && !skipStays({ kind: "verdict" }));
});
test("next's line: a skipped red keeps no front place (once) and is offered only when nothing else is left", () => {
  const red = { sid: BLK, kind: "prompt", kinds: ["prompt"], skipped: true, reach: true, once: true };
  const other = { sid: OTHER, kind: "reply", kinds: ["reply"] };
  assert.deepEqual(lineOf([other, red]).map((c) => c.sid), [OTHER, BLK], "not lifted to the front");
  assert.deepEqual(skippedLast([other, red]).map((c) => c.sid), [OTHER], "no repeat in the same pass");
  assert.deepEqual(skippedLast([red]).map((c) => c.sid), [BLK], "reachable once nothing else is left");
  assert.deepEqual(skippedLast([{ sid: "me" }, red], "me").map((c) => c.sid), ["me", BLK], "the agent he is on does not count");
});
test("wiring: skipped items are no stop, reach once, counted, and the red pill stays on top", () => {
  assert.match(app, /!askOnceOnly\(c\) && !c\.skipped/);
  assert.match(app, /c\.reach && \(askOnceOnly\(c\) \|\| c\.skipped( \|\| c\.heard)?\)/);
  assert.match(app, /\(\(!lineMode \|\| c\.skipped\) && pillBlocked\(c\)\)/);
  assert.match(app, /wrap\.dataset\.skipped = "1"/);
});
test("a [quiet] reply loaded from history (tag stripped) is known by its receipt row and never played on arrival", () => {
  assert.equal(quietLanded({ turn: "t", text: "I've taken over the question (ask A-749).", row: { quiet: true } }), true);
  assert.equal(quietLanded({ turn: "t", text: "[quiet] I've taken over" }), true);
  assert.equal(quietLanded({ turn: "t", text: "x", isQuiet: (t) => t === "t" }), true);
  assert.equal(quietLanded({ turn: "t", text: "[news] I'm The Bright Beacon now.", row: { declared: "news" } }), false);
  assert.match(app, /ownWordsQuiet\(\{ turn: el\?\.dataset\?\.turnId/);
});
