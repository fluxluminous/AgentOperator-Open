// A wait stop whose agent's opening is ready says it (Dec 12, 2026, 5:56 PM, The Taskmaster, feedback box):
// "Taskmasters lightning round is frequently skipped or just not spoken in this most recent case it was not spoke".
// He skipped L-39 at 5:55:33, the bridge asked again, The Taskmaster brought L-39 again (n 9, ready 5:55:45);
// loopfeed held that item as passed, the wait's holders still counted it, so the round took him there twice
// as a wait stop (5:56:00, 5:56:24) and said only the name. Now the ready opening is said there, once.
//   node --test voice/web/tests/waitready_1212.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { waitReadyStop, liveItems } from "../liveround.js";
import { armFor } from "../loopround.js";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const SID = "f3375cd8-0000-c209-96ae-679324149628";
const OPENING = "Do you want to accept Clara Hale's offer of a tech drop-in with Hugo and Wade? If yes, DeskBot drafts your reply for your approval.";
const ready = { status: "ready", opening: OPENING, say: ["Do you want to accept Clara Hale's offer of a tech drop-in with Hugo and Wade?", "If yes, DeskBot drafts your reply for your approval."], n: 9, loop: "L-39", round: "49c1d35a", agent: "okrbot" };
const item = { ref: "okrbot@goldmac/L-39", id: "L-39", sid: SID, agent: "okrbot", sig: "s39", source: "fleet" };

test("the 5:56 PM case: ready at the wait stop, the queue empty (the item held as passed): a loop stop with its opening", () => {
  const c = waitReadyStop({ sid: SID, agents: { [SID]: ready }, items: [item], queue: [] });
  assert.ok(c, "a ready opening at a wait stop is said, not left in the chat");
  assert.equal(c.kind, "loop");
  assert.equal(c.text, OPENING);
  assert.equal(c.loop.live, true);
  assert.equal(c.loop.n, 9);
  assert.equal(c.loop.rid, "49c1d35a");
  assert.equal(c.loop.ref, item.ref, "armed as the loop it asks, so his answer goes as that loop's");
  assert.deepEqual(c.loop.say, ready.say);
  const a = armFor(c, { sid: SID }, 1);
  assert.equal(a.live, true);
  assert.equal(a.n, 9);
});

test("nothing to say: not ready, used (said once already), no opening, or the round moves him to it itself", () => {
  assert.equal(waitReadyStop({ sid: SID, agents: { [SID]: { ...ready, status: "asked" } }, items: [item] }), null, "still preparing: he waits");
  assert.equal(waitReadyStop({ sid: SID, agents: { [SID]: { ...ready, status: "used" } }, items: [item] }), null, "said once: never again");
  assert.equal(waitReadyStop({ sid: SID, agents: { [SID]: { ...ready, opening: "  " } }, items: [item] }), null);
  assert.equal(waitReadyStop({ sid: SID, agents: {}, items: [item] }), null);
  const live = liveItems([item], { [SID]: ready }, { rid: "49c1d35a" })[0];
  assert.ok(live?.live, "an unheld item is a live queue stop");
  assert.equal(waitReadyStop({ sid: SID, agents: { [SID]: ready }, items: [item], queue: [{ sid: SID, kind: "loop", loop: { live: true, n: 9 } }] }), null, "in the queue: the round's own in-place move says it");
});

test("an opening with no loop of its own still has a stop", () => {
  const c = waitReadyStop({ sid: SID, agents: { [SID]: { ...ready, loop: "" } }, items: [] });
  assert.equal(c.loop.ref, `live:${SID}`);
  assert.equal(c.text, OPENING);
});

test("app.js: the round's tick says it before choosing a wait stop, after the arrival's words, never over his talk", () => {
  const tick = app.indexOf("if (rapidWaitReady(q, f)) return;");
  assert.ok(tick > 0 && tick < app.indexOf("const w = rapidWaitStop(q, f);"), "checked before the wait stop is chosen");
  const fn = app.slice(app.indexOf("function rapidWaitReady("), app.indexOf("function rapidWaitStop("));
  assert.match(fn, /v\?\.waitFor/);
  assert.match(fn, /!v\.said/);
  assert.match(fn, /f\?\.talking \|\| f\?\.pressing/);
  assert.match(fn, /loops\(\)\.arrived\(c, v\)/);
  assert.match(fn, /sayRoundOpening\(me, c\.loop, c\.text\)/);
});
