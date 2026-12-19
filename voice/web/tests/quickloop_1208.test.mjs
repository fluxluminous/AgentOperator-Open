// quickloop_1208.test.mjs: GTD pass 3 (Dec 8, 2026). His answer at the stop of a `Shape: quick` loop
// settles it: the agent-only app note ends with the same fixed sentence the fleet adds to his ledger
// answer of a quick ask (fleet/asks.py QUICK_DONE). His own bubble still shows only his words
// (receipts.js stripBridgeNote, APP_NOTE_RE; H-040). Spec item 7, approved Dec 8, about 12:10 AM:
// "Yes, go ahead and build it all, please."
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { answerText, armFor, loopEntries, loopNote, NOTE_PREFIX, QUICK_DONE } from "../loopround.js";
import { createLoopFeed } from "../loopfeed.js";
import { stripBridgeNote } from "../receipts.js";

const here = dirname(fileURLToPath(import.meta.url));
const Q = "Should I send both unpaid clients a reminder today?";

test("the closing sentence is the fleet's own QUICK_DONE, word for word", () => {
  const py = readFileSync(join(here, "..", "..", "..", "fleet", "asks.py"), "utf8");
  const m = py.match(/QUICK_DONE = \("([^"]*)"\s*\n\s*"([^"]*)"\)/);
  assert.ok(m, "asks.py QUICK_DONE found");
  assert.equal(QUICK_DONE, m[1] + m[2]);
});

test("a quick loop answered at its stop: the note ends with the closing line; other loops unchanged", () => {
  const quick = loopNote({ id: "L-3", line: Q, quick: true, name: "Casey" });
  assert.equal(quick, `${NOTE_PREFIX}Casey said this at your loop L-3 stop, right after the app asked him its question: "${Q}". ${QUICK_DONE})`);
  assert.equal(loopNote({ id: "L-3", line: Q, name: "Casey" }), `${NOTE_PREFIX}Casey said this at your loop L-3 stop, right after the app asked him its question: "${Q}")`);
  // a reply of the agent's came between: he may be answering that, so no closing line
  assert.ok(!loopNote({ id: "L-3", line: Q, how: "reply", quick: true }).includes(QUICK_DONE));
  assert.ok(!loopNote({ id: "L-3", line: Q, how: "shown", agoMs: 1000, quick: true }).includes(QUICK_DONE));
});

test("his bubble shows only his words, with the closing line in the note", () => {
  const sent = answerText("Yes, send both.", "L-3", loopNote({ id: "L-3", line: Q, quick: true }));
  assert.ok(sent.endsWith(`${QUICK_DONE})`));
  assert.equal(stripBridgeNote(sent), "[loop L-3] Yes, send both.");
  assert.equal(stripBridgeNote(sent.replace("\n", " ")), "[loop L-3] Yes, send both."); // typed onto one line
});

test("the round carries the shape from the feed item to the arm and the message", () => {
  const it = { ref: "CoinBot@redmac/L-3", id: "L-3", agent: "CoinBot", machine: "redmac", sid: "p", line: Q, source: "question", due: "", since: "2026-12-07", sig: "s1", shape: "quick" };
  const { entries } = loopEntries([it, { ...it, ref: "B@redmac/L-1", id: "L-1", agent: "B", sid: "b", shape: "conversation" }]);
  const qe = entries.find((e) => e.loop.id === "L-3");
  const ce = entries.find((e) => e.loop.id === "L-1");
  assert.equal(qe.loop.shape, "quick");
  assert.equal(ce.loop.shape, undefined);
  assert.equal(armFor(qe, { sid: "p" }, 1).quick, true);
  assert.equal(armFor(ce, { sid: "b" }, 1).quick, undefined);
});

test("the feed: a quick loop's stop is the agent's own opening; his answer quotes it (no stored line, Dec 9, 7:05 PM)", async () => {
  // Until Dec 9, 7:05 PM the stop read the stored line and his answer ended with the closing line
  // (QUICK_DONE, still used by loopNote for the loops list). Now the agent asked itself.
  const item = { ref: "A@redmac/L-4", id: "L-4", agent: "A", machine: "redmac", sid: "a", line: "A L-4 line.", source: "question", due: "", since: "2026-12-01", sig: "s-A", shape: "quick" };
  const fetcher = async () => ({ ok: true, json: async () => ({ on: true, items: [item], excluded: {} }) });
  const store = {};
  const prefs = { get: (k, d) => (k in store ? store[k] : d), set: (k, v) => (store[k] = v) };
  const live = () => ({ agents: { a: { status: "ready", opening: "A here. Yes or no?", n: 1, loop: "L-4" } }, here: "" });
  const feed = createLoopFeed({ on: () => true, clog: () => {}, prefs, fetcher, now: () => new Date(2026, 11, 8, 9).getTime(), live });
  await feed.tick();
  const q = feed.merge([], { activeId: "x" });
  assert.equal(q[0].text, "A here. Yes or no?");
  const visit = { sid: "a" };
  assert.equal(feed.arrived(q[0], visit), true);
  const out = feed.answer("a", "yes", visit, { name: "Casey" });
  assert.equal(out, `yes\n${NOTE_PREFIX}Casey is answering the opening you gave for Lightning round (L-4): "A here. Yes or no?". He moves on to the next agent as soon as he has sent this, so keep your reply short: it waits in this chat. Then, in this same turn, call round_ready with your next opening (anything more you need from him on this, or the most important other loop that still needs him), or round_ready(nothing=true) if nothing does; he gets it on a later pass. If he asked you something, your answer and the question still open are one piece: put the answer in that next opening, a sentence or two, then only the open question in a few words (for example \"Still open: now, or wait?\"), write no separate reply to it, and never say your last opening again.)`);
  assert.equal(stripBridgeNote(out), "yes");
  assert.ok(!out.includes("A L-4 line.") && QUICK_DONE.length > 0);
});
