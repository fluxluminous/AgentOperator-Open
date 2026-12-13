// Asks and hard blocks in the live Lightning round (Dec 9, 2026, late evening, for The Surveyor).
// The 9:45 PM change (d466f95c) made an open ask (ask_owner, the ask ledger) and a hard block
// (blocked_on_owner) no round stop by themselves: their stored headline is the fleet's words, never the
// agent's, and nothing pre-written is read to him in a round. The intent was that the agent reaches him
// through its own prepared opening. But the round asked only agents with stored loops (stopsFor) or list
// items (listStops) to prepare. An ask becomes an "Unanswered:" loop only after two hours, a loop linked
// to an open ask is held out of the feed ("ask": the round "already brings it as an ask"), and a hard
// block never makes a loop. So a freshly blocked agent, or one with a fresh ask, was invisible in the
// round, against the app's core rule: a blocked agent surfaces on the phone at once, answerable in place.
// The 9:45 PM change also took such an ask off the bolt's count (it left the queue as "plan-empty").
// Each test names what the code before did. Fakes only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as LR from "../liveround.js";
import { loopEntries, withLoops } from "../loopround.js";
import { openItems, attnUnpresented, roundOwnWords, arrivalSpeech } from "../rapidfire.js";
import { stopPresents } from "../roundreason.js";

const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "..", "app.js"), "utf8");
const body = (fn) => app.slice(app.indexOf(fn), app.indexOf("\n}\n", app.indexOf(fn)));
const NOW = new Date(2026, 11, 9, 22, 30, 0).getTime();

const VEC = "7a1c0e11", DEMO = "5cf21aea", BIZ = "09c2d4bb", FLOW = "5b0391fe";
const ROWS = [
  { session_id: VEC, name: "sketch2cnc", persona: "sketch2cnc", machine: "bluemac" },
  { session_id: DEMO, name: "DemoBot", persona: "DemoBot", machine: "redmac" },
  { session_id: BIZ, name: "DeskBot", persona: "DeskBot", machine: "goldmac" },
  { session_id: FLOW, name: "TideOS", persona: "TideOS", machine: "bluemac" },
];
const rowOf = (sid) => {
  const r = ROWS.find((x) => x.session_id === sid);
  return r ? { name: r.name, agent: r.persona, machine: r.machine } : null;
};
// The ask ledger as GET api/attention gives it (bridge attention.py _public).
const ATTN = [
  { id: "A-131", sid: VEC, agent: "sketch2cnc", machine: "bluemac", tier: "urgent", headline: "Join the test board to the shop Wi-Fi", hard_block: true, status: "said", done: null },
  { id: "A-129", sid: DEMO, agent: "DemoBot", machine: "redmac", tier: "routine", headline: "the Zierick order", hard_block: false, status: "folded", done: "folded" },
  { id: "A-120", sid: BIZ, agent: "DeskBot", tier: "routine", headline: "the booth invoice", hard_block: false, status: "done", done: "answered" },
];
const loopItem = (agent, sid, id, machine) => ({ ref: `${agent}@${machine}/${id}`, id, agent, machine, sid, line: `${agent} ${id} stored line?`, title: `${id} title`, source: "question", sig: `s-${id}`, due: "", since: "2026-12-08" });
const ITEMS = [loopItem("TideOS", FLOW, "L-12", "bluemac")]; // the only stored loop: TideOS's

// ---------- 1: who is asked to prepare ----------
test("1a: an agent whose only reason is a fresh ask or a hard block was asked by nobody (old); now it is, first", () => {
  const loopStops = LR.stopsFor(ITEMS, { now: NOW });
  const listStops = LR.listStops({}, {});
  // Old: the stops the start posted held only TideOS; sketch2cnc (hard block) and DemoBot (ask) were missing.
  assert.deepEqual(LR.mergeStops(loopStops, listStops).map((s) => s.session_id), [FLOW]);
  const attn = LR.attnStops(ATTN, { rowOf, nameOf: (sid) => rowOf(sid)?.name || "" });
  const all = LR.mergeStops(loopStops, listStops, attn);
  // Blocks before asks before ordinary loops.
  assert.deepEqual(all.map((s) => [s.session_id, s.tier ?? 2]), [[VEC, 0], [DEMO, 1], [FLOW, 2]]);
  assert.deepEqual(all[0].asks, [{ id: "A-131", title: "Join the test board to the shop Wi-Fi", kind: "block" }]);
  assert.deepEqual(all[1].asks, [{ id: "A-129", title: "the Zierick order", kind: "ask" }]); // a folded (never said) ask is still open
  assert.equal(all[0].agent, "sketch2cnc");
  assert.equal(all[0].machine, "bluemac");
  assert.ok(!all.some((s) => s.session_id === BIZ)); // an answered ask asks nobody
});

test("1b: a reply the fleet reads as waiting on him (the verdict, the fleet's waiting_on_owner) is named, no id", () => {
  const attn = LR.attnStops([], { sids: [BIZ], waitingFor: (sid) => (sid === BIZ ? "Approve the booth invoice?" : ""), rowOf });
  assert.deepEqual(attn, [{ session_id: BIZ, name: "DeskBot", agent: "DeskBot", machine: "goldmac", loops: [], asks: [{ id: "", title: "Approve the booth invoice?", kind: "waiting" }], tier: 1 }]);
  // An agent with a hard block AND a loop keeps both, the block named first, tier 0.
  const both = LR.mergeStops(LR.stopsFor([loopItem("sketch2cnc", VEC, "L-4", "bluemac")], { now: NOW }), LR.attnStops(ATTN.slice(0, 1), { rowOf }));
  assert.equal(both.length, 1);
  assert.deepEqual([both[0].loops.map((l) => l.id), both[0].asks.map((a) => a.id), both[0].tier], [["L-4"], ["A-131"], 0]);
});

test("1c: the round's own exclusions hold: the operator and agents outside his selection, and a session he cannot be put in", () => {
  const skip = (it) => it.agent === "DemoBot";
  const canGo = (sid) => sid !== VEC;
  assert.deepEqual(LR.attnStops(ATTN, { rowOf, skip, canGo }), []);
});

test("1d: liveStopsNow posts them at the start, the low-water refill and the round for one agent (app.js)", () => {
  assert.match(body("function liveStopsNow"), /liveAttnStops\(\)\)/);
  assert.match(body("function agentRoundAsk"), /liveAttnStops\(sid\)/);
  assert.match(body("function liveAttnStops"), /attnList\?\.items/);
  assert.match(body("function liveFeedView"), /tiers: liveTiersOf\(liveAttnStops\.cache/);
});

// ---------- 2: a known agent with a NEW ask or block is posted at once, not only when the round runs low ----------
test("2: more() posts a known agent again when it has a new ask or block id (old: only agents never asked)", async () => {
  const calls = [];
  const fetcher = async (path, opts = {}) => {
    calls.push({ path, body: opts.body ? JSON.parse(opts.body) : null });
    return { ok: true, status: 200, json: async () => ({ ok: true, on: true, round: { id: "r1" }, agents: [], asked: [] }) };
  };
  let t = NOW;
  const L = LR.createLiveRound({ fetcher, now: () => t });
  const vec = { session_id: VEC, agent: "sketch2cnc", machine: "bluemac", loops: [{ id: "L-4" }], asks: [] };
  await L.begin([vec], "tap");
  t += LR.MORE_MS + 1;
  await L.more([vec]);
  assert.equal(calls.filter((c) => c.path === "api/round/start").length, 1); // nothing new: not posted again
  const blocked = { ...vec, asks: [{ id: "A-131", title: "Wi-Fi", kind: "block" }], tier: 0 };
  await L.more([blocked]);
  const starts = calls.filter((c) => c.path === "api/round/start");
  assert.equal(starts.length, 2);
  assert.deepEqual(starts[1].body.stops.map((s) => s.session_id), [VEC]);
  assert.deepEqual(starts[1].body.stops[0].asks.map((a) => a.id), ["A-131"]);
  t += LR.MORE_MS + 1;
  await L.more([blocked]); // the same block again: not posted again
  assert.equal(calls.filter((c) => c.path === "api/round/start").length, 2);
});

// ---------- 3: its opening is a live stop like any other, first by tier ----------
test("3: an ask-only agent's ready opening is a stop, ranked block, then ask, then the rest; a terminal prompt still first", () => {
  const agents = {
    [FLOW]: { status: "ready", opening: "TideOS here. Ship the Thursday build?", n: 1, loop: "L-12", round: "r1", agent: "TideOS", machine: "bluemac" },
    [DEMO]: { status: "ready", opening: "DemoBot here. Place the Zierick order I prepared?", n: 1, loop: "A-129", round: "r1", agent: "DemoBot", machine: "redmac" },
    [VEC]: { status: "ready", opening: "Sketch to CNC here. Can you join the test board to the shop Wi-Fi?", n: 1, loop: "A-131", round: "r1", agent: "sketch2cnc", machine: "bluemac" },
  };
  const tiers = LR.tiersOf(LR.attnStops(ATTN, { rowOf }));
  assert.deepEqual(tiers, { [VEC]: 0, [DEMO]: 1 });
  const items = LR.liveItems(ITEMS, agents, { rid: "r1", tiers });
  assert.deepEqual(items.map((it) => [it.sid, it.id, it.live_tier]), [[FLOW, "L-12", undefined], [DEMO, "A-129", 1], [VEC, "A-131", 0]]);
  const { entries } = loopEntries(items, { now: NOW });
  const prompt = { sid: BIZ, kind: "prompt", needs: true };
  const reply = { sid: "zz", kind: "reply", needs: true };
  // Old: no tier, so the made openings came after TideOS's in the feed's order.
  assert.deepEqual(withLoops([prompt, reply], entries).map((c) => c.sid), [BIZ, VEC, DEMO, FLOW, "zz"]);
});

test("3b: his answer's app note names the ask and says how it is recorded (never owner_answered, the operator's tool)", () => {
  const note = LR.liveNote({ name: "Casey", opening: "Sketch to CNC here. Can you join the test board to the shop Wi-Fi?", id: "A-131" });
  assert.match(note, /\(A-131\)/);
  assert.ok(note.includes(LR.ASK_ANSWER));
  assert.match(LR.ASK_ANSWER, /records his words here as the answer to that ask itself/);
  assert.match(LR.ASK_ANSWER, /unblocked\(\)/);
  assert.ok(!/owner_answered/.test(note));
  assert.ok(!LR.liveNote({ opening: "TideOS here. Ship it?", id: "L-12" }).includes(LR.ASK_ANSWER));
});

test("3c: a ready opening stands in for its agent's hard block too (old: the block stop came first, its old replies, then the opening on a later pass)", () => {
  const a = { status: "ready", opening: "Sketch to CNC here. Wi-Fi?", n: 1 };
  const q = [{ sid: VEC, kind: "block", key: "ask:A-131" }, { sid: BIZ, kind: "prompt", key: "prompt:b" }, { sid: DEMO, kind: "ask", key: "ask:A-129" }];
  const out = LR.liveOwn(q, new Set([VEC, DEMO]), { [VEC]: a });
  assert.deepEqual(out.queue.map((c) => [c.sid, c.kind]), [[BIZ, "prompt"]]); // the terminal prompt stays a stop of its own
  assert.deepEqual(out.dropped, [{ sid: VEC, kind: "block" }, { sid: DEMO, kind: "ask" }]);
  assert.ok(LR.KEEP_KINDS.has("prompt") && !LR.KEEP_KINDS.has("block"));
});

// ---------- 4: not ready in time ----------
test("4a: a blocked agent with no opening by READY_S is no stop (he never lands on an agent that is not ready)", () => {
  for (const status of ["asked", "timeout", "nothing", "unreached"]) {
    const agents = { [VEC]: { status, opening: "", n: 0, round: "r1", agent: "sketch2cnc" } };
    assert.deepEqual(LR.liveItems([], agents, { rid: "r1", tiers: { [VEC]: 0 } }), [], status);
  }
});

test("4b: but it still counts on the bolt and the rows (old since 9:45 PM: dropped with the queue's plan-empty filter)", () => {
  const q0 = openItems({ rows: ROWS, attention: ATTN, now: NOW });
  const block = q0.find((c) => c.sid === VEC);
  assert.equal(block.kind, "block");
  assert.equal(roundOwnWords("block"), "none"); // no words of its own in a round
  assert.equal(arrivalSpeech(block, [], { round: true }).how, "none");
  const q = q0.filter((c) => c.kind !== "ask" && c.kind !== "block"); // what the presents filter leaves with nothing to play
  assert.deepEqual(attnUnpresented(q0, q).map((c) => [c.sid, c.kind]).sort(), [[DEMO, "ask"], [VEC, "block"]]);
  assert.deepEqual(attnUnpresented(q0, q0), []);
  assert.match(body("function rapidQueue("), /r\.attnHeld = rapidAttnUnpresented\(q0, q\)/);
  assert.match(body("function rapidCountItems"), /state\.rapid\?\.attnHeld/);
});

test("4c: the other signals outside the stop are untouched by 9:45 PM: the notice card reads the ledger itself, the rows the roster", () => {
  // The pill stack takes every attention request straight from the ledger (attnChipList), not from the round's queue.
  assert.match(body("function stackItems"), /attn = attnChipList\(\)/);
  assert.match(body("function stackItems"), /attnOnly: true/);
  // A terminal permission prompt: its own words (the app's blocked line), always a stop.
  assert.equal(stopPresents({ kind: "prompt" }, []).ok, true);
  assert.equal(arrivalSpeech({ kind: "prompt" }, [], { round: true }).how, "prompt");
});
