// Nothing pre-written is ever read to him in a round (Casey, Dec 9, 2026; the regression of Dec 10).
// Dec 10, 1:11 PM, The Surveyor (c93786e4), opening n 8 for L-247 prepared as "Your to-do app will be the
// first one built on the shared kit, as a native app. What should it be called on your home screen?" (124
// characters, live-rounds.jsonl), but the phone showed and said 112 characters: the stored Question line
// "Do you want to have the talk about one shared way to build and deploy all your apps now, or at a set time
// today?". app.js built the stop's words from the loop feed's item merged over the live entry ({...li,
// ...c.loop} with li the feed item) and sayRoundOpening read li.line: the stored Question. From 11:19 AM
// (e7f920ba) to the fix, 8 openings: OperatorLab L-247 four times, TideOS L-16 twice, sketch2cnc L-72,
// 1999_CORE L-25. Casey: [the owner's words, omitted]
// 
//   node --test voice/web/tests/cannedrefused_1210.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createLoopFeed } from "../loopfeed.js";
import { liveOpening, cannedHit } from "../liveround.js";

const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "..", "app.js"), "utf8");
const body = (fn) => app.slice(app.indexOf(fn), app.indexOf("\n}\n", app.indexOf(fn)));

const STORED = "Do you want to have the talk about one shared way to build and deploy all your apps now, or at a set time today?";
const OPENING = "Your to-do app will be the first one built on the shared kit, as a native app. What should it be called on your home screen?";
const ITEM = { ref: "OperatorLab@redmac/L-247", id: "L-247", agent: "OperatorLab", machine: "redmac", sid: "c93786e4", line: STORED, source: "question", sig: "s247", title: "Shared build kit talk", since: "2026-12-09" };
const AGENTS = { "c93786e4": { status: "ready", opening: OPENING, n: 8, loop: "L-247", round: "a10023e7" } };

async function stop() {
  const f = createLoopFeed({ on: () => true, round: () => true, now: () => Date.now(),
    live: () => ({ agents: AGENTS, here: "", rid: "a10023e7" }),
    fetcher: async () => ({ ok: true, json: async () => ({ on: true, items: [{ ...ITEM }] }) }) });
  await f.tick(true);
  const q = f.merge([], { activeId: "x", canGo: () => true });
  assert.equal(q.length, 1);
  return { c: q[0], f };
}

test("the 1:11 PM stop: its entry carries the agent's own opening; the feed item's stored line never stands in", async () => {
  const { c, f } = await stop();
  assert.equal(c.loop.ref, ITEM.ref, "the opening's loop id matches the stored loop");
  assert.equal(c.loop.opening, OPENING);
  assert.equal(c.text, OPENING);
  // What the arrival builds now: the live entry alone.
  assert.equal(liveOpening(c, AGENTS).text, OPENING);
  // What it built before: the feed item merged over the entry, its line read: the stored Question.
  const before = { ...c.loop, ...f.state.items.find((it) => it.ref === c.loop.ref) };
  assert.equal(before.line, STORED, "the hole: the feed item's line is the stored Question");
  assert.equal(liveOpening({ sid: c.sid, loop: { ...before, ...c.loop } }, AGENTS).text, OPENING, "even merged, the opening field wins");
});

test("the guard: a stored line, Question or title as a round bubble is refused; the agent's own opening is not", () => {
  const items = [ITEM];
  assert.equal(cannedHit(STORED, items, OPENING), ITEM.ref);
  assert.equal(cannedHit(`  ${STORED.toUpperCase()}  `, items, OPENING), ITEM.ref, "case and spacing do not hide it");
  assert.equal(cannedHit("Shared build kit talk.", items, OPENING), ITEM.ref, "a title too");
  assert.equal(cannedHit(OPENING, items, OPENING), "");
  assert.equal(cannedHit(STORED, items, STORED), "", "the agent chose its own Question line as its opening just now: its own words");
  assert.equal(cannedHit("", items, OPENING), "");
});

test("a live entry with no opening of its own and no ready opening on the bridge presents nothing", () => {
  const c = { sid: "c93786e4", loop: { ref: ITEM.ref, live: true, n: 9 } };
  assert.equal(liveOpening(c, AGENTS).text, "", "n 9 is not the bridge's n 8: no text, never the stored line");
  assert.equal(liveOpening({ sid: "c93786e4", loop: { live: true, n: 8 } }, AGENTS).text, OPENING, "the bridge's own opening of the same number");
});

test("in app.js: no live stop merges the feed item, sayRoundOpening never reads li.line, and refuses canned text", () => {
  assert.doesNotMatch(app, /\.\.\.li, \.\.\.c\.loop/);
  assert.doesNotMatch(app, /liveOpeningText\(li0?\?\.line\)/);
  const s = body("function sayRoundOpening(");
  assert.doesNotMatch(s, /li\?\.line/);
  assert.match(s, /liveOpening\(\{ sid, loop: li \}, liveRound\.agents\(\)\)/);
  assert.match(s, /liveCannedHit\(text, loops\(\)\.state\.items, prepared\)/);
  assert.match(s, /clog\("round-canned-refused"/);
  // the refusal returns before anything is landed, shown or spoken
  const refuse = s.indexOf("round-canned-refused");
  for (const k of ["liveRound.landed(", "addMessage(", "speak("]) assert.ok(s.indexOf(k) > refuse, `${k} only after the guard`);
  const arr = body("async function rapidArrivePlanned(");
  assert.match(arr, /const li0 = line\?\.how === "text" && c\.loop\?\.live \? \{ \.\.\.c\.loop \} : null;/);
});
