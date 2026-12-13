// Lightning round with nowhere to go (L-217, Dec 9, 2026, 12:20 to 12:28 PM, his iPhone). He was in a
// picked group (OperatorLab, PromoBot, FitBot), sent twice to OperatorLab, nothing else in the
// group waited, and the round sat silent for about 7 minutes. Casey, 12:28 PM: [the owner's words, omitted]
//
// . About 12:36 PM, of the bolt's 6 while all six of
// OperatorLab's loops were held: [the owner's words, omitted]
//
// About 12:45 PM, of the short hold while the agent thinks: [the owner's words, omitted]
//
// 
// Each test names what failed on the code before:
//   D  other agents' list items were walked one per tick (15 items, 16 s) before the round could end
//   E  a send with nowhere to go, or a round turned on with nothing waiting, said nothing at all
//   F  only the first send of a visit decided; a later one waited like an idle stop
//   G  the agent he was on never had its loops offered (left out as "here"), held loops counted on
//      the bolt, and the talk hold lasted up to 10 minutes
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createLoopFeed } from "../loopfeed.js";
import { createWeave, listsFor } from "../listweave.js";
import { loopAgents, loopEntries, TALK_HOLD_S } from "../loopround.js";
import { parsePick, pickedLoopOut } from "../roundpick.js";
import { roundCounts } from "../roundcounts.js";
import { decide, roundComplete, committedNow } from "../rapidfire.js";
import { roundEndState } from "../roundend.js";
import { liveOf } from "./liveview.mjs"; // every agent ready with its own opening: no stored line is a stop since Dec 9, 7:05 PM

const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "..", "app.js"), "utf8");
const body = (fn) => app.slice(app.indexOf(fn), app.indexOf("\n}\n", app.indexOf(fn)));
const AT = new Date(2026, 11, 9, 12, 21, 4).getTime();
const ROWS = [
  { session_id: "dev", persona: "OperatorLab", name: "OperatorLab", machine: "redmac" },
  { session_id: "mb", persona: "PromoBot", name: "PromoBot", machine: "goldmac" },
  { session_id: "hb", persona: "FitBot", name: "FitBot", machine: "goldmac" },
  { session_id: "pb", persona: "CoinBot", name: "CoinBot", machine: "redmac" },
];
const PICK = parsePick("only:operatorlab@redmac|promobot@goldmac|fitbot@goldmac");
const loop = (agent, sid, id, extra = {}) => ({ ref: `${agent}@redmac/${id}`, id, agent, machine: "redmac", sid, line: `${agent} ${id}?`, source: "question", sig: `s-${id}`, due: "", since: "2026-12-08", ...extra });
const DEV = ["L-168", "L-178", "L-195", "L-196", "L-208", "L-210"].map((id) => loop("OperatorLab", "dev", id));
// The page's facts for decide/roundComplete: on, in front, this device, settled.
const base = { on: true, visible: true, here: true, settled: true, activeId: "dev", visit: { sid: "dev", by: "free" } };

async function feed(items, { skip = () => false, clock = { t: AT }, served = null } = {}) {
  let f = null;
  const live = liveOf(() => f);
  f = createLoopFeed({ live, on: () => true, round: () => true, now: () => clock.t, skip, fetcher: async () => ({ ok: true, json: async () => ({ on: true, items: served ? served() : items, ...(served?.hold != null ? { talk_hold_s: served.hold } : {}) }) }) });
  await f.tick(true);
  f.newRound();
  f.live = live; // the tests mark an agent's opening used (live.use) or his live stop (live.at)
  return f;
}

// ---------- D ----------
test("D: list items the round cannot stop at are taken out all at once, before it picks one", () => {
  const lists = { messages: Array.from({ length: 10 }, (_, i) => ({ id: `m${i}`, owner: "CoinBot" })), todos: [{ id: "L-209", owner: "OperatorLab" }, { id: "t2", owner: "OKRbot" }] };
  const out = (feedName, it) => (it.owner === "CoinBot" ? "unpicked" : it.owner === "OKRbot" ? "noowner" : "");
  const got = listsFor(lists, out);
  assert.deepEqual(got.lists, { messages: [], todos: [{ id: "L-209", owner: "OperatorLab" }] });
  assert.equal(got.out.length, 11);
  // The weave picks the one stop that is left in a single call (no tick per left-out item).
  const w = createWeave();
  assert.equal(w.due(got.lists, { questions: 0 }).item.id, "L-209");
  // Nothing left: nothing due, so the round's end is not held up by the lists.
  assert.equal(w.due(listsFor({ messages: lists.messages, todos: [] }, out).lists, { questions: 0 }), null);
});

test("D, in app.js: no list item is walked by the round at all (Dec 9, 7:55 PM; until then weaveListsNow filtered them with listsFor)", () => {
  assert.ok(!/function weaveListsNow\(|function startListStop\(|weaveTick\(/.test(app));
  assert.match(body("function liveListStops("), /skip: only \? \(\) => false : rapidLoopSkipped/); // agents outside his selection are not asked
});

// ---------- E ----------
test("E: a send with nothing else waiting gives the round's end at once; one waiting still moves in the same tick", () => {
  const sent = { ...base, committed: true, queue: [] };
  assert.equal(roundComplete(sent, true), true);
  assert.deepEqual(decide({ ...sent, queue: [{ sid: "mb" }] }), { act: "move", to: "mb" });
  // The send arms the end (the old code left r.armed false from the round's start, so it never came).
  const c = body("function rapidCommitted(");
  assert.match(c, /if \(!r\.toldEmpty\) r\.armed = true;/);
  // Once per empty spell: rapidComplete marks it told; an item in the queue clears that.
  assert.match(body("function rapidComplete("), /r\.toldEmpty = true;/);
  assert.match(body("function rapidTick("), /if \(q\.length\) \(r\.armed = true\), \(r\.toldEmpty = false\)/);
});

test("E: a round turned on with nothing waiting says so at once (after the second-tap window), not on a reload", () => {
  const entered = { ...base, entered: true, queue: [] };
  assert.equal(roundComplete(entered, true), true);
  assert.equal(roundComplete({ ...entered, tapWindow: true }, true), false, "a second tap may still come");
  assert.equal(roundComplete({ ...entered, talking: true }, true), false);
  assert.match(body("function rapidSet("), /r\.entered = on && why !== "init" && why !== "synced";/);
  assert.match(body("function rapidTick("), /r\.entered && rapidEntryRead\(\)/);
});

// ---------- F ----------
test("F: every send at a stop decides, not only the first of the visit", () => {
  const c = body("function rapidCommitted(");
  assert.doesNotMatch(c, /r\.visit\.sentAt\) return;/, "the old early return for a second send");
  assert.match(c, /r\.visit\.playedAfterSend = false;/);
  // A second send after a reply played there: committed again, so it moves at once.
  const v = { sid: "dev", sentAt: AT - 60000, playedAfterSend: true };
  assert.equal(committedNow(v, AT), false);
  Object.assign(v, { sentAt: AT, playedAfterSend: false }); // what rapidCommitted now does
  assert.equal(committedNow(v, AT + 50), true);
  assert.deepEqual(decide({ ...base, committed: true, playing: { kind: "reply" }, settled: false, queue: [{ sid: "mb" }] }), { act: "move", to: "mb" });
});

// ---------- full and group alike ----------
test("full round and picked group decide alike: no group branch in the end or the decision", () => {
  for (const fn of ["function rapidTick(", "function rapidCommitted(", "function rapidFacts(", "function rapidComplete("]) {
    assert.doesNotMatch(body(fn), /rapidPicking|rapidSelected|savedPick/, `${fn} has no branch for a picked group`);
  }
});

// ---------- G: the agent he is on, the bolt's number, the talk hold ----------
test("G: at the agent he is on, its loops are asked in place; the stop he is on is not a further stop", async () => {
  const f = await feed(DEV);
  let q = f.merge([], { activeId: "dev", current: { sid: "dev" }, guard: false, log: false });
  assert.equal(q[0].sid, "dev", "OperatorLab's own loop is the next stop (the old code: none, 'here')");
  // Not right after his send there (Dec 9, 9:04 PM: "own-words", then "empty", while he waited at
  // The Surveyor's): his send moves him to another agent, or he stays with nobody else ready; the
  // agent's opening is asked in place only later, once his send there is behind him (not committed).
  assert.deepEqual(decide({ ...base, committed: true, queue: q }), { act: "stay", why: "empty" });
  assert.deepEqual(decide({ ...base, committed: true, sending: true, queue: q }), { act: "stay", why: "empty" });
  assert.deepEqual(decide({ ...base, queue: q }), { act: "move", to: "dev" }); // app.js rapidMove: rapidLoopHere, in place
  // At its live stop: that opening is not offered again, and no stored loop of it follows (until Dec 9,
  // 7:05 PM the next stored line, DEV[1], did).
  const visit = { sid: "dev" };
  f.arrived(q[0], visit);
  f.live.at("dev");
  q = f.merge([], { activeId: "dev", current: visit, guard: false, log: false });
  assert.deepEqual(q, []);
});

test("G: after a plain message, with the hold at 0, the agent's loops still come at once", async () => {
  const served = () => DEV;
  served.hold = 0;
  const f = await feed(DEV, { served });
  assert.equal(f.state.talkHoldS, 0);
  f.answer("dev", "drop the spelled out agents", null);
  assert.equal(f.state.items.some((it) => it.talk_held), false);
  const q = f.merge([], { activeId: "dev", current: { sid: "dev" }, guard: false, log: false });
  assert.equal(q[0].sid, "dev");
});

// The bolt during the hold: from 12:36 PM it left held loops out; since about 8:10 PM ("Now it should
// always show the number of open loops.") they count: held for a minute is not answered.
// The talk hold and the thinking wait, since Dec 9, 9:05 PM: a live opening is never held by the talk
// hold (at 9:03:17 PM his plain message to The Surveyor held its ready opening "talking" for 60 s, so
// at 9:04:08 PM the round brought him there for its reply, kind answer, and the opening never came).
// Until then these tests held the agent's one opening for up to TALK_HOLD_S after a plain message, and
// the round waited there with its thinking sound.
test("G: a plain message never holds the agent's ready opening; the bolt still counts every loop", async () => {
  assert.equal(TALK_HOLD_S, 60);
  const clock = { t: AT };
  const f = await feed(DEV, { clock });
  f.answer("dev", "three followed by robot emoji", null); // a plain message
  assert.equal(f.count({ activeId: "dev", here: true })[0].n, 6, "all six still open");
  assert.equal(f.thinking({ activeId: "dev" }), 0); // until 9:05 PM: 1 (its opening held)
  assert.equal(f.merge([], { activeId: "dev", current: { sid: "dev" }, guard: false, log: false })[0].sid, "dev");
});

test("G: the bridge's talk mark never holds a live opening either", async () => {
  const until = AT / 1000 + 20;
  const f = await feed(DEV.map((it) => ({ ...it, talk_held: true, talk_until: until })), { clock: { t: AT } });
  assert.equal(f.thinking({ activeId: "dev" }), 0);
  assert.equal(f.merge([], { activeId: "x", guard: false, log: false })[0].sid, "dev");
});

test("thinking: another agent's opening wins at once after his send; the talked-to agent waits behind", async () => {
  const f = await feed([...DEV, loop("PromoBot", "mb", "L-32")]);
  f.answer("dev", "a plain message", null);
  const q = f.behind(f.merge([], { activeId: "dev", current: { sid: "dev" }, guard: false, log: false }));
  assert.deepEqual(q.map((c) => c.sid), ["mb", "dev"]);
  assert.deepEqual(decide({ ...base, committed: true, queue: q }), { act: "move", to: "mb" });
  // Even with its own opening first, his send never stays for it (no "own-words").
  assert.deepEqual(decide({ ...base, committed: true, sending: true, queue: [...q].reverse() }), { act: "move", to: "mb" });
});

test("thinking: nobody else: he stays at his send, then its opening is asked in place", async () => {
  const f = await feed(DEV, { clock: { t: AT } });
  f.answer("dev", "a plain message", null);
  const q = f.merge([], { activeId: "dev", current: { sid: "dev" }, guard: false, log: false });
  assert.deepEqual(q.map((c) => c.sid), ["dev"]);
  const facts = { ...base, committed: true, queue: q, thinkingHeld: f.thinking({ activeId: "dev" }) };
  assert.equal(roundComplete(facts, true), false, "its opening waits: not complete");
  assert.deepEqual(decide(facts), { act: "stay", why: "empty" });
  // His send is behind him: its reply plays to its end, then its opening, in place (no settle wait).
  const later = { ...base, committed: false, settled: false, visit: { sid: "dev", by: "rapid", answeredAt: AT, sentAt: AT - 500 }, queue: q };
  assert.deepEqual(decide({ ...later, playing: { kind: "reply" } }), { act: "stay", why: "playing" });
  assert.deepEqual(decide(later), { act: "move", to: "dev" });
  // The app still has its wait-with-the-thinking-sound branch for a stored hold (none in the live round).
  const tick = body("function rapidTick(");
  const wait = tick.slice(tick.indexOf("f.thinkingHeld) {"), tick.indexOf("} else if ((r.armed"));
  assert.match(wait, /rapid-wait-thinking/);
  assert.doesNotMatch(wait, /stopThinking|rapidComplete/);
});

test("thinking: nothing waiting and nothing held: complete at once", async () => {
  const f = await feed([]);
  const facts = { ...base, committed: true, queue: [], thinkingHeld: f.thinking({ activeId: "dev" }) };
  assert.equal(facts.thinkingHeld, 0);
  assert.equal(roundComplete(facts, true), true);
});

// ---------- the bolt's number equals the round's walk ----------
async function walk(f, activeId) {
  // The round's own walk, as his next and his answers take it: the queue the round would move by
  // (the guarded queue, else the unguarded one, rapidNextQueue), each stop answered in turn.
  const seen = [];
  let at = activeId;
  for (let i = 0; i < 50; i++) {
    let q = f.merge([], { activeId: at, current: { sid: at } });
    if (!q.length) q = f.merge([], { activeId: at, current: { sid: at }, guard: false, log: false });
    if (!q.length) break;
    const c = q[0];
    seen.push(c.loop.ref);
    const v = { sid: c.sid };
    f.arrived(c, v);
    f.live.use(c.sid); // presented: used (one opening per agent)
    f.answer(c.sid, "yes", v);
    at = c.sid;
  }
  return seen;
}

// From 12:36 PM the bolt equalled the stops the round would walk. Since about 8:10 PM ("Now it should
// always show the number of open loops.") it is every open loop of the agents the round covers: the
// walk (one opening per agent) is a part of it, a loop with no session he can be put in does not count
// (no row, no stop), and answering at a live opening records nothing in the stored loop (the agent
// closes it), so the number holds until the agent does. Since Dec 10, 2026 (Casey: [the owner's words, omitted]
// ) a loop held for where he is is
// off the number too, as it is off the round (it counted from Dec 9, 8:10 PM: 7 and 5 here).
for (const [name, skip, open] of [["the full round", () => false, 6], ["a picked group", pickedLoopOut(PICK, ROWS), 4]]) {
  test(`count is every open loop the round covers: ${name}; the walk is part of it`, async () => {
    const items = [
      ...DEV.slice(0, 3),
      loop("PromoBot", "mb", "L-32"),
      loop("PromoBot", "mb", "L-33", { ctx_held: true }), // shop, he is not there
      loop("FitBot", "", "L-20"), // no session he can be put in
      loop("CoinBot", "pb", "L-75", { due: "2026-12-09" }),
      loop("CoinBot", "pb", "L-83"),
    ];
    const f = await feed(items, { skip });
    const counted = () => roundCounts({ items: f.count({ activeId: "dev", here: true }), rows: ROWS }).stops;
    assert.equal(counted(), open);
    const walked = await walk(f, "dev");
    assert.ok(walked.length < open, `walked ${walked.join(", ")}`);
    assert.equal(new Set(walked).size, walked.length);
    assert.ok(!walked.includes("PromoBot@redmac/L-33") && !walked.includes("FitBot@redmac/L-20"));
    assert.equal(walked.some((r) => r.startsWith("CoinBot")), name === "the full round");
    assert.equal(counted(), open, "still open after the walk: nothing answered in the stored loops yet");
  });
}

test("count at the agent he is on while a talk hold lasts: every open loop, the round asks only the other agent", async () => {
  const f = await feed([...DEV, loop("PromoBot", "mb", "L-32")]);
  f.answer("dev", "a plain message", null);
  const n = roundCounts({ items: f.count({ activeId: "dev", here: true }), rows: ROWS }).stops;
  const { entries } = loopEntries(f.state.items, { activeId: "dev", now: AT });
  assert.equal(n, 7);
  assert.deepEqual(entries.map((e) => e.sid), ["mb"]);
  assert.deepEqual(loopAgents(f.state.items, { now: AT, here: true }).map((a) => a.sid), ["mb"]);
});
