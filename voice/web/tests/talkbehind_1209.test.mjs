// Dec 9, 2026, 3:12 PM (TideOS L-37; Casey: [the owner's words, omitted]
//
// ). At 3:11:06 he told TideOS in plain chat "Yes, go ahead and send
// all three" (one of the three answered L-37). The 60 s talk hold ended at 3:12:06; at 3:12:07 his
// send at OperatorLab's L-195 moved him on, and the round's first stop was TideOS again (its loops
// were refreshed, so they sort first): L-37 was read to him a second time, ten other agents waiting.
// TideOS rewrote L-37 only at 3:13:33. Now an agent he talked to in plain chat waits behind every other
// agent's loops for TALK_BEHIND_S; with nobody else waiting its thinking time is still all he waits
// (12:45 PM: [the owner's words, omitted]). Clock pinned.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { talkBehind, TALK_BEHIND_S, TALK_HOLD_S } from "../loopround.js";
import { createLoopFeed } from "../loopfeed.js";
import { liveOf } from "./liveview.mjs"; // every agent ready with its own opening: no stored line is a stop since Dec 9, 7:05 PM

const AT = new Date(2026, 11, 9, 15, 11, 6, 600).getTime(); // his "send all three" to TideOS
const FLOW = "52039768-0000-c3c0-2c0c-b144a3947121";
const OPDEV = "2126caf9-0000-c194-bf86-cbd91db7719d";
const OTTERS = "7d47e3f3-0000-c1bc-9c2b-0d8e11c6ad63";
const OKR = "f3375cd8-0000-0000-0000-000000000000";
const loop = (agent, machine, id, sid, extra = {}) => ({ ref: `${agent}@${machine}/${id}`, id, agent, machine, sid, line: `${id}?`, source: "question", due: "", since: "2026-12-09", sig: `s-${id}`, ...extra });
// TideOS's loop was refreshed for this round (H-039), so the round's order puts it first.
const L37 = loop("TideOS", "bluemac", "L-37", FLOW, { due: "2026-12-09", refreshed: true, line: "Jeremiah asks how new simulator versions will reach his iPad ... agree?" });
const items = () => [L37, loop("OTTERS-BLUEMAC", "bluemac", "L-6", OTTERS), loop("okrbot", "goldmac", "L-81", OKR)];

async function feedAt(clock, served) {
  const logs = [];
  const fetcher = async () => ({ ok: true, json: async () => ({ items: served(), excluded: {}, at: 1, talk_hold_s: TALK_HOLD_S }) });
  let feed = null;
  feed = createLoopFeed({ live: liveOf(() => feed), on: () => true, round: () => true, clog: (e, f) => logs.push([e, f]), fetcher, now: () => clock.t });
  await feed.tick(true);
  return { feed, logs };
}

test("the incident: 61 s after his plain chat with TideOS, the round goes to another agent first", async () => {
  const clock = { t: AT - 60000 };
  const { feed, logs } = await feedAt(clock, items);
  clock.t = AT;
  assert.equal(feed.answer(FLOW, "Yes, go ahead and send all three, but first send one, then wait a minute, then send two, then wait a minute, then send three.", null).startsWith("Yes,"), true);
  // During the talk hold: since Dec 9, 9:05 PM a live opening is never held by it (rounddry_1209), so
  // TideOS's opening is still a stop, but behind every other agent (talkBehind). Until then: held.
  const during = feed.behind(feed.merge([], { activeId: OPDEV, guard: false }));
  assert.equal(during[during.length - 1].sid, FLOW);
  assert.notEqual(during[0].sid, FLOW);
  // 3:12:07.4: the hold is over (the bridge no longer marks it either) and his send at L-195 moves him.
  clock.t = AT + 60800;
  await feed.tick(true);
  const merged = feed.merge([], { activeId: OPDEV, guard: false });
  // The live round's own order puts L-37 first (due today; since Dec 9, 7:05 PM the stop is TideOS's own opening).
  assert.equal(merged[0].sid, FLOW);
  const q = feed.behind(merged);
  assert.notEqual(q[0].sid, FLOW, "another agent first");
  assert.equal(q[q.length - 1].sid, FLOW, "TideOS after everyone else");
  assert.deepEqual(q.slice(0, 2).map((c) => c.sid), merged.filter((c) => c.sid !== FLOW).map((c) => c.sid), "the others keep their order");
  assert.ok(logs.some(([e, f]) => e === "loop-talk-behind" && f.sids[0] === FLOW.slice(0, 8) && f.head === q[0].sid.slice(0, 8)));
});

test("nobody else waiting: the agent's loop comes after its thinking time, as before", async () => {
  const clock = { t: AT - 60000 };
  const { feed } = await feedAt(clock, () => [L37]);
  clock.t = AT;
  feed.answer(FLOW, "Yes, send all three.", null);
  clock.t = AT + 60800;
  await feed.tick(true);
  const q = feed.behind(feed.merge([], { activeId: FLOW, guard: false }));
  assert.deepEqual(q.map((c) => c.loop?.ref), [L37.ref]);
});

test("after TALK_BEHIND_S the agent takes its place in the order again", async () => {
  const clock = { t: AT - 60000 };
  const { feed } = await feedAt(clock, items);
  clock.t = AT;
  feed.answer(FLOW, "Yes, send all three.", null);
  clock.t = AT + TALK_BEHIND_S * 1000 + 1;
  await feed.tick(true);
  const merged = feed.merge([], { activeId: OPDEV, guard: false });
  assert.deepEqual(feed.behind(merged).map((c) => c.sid), merged.map((c) => c.sid));
  assert.ok(merged.some((c) => c.sid === FLOW));
});

test("his answer at a loop stop (armed) does not send that agent back", async () => {
  const clock = { t: AT - 60000 };
  const { feed } = await feedAt(clock, items);
  const visit = { sid: FLOW };
  feed.arrived({ kind: "loop", sid: FLOW, text: L37.line, loop: { ref: L37.ref, id: "L-37", sig: L37.sig, agent: "TideOS" } }, visit);
  clock.t = AT;
  assert.match(feed.answer(FLOW, "Agreed.", visit), /^\[loop L-37\] Agreed\./);
  assert.deepEqual(feed.state.talkedAt, {});
});

test("talkBehind: only loop stops move, a follow-on never, needs keep their place", () => {
  const now = AT + 61000;
  const talkedAt = { [FLOW]: AT };
  const reply = { sid: FLOW, kind: "answer", needs: true };
  const follow = { sid: FLOW, kind: "loop", follow: true };
  const flowLoop = { sid: FLOW, kind: "loop" };
  const other = { sid: OTTERS, kind: "loop" };
  assert.deepEqual(talkBehind([reply, flowLoop, other], talkedAt, now).queue, [reply, other, flowLoop]);
  assert.deepEqual(talkBehind([follow, other], talkedAt, now).queue, [follow, other]);
  assert.deepEqual(talkBehind([flowLoop], talkedAt, now).queue, [flowLoop]);
  assert.deepEqual(talkBehind([flowLoop, other], {}, now).queue, [flowLoop, other]);
  assert.deepEqual(talkBehind([flowLoop, other], talkedAt, AT + TALK_BEHIND_S * 1000).queue, [flowLoop, other]);
});

test("app.js: the round's queue goes through behind() after its rotation", () => {
  const src = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("function rapidQueue("), src.indexOf("/** A receipt row of sid by turn"));
  assert.match(body, /loops\(\)\.behind\(q0\.filter\(\(c\) => rapidPresents\(c\)\.ok\)\)/);
});
